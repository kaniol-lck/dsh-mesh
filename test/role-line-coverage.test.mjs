/**
 * The `[角色]` line covers EVERY delivery path — pinned mechanically, not remembered.
 *
 * What this replaces: a claim ("every mesh delivery starts with `[角色]`") that was true of two
 * delivery points out of ten. A coordinator received a `[轮换提醒]` with no role line and did
 * exactly what the line exists to prevent — called `wait_agent` to wait for a receipt that can only
 * arrive in a new turn. A prose guarantee decays; a red test does not.
 *
 * Two halves:
 *
 *   1. STATIC — `promptWithResume` is the transport, `deliverText` is its only caller. Every bare
 *      call in the plugin source must be inside `deliverText` or listed below with a reason, and a
 *      whitelist entry that no longer matches a real call site fails too (a stale exemption hides
 *      the next bare call). A new delivery point therefore cannot bypass the line by being written;
 *      it has to be written *through* the door.
 *   2. LIVE — the notice paths are driven for real (dispatch, digest, rotation reminder, session
 *      creation) and the delivered prompt text is asserted to start with `[角色] `.
 *
 * The whitelist is the exhaustive escape list. If it ever needs a second entry, the reason must say
 * why the text there already carries the line.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

import {
  WAIT_AGENT_HINT,
  buildRoleLine,
  composePartsWithRoleLine,
  composeTaskText,
} from '../plugins/mesh-waker/lib/role-line.mjs'
import { buildDigestText } from '../plugins/mesh-waker/lib/task-digest.mjs'
import { buildReceiptDigestText } from '../plugins/mesh-waker/lib/receipt-digest.mjs'
import { describeRotationNotice } from '../plugins/mesh-waker/lib/rotation-watchdog.mjs'
import { createReceiptFlow } from '../plugins/mesh-waker/lib/receipt-flow.mjs'

const REPO = path.join(import.meta.dirname, '..')
const ENTRY = path.join(REPO, 'plugins', 'mesh-waker', 'index.js')
const LIB = path.join(REPO, 'plugins', 'mesh-waker', 'lib')
process.env.MESH_WAKER_LOG = path.join(os.tmpdir(), `waker-roleline-${process.pid}.log`)

/**
 * Calls to the transport that are allowed to live outside `deliverText`, each with the reason the
 * text it delivers already has (or must not get) a role line. Matched on the trimmed source line,
 * so an edit to the call invalidates the exemption instead of silently renewing it.
 */
const TRANSPORT_WHITELIST = [
  {
    call: 'await promptWithResume(task.sessionId, text, mode)',
    reason:
      'flushWaitingTasks replays the text that composeTaskText() already built when the task was parked for a workspace lock (deferForLock); sending it through deliverText() again would prepend a second role line',
  },
]

/** Doc lines mention the transport by name; only code lines are call sites. */
function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

/** The closure that owns a line: the nearest preceding two-space `function` declaration inside apply(). */
function enclosingFunction(lines, index) {
  for (let cursor = index; cursor >= 0; cursor -= 1) {
    const match = /^ {2}(?:async )?function ([A-Za-z0-9_]+)\s*\(/.exec(lines[cursor])
    if (match) return match[1]
  }
  return null
}

/** Every real transport call in a source file, with the line that owns it. */
function transportCalls(source) {
  const lines = source.split('\n')
  const calls = []
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (!line.includes('promptWithResume(')) return
    if (isCommentLine(trimmed)) return
    if (/^(?:async )?function promptWithResume\s*\(/.test(trimmed)) return
    calls.push({ line: index + 1, code: trimmed, enclosing: enclosingFunction(lines, index) })
  })
  return calls
}

// ── 1. static: one door ─────────────────────────────────────────────────────

test('static: the transport is called from deliverText and from nowhere else', () => {
  const source = fs.readFileSync(ENTRY, 'utf8')
  const calls = transportCalls(source)
  assert.ok(calls.length >= 3, `expected the two deliverText branches plus the lock replay, found ${calls.length}`)

  const offenders = []
  for (const call of calls) {
    if (call.enclosing === 'deliverText') continue
    const exempt = TRANSPORT_WHITELIST.find((entry) => entry.call === call.code)
    if (exempt) continue
    offenders.push(`index.js:${call.line} (inside ${call.enclosing ?? 'module scope'}): ${call.code}`)
  }
  assert.deepEqual(
    offenders,
    [],
    'every promptWithResume() call must be inside deliverText() or be a whitelisted replay with a reason:\n' + offenders.join('\n'),
  )

  // A stale exemption is a failure too: it would sit there looking like a reviewed exception while
  // the call it described has moved or gone.
  for (const entry of TRANSPORT_WHITELIST) {
    assert.ok(
      calls.some((call) => call.code === entry.call),
      `stale whitelist entry (no such call any more): ${entry.call}`,
    )
    assert.ok(entry.reason.trim().length > 40, `whitelist entry needs a real reason, got: ${JSON.stringify(entry.reason)}`)
  }
})

