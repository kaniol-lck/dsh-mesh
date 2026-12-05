// Task lifecycle (T-320): moved verbatim out of index.js. The module owns pending-task
// tracking, the stall watchdog with dormant resume (T-279), settlement and the turn-event
// router. Registry and receipt delivery are injected instances, never imports.
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

import { messageText } from './text.mjs'
import { buildReceipt, classifyTurnEnd } from './receipt.mjs'
import { CLAIM_OK, CLAIM_STALL, CLAIM_TURN_SILENT, CLAIM_UNFULFILLED, CLAIM_WARN, claimState } from './digest-claim.mjs'
import { normalizeThread } from './session.mjs'


/** A task id already used by a different target in the same tier file (T-301). */
export class TaskIdCollisionError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'TaskIdCollisionError'
    this.status = 409
    this.details = details
  }
}


/**
 * Task lifecycle + settlement (T-320). Nothing here may capture the apply() closure.
 *
 * deps:
 *   pendingTasks        Map：在飞任务（taskId → task）
 *   taskRows            Map：任务库内存索引（claimSweep 直接遍历）
 *   receiptTimers       Set：看门狗 / dormant 定时器（unref 后也登记，便于统一清理）
 *   liveness            Map：会话活跃账本（openTurn 等）
 *   assistantText       Map：最近一条 assistant 正文（结算摘要）
 *   turnStartedAt       Map：会话最近 turn/start 的回合号
 *   state               apply() 的状态账本（pendingTasks / lastReceipt）
 *   config              { receiptStallMs, receiptSummaryChars, receiptFile, receiptMode, requireNamespacedIds, startedClaimWindowMs }
 *   fileLog             写 waker 日志
 *   taskRegistry        createTaskRegistry 的返回值（任务行读写）
 *   receiptFlow         createReceiptFlow 的返回值（结算后交回执）
 *   setLastReceipt      写 apply() 的 lastReceipt 镜像
 *   writeReceiptFile    回执落盘
 *   receiptDirForTask   任务 id → 回执目录
 *   receiptDirFor       回执 / 任务行 → 回执目录
 *   livenessFor         会话 id → 活跃账本条目
 *   maxTurnFor          会话 id → 已知最大回合号
 *   sessionCwdOf        会话 id → cwd（路由用）
 *   routeForCwds        LCA 路由：目标 / requester 的 cwd → scope
 *   scopeFields         路由 → scope 字段
 *   findTaskRowInFile   同一层文件里查 taskId（同层唯一性）
 *   layerLabel          目录 → 人类可读层名（错误信息）
 *   taskRecordFiles     所有层级的 tasks.jsonl（跨层重复检查）
 *   registerBatchTask   登记批次成员
 *   updateBatchTask     批次聚合的回执更新
 */
