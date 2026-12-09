/**
 * Rotation watchdog (T-mx1lsm37).
 *
 * Owner 2026-11-29: nothing permanent was watching rotation — `l2-scan` only runs when a task
 * settles, `session-rotation.mjs` cannot see the current session by default, and the soft signals
 * were WARN lines that woke nobody. So rotation happened only when the owner said so. waker is the
 * only always-on component, so the reminder belongs here.
 *
 * Both failure modes are silent, which is why this file tests them explicitly and in both
 * directions:
 *   - never firing  -> indistinguishable from "nothing is overdue", or from not being wired at all
 *   - always firing -> noise, which gets ignored and is therefore also death
 *
 * The pass is driven by the REAL timer (`rotationWatchdogMs` is configurable, so a test can use a
 * short interval). No test-only entry point, no hand-called internals: if the wiring is wrong these
 * tests fail.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CANONICAL_ROTATION_COMMAND } from '../plugins/mesh-waker/lib/rotation-watchdog.mjs'
import { WAIT_AGENT_HINT } from '../plugins/mesh-waker/lib/role-line.mjs'

const REPO = path.join(import.meta.dirname, '..')
const ENTRY = path.join(REPO, 'plugins', 'mesh-waker', 'index.js')

const COORDINATOR = 'session-rot-coordinator'
const BIG_WORKER = 'session-rot-big'
const FAT_COORD = 'session-rot-fat'
const SMALL_WORKER = 'session-rot-small'
const ARCHIVED_WORKER = 'session-rot-archived'
const UNREGISTERED = 'session-rot-unregistered'
const GHOST_COORDINATOR = 'session-rot-ghost'

const MB = 1024 * 1024

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The delivered prompt is a payload object (`{ content: [{ type: 'text', text }] }`), not the raw
 * string `describeRotationNotice` returned — so "the notice ends with X" must be asserted on the
 * text part, not on `JSON.stringify(payload)`.
 */