test('static: the host prompt call exists exactly once, inside the transport', () => {
  const source = fs.readFileSync(ENTRY, 'utf8')
  const callSites = source
    .split('\n')
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => !isCommentLine(line) && line.includes('ctx.sessionController.prompt('))
  assert.equal(callSites.length, 1, `a second direct host prompt would bypass the role line: ${JSON.stringify(callSites)}`)
  assert.equal(callSites[0].line, 'ctx.sessionController.prompt(', 'the transport owns the one host prompt call')
})

test('static: no lib/ module reaches for the transport at all', () => {
  const offenders = []
  for (const file of fs.readdirSync(LIB).filter((name) => name.endsWith('.mjs'))) {
    const source = fs.readFileSync(path.join(LIB, file), 'utf8')
    for (const line of source.split('\n')) {
      if (isCommentLine(line.trim())) continue
      if (line.includes('promptWithResume')) offenders.push(`${file}: ${line.trim()}`)
    }
  }
  // Subsystems receive `deliverText` as a dependency; they must not know the transport by name,
  // because a factory that can call it can also skip the line.
  assert.deepEqual(offenders, [])
})

test('static: the receipt notice is delivered through the same door', () => {
  const source = fs.readFileSync(ENTRY, 'utf8')
  const start = source.indexOf('const receiptFlow = createReceiptFlow({')
  assert.ok(start > 0, 'createReceiptFlow is still constructed in index.js')
  const end = source.indexOf('\n  })\n', start)
  const deps = source.slice(start, end)
  assert.match(deps, /^ {4}deliverText,$/m, 'the receipt flow must receive deliverText, not the raw transport')
  assert.doesNotMatch(deps, /promptWithResume/, 'and never the transport itself')

  const flowSource = fs.readFileSync(path.join(LIB, 'receipt-flow.mjs'), 'utf8')
  assert.match(flowSource, /deps\.deliverText\(targetId, text, \{ mode: turnMode \}\)/)
})

// ── 2. unit: composition keeps the line first ───────────────────────────────

test('multi-part content: the role line goes in front of the first text part, input untouched', () => {
  const parts = [
    { type: 'text', text: 'body' },
    { type: 'file', attachment: { id: 'a' } },
  ]
  const composed = composePartsWithRoleLine({ roleLine: '[角色] x', parts })
  assert.equal(composed[0].text, '[角色] x\nbody')
  assert.equal(composed.length, 2)
  assert.equal(parts[0].text, 'body', 'the caller keeps its own parts: a retry must not stack a second line')

  // A file part can never end up before the line.
  const fileFirst = composePartsWithRoleLine({ roleLine: '[角色] x', parts: [{ type: 'file', attachment: { id: 'a' } }] })
  assert.deepEqual(fileFirst[0], { type: 'text', text: '[角色] x' })

  // No role line: byte-for-byte the same array.
  const plain = [{ type: 'text', text: 'body' }]
  assert.equal(composePartsWithRoleLine({ roleLine: '', parts: plain }), plain)
})

test('every notice ends with the wait_agent hint', () => {
  const notice = describeRotationNotice({ sessionId: 's', role: 'worker:waker', logMB: 9, thresholdMB: 8 })
  assert.ok(notice.endsWith(`\n${WAIT_AGENT_HINT}`), `rotation notice tail: ${notice.slice(-80)}`)
  const digest = buildDigestText([{ taskId: 'T-1', subject: 'one' }])
  assert.ok(digest.endsWith(`\n${WAIT_AGENT_HINT}`), 'task digest must say the receipt is a new turn')
  const receiptDigest = buildReceiptDigestText([{ taskId: 'T-1', status: 'completed', requester: 'r', durationMs: 1000 }])
  assert.ok(receiptDigest.endsWith(`\n${WAIT_AGENT_HINT}`), 'receipt digest must say the same')
  assert.match(WAIT_AGENT_HINT, /不要用 wait_agent 等它/)
  assert.match(WAIT_AGENT_HINT, /只等本会话自己派生的 subagent/)
})