export function createTaskLifecycle(deps) {
  function clearPending(task) {
    if (!task) return
    if (task.stallTimer) {
      clearTimeout(task.stallTimer)
      deps.receiptTimers.delete(task.stallTimer)
      task.stallTimer = null
    }
    if (task.dormantTimer) {
      clearTimeout(task.dormantTimer)
      deps.receiptTimers.delete(task.dormantTimer)
      task.dormantTimer = null
    }
  }

  function discardDormant(taskId) {
    const task = deps.pendingTasks.get(taskId)
    if (!task || !task.dormant) return
    clearPending(task)
    deps.pendingTasks.delete(taskId)
    deps.state.pendingTasks = deps.pendingTasks.size
    deps.fileLog(`task ${taskId} dropped: dormant and the session stayed idle`)
  }

  /**
   * Stall watchdog: a queued task behind another running task is not "not-started", it is
   * simply waiting — re-arm instead of settling it (T-279). A real miss still reports
   * not-started once, but the task stays dormant so a late turn/start can resume tracking.
   */
  function armStallTimer(taskId, task) {
    const timer = setTimeout(() => {
      deps.receiptTimers.delete(timer)
      if (task.settled || task.dormant) return
      const busy = [...deps.pendingTasks.values()].some(
        (other) => other !== task && other.sessionId === task.sessionId && !other.settled && Number.isFinite(other.startedAt),
      )
      if (busy) {
        deps.fileLog(`task ${taskId} stall re-armed: another task is still running on ${task.sessionId}`)
        task.stallTimer = armStallTimer(taskId, task)
        return
      }
      deps.fileLog(`task ${taskId} not-started after ${deps.config.receiptStallMs}ms; kept dormant for resume`)
      settleTask(taskId, task, {
        turn: null,
        status: 'not-started',
        reasonKind: 'not-started',
        reasonDetail: `no turn/start within ${deps.config.receiptStallMs}ms`,
        keepTracking: true,
      })
      if (task.settled) return
      task.dormant = true
      task.dormantSince = Date.now()
      const drop = setTimeout(() => discardDormant(taskId), deps.config.receiptStallMs)
      drop.unref?.()
      deps.receiptTimers.add(drop)
      task.dormantTimer = drop
    }, deps.config.receiptStallMs)
    timer.unref?.()
    task.stallTimer = timer
    deps.receiptTimers.add(timer)
    return timer
  }

  /**
   * Digest claim watchdog (T-mwgtchp6). A declaredOnly task is announced by a digest and is
   * only closed by mesh_complete, so "announced but never declared" is invisible without
   * this: at `digestClaimWarnMs` log WARN and send the dispatcher an advisory receipt
   * (status unclaimed) without settling; at twice the window mark the row stalled and keep
   * it. Nothing here ever settles a task on the worker's behalf.
   */
  let claimSweepTimer = null

  /**
   * `stalled` used to be a one-way door (L2-20261124-03): the sweep wrote it and nothing ever
   * wrote it back, so a task the worker had already picked up stayed "stuck" forever — and
   * because `stalled` is treated as terminal by the cancel paths, it could never be closed by
   * anyone. 5 of the 7 stalled rows on this machine had `startedAt` or `ackedAt`, i.e. the
   * worker had in fact claimed them.
   *
   * The criteria are tiered because "claimed" has two different shapes (T-mwurolzr):
   *
   *   1. `startedAt > stalledAt` — the worker began *after* the alarm: a late claim, resume.
   *   2. `ackedAt > 0` (and no start after the stall) — the row was *already signed for* when the
   *      sweep called it "nobody claimed it" (T-mwumb28l: acked 12:37, stalled 12:36+59m). That
   *      is "claimed but not delivered", not "unseen"; resume it too, with its own reason.
   *   3. neither — genuinely announced-and-never-touched, stays stalled.
   *
   * `stalledAt` is kept on purpose — `claimState()` treats it as "already escalated", which is
   * exactly why a resumed row is not immediately stalled again on the next sweep.
   */
  function resumeClaimedStalls(now) {
    const resumed = []
    for (const [taskId, row] of deps.taskRows) {
      if (row.status !== 'stalled') continue
      // Settled rows are history: the two historical cases (T4F-20261101-11 / T-278) must stay
      // untouched, and a real not-started settlement also carries settledAt.
      if (row.settledAt) continue
      const stalledAt = Number(row.stalledAt) || 0
      const startedAt = Number(row.startedAt) || 0
      const ackedAt = Number(row.ackedAt) || 0
      let reason = null
      if (startedAt > 0 && startedAt > stalledAt) reason = 'started-after-stall'
      else if (ackedAt > 0) reason = 'acked-not-delivered'
      if (!reason) continue
      deps.taskRegistry.updateTaskRow(taskId, { status: 'pending', resumedAt: now, resumedReason: reason })
      deps.fileLog(
        `digest task resumed task=${taskId} session=${row.targetSessionId} reason=${reason} stalledAt=${row.stalledAt ?? '-'} startedAt=${startedAt || '-'} ackedAt=${ackedAt || '-'}`,
      )
      resumed.push(taskId)
    }
    return resumed
  }

  function claimSweep() {
    const windowMs = Number(deps.config.digestClaimWarnMs)
    if (!Number.isFinite(windowMs) || windowMs <= 0) return
    const now = Date.now()
    // Resume first: a row that was claimed must leave `stalled` before this pass decides what
    // to warn about, otherwise the same sweep would keep reporting it as stuck.
    resumeClaimedStalls(now)
    for (const [taskId, row] of deps.taskRows) {
      // Watch pending AND started: a digest task is only ever closed by a declaration, so
      // `started` is not a terminal state and must not leave the watch (2026-12-02: four
      // announced tasks were stamped `started` by one turn and then sat unreceipted for 44h).
      // `claimState()` decides the rest from the row's own markers.
      if (!row.declaredOnly) continue
      if (row.status !== 'pending' && row.status !== 'started') continue
      // A session works on one turn at a time. While it holds an open turn, "no declaration
      // yet" is not evidence of neglect — the worker is busy inside the very turn that will
      // declare. The old guard here was a timeout (`waitedForTurn < windowMs * 2`), so any
      // task that legitimately ran longer than twice the window fell through to the
      // unfulfilled branch and produced a false advisory on the way to completing
      // (2026-12-05: two derived sessions did exactly that, both visibly working).
      //
      // Judging by the turn's own quiet time instead of by the task's age separates the two
      // cases: a turn that keeps emitting events is busy no matter how long the task has
      // been open; a turn that has gone quiet past the window is stuck.
      const ledger = deps.livenessFor(row.targetSessionId) ?? {}
      const openTurn = ledger.openTurn ?? null
      const quietBase = Number(ledger.lastEventAt) || Number(ledger.lastTurnStartAt) || Number(row.notifiedAt)
      const quietForMs = openTurn !== null ? Math.max(0, now - quietBase) : 0
      const task = deps.pendingTasks.get(taskId) ?? null
      const claimStatus = claimState(row, {
        now,
        windowMs,
        warnedAt: row.claimWarnedAt ?? 0,
        stalledAt: row.stalledAt ?? 0,
        turnOpen: openTurn,
        quietForMs,
      })
      if (claimStatus === CLAIM_OK) continue
      const waited = now - Number(row.notifiedAt)
      if (claimStatus === CLAIM_TURN_SILENT) {
        // Open turn, nothing happening in it. Not "signed for, never delivered" — the worker
        // has not come out of the turn — so the notice must not claim that it did.
        deps.taskRegistry.updateTaskRow(taskId, { turnSilentAt: now, stalledReason: 'turn-open-and-quiet' })
        deps.fileLog(
          `WARN digest task turn-silent task=${taskId} session=${row.targetSessionId} turn=${openTurn} quiet=${Math.round(quietForMs / 1000)}s watched=${waited}ms`,
        )
        try {
          deps.sendUnclaimedNotice?.(taskId, task ?? { sessionId: row.targetSessionId }, {
            waitedMs: waited,
            started: true,
            status: 'stalled',
            reasonKind: 'turn-silent',
            reasonText: `the session is still inside turn ${openTurn} but has produced no event for ${Math.round(quietForMs / 60000)}m (\`mesh_complete\` never called)`,
          })
        } catch (error) {
          deps.fileLog(`digest claim advisory failed task=${taskId}: ${error?.message ?? error}`)
        }
        continue
      }
      if (claimStatus === CLAIM_UNFULFILLED) {
        // Read or acked, but never declared. This is the honest failure mode for a digest
        // task: the worker signed for it and did not deliver. Distinct from "unclaimed".
        deps.taskRegistry.updateTaskRow(taskId, { unfulfilledAt: now, stalledReason: 'acknowledged-not-declared' })
        deps.fileLog(
          `WARN digest task unfulfilled task=${taskId} session=${row.targetSessionId} waited=${waited}ms acked=${row.ackedAt ? 'yes' : 'no'} seen=${row.seenAt ? 'yes' : 'no'} — acknowledged but never declared`,
        )
        try {
          deps.sendUnclaimedNotice?.(taskId, task ?? { sessionId: row.targetSessionId }, {
            waitedMs: waited,
            started: Boolean(row.startedAt || row.seenAt),
            // The receipt must say the same thing as the log. It used to be built with a
            // hardcoded `unclaimed`, so an acked task that was visibly running produced a
            // notice reading "unclaimed" — the opposite of its own row.
            status: 'unfulfilled',
            reasonKind: 'unfulfilled',
            reasonText: `digest acknowledged ${Math.round(waited / 1000)}s ago but never declared (\`mesh_complete\` missing); ack is "I saw it", not "it is done"`,
          })
        } catch (error) {
          deps.fileLog(`digest claim advisory failed task=${taskId}: ${error?.message ?? error}`)
        }
        continue
      }
      if (claimStatus === CLAIM_WARN) {
        deps.fileLog(
          `WARN digest task unclaimed task=${taskId} session=${row.targetSessionId} waited=${waited}ms started=${row.startedAt ? 'yes' : 'no'} acked=${row.ackedAt ? 'yes' : 'no'}`
        )
        deps.taskRegistry.updateTaskRow(taskId, { claimWarnedAt: now })
        try {
          deps.sendUnclaimedNotice?.(taskId, task ?? { sessionId: row.targetSessionId }, {
            waitedMs: waited,
            started: Boolean(row.startedAt),
          })
        } catch (error) {
          deps.fileLog(`digest claim advisory failed task=${taskId}: ${error?.message ?? error}`)
        }
      } else {
        // CLAIM_STALL: twice the window, nobody ever touched it (the acked / seen cases left
        // through CLAIM_UNFULFILLED above). Genuinely announced and never attended.
        // death-allowed: not a restart verdict — claimState() read the row's own markers
        deps.taskRegistry.updateTaskRow(taskId, { status: 'stalled', stalledAt: now, stalledReason: 'unclaimed' })
        deps.fileLog(`WARN digest task stalled task=${taskId} session=${row.targetSessionId} waited=${waited}ms reason=unclaimed`)
      }
    }
  }

  function armClaimWatchdog() {
    if (claimSweepTimer) return claimSweepTimer
    const interval = Number(deps.config.claimSweepMs)
    if (!Number.isFinite(interval) || interval <= 0) return null
    claimSweepTimer = setInterval(claimSweep, interval)
    claimSweepTimer.unref?.()
    deps.receiptTimers.add(claimSweepTimer)
    return claimSweepTimer
  }

  function settleTask(taskId, task, details) {
    if (!task || task.settled) return null
    // A not-started receipt is advisory: the task may still run later, so keep it in
    // deps.pendingTasks (dormant) instead of deleting the only tracking record (T-279).
    const keepTracking = details.keepTracking === true
    if (!keepTracking) {
      task.settled = true
      deps.pendingTasks.delete(taskId)
    }
    clearPending(task)
    const shot = deps.assistantText.get(task.sessionId)
    // Turn numbers advance out of step between assistant/message and turn/end, so equality
    // alone can attach a previous turn's prose to this task (T-267). The snapshot must also
    // be newer than the injection; otherwise the summary stays empty (never wrong prose).
    const turnMatches =
      Boolean(shot) && (details.turn === null || details.turn === undefined || shot.turn === null || shot.turn === details.turn)
    const textIsFresh = Boolean(shot) && Number.isFinite(shot.at) && Number.isFinite(task.injectedAt) && shot.at >= task.injectedAt
    // A declared completion writes its own summary; observed settlement still uses the
    // guarded snapshot (never invent prose the worker did not send).
    const captured = turnMatches && textIsFresh ? shot.text : ''
    const summary = details.summary !== undefined ? String(details.summary) : captured
    // Settlement-time git snapshot and artifact listing (T-416). Both are advisory: a worker on
    // a different branch only produces a warning, and a missing file is listed as exists:false.
    const settleCwd = task.cwd ?? (typeof deps.sessionCwdOf === 'function' ? deps.sessionCwdOf(task.sessionId) : null) ?? null
    const settleGit = typeof deps.readGitContext === 'function' ? deps.readGitContext(settleCwd) : null
    const settleArtifacts = typeof deps.describeArtifacts === 'function' ? deps.describeArtifacts(settleCwd, task.artifacts) : null
    const settleWarnings = []
    if (task.expectBranch && settleGit?.branch !== task.expectBranch) {
      settleWarnings.push(
        `branch mismatch: worker ended on ${settleGit?.branch ?? '(no git)'}, expected ${task.expectBranch}`,
      )
    }
    const receipt = buildReceipt({
      taskId,
      sessionId: task.sessionId,
      turn: details.turn ?? null,
      status: details.status,
      reasonKind: details.reasonKind ?? details.status,
      reasonDetail: details.reasonDetail ?? null,
      injectedAt: task.injectedAt,
      endedAt: details.endedAt ?? Date.now(),
      summary,
      receiptMode: task.receiptMode,
      summaryChars: deps.config.receiptSummaryChars,
      baselineTurn: task.baselineTurn ?? null,
      settledTurn: details.turn ?? null,
      injectedDuringTurn: task.injectedDuringTurn === true,
      source: details.source ?? task.source ?? 'observed',
      routedTo: task.routedTo ?? null,
      noticeSummary: task.noticeSummary === true,
      // T-487: the declared answer rides in the receipt; summary stays the ≤300-char signal.
      answer: details.answer ?? null,
      answerChars: details.answerChars ?? 0,
      answerTruncated: details.answerTruncated === true,
      git: settleGit,
      artifacts: settleArtifacts,
      warnings: [...(Array.isArray(details.warnings) ? details.warnings : []), ...settleWarnings],
    })
    deps.writeReceiptFile(receipt, task.recordDir ?? deps.receiptDirForTask(taskId) ?? deps.receiptDirFor(receipt))
    // Registry status mirrors the receipt: not-started is the stall path, everything else
    // settled. Registry durationMs is measured from startedAt when the task was seen
    // starting (falling back to injection time); the receipt keeps its own duration.
    const registryStartedAt = Number.isFinite(task.startedAt) ? task.startedAt : task.injectedAt
    deps.taskRegistry.updateTaskRow(taskId, {
      status: receipt.status === 'not-started' ? 'stalled' : 'settled',
      settledAt: receipt.endedAt,
      // The receipt's own status (completed/error/lost/…), kept separate from the registry
      // status so a receipt digest can name it (T-467).
      receiptStatus: receipt.status,
      durationMs: Math.max(0, receipt.endedAt - registryStartedAt),
      receiptRef: deps.config.receiptFile,
      receiptSummary: Array.from(receipt.summary ?? '').slice(0, 500).join(''),
      // T-487: the answer is served from the task API too, so "read the full reply" needs
      // no filesystem access on the dispatcher side.
      receiptAnswer: receipt.answer ?? null,
      receiptAnswerChars: receipt.answer ? receipt.answerChars : 0,
    })
    const receiptMirror = { taskId: receipt.taskId, status: receipt.status, at: receipt.endedAt, deliveredTo: null }
    deps.setLastReceipt(receiptMirror)
    deps.state.lastReceipt = receiptMirror
    deps.state.pendingTasks = deps.pendingTasks.size
    deps.fileLog(`receipt ${taskId} ${receipt.status} turn=${receipt.turn ?? '-'} duration=${receipt.durationMs}ms`)
    void deps.receiptFlow.deliverReceipt(receipt, task).catch((error) => {
      deps.fileLog(`receipt ${taskId} delivery crashed: ${error && error.message ? error.message : error}`)
    })
    if (!keepTracking) deps.updateBatchTask(taskId, receipt)
    // Cross-machine settlement hook (T-388): the hub row mirrors this receipt exactly once.
    if (typeof deps.onSettled === 'function') {
      try {
        deps.onSettled(taskId, receipt, task)
      } catch (error) {
        deps.fileLog(`settle hook failed for ${taskId}: ${error?.message ?? error}`)
      }
    }
    return receipt
  }

  function registerPendingTask(target, meta, mode = 'queue', text = '', options = {}) {
    const taskId = String(meta?.taskId ?? '').trim()
    // A namespaced cross-workspace id may carry one `<slug>/` prefix (T-301). `.`/`..`
    // segments are rejected so an id can never double as a path.
    const namespacedId = /^[A-Za-z0-9._-]{1,40}\/[A-Za-z0-9._:-]{1,80}$/
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(taskId) && !namespacedId.test(taskId)) {
      throw new Error('meta.taskId must match [A-Za-z0-9._:-]{1,80} or <slug>/<id>')
    }
    if (/(^|\/)\.\.?(\/|$)/.test(taskId)) throw new Error('meta.taskId must not contain . or .. segments')
    const requested = String(meta?.receipt ?? '')
    const batchId = meta?.batchId ? String(meta.batchId).trim() : null
    // Batch members never disturb the coordinator one by one: only the aggregate goes out.
    const receiptMode = batchId ? 'file' : ['file', 'queue', 'wake'].includes(requested) ? requested : deps.config.receiptMode
    const previous = deps.pendingTasks.get(taskId)
    if (previous) clearPending(previous)
    // If the session is mid-turn, that turn was already running before this task existed:
    // a queue delivery must wait for a strictly later turn, otherwise its turn/end would be
    // mistaken for the task finishing (the T-130 false receipt).
    const openTurn = deps.liveness.get(target.id)?.openTurn ?? null
    const injectedDuringTurn = openTurn !== null
    const taskMode = mode === 'steer' ? 'steer' : 'queue'
    // A queue prompt delivered while turn T runs becomes its own later turn, so two tasks
    // injected inside the same turn must NOT share a baseline: otherwise the first task's
    // turn/end settles the second one too (T-220: a task that never ran got "completed").
    // Each same-turn queue task therefore waits one extra turn per earlier queued task;
    // when the position is unclear this errs toward pending (a stall timer), never a fake
    // receipt.
    let baselineTurn = injectedDuringTurn ? openTurn : deps.maxTurnFor(target.id)
    let sameTurnInjected = false
    if (taskMode === 'queue' && baselineTurn !== null) {
      // Queue position, not just same-turn siblings: every unsettled queue task scheduled at
      // or after the current turn still consumes one turn before this one. Counting only the
      // same openTurn made a cross-turn backlog invisible, and an earlier turn/end then
      // settled tasks that had not run yet (T-412: T-407/T-408 completed on turn 53).
      const queuedAhead = [...deps.pendingTasks.values()].filter(
        (pending) =>
          pending.sessionId === target.id &&
          !pending.settled &&
          pending.mode === 'queue' &&
          Number.isFinite(pending.baselineTurn) &&
          pending.baselineTurn >= baselineTurn,
      ).length
      baselineTurn += queuedAhead
      sameTurnInjected =
        injectedDuringTurn &&
        [...deps.pendingTasks.values()].some(
          (pending) =>
            pending.sessionId === target.id &&
            !pending.settled &&
            pending.mode === 'queue' &&
            pending.injectedDuringTurn === true &&
            pending.injectedAtTurn === openTurn,
        )
    }
    // Receipts go back to whoever dispatched the task; receiptTo is only the fallback.
    const requester = deps.receiptFlow.resolveRequester(meta?.requester, target)
    // LCA routing (T-282): same workspace -> ws/<slug>/, cross-workspace -> local/.
    // T-mws1zens: a caller that already resolved the target's directory (createIfMissing just
    // made it) passes it as `options.targetCwd`. Without that, `sessionCwdOf()` reads the host
    // index, which does not know a session created moments ago, and the first task of a new
    // session silently landed in local/ (scopeUncertain) while the response said nothing.
    const targetCwd = options.targetCwd ?? target.cwd ?? deps.sessionCwdOf(target.id)
    const route = deps.routeForCwds(targetCwd, requester.sessionId ? deps.sessionCwdOf(requester.sessionId) : null)
    // Same-layer uniqueness (T-301): findRecord only sees this workspace + local, so a
    // duplicate id in the same file is ambiguous and silently resolves to the last row.
    // A retry/re-dispatch to the SAME target keeps working; a different target is rejected.
    const recordFile = join(route.dir, 'tasks.jsonl')
    const existingRow = deps.findTaskRowInFile(recordFile, taskId)
    if (existingRow && String(existingRow.targetSessionId ?? '') !== String(target.id ?? '')) {
      deps.fileLog(`task id collision rejected: ${taskId}`)
      throw new TaskIdCollisionError(
        `task id ${taskId} already exists in ${deps.layerLabel(route.dir)} for target ${existingRow.targetSessionId ?? '-'}; refusing to overwrite it with target ${target.id}`,
        {
          taskId,
          existingTarget: existingRow.targetSessionId ?? null,
          requestedTarget: target.id,
          layer: route.scope === 'machine' ? 'local' : `ws:${route.workspace}`,
        },
      )
    }
    // The same id in another layer is a different file (not a collision), but an upward
    // lookup can shadow it, so it must be visible.
    if (!existingRow) {
      for (const file of deps.taskRecordFiles()) {
        if (dirname(file) === route.dir) continue
        if (deps.findTaskRowInFile(file, taskId)) {
          deps.fileLog(`WARN task id ${taskId} also exists in ${deps.layerLabel(dirname(file))} (cross-layer duplicate; lookups may shadow)`)
          break
        }
      }
    }
    // Cross-workspace ids share local/tasks.jsonl between coordinators. `T4F-…` and
    // `<slug>/T-…` count as namespaced; a bare `T-…` warns, and is rejected when
    // requireNamespacedIds is on (opt-in so historical ids stay addressable).
    let idWarning = null
    if (route.scope === 'machine' && /^T-/i.test(taskId)) {
      // T-402: the example must be executable — use the real workspace slug of the target
      // session's cwd (the old hardcoded `dsh-mesh/T-123` belonged to no real workspace).
      let slug = null
      try {
        slug = deps.workspaceSlugForCwd?.(deps.sessionCwdOf?.(target.id)) ?? null
      } catch {
        slug = null
      }
      const namespaced = slug ? `${slug}/${taskId}` : `<workspace-slug>/${taskId}`
      const example = `${namespaced} (or <PREFIX>-<YYYYMMDD>-<SEQ>, e.g. DMSH-20261111-01)`
      if (deps.config.requireNamespacedIds === true) {
        deps.fileLog(`task id rejected (not namespaced): ${taskId}`)
        throw new Error(
          `cross-workspace task id ${taskId} must be namespaced: ${example}; set requireNamespacedIds:false to allow bare ids`,
        )
      }
      idWarning = `cross-workspace task ids should be namespaced: ${example}`
      deps.fileLog(`WARN cross-workspace task id ${taskId} is not namespaced`)
    }
    const task = {
      sessionId: target.id,
      requester: requester.requester,
      requesterSessionId: requester.sessionId,
      requesterInferred: requester.inferred === true,
      recordDir: route.dir,
      ...deps.scopeFields(route),
      injectedAt: Date.now(),
      baselineTurn,
      injectedDuringTurn,
      injectedAtTurn: openTurn,
      sameTurnInjected,
      mode: taskMode,
      receiptMode,
      batchId,
      // How the caller addressed this task (T-355): workspace:<slug> | session:<id> | thread:<id>.
      routedTo: meta?.routedTo ? String(meta.routedTo).slice(0, 120) : null,
      settled: false,
      stallTimer: null,
      // Digest mode (T-459): the task is announced but never injected, so only an explicit
      // mesh_complete may settle it. Observed turn/end settlement is skipped entirely.
      declaredOnly: meta?.declaredOnly === true,
      // T-416: settlement compares the branch the worker ended on and stats declared files.
      // T-mws1zens: the dispatch-resolved cwd wins, so a session created moments ago still has
      // one (the host index has not indexed it yet).
      cwd: targetCwd ?? null,
      expectBranch: meta?.expectBranch ? String(meta.expectBranch).slice(0, 200) : null,
      artifacts: Array.isArray(meta?.artifacts)
        ? meta.artifacts
            .map((path) => String(path))
            .filter((path) => path && !/^(?:[A-Za-z]:)?[\\/\\\\]/.test(path) && !path.split(/[\\\\/]+/).includes('..'))
            .slice(0, 10)
        : [],
      // Per-dispatch opt-in (T-404): render the summary in the notice too.
      noticeSummary: meta?.receiptSummary === true,
      ...(idWarning ? { idWarning } : {}),
    }
    deps.pendingTasks.set(taskId, task)
    deps.state.pendingTasks = deps.pendingTasks.size
    // A steer lands inside the turn that is already running: it belongs to that turn's
    // ownership set, so its turn/end may settle it (T-412).
    if (taskMode === 'steer' && injectedDuringTurn) {
      const ledger = deps.liveness.get(target.id)
      if (ledger && ledger.ownedTurn === openTurn && ledger.ownedTaskIds) ledger.ownedTaskIds.add(taskId)
    }
    if (batchId) deps.registerBatchTask(taskId, task, meta)
    deps.taskRegistry.recordTaskPending(taskId, target, meta, text, {
      batchId,
      thread: normalizeThread(meta?.thread),
      requester: requester.requester,
      requesterSessionId: requester.sessionId,
      deadlineMs: Number(meta?.deadlineMs) || null,
      route,
      routedTo: task.routedTo ?? null,
      // Persist the actual mode so a restart can still notify the dispatcher (T-273).
      receiptMode,
      noticeSummary: task.noticeSummary === true,
      declaredOnly: task.declaredOnly === true,
      mode: task.mode,
      cwd: task.cwd ?? null,
      expectBranch: task.expectBranch ?? null,
      artifacts: task.artifacts ?? [],
    })
    if (task.declaredOnly) {
      // No prompt was injected, so the not-started watchdog would be a false alarm. The
      // risk here is the opposite one: the digest was announced, the worker runs, and a
      // forgotten mesh_complete leaves the task pending forever with no receipt and no
      // alarm (T-mwgtchp6). Track it with the claim watchdog instead.
      task.stallTimer = null
      armClaimWatchdog()
    } else {
      const timer = armStallTimer(taskId, task)
      task.stallTimer = timer
    }
    deps.fileLog(
      `task ${taskId} pending on ${target.id} baselineTurn=${task.baselineTurn ?? 'unknown'} duringTurn=${injectedDuringTurn} mode=${task.mode} receipt=${receiptMode} requester=${task.requester ?? '-'}${batchId ? ` batch=${batchId}` : ''}`,
    )
    return taskId
  }

  function cancelPendingTask(taskId) {
    const task = deps.pendingTasks.get(taskId)
    if (!task) return
    clearPending(task)
    deps.pendingTasks.delete(taskId)
    deps.state.pendingTasks = deps.pendingTasks.size
    deps.taskRegistry.updateTaskRow(taskId, { status: 'cancelled', settledAt: Date.now() })
  }

  /** Feed the deps.liveness ledger, then settle tasks on turn/end. */
  function handleSessionEvent(session, event) {
    try {
      const sessionId = typeof session === 'string' ? session : session?.id ?? session?.sessionId
      if (!sessionId || !event || typeof event !== 'object') return
      // DSH hands over an envelope `{ type, seq, time, data }`: turn/reason/message/tool
      // fields live under `data`. Synthetic producers may still pass a flat payload, so
      // prefer the real shape and fall back to the event itself.
      const d = event.data && typeof event.data === 'object' ? event.data : event
      const type = String(event.type ?? d.type ?? '')
      const turn = Number.isFinite(Number(d.turn)) ? Number(d.turn) : null
      const ledger = deps.livenessFor(sessionId)
      const now = Date.now()
      ledger.lastEventAt = now
      switch (type) {
        case 'turn/start':
          ledger.openTurn = turn
          ledger.lastTurnStartAt = now
          ledger.openCalls.clear()
          ledger.openJobs.clear()
          ledger.openApprovals.clear()
          break
        case 'turn/end':
          ledger.openTurn = null
          ledger.lastReason = d.reason ?? null
          ledger.openCalls.clear()
          ledger.openJobs.clear()
          ledger.openApprovals.clear()
          break
        case 'tool/call':
          ledger.openCalls.set(String(d.callId ?? randomUUID()), {
            name: String(d.name ?? 'tool'),
            startedAt: now,
          })
          break
        case 'tool/result': {
          const callId = d.callId ?? d.message?.callId
          if (callId !== undefined) ledger.openCalls.delete(String(callId))
          else {
            const first = ledger.openCalls.keys().next()
            if (!first.done) ledger.openCalls.delete(first.value)
          }
          break
        }
        case 'job/registered': {
          const jobId = d.jobId ?? d.id ?? d.job?.id ?? randomUUID()
          ledger.openJobs.set(String(jobId), { startedAt: now })
          break
        }
        case 'job/settled': {
          const jobId = d.jobId ?? d.id ?? d.job?.id
          if (jobId !== undefined) ledger.openJobs.delete(String(jobId))
          break
        }
        case 'approval/asked':
          ledger.openApprovals.set(String(d.id ?? randomUUID()), {
            toolName: String(d.toolName ?? d.name ?? 'tool'),
            askedAt: now,
          })
          break
        case 'approval/decided':
          if (d.id !== undefined) ledger.openApprovals.delete(String(d.id))
          break
        case 'llm/retry':
        case 'llm/retry-started':
          ledger.lastLlmAt = now
          break
        default:
          break
      }
      if (type === 'turn/start') {
        if (turn !== null) deps.turnStartedAt.set(sessionId, Math.max(turn, deps.turnStartedAt.get(sessionId) ?? 0))
        for (const [taskId, task] of deps.pendingTasks) {
          if (task.sessionId !== sessionId || task.settled) continue
          // A digest task never gets `startedAt`, so the sighting marker is its own guard: a
          // row already seen needs no second write (one log line per announcement, not per turn).
          if (task.startedAt && !task.declaredOnly) continue
          if (task.declaredOnly && task.seenAt) continue
          // Same ownership rule as settlement: a queue task owns a strictly later turn, a
          // steer task may own the running one. A null baseline means we had no turn
          // knowledge at injection (T-253): claim only if this turn starts within the
          // configured window after injection, then record the baseline so settlement and
          // later turns behave like the normal path. Outside the window: never invent
          // progress (the task stays pending/stalled).
          const resumed = task.dormant === true
          const withinWindow =
            Number.isFinite(task.injectedAt) && now - task.injectedAt <= deps.config.startedClaimWindowMs
          // A digest task was never injected as a prompt, so there is no baseline turn to
          // own: any turn observed after the announcement is evidence the worker started
          // (T-mwgtchp6). It still never settles the task.
          const ownsTurn = task.declaredOnly
            ? turn !== null
            : resumed
              ? turn !== null &&
                (task.baselineTurn === null ||
                  (task.mode === 'steer' ? turn >= task.baselineTurn : turn > task.baselineTurn))
              : task.baselineTurn !== null
                ? turn !== null && (task.mode === 'steer' ? turn >= task.baselineTurn : turn > task.baselineTurn)
                : turn !== null && withinWindow
          if (!ownsTurn) continue
          // A digest task is ANNOUNCED, not injected: opening a turn is not "this turn is doing
          // that task", it is at most "the session saw the board". Writing `started` here claimed
          // ownership nothing granted — and worse, `claimState()` treats `startedAt` as a
          // resolution, so one glance from any turn removed the task from the only watchdog that
          // could chase it (2026-12-02: four tasks announced back-to-back into one session, all
          // four marked started in the same turn, none ever declared, no alarm for 44h).
          // Record the sighting separately and leave the row pending: settlement is still only
          // `mesh_complete`, but "seen" must never look like "handled".
          if (task.declaredOnly) {
            if (!task.seenAt) {
              task.seenAt = now
              deps.taskRegistry.updateTaskRow(taskId, { seenAt: now })
              deps.fileLog(`task ${taskId} seen turn=${turn} (digest: board read, not claimed)`)
            }
            continue
          }
          if (resumed) {
            task.dormant = false
            task.source = 'resumed'
            if (task.dormantTimer) {
              clearTimeout(task.dormantTimer)
              deps.receiptTimers.delete(task.dormantTimer)
              task.dormantTimer = null
            }
            deps.fileLog(`task ${taskId} resumed at turn=${turn} (not-started was advisory)`)
          }
          if (task.baselineTurn === null && !task.declaredOnly) {
            // A queued task owns strictly later turns; the claim turn itself is the start.
            task.baselineTurn = turn - 1
            deps.fileLog(
              `task ${taskId} claimed null baseline within ${deps.config.startedClaimWindowMs}ms: turn=${turn} baselineTurn=${task.baselineTurn} injectedAgo=${now - task.injectedAt}ms`,
            )
          }
          task.startedAt = now
          // A digest task is also `started` once the worker opens a turn for it: `startedAt`
          // alone left the status field saying `pending`, so "was this picked up at all?" could
          // only be answered by inspecting a field (L2-20261124-03). Settlement stays
          // declared-only (T-459) — the status describes reality, it grants no licence to settle.
          deps.taskRegistry.updateTaskRow(taskId, { status: 'started', startedAt: now })
          deps.fileLog(`task ${taskId} started turn=${turn} baselineTurn=${task.baselineTurn}`)
        }
        for (const task of deps.pendingTasks.values()) {
          if (task.sessionId !== sessionId || task.settled || task.declaredOnly) continue
          if (task.baselineTurn === null || (turn !== null && turn > task.baselineTurn)) clearPending(task)
        }
        if (turn !== null) {
          // Ownership set (T-412): the task ids this turn may settle. Built at start, so a task
          // injected while the turn runs (other than steer) is not covered by this turn's end.
          const owned = new Set()
          for (const [pendingId, pending] of deps.pendingTasks) {
            if (pending.sessionId !== sessionId || pending.settled) continue
            if (pending.baselineTurn === null) continue
            const ownsByOrder = pending.mode === 'steer' ? turn >= pending.baselineTurn : turn > pending.baselineTurn
            if (ownsByOrder) owned.add(pendingId)
          }
          ledger.ownedTurn = turn
          ledger.ownedTaskIds = owned
        }
        return
      }
      if (type === 'assistant/message') {
        const text = messageText(d.message)
        if (text) deps.assistantText.set(sessionId, { turn, text, at: Date.now() })
        return
      }
      if (type === 'turn/end') {
        const classified = classifyTurnEnd(d.reason)
        // A turn only settles the tasks it knew about at start (plus steer tasks inserted into
        // it). Without a recorded set (plugin restarted mid-turn) fall back to the baseline
        // rule rather than leaving work pending forever (T-412).
        const ownedIds = ledger.ownedTurn === turn ? ledger.ownedTaskIds : null
        ledger.ownedTurn = null
        ledger.ownedTaskIds = null
        for (const [taskId, task] of [...deps.pendingTasks]) {
          if (task.sessionId !== sessionId || task.settled) continue
          // Digest tasks only settle when the worker declares completion (T-459).
          if (task.declaredOnly) continue
          if (ownedIds && !ownedIds.has(taskId)) continue
          if (task.baselineTurn !== null && turn !== null) {
            // queue: the task only started in a strictly later turn; steer was inserted into
            // the running turn, so that turn's end already covers it.
            const settled = task.mode === 'steer' ? turn >= task.baselineTurn : turn > task.baselineTurn
            if (!settled) continue
          }
          settleTask(taskId, task, { turn, ...classified })
        }
      }
    } catch (error) {
      deps.fileLog(`session/event handling failed: ${error.message}`)
    }
  }

  /**
   * Park a task until a workspace lock frees up (T-418). The stall timer is cleared and no turn
   * is claimed: waiting for a lock is not progress and must never look like a stall.
   */
  function deferForLock(taskId, delivery = {}) {
    const task = deps.pendingTasks.get(taskId)
    if (!task) return false
    clearPending(task)
    task.waitingLock = { text: String(delivery.text ?? ''), mode: delivery.mode === 'steer' ? 'steer' : 'queue' }
    deps.taskRegistry.updateTaskRow(taskId, { status: 'waiting-lock' })
    deps.fileLog(`task ${taskId} waiting-lock on ${task.sessionId} workspace=${delivery.workspace ?? '-'}`)
    return true
  }

  /**
   * Deliver tasks parked by a lock. `shouldWait(task)` is asked per task; `deliver(...)` sends
   * the prompt. The queue baseline is re-anchored at delivery time so the wait consumes no turn.
   */
  async function flushWaitingTasks({ shouldWait, deliver } = {}) {
    const delivered = []
    for (const [taskId, task] of [...deps.pendingTasks]) {
      if (!task.waitingLock || task.settled) continue
      if (typeof shouldWait === 'function' && shouldWait(task)) continue
      const { text, mode } = task.waitingLock
      task.waitingLock = null
      const openTurn = deps.liveness.get(task.sessionId)?.openTurn ?? null
      task.injectedDuringTurn = openTurn !== null
      task.injectedAt = Date.now()
      const base = openTurn !== null ? openTurn : deps.maxTurnFor(task.sessionId)
      task.baselineTurn = Number.isFinite(base)
        ? base +
          [...deps.pendingTasks.values()].filter(
            (other) =>
              other !== task &&
              other.sessionId === task.sessionId &&
              !other.settled &&
              !other.waitingLock &&
              other.mode === 'queue' &&
              Number.isFinite(other.baselineTurn) &&
              other.baselineTurn >= base,
          ).length
        : null
      deps.taskRegistry.updateTaskRow(taskId, { status: 'pending' })
      try {
        await deliver(taskId, task, text, mode)
        task.stallTimer = armStallTimer(taskId, task)
        delivered.push(taskId)
        deps.fileLog(`task ${taskId} waiting-lock delivered session=${task.sessionId} baselineTurn=${task.baselineTurn ?? 'unknown'}`)
      } catch (error) {
        deps.fileLog(`task ${taskId} waiting-lock delivery failed: ${error?.message ?? error}`)
      }
    }
    return delivered
  }

  return {
    clearPending,
    settleTask,
    registerPendingTask,
    cancelPendingTask,
    handleSessionEvent,
    deferForLock,
    flushWaitingTasks,
    // Starts the digest-claim sweep; called once at boot so rows loaded from a previous
    // process are watched too (T-mwgtchp6). claimSweep is exported so the policy can be
    // exercised without waiting a real 30-minute window.
    armClaimWatchdog,
    claimSweep,
  }
}