function noticeBody(notice) {
  return (notice?.content ?? [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('')
}

async function waitFor(predicate, { timeoutMs = 25_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(intervalMs)
  }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * Boot the plugin over a session tree we control.
 *
 * `sessions` is `[{ id, title, mb }]`; each gets a real log file of that many megabytes, because
 * the watchdog measures the file and a fake size would not exercise the measurement.
 * `reuse` boots a second time over the same directories — that is how "a restart must not reset the
 * cooldown" is proven rather than assumed.
 */
async function startHarness({
  sessions = [],
  registry = null,
  config = {},
  reuse = null,
  promptFailsFor = [],
  keepTmp = false,
} = {}) {
  const tmp = reuse?.tmp ?? fs.mkdtempSync(path.join(os.tmpdir(), 'waker-rot-'))
  const sessionsRoot = reuse?.sessionsRoot ?? path.join(tmp, 'sessions')
  const tokenDir = reuse?.tokenDir ?? path.join(tmp, 'state')
  const home = reuse?.home ?? path.join(tmp, 'home')
  const logFile = path.join(tmp, 'waker.log')
  for (const dir of [sessionsRoot, tokenDir, home]) fs.mkdirSync(dir, { recursive: true })

  for (const session of sessions) {
    const dir = path.join(sessionsRoot, 'ws-test', session.id)
    fs.mkdirSync(dir, { recursive: true })
    const logTarget = path.join(dir, 'session.v4.jsonl.zstd')
    // A real zstd header followed by filler: enough for the size measurement, and the header keeps
    // any meta reader from choking on a file that is not actually compressed.
    const header = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/open', data: { cwd: tmp } })}\n`))
    const filler = Buffer.alloc((session.mb ?? 0) * MB)
    fs.writeFileSync(logTarget, Buffer.concat([header, filler]))
  }
  const tokenFile = path.join(tokenDir, 'token')
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, 'test-token')
  // Where this process's log output starts. A reused tree already has the previous process's lines,
  // so grepping the whole file cannot tell 'fired now' from 'fired before the restart'.
  const bootLogOffset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0

  const state = { prompts: [], tools: [], created: [], renamed: [] }
  const previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MESH_WAKER_SESSIONS_ROOT: process.env.MESH_WAKER_SESSIONS_ROOT,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MESH_WAKER_SESSIONS_ROOT = sessionsRoot

  const disposers = []
  const toolsService = { register: (definition) => (state.tools.push(definition), () => {}) }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => (name === 'tools' ? toolsService : undefined),
    tools: toolsService,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on: () => () => {},
    commands: { register: () => () => {} },
    sessionController: {
      async create() {
        const id = `session-rot-auto-${state.created.length + 1}`
        state.created.push({ id })
        return { sessionId: id }
      },
      async prompt(payload) {
        if (promptFailsFor.includes(payload.sessionId)) throw new Error(`session ${payload.sessionId} refused the prompt`)
        state.prompts.push(payload)
        return {}
      },
      async cancel() {},
      async rename(payload) {
        state.renamed.push(payload)
      },
    },
    agents: { get: () => undefined, resume: async () => {} },
    workspaceRegistry: {
      archivedSessionIds: () => new Set(reuse?.archived ?? []),
      archiveSession: async () => {},
      resolveByPath: async () => null,
      create: async (p) => ({ id: 'ws-test', path: p }),
      deleteKnown: async () => false,
      sessionKnown: () => true,
    },
  }

  const port = await freePort()
  const { apply } = await import(pathToFileURL(ENTRY).href)
  await apply(ctx, {
    listenHost: '127.0.0.1',
    listenPort: port,
    tokenFile,
    // No hub: this watchdog must work without one, and a dead hub URL keeps the rest quiet.
    hubUrl: `http://127.0.0.1:${await freePort()}`,
    workspacePath: tmp,
    sessionCwd: tmp,
    receiptFile: path.join(tmp, 'receipts.jsonl'),
    batchFile: path.join(tmp, 'batches.json'),
    catchUpOnStart: false,
    catchUpDelayMs: 600000,
    historySyncIntervalMs: 3600000,
    registerIntervalMs: 3600000,
    pollIntervalMs: 3_600_000,
    pollIdleIntervalMs: 3_600_000,
    unreadWatchdogMs: 0,
    receiptMode: 'queue',
    logFile,
    ...config,
  })

  const meshHome = path.join(home, '.dsh', 'mesh-waker')
  fs.mkdirSync(meshHome, { recursive: true })
  // Takes an explicit registry: the rotation case rewrites the workspace mid-test to simulate a
  // rotation (the role now points at a different session id), and a version that ignored its
  // argument silently rewrote the original — which made that test look like a watchdog bug.
  const writeRegistry = (next = registry) => {
    if (!next) return
    fs.writeFileSync(path.join(meshHome, 'workspaces.json'), `${JSON.stringify(next, null, 2)}\n`)
  }
  // Written after boot: convergence registers this process's own workspace and would overwrite it.
  writeRegistry()

  const base = `http://127.0.0.1:${port}`
  // Only lines this pass wrote: the file accumulates across a reused tree, and a restart test that greps the whole file cannot tell the old process from the new one.
  const log = () => {
    if (!fs.existsSync(logFile)) return ''
    const all = fs.readFileSync(logFile, 'utf8')
    const boundary = bootLogOffset
    return all.slice(boundary)
  }
  const ledgerPath = path.join(tokenDir, 'rotation-watchdog.json')
  const ledger = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
      return raw.notified ?? raw
    } catch {
      return null
    }
  }
  const status = async () => (await fetch(`${base}/mesh/status`)).json()
  const close = () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* closed */
      }
    }
    process.env.HOME = previousEnv.HOME
    process.env.USERPROFILE = previousEnv.USERPROFILE
    process.env.MESH_WAKER_SESSIONS_ROOT = previousEnv.MESH_WAKER_SESSIONS_ROOT
    if (!reuse && !keepTmp) fs.rmSync(tmp, { recursive: true, force: true })
  }
  return { state, log, ledger, status, close, base, tmp, sessionsRoot, tokenDir, home, writeRegistry }
}