test('the receipt flow hands its notice to deliverText with the delivery mode', async () => {
  const seen = []
  const flow = createReceiptFlow({
    state: {},
    config: { receiptTo: '', wakeSecret: '', receiptSummaryChars: 200 },
    log: { warn() {} },
    fileLog() {},
    listLocalSessions: () => [],
    resolveLocalSession: () => ({ id: 'session-req' }),
    deliverText: async (...args) => {
      seen.push(args)
    },
    receiptDigest: { enabled: false },
    receiptBody: () => 'receipt body',
    writeReceiptFile: () => true,
    dirForRow: () => '',
    updateTaskRow() {},
    taskRows: new Map(),
    getLastReceipt: () => null,
    setLastReceipt() {},
  })
  const delivered = await flow.deliverNotice('queue', 'notice text', 'receipt T-1', 'session-req')
  assert.equal(delivered, 'session-req')
  assert.deepEqual(seen, [['session-req', 'notice text', { mode: 'queue' }]])
})

// ── 3. live: the delivered text starts with the line ────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(intervalMs)
  }
}

/** The text part of a captured prompt payload. */
function promptText(payload) {
  return (payload?.content ?? [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('')
}

/**
 * Boot the plugin over a session tree we control.
 *
 * `sessions` is `[{ id, cwd, mb }]`; `mb` writes a real (zstd header + filler) log of that size so
 * the rotation watchdog measures a file instead of a claim. `registry` is written AFTER boot
 * because convergence registers this process's own workspace and would overwrite it.
 */
async function startHarness({ sessions = [], registry = null, config = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waker-rolecov-'))
  const sessionsRoot = path.join(tmp, 'sessions')
  const tokenDir = path.join(tmp, 'state')
  const home = path.join(tmp, 'home')
  const inbox = path.join(tmp, 'inbox')
  const logFile = path.join(tmp, 'waker.log')
  for (const dir of [sessionsRoot, tokenDir, home, inbox]) fs.mkdirSync(dir, { recursive: true })

  const sessionIndex = {}
  for (const session of sessions) {
    // `cwdRelative` places a session *below* the workspace root (a `.wt/<name>` worktree), which is
    // how the derived layer is recognized; the directory is real so the realpath comparison agrees.
    const cwd = session.cwd ?? (session.cwdRelative ? path.join(inbox, ...session.cwdRelative) : inbox)
    fs.mkdirSync(cwd, { recursive: true })
    const dir = path.join(sessionsRoot, 'ws-test', session.id)
    fs.mkdirSync(dir, { recursive: true })
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    const header = zstdCompressSync(
      Buffer.from(`${JSON.stringify({ type: 'session/open', data: { cwd } })}\n`),
    )
    fs.writeFileSync(log, Buffer.concat([header, Buffer.alloc((session.mb ?? 0) * 1024 * 1024)]))
    sessionIndex[session.id] = { mtime: fs.statSync(log).mtimeMs, title: session.title ?? null, cwd }
  }
  fs.writeFileSync(path.join(tokenDir, 'sessions-index.json'), JSON.stringify(sessionIndex))
  const tokenFile = path.join(tokenDir, 'token')
  fs.writeFileSync(tokenFile, 'test-token')

  const state = { prompts: [], tools: [], created: [], turn: 0 }
  const previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MESH_WAKER_SESSIONS_ROOT: process.env.MESH_WAKER_SESSIONS_ROOT,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MESH_WAKER_SESSIONS_ROOT = sessionsRoot

  const disposers = []
  const listeners = new Map()
  const toolsService = { register: (definition) => (state.tools.push(definition), () => {}) }
  const sessionController = {
    async create(request) {
      const id = `session-created-${state.created.length + 1}-${randomUUID().slice(0, 8)}`
      // A real host materializes the session on disk; the role line needs a cwd to resolve, so the
      // fake host does the same instead of making the new session look like an unknown workspace.
      const cwd = request?.cwd ?? inbox
      const dir = path.join(sessionsRoot, 'ws-test', id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'session.v4.jsonl.zstd'),
        zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/open', data: { cwd } })}\n`)),
      )
      state.created.push({ id, request })
      return { sessionId: id }
    },
    async prompt(payload) {
      state.prompts.push(payload)
      return {}
    },
    async cancel() {},
    async rename() {},
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => (name === 'tools' ? toolsService : undefined),
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    commands: { register: () => () => {} },
    tools: toolsService,
    sessionController,
    agents: { get: () => undefined, resume: async () => {} },
    workspaceRegistry: {
      archivedSessionIds: () => new Set(),
      archiveSession: async () => {},
      resolveByPath: async () => null,
      create: async (p) => ({ id: 'ws-role', path: p }),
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
    hubUrl: `http://127.0.0.1:${await freePort()}`,
    workspacePath: inbox,
    sessionCwd: inbox,
    receiptFile: path.join(tmp, 'receipts.jsonl'),
    batchFile: path.join(tmp, 'batches.json'),
    catchUpOnStart: false,
    catchUpDelayMs: 600_000,
    historySyncIntervalMs: 3_600_000,
    registerIntervalMs: 3_600_000,
    pollIntervalMs: 3_600_000,
    pollIdleIntervalMs: 3_600_000,
    unreadWatchdogMs: 0,
    settleHookCommand: '',
    digestDelivery: 'off',
    receiptDigest: 'off',
    rotationWatchdogMs: 0,
    logFile,
    ...config,
  })

  const meshHome = path.join(home, '.dsh', 'mesh-waker')
  fs.mkdirSync(meshHome, { recursive: true })
  // The registry is a function here because it has to name THIS run's temp cwd, and it is written
  // after boot because convergence registers this process's own workspace over the file.
  const registryJson = typeof registry === 'function' ? registry({ tmp, home, inbox, sessionsRoot }) : registry
  if (registryJson) fs.writeFileSync(path.join(meshHome, 'workspaces.json'), `${JSON.stringify(registryJson, null, 2)}\n`)
  await sleep(120)

  const base = `http://127.0.0.1:${port}`
  const emit = (sessionId, type, turn = (state.turn += 1), extra = {}) => {
    for (const fn of listeners.get('session/event') ?? []) fn({ id: sessionId }, { type, turn, ...extra })
  }
  const tool = (name) => state.tools.find((entry) => entry.name === name)
  const close = () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* already closed */
      }
    }
    process.env.HOME = previousEnv.HOME
    process.env.USERPROFILE = previousEnv.USERPROFILE
    process.env.MESH_WAKER_SESSIONS_ROOT = previousEnv.MESH_WAKER_SESSIONS_ROOT
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return { base, inbox, home, state, emit, tool, close }
}

