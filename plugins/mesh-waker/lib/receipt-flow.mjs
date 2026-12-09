// Receipt delivery subsystem (T-317): moved verbatim out of index.js so the flow can be
// imported without loading the plugin. Every dependency arrives through `deps`; the only
// module-level imports are the pure helpers it needs.
import { liveRequesterOf } from './coordinators.mjs'
import { buildReceipt } from './receipt.mjs'

/**
 * Receipt delivery subsystem (T-314, step 3 of the source-structure plan).
 *
 * Nothing in here may capture the apply() closure: every plugin/host dependency arrives
 * through `deps`, so the flow can be constructed and exercised without booting the plugin
 * (see the "receipt flow runs without apply()" cases). Callers inside apply() go through
 * receiptFlow.resolveRequester / deliverReceipt / deliverNotice / reconcileOrphanTasks.
 *
 * deps:
 *   state                 apply() 的状态账本（写 lastError / lastReceipt）
 *   config                normalize() 后的配置快照（receiptTo / wakeSecret / receiptSummaryChars）
 *   log                   宿主 logger（wake 缺 wakeSecret 时 warn）
 *   fileLog               写 waker 日志
 *   listLocalSessions     列举本机会话（requester 推断）
 *   resolveLocalSession   按 id / 标题解析本机会话
 *   deliverText           真正投递（queue / steer）；`[角色]` 行由它统一拼在最前面，本模块不碰
 *                         传输层——回执通知和派单一样是「给人看一段话并让它开回合」
 *   receiptBody           把回执渲染成通知文本
 *   writeReceiptFile      回执落盘
 *   dirForRow             任务行 → 分层目录
 *   updateTaskRow         任务库追加 / 更新行
 *   taskRows              任务库内存索引（重启补发扫描）
 *   getWorkspaceEntry      该 cwd 所属工作区（requester 推断 / team.json 定位）
 *   workspaceCwdOf         workspace slug → 注册表里的 cwd（team.json 回退定位）
 *   readTeamRegistry       只读读取 <cwd>/.worklog/team.json；缺失或坏损返回 null
 *   getLastReceipt        读 apply() 的 lastReceipt 镜像
 *   setLastReceipt        写回 apply() 的 lastReceipt 镜像
 */