/** A registry naming each session in a role, so the watchdog has something to judge. */
const registryWith = (roles) => ({
  machine: 'test-machine',
  workspaces: {
    'ws-rot': {
      cwd: '/nowhere',
      coordinator: roles.coordinator,
      workers: Object.fromEntries(Object.entries(roles.workers ?? {}).map(([role, sessionId]) => [role, { sessionId }])),
      slug: 'ws-rot',
    },
  },
})

// ── 1. it fires when it should ──────────────────────────────────────────────
test('rotation: a registered worker over the threshold is reported to its coordinator', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR, title: 'mesh · 协调 2' },
      { id: BIG_WORKER, title: 'mesh · waker 2', mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    // 1MB threshold so a 2MB log is over it; short interval so the real timer runs it.
    config: { rotationWatchdogMs: 400, rotationWatchdogMB: 1, rotationWatchdogCooldownMs: 86_400_000 },
  })
  try {
    const fired = await waitFor(() => /rotation-watchdog session=\S+ size=\S+ outcome=fired/.test(h.log()))
    assert.ok(fired, `the watchdog must fire, log:\n${h.log()}`)
    // The reminder went to the COORDINATOR — one responsible party, not every session.
    const notice = await waitFor(() => h.state.prompts.find((prompt) => prompt.sessionId === COORDINATOR))
    assert.ok(notice, 'the coordinator must receive the notice')
    assert.match(notice.text ?? JSON.stringify(notice), /\[轮换提醒\]/)
    assert.match(notice.text ?? JSON.stringify(notice), /2MB|2\.\d+MB/)
    assert.equal(
      h.state.prompts.some((prompt) => prompt.sessionId === BIG_WORKER),
      false,
      'the oversized worker must not be nagged directly',
    )
    // Status exposes both the row and the up-ness of the watchdog.
    const status = await h.status()
    assert.equal(status.rotationWatchdog.enabled, true)
    assert.equal(status.rotationWatchdog.fired >= 1, true)
    assert.equal(status.rotationOverdue.some((row) => row.sessionId === BIG_WORKER), true)
    assert.equal(status.rotationOverdue[0].role, 'worker:waker')
  } finally {
    h.close()
  }
})

// ── 2. it must not fire when it should not ─────────────────────────────────
test('rotation: an unregistered session is not reported', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: UNREGISTERED, mb: 3 },
    ],
    registry: registryWith({ coordinator: COORDINATOR }),
    config: { rotationWatchdogMs: 300, rotationWatchdogMB: 1 },
  })
  try {
    const judged = await waitFor(() => /rotation-watchdog session=session-rot-coordinator/.test(h.log()))
    assert.ok(judged, 'the pass must run')
    // Give it several passes so a wrong decision would have shown up.
    await sleep(1200)
    assert.doesNotMatch(h.log(), new RegExp(`rotation-watchdog session=${UNREGISTERED}`), 'unregistered sessions are never judged')
    assert.equal(h.state.prompts.length, 0)
    assert.equal(h.log().includes('outcome=fired'), false)
  } finally {
    h.close()
  }
})

test('rotation: an archived session is not reported', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: ARCHIVED_WORKER, mb: 3 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: ARCHIVED_WORKER } }),
    config: { rotationWatchdogMs: 300, rotationWatchdogMB: 1 },
    reuse: null,
  })
  // Mark it archived through the same seam the rest of the plugin uses.
  h.state.prompts.length = 0
  h.close()

  const h2 = await startHarness({
    sessions: [{ id: COORDINATOR }, { id: ARCHIVED_WORKER, mb: 3 }],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: ARCHIVED_WORKER } }),
    config: { rotationWatchdogMs: 300, rotationWatchdogMB: 1 },
    // The archive marker comes from the workspace registry seam, which this harness reads from
    // `reuse.archived`; a second boot keeps the tree and declares it archived.
    reuse: { tmp: h.tmp, sessionsRoot: h.sessionsRoot, tokenDir: h.tokenDir, home: h.home, archived: [ARCHIVED_WORKER] },
  })
  try {
    const judged = await waitFor(() => new RegExp(`rotation-watchdog session=${ARCHIVED_WORKER} size=\\S+ outcome=archived`).test(h2.log()))
    assert.ok(judged, `an archived session must be judged archived, log:\n${h2.log()}`)
    await sleep(800)
    assert.notEqual(h2.log().includes('outcome=fired'), true, 'and must never be reported')
    assert.equal(h2.state.prompts.filter((prompt) => prompt.sessionId === COORDINATOR).length, 0)
  } finally {
    h2.close()
  }
})