const COORD = 'session-role-coord'
const WORKER = 'session-role-worker'

/** A registry naming both sessions, so the role branch is a registry fact and not a guess. */
const registryFor = ({ inbox }) => ({
  machine: 'test-machine',
  workspaces: {
    'ws-role': { slug: 'ws-role', cwd: inbox, coordinator: COORD, workers: { waker: { sessionId: WORKER } } },
  },
})

test('live: a dispatched task starts with the role line of its receiver', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORD, title: 'coord' },
      { id: WORKER, title: 'worker' },
    ],
    registry: registryFor,
  })
  try {
    const result = await h.tool('mesh_dispatch').execute(
      { target: WORKER, text: 'body text', taskId: 'T-ROLE-1' },
      { sessionId: COORD },
    )
    assert.equal(result.ok, true)
    const text = promptText(h.state.prompts.at(-1))
    assert.match(text, /^\[角色\] workspace=ws-role role=worker\(waker\)。/, `unexpected head: ${text.slice(0, 120)}`)
    assert.match(text, /body text/)
  } finally {
    h.close()
  }
})

test('live: the digest starts with the role line and tells the reader not to wait in-turn', async () => {
  const h = await startHarness({
    sessions: [{ id: WORKER, title: 'worker' }],
    registry: registryFor,
    config: { digestDelivery: 'on', digestIdleDebounceMs: 150 },
  })
  try {
    const result = await h.tool('mesh_dispatch').execute(
      { target: WORKER, text: 'quiet body', taskId: 'T-ROLE-2' },
      { sessionId: WORKER },
    )
    assert.equal(result.ok, true)
    assert.equal(h.state.prompts.length, 0, 'digest mode injects nothing on dispatch')
    h.emit(WORKER, 'turn/start', 1)
    h.emit(WORKER, 'turn/end', 1, { reason: { kind: 'completed' } })
    const delivered = await waitFor(() => h.state.prompts.at(-1) ?? null)
    assert.ok(delivered, 'the digest must be injected after the turn ends')
    const text = promptText(delivered)
    assert.match(text, /^\[角色\] workspace=ws-role role=worker\(waker\)。/, `unexpected head: ${text.slice(0, 120)}`)
    assert.match(text, /\n\[TASK-DIGEST\] 1 条待办/, 'the digest body follows the role line unchanged')
    assert.ok(text.endsWith(WAIT_AGENT_HINT), `unexpected tail: ${text.slice(-120)}`)
  } finally {
    h.close()
  }
})