export function createReceiptFlow(deps) {
  /**
   * Resolve a requester id once. When the dispatcher named nobody, infer the coordinator of the
   * *target's* workspace. The global receiptTo is deliberately not consulted: one waker can
   * serve several workspaces, and a receipt must never cross into another project's coordinator
   * (T-255).
   *
   * T-mwwdyc7i + owner 2026-12-05: identity comes from the workspace registry
   * (`coordinators[]` + live lease) and nothing else. The title path that used to run here was
   * a last resort that matched `mesh · 协调` in a session title — the exact shape that let a
   * long-dead session receive every unattributed receipt (WORKLOG:594). A title is display text
   * the user can rename, so when the registry has no live claim this now reports `none` (the
   * receipt stays file-only) instead of guessing a recipient from wording.
   */
  function inferRequesterFromWorkspace(target) {
    const cwd = String(target?.cwd ?? '').trim()
    if (!cwd) return { kind: 'no-cwd' }
    let sessions = []
    try {
      sessions = deps.listLocalSessions()
    } catch {
      return { kind: 'none' }
    }
    const liveById = new Map(sessions.filter((session) => !session.archived).map((session) => [session.id, session]))

    let entry = null
    try {
      entry = deps.getWorkspaceEntry?.(cwd) ?? null
    } catch (error) {
      deps.fileLog(`workspace lookup failed for ${cwd}: ${error?.message ?? error}`)
      entry = null
    }
    if (entry) {
      const live = liveRequesterOf(entry, { now: Date.now() })
      if (live.kind === 'one') {
        const session = liveById.get(live.sessionId) ?? { id: live.sessionId, cwd, title: null }
        return { kind: 'one', session, source: 'registry', why: live.why }
      }
      if (live.kind === 'ambiguous') {
        // The registry itself says "several lead here": never guess.
        return {
          kind: 'ambiguous',
          candidates: live.candidates.map((id) => liveById.get(id) ?? { id }),
          cwd,
          source: 'registry',
          why: live.why,
        }
      }
      // live.kind === 'none': no live claim. Nothing else may stand in for identity.
    }
    return { kind: 'none', cwd, source: 'registry', why: entry ? 'no live coordinator claim' : 'workspace not registered' }
  }

  // A requester id that is archived or gone must not swallow the receipt (T-MXB81Y0Q):
  // owner 2026-12-06 confirmed the only allowed fallback is the SAME MEMBER's active session
  // found in the requester's workspace `.worklog/team.json` — a provable mapping, never "whoever
  // is coordinator now". No registry / no successor means do not guess: keep the receipt on
  // disk and say so in /mesh/status.
  const SESSION_ID_SHAPE = /^session-[A-Za-z0-9-]+$/

  /** Local session rows, or null when the probe itself failed (a failed probe proves nothing). */
  function sessionRows() {
    try {
      const rows = deps.listLocalSessions()
      return Array.isArray(rows) ? rows : []
    } catch {
      return null
    }
  }

  /** Cwds whose `.worklog/team.json` may prove which session replaced the requester. */
  function teamCandidateCwds(task, requesterRow) {
    const out = []
    const push = (value) => {
      const cwd = String(value ?? '').trim()
      if (cwd && !out.includes(cwd)) out.push(cwd)
    }
    push(requesterRow?.cwd)
    push(task?.cwd)
    try {
      push(deps.workspaceCwdOf?.(task?.workspace))
    } catch {
      /* registry unavailable: the other candidates still apply */
    }
    return out
  }

  /**
   * Find the same member's active session for an archived/gone requester.
   *
   * Only `.worklog/team.json` counts (owner 2026-12-06): a member whose `sessions[]` contains
   * the requester id, with exactly one `active: true` session left. Everything else (no file,
   * requester under no member, several active sessions, the successor not being a live local
   * session) is "no successor" — the caller keeps the receipt file-only rather than guessing.
   */
  function findSuccessor(requesterId, { task, requesterRow, cwds } = {}) {
    const candidates = Array.isArray(cwds) ? cwds : teamCandidateCwds(task, requesterRow)
    if (!candidates.length) return { kind: 'none', reason: 'no workspace cwd could be located' }
    const rows = sessionRows()
    if (!rows) return { kind: 'none', reason: 'session probe failed' }
    const hits = []
    for (const candidate of candidates) {
      let root = candidate
      try {
        const entry = deps.getWorkspaceEntry?.(candidate) ?? null
        if (entry?.cwd) root = String(entry.cwd)
      } catch {
        /* registry lookup is advisory: fall back to the cwd itself */
      }
      let team = null
      try {
        team = deps.readTeamRegistry?.(root) ?? null
      } catch {
        team = null
      }
      if (!team) continue
      const members = Array.isArray(team.members) ? team.members : []
      for (const member of members) {
        const sessions = Array.isArray(member?.sessions) ? member.sessions : []
        if (!sessions.some((session) => String(session?.sessionId ?? '') === requesterId)) continue
        const active = sessions.filter(
          (session) => session?.active === true && String(session.sessionId) !== requesterId,
        )
        hits.push({ memberId: String(member?.id ?? ''), active: active.map((session) => String(session.sessionId)), root })
      }
    }
    if (!hits.length) {
      return { kind: 'none', reason: 'requester is not listed in any workspace team.json' }
    }
    const membersSeen = [...new Set(hits.map((hit) => hit.memberId))]
    if (membersSeen.length > 1) {
      return { kind: 'none', reason: `requester is listed under several members (${membersSeen.join(', ')})` }
    }
    const actives = [...new Set(hits.flatMap((hit) => hit.active))]
    if (!actives.length) {
      return { kind: 'none', reason: `member ${membersSeen[0]} has no active session` }
    }
    if (actives.length > 1) {
      return { kind: 'none', reason: `member ${membersSeen[0]} has ${actives.length} active sessions` }
    }
    const successorId = actives[0]
    const successorRow = rows.find((session) => session.id === successorId) ?? null
    if (!successorRow) {
      return { kind: 'none', reason: `successor ${successorId} is not a local session` }
    }
    if (successorRow.archived === true) {
      return { kind: 'none', reason: `successor ${successorId} is archived too` }
    }
    const hit = hits.find((entry) => entry.active.includes(successorId))
    return { kind: 'one', sessionId: successorId, memberId: membersSeen[0], root: hit?.root ?? null }
  }

  /**
   * Where should this receipt actually go?
   *
   *   requester       — named requester still exists and is not archived (status quo)
   *   successor       — requester archived/gone, team.json proves the same member's active session
   *   undeliverable   — requester archived/gone and no successor: do NOT guess, do NOT fall back
   *                    to receiptTo (owner 2026-12-06)
   *   no-requester    — nobody was named / the label is not a session id: legacy receiptTo fallback
   *   unverified      — an id was named but the probe failed or cannot locate its workspace; keep
   *                    the old delivery attempt so a transient probe failure never drops a receipt
   */
  function resolveDeliveryTarget(task) {
    const explicit = String(task?.requesterSessionId ?? '').trim()
    const label = String(task?.requester ?? '').trim()
    const requesterId = explicit || (SESSION_ID_SHAPE.test(label) ? label : '')
    if (!requesterId) return { kind: 'no-requester', sessionId: null }
    const rows = sessionRows()
    if (!rows) return { kind: 'unverified', sessionId: requesterId, requesterId, reason: 'session probe failed' }
    const requesterRow = rows.find((session) => session.id === requesterId) ?? null
    const cwds = teamCandidateCwds(task, requesterRow)
    if (requesterRow && requesterRow.archived !== true) {
      return { kind: 'requester', sessionId: requesterId }
    }
    const successor = findSuccessor(requesterId, { task, requesterRow, cwds })
    if (successor.kind === 'one') {
      return {
        kind: 'successor',
        sessionId: successor.sessionId,
        requesterId,
        memberId: successor.memberId,
        requesterState: requesterRow ? 'archived' : 'missing',
      }
    }
    const requesterState = requesterRow ? 'archived' : 'missing'
    if (!requesterRow && !cwds.length) {
      // The id is not on this machine AND no workspace cwd is known, so not even the requester's
      // `team.json` can be read. Treating that as "gone, nobody will ever hear this" would turn
      // an incomplete picture into a verdict, so keep the legacy attempt: a failed prompt sets
      // lastError, which is still loud, and a transient index gap does not drop the receipt.
      return { kind: 'unverified', sessionId: requesterId, requesterId, reason: successor.reason }
    }
    return { kind: 'undeliverable', sessionId: null, requesterId, requesterState, reason: successor.reason }
  }

  /**
   * Read-only view of the routing decision, used by `mesh_dispatch` to tell the caller up front
   * whether anyone will be notified. Never logs: dispatch calls this for every task.
   *
   * Returns { kind: 'requester'|'successor'|'none'|'fallback'|'unverified', ... }. `fallback`
   * means the legacy receiptTo path (nobody was named); it may or may not notify.
   */
  function describeDelivery(task) {
    const target = resolveDeliveryTarget(task)
    if (target.kind === 'undeliverable') {
      return {
        kind: 'none',
        requesterId: target.requesterId,
        reason: `requester ${target.requesterId} is ${target.requesterState}${target.reason ? ` (${target.reason})` : ''}`,
      }
    }
    if (target.kind === 'successor') {
      return { kind: 'successor', sessionId: target.sessionId, memberId: target.memberId, requesterId: target.requesterId }
    }
    if (target.kind === 'no-requester') return { kind: 'fallback' }
    if (target.kind === 'unverified') return { kind: 'unverified', sessionId: target.sessionId, requesterId: target.requesterId, reason: target.reason }
    return { kind: 'requester', sessionId: target.sessionId }
  }

  function resolveRequester(raw, target = null) {
    const requester = String(raw ?? '').trim()
    if (!requester) {
      const inferred = inferRequesterFromWorkspace(target)
      if (inferred.kind === 'one') {
        deps.fileLog(
          `requester inferred from workspace: ${inferred.session.title ?? '(no title)'} (${inferred.session.id}) source=registry why=${inferred.why}`,
        )
        // The label is the session id: it is the stable handle, and a title is only ever
        // looked up for display (and may legitimately be absent).
        return { requester: inferred.session.id, sessionId: inferred.session.id, inferred: true }
      }
      if (inferred.kind === 'ambiguous') {
        deps.fileLog(
          `requester inference ambiguous (source=${inferred.source}${inferred.why ? ` why=${inferred.why}` : ''}): ${inferred.candidates.length} candidates share cwd ${inferred.cwd}; receipt stays file-only`,
        )
      }
      return { requester: null, sessionId: null, inferred: false }
    }
    try {
      const target = deps.resolveLocalSession({ session: requester })
      // T-MXB81Y0Q: record the id that actually dispatched (the archived one), but say out loud
      // that the receipt will be rerouted at delivery. Resolving the successor here would lose
      // the dispatcher's identity from the row and route the ledger by the wrong cwd.
      if (target.archived === true) {
        const successor = findSuccessor(target.id, { requesterRow: target })
        deps.fileLog(
          successor.kind === 'one'
            ? `requester ${target.id} is archived; delivery will reroute its receipt to successor ${successor.sessionId} (member ${successor.memberId})`
            : `requester ${target.id} is archived and no successor was found (${successor.reason}); the receipt will stay file-only`,
        )
      }
      return { requester, sessionId: target.id, inferred: false }
    } catch (error) {
      deps.state.lastError = `requester not resolved (${requester}): ${error.message}; falling back to receiptTo`
      deps.fileLog(`requester ${requester} not resolved (${error.message}); receipts fall back to receiptTo`)
      return { requester, sessionId: null, inferred: false }
    }
  }

  /**
   * Deliver one notice (receipt or batch text). `targetSessionId` wins when given (the
   * dispatcher's own session); otherwise fall back to the configured receiptTo; file mode
   * never injects. Returns the session id that actually received it, or null.
   */
  async function deliverNotice(mode, text, label, targetSessionId) {
    if (mode === 'file') return null
    let targetId = targetSessionId ? String(targetSessionId) : ''
    if (!targetId) {
      if (!deps.config.receiptTo) {
        deps.state.lastError = 'no requester and receiptTo is empty; notice written to file only'
        deps.fileLog(`${label} delivery skipped: no requester, receiptTo is empty`)
        return null
      }
      try {
        targetId = deps.resolveLocalSession({ session: deps.config.receiptTo }).id
      } catch (error) {
        deps.state.lastError = `receiptTo not resolved: ${error.message}`
        deps.fileLog(`${label} delivery skipped: ${error.message}`)
        return null
      }
    }
    let turnMode = 'queue'
    if (mode === 'wake') {
      if (deps.config.wakeSecret) turnMode = 'steer'
      else deps.log.warn('[mesh-waker] wake delivery needs wakeSecret; delivering as queue')
    }
    try {
      await deps.deliverText(targetId, text, { mode: turnMode })
      deps.fileLog(`${label} delivered to ${targetId} (${mode}, mode=${turnMode})`)
      return targetId
    } catch (error) {
      deps.state.lastError = `${label} delivery failed: ${error.message}`
      deps.fileLog(`${label} delivery failed: ${error.message}`)
      return null
    }
  }

  async function deliverReceipt(receipt, task) {
    const hasRequester = Boolean(task?.requesterSessionId || task?.requester)
    if (receipt.receiptMode === 'file') {
      // File mode never injects, but it must never be silent either (T-255: a 16.8s turn
      // ended in error and nobody was told because this branch returned without a log line).
      const requesterLabel = hasRequester ? (task?.requesterInferred ? '有 (inferred)' : '有') : '无'
      deps.fileLog(
        `receipt ${receipt.taskId} ${receipt.status} → file only (requester=${requesterLabel}, receiptTo=${deps.config.receiptTo ? '有' : '无'})`,
      )
      if (!hasRequester && !deps.config.receiptTo) {
        deps.fileLog(`WARN receipt ${receipt.taskId} has no delivery target; nobody was notified`)
        deps.state.lastError = `receipt ${receipt.taskId} has no delivery target; nobody was notified`
      }
      return
    }
    // T-MXB81Y0Q: the requester may have rotated away between dispatch and settlement. Decide
    // the real recipient NOW (same-member successor, or nobody), never "some other session".
    const delivery = resolveDeliveryTarget(task)
    if (delivery.kind === 'undeliverable') {
      const message =
        `receipt ${receipt.taskId} not delivered: requester ${delivery.requesterId} is ` +
        `${delivery.requesterState}${delivery.reason ? ` (${delivery.reason})` : ''}; no successor was found, ` +
        'so the receipt is file-only and nobody was notified'
      deps.state.lastError = message
      deps.fileLog(`WARN ${message}`)
      return
    }
    let targetSessionId = task?.requesterSessionId ? String(task.requesterSessionId) : ''
    if (delivery.kind === 'successor') {
      targetSessionId = String(delivery.sessionId)
      deps.fileLog(
        `receipt rerouted task=${receipt.taskId} requester=${delivery.requesterId} → successor=${delivery.sessionId} member=${delivery.memberId} (requester ${delivery.requesterState})`,
      )
    } else if (delivery.kind === 'requester') {
      targetSessionId = String(delivery.sessionId)
    }
    const digestTarget = targetSessionId
    // T-467: queue-mode receipts are merged into one notice when receiptDigest is on. file and
    // wake keep their existing semantics (wake still steers immediately).
    if (deps.receiptDigest?.enabled && receipt.receiptMode === 'queue' && digestTarget) {
      try {
        deps.receiptDigest.enqueue(receipt, task, digestTarget)
        deps.fileLog(`receipt ${receipt.taskId} ${receipt.status} → receipt-digest queued for ${digestTarget}`)
        return
      } catch (error) {
        deps.fileLog(`receipt-digest enqueue failed for ${receipt.taskId}: ${error.message}; delivering normally`)
      }
    }
    const deliveredTo = await deliverNotice(receipt.receiptMode, deps.receiptBody(receipt), `receipt ${receipt.taskId}`, digestTarget)
    const current = deps.getLastReceipt()
    if (deliveredTo && current && current.taskId === receipt.taskId) {
      current.deliveredTo = deliveredTo
      if (delivery.kind === 'successor') current.reroutedFrom = delivery.requesterId
      deps.setLastReceipt(current)
      deps.state.lastReceipt = current
    }
  }

  /**
   * A host restart clears pendingTasks but leaves pending/started rows in tasks.jsonl.
   *
   * The old rule said: this process never registered those rows, so they can never settle, so
   * mark them lost and tell the dispatcher. The first half is about MEMORY. The second half
   * assumed something memory cannot prove: that the TASK is dead. A DSH session is persisted —
   * after a restart it is still there and can still finish the work. T-MWXHO5U1 was marked lost
   * at 12:30:02 while its session was still active at 12:35:39, and the receipt told the
   * dispatcher "session restarted before this task finished; resend if still needed" — a false
   * statement that costs a real resend.
   *
   * What the host can actually answer AT BOOT is weaker than it looks (measured, not assumed):
   * a persisted session reports `live: false`, `turnOpen: false`, `lastActivityAt: null` until
   * it is resumed and emits its first event. So a boot-time liveness check alone would still
   * have declared T-MWXHO5U1 dead. Hence two phases:
   *
   *   boot    — decide only what the evidence supports:
   *               session missing or archived              -> lost
   *               session live / has an open turn          -> defer
   *               lastActivityAt after this boot           -> defer
   *               lastActivityAt after the row was created -> defer
   *               otherwise                                -> HOLD (defer), not lost
   *             A held row gets `deferredAt`/`deferredReason` and NO receipt. We do not have
   *             enough evidence to declare it dead, so we do not.
   *   recheck — after `restartGraceMs`, revisit the held rows:
   *               session still shows no life                -> lost (now it is evidence-based)
   *               session live / turnOpen / activity arrived -> stays pending, deferredAt cleared
   *
   * A probe failure skips the whole round with a WARN: guessing "dead" from a failed probe is the
   * same mistake in another dress.
   */
  function probeSessions() {
    try {
      const sessions = deps.listLocalSessions()
      if (!Array.isArray(sessions)) throw new Error('session probe did not return an array')
      return { ok: true, byId: new Map(sessions.map((session) => [session.id, session])) }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /**
   * True when the session shows a sign of life that a restart could NOT fake.
   *
   * `lastActivityAt > processStartedAt` is the only time-based test that qualifies: it says the
   * session did something AFTER this process came up. An earlier rule also accepted
   * `lastActivityAt > row.createdAt`, which is nearly always true and — crucially — describes
   * something that happened BEFORE the restart, so it is exactly the kind of evidence a restart
   * cannot distinguish from a dead task. It made every row look alive forever and turned the
   * recheck path into dead code (T-mwxmcynk).
   */
  function sessionLooksAlive(session, processStartedAt) {
    if (!session || session.archived === true) return false
    if (session.live === true) return true
    if (session.turnOpen === true) return true
    const lastActivityAt = Number(session.lastActivityAt) || 0
    return lastActivityAt > processStartedAt
  }

  /** boot phase: 'lost' | 'defer' | 'hold' */
  function bootVerdict(session, processStartedAt) {
    if (!session) return 'lost' // gone: the row really is orphaned
    if (session.archived === true) return 'lost'
    if (sessionLooksAlive(session, processStartedAt)) return 'defer'
    // The session exists but is quiet. At boot that is indistinguishable from "has not been
    // resumed yet", so hold it instead of inventing a verdict.
    return 'hold'
  }

  /** recheck phase: 'lost' | 'alive' */
  function recheckVerdict(session, processStartedAt) {
    if (sessionLooksAlive(session, processStartedAt)) return 'alive'
    return 'lost'
  }

  async function markRowLost(row, session) {
    const settledAt = Date.now()
    const summary = 'session restarted before this task finished; resend if still needed'
    deps.updateTaskRow(row.taskId, {
      // death-allowed: writer, not judge — callers pass the session they just probed
      status: 'lost',
      settledAt,
      reasonKind: 'lost',
      reasonDetail: 'host restart',
      receiptSummary: summary,
    })
    let requester = row.requester ?? null
    let requesterSessionId = null
    let inferred = false
    if (row.requester) {
      const resolved = resolveRequester(row.requester, null)
      requesterSessionId = resolved.sessionId
    } else {
      const target = session ?? { id: row.targetSessionId, cwd: null }
      const resolved = resolveRequester(null, target)
      requester = resolved.requester
      requesterSessionId = resolved.sessionId
      inferred = resolved.inferred === true
    }
    const receipt = buildReceipt({
      taskId: row.taskId,
      sessionId: row.targetSessionId ?? null,
      status: 'lost',
      reasonKind: 'lost',
      reasonDetail: 'host restart',
      injectedAt: row.createdAt ?? null,
      endedAt: settledAt,
      summary,
      // Rows written before 0.7.30 have no receiptMode. A named requester asked to be told,
      // so default those to queue; without a requester a file-only notice has no value (T-273).
      // T-483: rows that already had a receipt-digest target keep it — the migration
      // exists so their dispatchers eventually hear the outcome. Bare file rows stay
      // file-only unless a requester asked for more.
      receiptMode: row.receiptDigestSessionId
        ? 'queue'
        : ['file', 'queue', 'wake'].includes(row.receiptMode)
          ? row.receiptMode
          : requester ? 'queue' : 'file',
      summaryChars: deps.config.receiptSummaryChars,
    })
    deps.writeReceiptFile(receipt, deps.dirForRow(row))
    deps.fileLog(`task ${row.taskId} marked lost after restart (requester=${requester ? '有' : '无'})`)
    await deliverReceipt(receipt, {
      requester,
      requesterSessionId,
      requesterInferred: inferred,
      // T-MXB81Y0Q: the requester may be archived by now; the row's workspace is the fallback
      // location for its `.worklog/team.json`.
      cwd: row.cwd ?? null,
      workspace: row.workspace ?? null,
    })
  }

  /**
   * Boot phase of restart reconciliation. Never marks a row lost on "this process has no memory
   * of it" alone — that was the T-MWXHO5U1 defect.
   */
  async function reconcileOrphanTasks() {
    const probe = probeSessions()
    if (!probe.ok) {
      deps.fileLog(
        `WARN restart reconciliation skipped: session probe failed (${probe.error?.message ?? probe.error}); no row is marked lost without evidence`,
      )
      return { skipped: true, reason: 'probe-failed', deferred: 0, held: 0, lost: 0 }
    }
    const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)

    const orphans = [...deps.taskRows.values()].filter(
      (row) => (row.status === 'pending' || row.status === 'started') && (row.settledAt === null || row.settledAt === undefined),
    )
    if (orphans.length === 0) return { skipped: false, deferred: 0, held: 0, lost: 0 }
    deps.fileLog(`restart reconciliation: ${orphans.length} orphan task(s) from the previous process`)

    let deferred = 0
    let held = 0
    let lost = 0
    for (const row of orphans) {
      const session = probe.byId.get(row.targetSessionId) ?? null
      const verdict = bootVerdict(session, processStartedAt)
      if (verdict !== 'lost') {
        // Keep `startedAt`/`ackedAt`: they are the evidence that the work was claimed, and
        // claimState() treats them as CLAIM_OK, so the claim sweep will not re-stall it.
        deps.updateTaskRow(row.taskId, {
          status: 'pending',
          deferredAt: Date.now(),
          deferredReason: verdict === 'defer' ? 'session-alive-after-restart' : 'awaiting-restart-grace',
        })
        deps.fileLog(
          verdict === 'defer'
            ? `restart reconciliation: deferred ${row.taskId} (session still live) session=${row.targetSessionId} live=${session?.live === true} turnOpen=${session?.turnOpen === true} lastActivityAt=${session?.lastActivityAt ?? '-'}`
            : `restart reconciliation: held ${row.taskId} (no sign of life yet; rechecked in ${deps.config.restartGraceMs}ms) session=${row.targetSessionId}`,
        )
        if (verdict === 'defer') deferred += 1
        else held += 1
        continue
      }
      lost += 1
      await markRowLost(row, session)
    }
    return { skipped: false, deferred, held, lost }
  }

  /**
   * Recheck phase, after `restartGraceMs`.
   *
   * Two jobs, both of which need evidence that does not exist at boot:
   *
   *  a. Judge the rows held at boot. By now "the session never came back" IS evidence rather
   *     than the absence of it, so silence becomes a real `lost`.
   *  b. Undo historical false `lost` rows (T-MWXHO5U1's 5 predecessors). This also has to run
   *     here and not at boot: `lastActivityAt` comes from the in-memory event ledger, which is
   *     empty immediately after a restart. Waiting for the grace window is what makes the
   *     comparison `lastActivityAt > settledAt` meaningful.
   */
  /**
   * Recheck phase, after `restartGraceMs`.
   *
   * Three jobs, all of which need evidence that does not exist at boot:
   *
   * 1) Judge the rows held at boot (`awaiting-restart-grace`). By now "the session never came
   *    back" IS evidence rather than the absence of it, so silence becomes a real `lost`.
   * 2) Re-judge the rows DEFERRED at boot (`session-alive-after-restart`). Without this they
   *    would be written once and never looked at again — the same "quiet row leaks forever"
   *    shape this whole task is about, just with a different first verdict (T-mwxmcynk).
   * 3) Undo historical false `lost` rows (T-MWXHO5U1's 5 predecessors). This also has to run
   *    here and not at boot: `lastActivityAt` comes from the in-memory event ledger, which is
   *    empty immediately after a restart. Waiting for the grace window is what makes the
   *    comparison `lastActivityAt > settledAt` meaningful.
   */
  async function recheckDeferredTasks() {
    const probe = probeSessions()
    if (!probe.ok) {
      deps.fileLog(
        `WARN restart recheck skipped: session probe failed (${probe.error?.message ?? probe.error}); rows stay deferred`,
      )
      return { checked: 0, lost: 0, alive: 0, resurrected: 0, skipped: true }
    }
    const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)
    const resurrected = resurrectFalseLost(probe.byId)

    // Both restart verdicts, because both are "we have not decided yet" markers.
    const pendingVerdicts = [...deps.taskRows.values()].filter(
      (row) =>
        row.status === 'pending' &&
        (row.deferredReason === 'awaiting-restart-grace' || row.deferredReason === 'session-alive-after-restart'),
    )
    if (pendingVerdicts.length === 0) return { checked: 0, lost: 0, alive: 0, resurrected, skipped: false }

    let lost = 0
    let alive = 0
    for (const row of pendingVerdicts) {
      const session = probe.byId.get(row.targetSessionId) ?? null
      if (recheckVerdict(session, processStartedAt) === 'alive') {
        deps.updateTaskRow(row.taskId, { deferredAt: null, deferredReason: null })
        deps.fileLog(`restart reconciliation: ${row.taskId} is alive after the grace window; staying pending`)
        alive += 1
        continue
      }
      lost += 1
      deps.fileLog(
        `restart reconciliation: grace expired for ${row.taskId}, no sign of life from ${row.targetSessionId}; marking lost`,
      )
      await markRowLost(row, session)
    }
    return { checked: pendingVerdicts.length, lost, alive, resurrected, skipped: false }
  }

  /**
   * Undo historical false `lost` rows, with evidence only (T-mwxjfvwn).
   *
   * A row marked lost by a previous boot is provably mis-judged when its session was STILL
   * ACTIVE AFTER the verdict: `lastActivityAt > settledAt` (settledAt is the moment it was
   * declared dead). That is the hard condition — a row whose session has been silent since the
   * verdict is not resurrected, because nothing distinguishes it from a genuinely dead task.
   *
   * Rows that a worker later declared (`mesh_complete`) are no longer `lost`, so "no declared
   * receipt" is implied by the status. Only `reasonDetail === 'host restart'` rows qualify:
   * `lost` written for any other reason (a real not-started settlement, a hub-side loss) is a
   * different claim and is left alone.
   */
  function resurrectFalseLost(byId) {
    let count = 0
    for (const row of deps.taskRows.values()) {
      if (row.status !== 'lost') continue
      if (row.reasonDetail !== 'host restart') continue
      const lostAt = Number(row.settledAt) || 0
      if (!lostAt) continue
      const session = byId.get(row.targetSessionId) ?? null
      if (!session || session.archived === true || session.live !== true) continue
      const lastActivityAt = Number(session.lastActivityAt) || 0
      // The evidence: the session moved AFTER we declared it dead.
      if (!(lastActivityAt > lostAt)) continue
      deps.updateTaskRow(row.taskId, {
        status: 'pending',
        settledAt: null,
        resurrectedAt: Date.now(),
        resurrectedReason: 'session-active-after-lost',
      })
      deps.fileLog(
        `restart reconciliation: resurrected ${row.taskId} (session active ${lastActivityAt - lostAt}ms after it was marked lost) session=${row.targetSessionId} lostAt=${lostAt} lastActivityAt=${lastActivityAt}`,
      )
      count += 1
    }
    return count
  }

  /**
   * Public, cheap answer to "is this session plausibly still working?" — used by the batch
   * restore path, which used to settle every open batch task as `lost` the moment the plugin
   * restarted (T-mwxjfvwn; the gate caught it as a second instance of the same defect).
   */
  function sessionAlive(sessionId) {
    const probe = probeSessions()
    if (!probe.ok) return { known: false, alive: false, reason: 'probe-failed' }
    const session = probe.byId.get(sessionId) ?? null
    if (!session) return { known: true, alive: false, reason: 'missing' }
    if (session.archived === true) return { known: true, alive: false, reason: 'archived' }
    if (session.live === true || session.turnOpen === true) {
      return { known: true, alive: true, reason: session.live === true ? 'live' : 'turn-open' }
    }
    return { known: true, alive: false, reason: 'quiet' }
  }

  return {
    inferRequesterFromWorkspace,
    resolveRequester,
    resolveDeliveryTarget,
    describeDelivery,
    findSuccessor,
    deliverNotice,
    deliverReceipt,
    reconcileOrphanTasks,
    recheckDeferredTasks,
    sessionAlive,
  }
}