test('rotation: a session below the threshold is not reported', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: SMALL_WORKER, mb: 1 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: SMALL_WORKER } }),
    // 8MB default threshold against a 1MB log.
    config: { rotationWatchdogMs: 300 },
  })
  try {
    const judged = await waitFor(() => new RegExp(`rotation-watchdog session=${SMALL_WORKER} size=\\S+ outcome=below-threshold`).test(h.log()))
    assert.ok(judged, `expected below-threshold, log:\n${h.log()}`)
    await sleep(700)
    assert.equal(h.log().includes('outcome=fired'), false)
    assert.equal(h.state.prompts.length, 0)
  } finally {
    h.close()
  }
})

test('rotation: rotationWatchdogMs 0 disables the pass entirely', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, mb: 3 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 0, rotationWatchdogMB: 1 },
  })
  try {
    await sleep(1500)
    assert.equal(h.log().includes('rotation-watchdog'), false, 'a disabled watchdog must not even log a judgment')
    assert.equal(h.state.prompts.length, 0)
    const status = await h.status()
    assert.equal(status.rotationWatchdog.enabled, false, 'and /mesh/status says so instead of implying "nothing overdue"')
    assert.deepEqual(status.rotationOverdue, [])
  } finally {
    h.close()
  }
})

// ── 3. it must not spam ───────────────────────────────────────────────────
test('rotation: three passes notify once, and a rotated session starts a new window', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1, rotationWatchdogCooldownMs: 86_400_000 },
  })
  try {
    assert.ok(await waitFor(() => /outcome=fired/.test(h.log())))
    // Many passes go by; the cooldown must absorb all of them.
    await sleep(1500)
    const notifications = h.state.prompts.filter((prompt) => prompt.sessionId === COORDINATOR)
    assert.equal(notifications.length, 1, `exactly one notification expected, got ${notifications.length}`)
    assert.match(h.log(), /outcome=cooldown/)

    // Rotation: the workspace now points at a different session id. The old cooldown must not
    // silence the new one.
    h.writeRegistry(registryWith({ coordinator: COORDINATOR, workers: { waker: FAT_COORD } }))
    const fatLog = path.join(h.sessionsRoot, 'ws-test', FAT_COORD, 'session.v4.jsonl.zstd')
    fs.mkdirSync(path.dirname(fatLog), { recursive: true })
    fs.writeFileSync(fatLog, Buffer.concat([zstdCompressSync(Buffer.from('{"type":"session/open"}\n')), Buffer.alloc(2 * MB)]))
    const second = await waitFor(() => h.state.prompts.filter((prompt) => prompt.sessionId === COORDINATOR).length >= 2)
    assert.ok(second, `the new session must get its own reminder, log:\n${h.log()}`)
    assert.match(h.log(), new RegExp(`rotation-watchdog session=${FAT_COORD} size=\\S+ outcome=fired`))
  } finally {
    h.close()
  }
})