test('live: a rotation reminder reaches the coordinator with the role line first', async () => {
  const h = await startHarness({
    sessions: [
      { id: COORD, title: 'coord' },
      { id: WORKER, title: 'worker', mb: 2 },
    ],
    registry: registryFor,
    config: { rotationWatchdogMs: 250, rotationWatchdogMB: 1, rotationWatchdogCooldownMs: 86_400_000 },
  })
  try {
    const delivered = await waitFor(() =>
      h.state.prompts.find((payload) => promptText(payload).includes('[轮换提醒]')) ?? null,
    )
    assert.ok(delivered, 'the watchdog must actually deliver a reminder, not just log that it fired')
    assert.equal(delivered.sessionId, COORD, 'the reminder goes to that workspace coordinator')
    const text = promptText(delivered)
    assert.match(text, /^\[角色\] workspace=ws-role role=primary。/, `unexpected head: ${text.slice(0, 140)}`)
    assert.match(text, /\[轮换提醒\]/)
    assert.ok(text.endsWith(WAIT_AGENT_HINT), `unexpected tail: ${text.slice(-120)}`)
  } finally {
    h.close()
  }
})

test("live: a created session's first prompt carries the identity line and then the role line", async () => {
  const h = await startHarness({ sessions: [], registry: registryFor })
  try {
    // The session listing is memoized for 500ms; the new session must be visible to the identity
    // line or the assertion would be testing a cache miss instead of the delivery order.
    await sleep(600)
    const res = await fetch(`${h.base}/mesh/sessions/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'role coverage probe', workspacePath: h.inbox, prompt: '去做这件事' }),
    })
    assert.equal(res.status, 201)
    const body = await res.json()
    assert.equal(body.prompted, true)
    const text = promptText(h.state.prompts.at(-1))
    // Order is fixed: the identity line is added by the transport (the host needs the session to
    // exist first), the role line by the door — never the other way round.
    assert.match(text, /^\[身份\] sessionId=/, `unexpected head: ${text.slice(0, 140)}`)
    assert.match(text, /\n\[角色\] workspace=ws-role /, 'the role line must follow the identity line')
    assert.match(text, /去做这件事/)
  } finally {
    h.close()
  }
})

test('live: a session in a worktree under the workspace is a derived L1, not a member', async () => {
  const DERIVED = 'session-role-derived'
  const h = await startHarness({
    sessions: [
      { id: COORD, title: 'coord' },
      // The regression this pins: `.wt/<name>` is below the registered root, and used to resolve as
      // "no workspace" → `member` — which is exactly how a sibling L1 read it as an executor.
      { id: DERIVED, title: 'one-task L1', cwdRelative: ['.wt', 'derived-role'] },
    ],
    registry: registryFor,
  })
  try {
    const result = await h.tool('mesh_dispatch').execute(
      { target: DERIVED, text: 'one brief', taskId: 'T-ROLE-3' },
      { sessionId: COORD },
    )
    assert.equal(result.ok, true)
    const text = promptText(h.state.prompts.at(-1))
    assert.match(text, /^\[角色\] workspace=ws-role role=derived（专项 L1：/, `unexpected head: ${text.slice(0, 160)}`)
    assert.match(text, /交付物与回执回父会话/)
    assert.match(text, /one brief/)
  } finally {
    h.close()
  }
})

test('live: mesh_sessions reports all four layers, derived included', async () => {
  const DERIVED = 'session-role-derived'
  const PLAIN = 'session-role-plain'
  const h = await startHarness({
    sessions: [
      { id: COORD, title: 'coord' },
      { id: WORKER, title: 'worker' },
      { id: DERIVED, title: 'one-task L1', cwdRelative: ['.wt', 'derived-role'] },
      { id: PLAIN, title: 'plain' },
    ],
    registry: registryFor,
  })
  try {
    const page = await h.tool('mesh_sessions').execute({}, { sessionId: COORD })
    const roleOf = new Map(page.sessions.map((session) => [session.sessionId, session.role]))
    assert.equal(roleOf.get(COORD), 'primary')
    assert.equal(roleOf.get(WORKER), 'worker:waker')
    assert.equal(roleOf.get(DERIVED), 'derived', 'a worktree session is not a member')
    assert.equal(roleOf.get(PLAIN), 'member')
    assert.equal(page.sessions.length, 4)
    // The whole point of the column: a caller can tell the one-task L1 from an executor without
    // reading titles, which are display text.
    for (const session of page.sessions) assert.equal(typeof session.role, 'string')
  } finally {
    h.close()
  }
})