// ── 4. the cooldown survives a restart ────────────────────────────────────
test('rotation: the cooldown is persisted, so a restart does not re-notify', async () => {
  const first = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1, rotationWatchdogCooldownMs: 86_400_000 },
    // The tree outlives this boot: it is what the restarted process will read.
    keepTmp: true,
  })
  let reuse = null
  try {
    assert.ok(await waitFor(() => /outcome=fired/.test(first.log())))
    const ledger = first.ledger()
    assert.ok(ledger?.[BIG_WORKER]?.at > 0, `the cooldown must be on disk, got ${JSON.stringify(ledger)}`)
    reuse = { tmp: first.tmp, sessionsRoot: first.sessionsRoot, tokenDir: first.tokenDir, home: first.home }
  } finally {
    first.close()
  }
  // Second boot over the same directories: a fresh process, same ledger file.
  const second = await startHarness({
    sessions: [],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1, rotationWatchdogCooldownMs: 86_400_000 },
    reuse,
  })
  try {
    const judged = await waitFor(() => new RegExp(`rotation-watchdog session=${BIG_WORKER} size=\\S+ outcome=cooldown`).test(second.log()))
    assert.ok(judged, `after a restart it must still be in cooldown, log:\n${second.log()}`)
    await sleep(700)
    assert.equal(second.log().includes('outcome=fired'), false, 'a restart must not reset the cooldown')
    assert.equal(second.state.prompts.length, 0)
  } finally {
    second.close()
    fs.rmSync(reuse.tmp, { recursive: true, force: true })
  }
})

// ── 5. an unreachable coordinator is recorded, never redirected ────────────
test('rotation: a coordinator that does not exist is logged and skipped', async () => {
  const h = await startHarness({
    sessions: [
      // The registered coordinator has no session directory on this machine.
      { id: BIG_WORKER, mb: 2 },
    ],
    registry: registryWith({ coordinator: GHOST_COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1 },
  })
  try {
    const recorded = await waitFor(() => /coordinator=\S+ is not a session on this machine/.test(h.log()))
    assert.ok(recorded, `the unreachable coordinator must be recorded, log:\n${h.log()}`)
    await sleep(600)
    // Never redirected: nothing was prompted at all, and the worker was not chosen as a fallback.
    assert.equal(h.state.prompts.length, 0, 'never deliver the reminder to somebody else')
    assert.equal(h.log().includes('outcome=fired'), false)
    // And the ledger stays empty, so a later pass can still report once the coordinator exists.
    assert.equal(h.ledger()?.[BIG_WORKER], undefined)
  } finally {
    h.close()
  }
})

// ── the notice says what it measured, and what it did not ─────────────────
test('rotation: the notice states its own evidence and its own limit', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, title: 'mesh · waker 2', mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1 },
  })
  try {
    const notice = await waitFor(() => h.state.prompts.find((prompt) => prompt.sessionId === COORDINATOR))
    assert.ok(notice)
    const text = notice.text ?? JSON.stringify(notice)
    assert.match(text, /依据=日志大小/)
    assert.match(text, /看不到 turn \/ 压缩次数/)
    // T-502: no workspace executor in this fixture, so the notice must say so rather than point at
    // a workspace-local tool — but T-mxg9ksv3: it must still name an executable entry (the one
    // installed with the skill package), because silence reads as "rotation is impossible here".
    assert.match(text, /本机未见工作区自带的轮换脚本/)
    assert.match(text, /下一步：评估安全点 → 征求 owner 批准 → 执行下面的命令/)
    assert.ok(text.includes(CANONICAL_ROTATION_COMMAND), 'the installed entry must be named')
    assert.doesNotMatch(text, /不自动轮换|仍人工执行/)
    assert.match(text, new RegExp(BIG_WORKER))
    assert.match(text, /worker:waker/)
  } finally {
    h.close()
  }
})

// ── the classifier itself, pinned directly ──────────────────────────────────
// The end-to-end cases above go through the plugin, which only ever *feeds* registered sessions
// into the classifier — so removing the classifier's own `registered` guard changed nothing and a
// reversion there went unnoticed. This block pins the pure contract, which is where the guard
// actually lives, and covers every outcome the log vocabulary promises.
test('rotation: classifyRotationCandidate names every outcome', async () => {
  const { classifyRotationCandidate } = await import('../plugins/mesh-waker/lib/rotation-watchdog.mjs')
  const base = { logBytes: 9 * 1024 * 1024, thresholdMB: 8, now: 1_000_000 }

  assert.equal(classifyRotationCandidate({ ...base, registered: false }).outcome, 'not-registered')
  assert.equal(classifyRotationCandidate({ ...base, registered: true, archived: true }).outcome, 'archived')
  assert.equal(classifyRotationCandidate({ ...base, registered: true, hasLog: false }).outcome, 'no-log')
  assert.equal(classifyRotationCandidate({ ...base, registered: true, logBytes: 1 * 1024 * 1024 }).outcome, 'below-threshold')
  assert.equal(
    classifyRotationCandidate({ ...base, registered: true, lastNotifiedAt: base.now - 1000, cooldownMs: 60_000 }).outcome,
    'cooldown',
  )
  assert.equal(classifyRotationCandidate({ ...base, registered: true }).outcome, 'fire')
  // Registration wins over size-based outcomes: a huge unregistered session is still
  // "not registered", because that says the registry does not know it, not that it is small.
  assert.equal(classifyRotationCandidate({ registered: false, logBytes: 99 * 1024 * 1024, archived: true }).outcome, 'not-registered')
  // An expired cooldown fires again.
  assert.equal(
    classifyRotationCandidate({ ...base, registered: true, lastNotifiedAt: base.now - 120_000, cooldownMs: 60_000 }).outcome,
    'fire',
  )
  // Exactly at the threshold counts as over it: a session that reached the size the operator
  // configured should be reported, not held one megabyte longer.
  assert.equal(classifyRotationCandidate({ registered: true, logBytes: 8 * 1024 * 1024, thresholdMB: 8, now: 1 }).outcome, 'fire')
  // The reported size is rounded to one decimal so the notice reads as a measurement.
  assert.equal(classifyRotationCandidate({ registered: true, logBytes: 9.34 * 1024 * 1024, thresholdMB: 8, now: 1 }).logMB, 9.3)
})

test('rotation: the cooldown ledger drops expired and no-longer-registered sessions', async () => {
  const { pruneCooldownLedger } = await import('../plugins/mesh-waker/lib/rotation-watchdog.mjs')
  const now = 1_000_000_000
  const ledger = {
    kept: { at: now - 1000 },
    expired: { at: now - 100_000 },
    rotatedAway: { at: now - 1000 },
    garbage: { at: 'nope' },
  }
  const out = pruneCooldownLedger(ledger, new Set(['kept', 'expired']), { now, cooldownMs: 50_000 })
  // Expired entries and entries for sessions that are no longer registered both go: otherwise a
  // rotation would inherit the old session's silence for a full day.
  assert.deepEqual(Object.keys(out).sort(), ['kept'])
  assert.equal(out.kept.at, now - 1000)
})

// ── the notice must not carry repo-internal paths (T-mx1mvxy6) ─────────────
// The first version ended with "精确指标跑 node .worklog/bin/session-rotation.mjs --json". That
// path does not exist (the tool lives elsewhere in the repo), so the one thing a recipient would do
// first — run the suggested command — failed with MODULE_NOT_FOUND. A non-executable "executable"
// suggestion is worse than none: it reads as "the tool is broken".
//
// The deeper fault is that waker hard-coded a path into a repo it does not own: `.worklog/` belongs
// to other roles and moves. This pins the rule at the source, so a future edit cannot quietly
// reintroduce a drifting path.
//
// T-mxg9ksv3 narrowed the rule rather than dropping it: the notice now always ends with a command,
// but the ONLY command it may invent for itself is the installed entry — the same file in every
// workspace, owned by the skill package. A workspace-local path (and any repo-relative one) is still
// forbidden; a command fed in by the caller is the caller's business and is covered elsewhere.
test('rotation: the notice names no repo-internal path or command', async () => {
  const { describeRotationNotice } = await import('../plugins/mesh-waker/lib/rotation-watchdog.mjs')
  const text = describeRotationNotice({
    title: 'mesh · waker 2',
    sessionId: 'session-x',
    role: 'worker:waker',
    logMB: 9.3,
    thresholdMB: 8,
    ageDays: 12,
  })

  // No repo-internal directory literal, in any spelling.
  assert.doesNotMatch(text, /\.worklog/i)
  assert.doesNotMatch(text, /\.worklog\//)
  // No repo-local script name either: "session-rotation" was the same coupling as naming its path
  // (that script never existed anywhere).
  assert.doesNotMatch(text, /session-rotation/i)
  // Every "node <x>" the notice contains must be the installed entry — not a workspace shell, not a
  // relative path. This is the mechanical version of "one entry, valid in every workspace".
  const commands = [...text.matchAll(/\bnode\s+(\S+)/g)].map((match) => match[1])
  assert.deepEqual(commands, ['~/.dsh/skills/worklog/scripts/rotate-session.mjs'])
  // The command is still the executable line; the notice's last line is the wait hint that follows
  // it (lib/role-line.mjs), which is why this is "the line before the last" rather than "the tail".
  assert.equal(text.includes(`\n${CANONICAL_ROTATION_COMMAND}\n`), true)
  assert.equal(text.endsWith(WAIT_AGENT_HINT), true)

  // And it still says the two things that make it trustworthy: what it measured, and that it did
  // not rotate anything.
  assert.match(text, /依据=日志大小/)
  assert.match(text, /不要假装已轮换/)
  assert.doesNotMatch(text, /不自动轮换|仍人工执行/)
})

test('rotation: the shipped module carries no .worklog path literal', async () => {
  // The acceptance criterion for T-mx1mvxy6, checked against the file itself rather than a copy of
  // its text: waker must not encode another role's directory layout.
  const source = fs.readFileSync(path.join(REPO, 'plugins', 'mesh-waker', 'lib', 'rotation-watchdog.mjs'), 'utf8')
  assert.equal(/\.worklog\//.test(source), false, 'the module must contain no .worklog/ path')
  // Comments may name the design boundary (why the precise metrics live elsewhere); what must not
  // appear is a path a reader could try to execute.
  assert.equal(/node\s+\.worklog/i.test(source), false)
})

// ── policy wording and the optional advice line (T-mx1nsuk7) ───────────────
// owner corrected the policy on 2026-11-29: execution is automatic, the session evaluates, and the
// only human step is approving. The reminder used to say "不自动轮换 / 仍人工执行", which is the
// opposite — a recipient would have kept waiting for a human to run it. A wrong instruction is
// worse than a missing one, so the old wording is asserted ABSENT, not merely replaced.
test('rotation: the notice states the current policy and never the superseded one', async () => {
  const { describeRotationNotice } = await import('../plugins/mesh-waker/lib/rotation-watchdog.mjs')
  const text = describeRotationNotice({ sessionId: 'session-x', role: 'worker:waker', logMB: 9.3, thresholdMB: 8 })

  // No workspace executor passed, so this is the conditional branch (T-502). The executable wording
  // is covered in rotation-notice-tool.test.mjs where a tool is supplied; what matters here is that
  // the branch still ends with an executable entry instead of "report that you cannot rotate".
  assert.match(text, /下一步：评估安全点 → 征求 owner 批准 → 执行下面的命令/)
  assert.match(text, /不要假装已轮换/)
  assert.equal(text.includes(`\n${CANONICAL_ROTATION_COMMAND}\n`), true)
  assert.equal(text.endsWith(WAIT_AGENT_HINT), true)
  // The superseded policy, in the phrasings the old text used.
  assert.doesNotMatch(text, /不自动轮换/)
  assert.doesNotMatch(text, /仍人工执行/)
  assert.doesNotMatch(text, /只修信号/)
  // And still no repo path (the previous task's rule), since this edit touched the same string.
  assert.doesNotMatch(text, /\.worklog/i)
})

test('rotation: the advice line falls back to the installed entry and is appended verbatim when set', async () => {
  const { describeRotationNotice } = await import('../plugins/mesh-waker/lib/rotation-watchdog.mjs')
  const base = { sessionId: 'session-x', role: 'worker:waker', logMB: 9.3, thresholdMB: 8 }

  // Default: no caller-supplied command. The notice must not point at a workspace-local shell
  // (it may not exist there), but it must not be silent either — the floor is the installed entry.
  const plain = describeRotationNotice(base)
  assert.equal(plain.includes('rotation-copilot'), false)
  assert.equal(plain.includes(`\n${CANONICAL_ROTATION_COMMAND}\n`), true, `unexpected tail: ${plain.slice(-60)}`)

  // Whitespace-only counts as empty: an accidentally blank config must not add a blank line. The
  // installed entry is the only command line, exactly once.
  const blank = describeRotationNotice({ ...base, advice: '   ' })
  assert.equal(blank, plain)
  assert.equal(describeRotationNotice({ ...base, advice: null }), plain)
  assert.equal(plain.split('\n').length, 3, 'one command line, no blank ones, and the closing hint')

  // Non-empty: appended on its own line, byte-for-byte as given (no rewriting, no prefixing), and
  // it REPLACES the fallback rather than stacking on top of it.
  const advice = 'node some/local/tool.mjs --apply   # 本机专用'
  const withAdvice = describeRotationNotice({ ...base, advice })
  assert.equal(withAdvice.includes(`\n${advice}\n`), true, 'the advice must be appended verbatim on its own line')
  assert.equal(withAdvice.split('\n').length, 3)
  assert.equal(withAdvice.endsWith(WAIT_AGENT_HINT), true, 'the hint always closes the notice')
  assert.match(withAdvice, /本机专用/)
  assert.equal(withAdvice.includes(CANONICAL_ROTATION_COMMAND), false, 'the configured command wins outright')
})

test('rotation: the configured advice reaches the delivered notice', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: {
      rotationWatchdogMs: 250,
      rotationWatchdogMB: 1,
      rotationWatchdogAdvice: 'node ./run-rotation.mjs --apply',
    },
  })
  try {
    const notice = await waitFor(() => h.state.prompts.find((prompt) => prompt.sessionId === COORDINATOR))
    assert.ok(notice, 'the reminder must be delivered')
    const text = notice.text ?? JSON.stringify(notice)
    assert.match(text, /node \.\/run-rotation\.mjs --apply/)
    assert.match(text, /不要假装已轮换/)
    assert.equal(noticeBody(notice).includes('\nnode ./run-rotation.mjs --apply\n'), true, 'the configured command sits on its own line')
    assert.equal(text.includes(CANONICAL_ROTATION_COMMAND), false, 'and it is not stacked on the fallback')
    // The command is the line to execute; the closing hint is the line after it (lib/role-line.mjs).
    assert.equal(noticeBody(notice).trim().endsWith(WAIT_AGENT_HINT), true, 'the notice closes with the wait hint')
  } finally {
    h.close()
  }
})

test('rotation: with no advice configured the delivered notice carries the installed entry', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORDINATOR },
      { id: BIG_WORKER, mb: 2 },
    ],
    registry: registryWith({ coordinator: COORDINATOR, workers: { waker: BIG_WORKER } }),
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1 },
  })
  try {
    const notice = await waitFor(() => h.state.prompts.find((prompt) => prompt.sessionId === COORDINATOR))
    assert.ok(notice)
    const text = notice.text ?? JSON.stringify(notice)
    // The default deployment supplies no command; waker must not reach for a workspace-local shell
    // (this workspace has none) — it names the installed entry, which is the same file everywhere.
    assert.equal(noticeBody(notice).trim().endsWith(CANONICAL_ROTATION_COMMAND), false, 'the closing line is the wait hint')
    assert.equal(noticeBody(notice).trim().endsWith(WAIT_AGENT_HINT), true, 'and the installed entry is the line above it')
    assert.equal(noticeBody(notice).includes(`\n${CANONICAL_ROTATION_COMMAND}\n`), true)
    assert.doesNotMatch(text, /\.worklog/i)
  } finally {
    h.close()
  }
})
