/**
 * T-MXB81Y0Q — receipt delivery must not vanish when the requester rotated away.
 *
 * The incident (NAS `dsh` waker, xiajiang): a task was dispatched, then its requester session was
 * archived 20 seconds later, so the receipt had nowhere to go and the dispatcher never heard the
 * outcome. Owner 2026-12-06 confirmed the only allowed fallback:
 *
 *   1. requester still there            → deliver to it (unchanged);
 *   2. requester archived/gone          → its workspace `.worklog/team.json` names the SAME
 *                                          member's active successor → deliver there;
 *   3. no team.json / no successor      → do not guess: receipt stays file-only, `/mesh/status`
 *                                          says why, and `mesh_dispatch` says it up front;
 *   4. never route to "whoever is coordinator now" — the routing seat is not receipt ownership.
 *
 * These cases drive the real plugin (no stubs) through the same harness shape as
 * `receipt-default.test.mjs`: a temp HOME, a fake session tree and the tool/HTTP entry points.
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const REPO = path.join(import.meta.dirname, '..')
const ENTRY = path.join(REPO, 'plugins', 'mesh-waker', 'index.js')
process.env.MESH_WAKER_LOG = path.join(os.tmpdir(), `waker-receipt-reroute-${process.pid}.log`)

const REQ = 'session-rr-req'
const WORKER = 'session-rr-worker'
const SUCC = 'session-rr-succ'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, timeoutMs = 8000, stepMs = 50) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return false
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

/** Boot the plugin with three sessions in one workspace, plus a mutable archive set. */
async function startHarness({ withTeam = false, teamMembers = null, archiveBefore = [] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waker-receipt-reroute-'))
  const inbox = path.join(tmp, 'inbox')
  const project = path.join(tmp, 'project')
  const sessionsRoot = path.join(tmp, 'sessions')
  const tokenDir = path.join(tmp, 'state')
  const home = path.join(tmp, 'home')
  const receiptFile = path.join(tmp, 'receipts.jsonl')
  const logFile = path.join(tmp, 'waker.log')
  for (const dir of [inbox, project, sessionsRoot, tokenDir, home]) fs.mkdirSync(dir, { recursive: true })

  const index = {}
  for (const seed of [
    { id: REQ, title: 'rr requester' },
    { id: WORKER, title: 'rr worker' },
    { id: SUCC, title: 'rr successor' },
  ]) {
    const dir = path.join(sessionsRoot, 'ws-test', seed.id)
    fs.mkdirSync(dir, { recursive: true })
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(log, zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/open', data: { cwd: project } })}\n`)))
    index[seed.id] = { mtime: fs.statSync(log).mtimeMs, title: seed.title, cwd: project }
  }
  fs.writeFileSync(path.join(tokenDir, 'sessions-index.json'), JSON.stringify(index))
  const tokenFile = path.join(tokenDir, 'token')
  fs.writeFileSync(tokenFile, 'test-token')

  const archived = new Set(archiveBefore)
  if (withTeam) {
    const team = {
      schema: 1,
      updatedAt: '2026-12-06',
      members: teamMembers ?? [
        {
          id: 'l1',
          sessions: [
            { sessionId: REQ, title: 'rr requester', active: false, until: '2026-12-06' },
            { sessionId: SUCC, title: 'rr successor', active: true, since: '2026-12-06' },
          ],
        },
      ],
    }
    fs.mkdirSync(path.join(project, '.worklog'), { recursive: true })
    fs.writeFileSync(path.join(project, '.worklog', 'team.json'), `${JSON.stringify(team, null, 2)}\n`)
  }

  const state = { prompts: [] }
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
  state.tools = []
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
    sessionController: {
      async create() {
        throw new Error('not used here')
      },
      async prompt(payload) {
        state.prompts.push(payload)
        return {}
      },
      async cancel() {},
      async rename() {},
    },
    agents: { get: () => undefined, resume: async () => {} },
    workspaceRegistry: {
      archivedSessionIds: () => new Set(archived),
      async archiveSession() {},
      async resolveByPath() {
        return null
      },
      async create(workspacePath) {
        return { id: 'ws-test', path: workspacePath }
      },
      async deleteKnown() {
        return false
      },
      sessionKnown() {
        return true
      },
    },
  }
  const port = await freePort()
  const { apply } = await import(pathToFileURL(ENTRY).href)
  await apply(ctx, {
    listenHost: '127.0.0.1',
    listenPort: port,
    tokenFile,
    workspacePath: inbox,
    sessionCwd: inbox,
    receiptFile,
    batchFile: path.join(tmp, 'batches.json'),
    catchUpOnStart: false,
    catchUpDelayMs: 600000,
    historySyncIntervalMs: 3600000,
    registerIntervalMs: 3600000,
    settleHookCommand: '',
    digestDelivery: 'off',
    receiptDigest: 'off',
    receiptMode: 'queue',
    digestIdleDebounceMs: 500,
    logFile,
  })
  const base = `http://127.0.0.1:${port}`
  const emit = (sessionId, type, turn, extra = {}) => {
    for (const fn of listeners.get('session/event') ?? []) fn({ id: sessionId }, { type, turn, ...extra })
  }
  const tool = (name) => state.tools.find((entry) => entry.name === name)
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
  const receiptRows = () =>
    fs.existsSync(receiptFile)
      ? fs.readFileSync(receiptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : []
  const request = async (route) => {
    const res = await fetch(`${base}${route}`)
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: res.status, json, text }
  }
  const settle = (sessionId, turn = 1) => {
    emit(sessionId, 'turn/start', turn)
    emit(sessionId, 'turn/end', turn, { reason: { kind: 'completed' } })
  }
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
  await sleep(120)
  return { state, tool, log, receiptRows, request, settle, emit, close, archive: (id) => archived.add(id) }
}

// ── A. a title is not an address: fail at dispatch, not after the work ran ────
test('receipt reroute: a title as requester is rejected at dispatch with an executable hint', async () => {
  const h = await startHarness()
  try {
    const tool = h.tool('mesh_dispatch')
    assert.ok(tool, 'mesh_dispatch must be registered')
    await assert.rejects(
      () => tool.execute({ target: WORKER, text: 'work for a title', taskId: 'T-rr-title', requester: 'L1 综合管理' }),
      (error) => {
        assert.match(error.message, /is not a session id/)
        assert.match(error.message, /a title is display text/)
        assert.match(error.message, /session id/)
        return true
      },
      'a title requester must fail immediately',
    )
    assert.equal(h.state.prompts.length, 0, 'nothing may be injected when the address is invalid')
    const row = await h.request('/mesh/tasks/T-rr-title')
    assert.equal(row.status, 404, 'no task row may be stored for an invalid requester')
  } finally {
    h.close()
  }
})

// ── B. archived after dispatch → same-member successor gets the receipt ───────
test('receipt reroute: a requester archived after dispatch is rerouted to its team.json successor', async () => {
  const h = await startHarness({ withTeam: true })
  try {
    const tool = h.tool('mesh_dispatch')
    await tool.execute(
      { target: WORKER, text: 'work that outlives its dispatcher', taskId: 'T-rr-reroute' },
      { sessionId: REQ },
    )
    // The incident shape: the session is archived AFTER the dispatch was accepted.
    h.archive(REQ)
    await sleep(700) // the session index is memoised for 500 ms
    h.settle(WORKER)
    assert.ok(
      await waitFor(() => h.state.prompts.some((prompt) => prompt.sessionId === SUCC && JSON.stringify(prompt.content).includes('T-rr-reroute'))),
      `the successor must receive the receipt, prompts were:\n${JSON.stringify(h.state.prompts)}`,
    )
    assert.match(
      h.log(),
      /receipt rerouted task=T-rr-reroute requester=session-rr-req → successor=session-rr-succ member=l1 \(requester archived\)/,
    )
    assert.equal(
      h.state.prompts.filter((prompt) => prompt.sessionId === REQ).length,
      0,
      'an archived requester must not be prompted',
    )
    const receipt = h.receiptRows().find((row) => row.taskId === 'T-rr-reroute')
    assert.equal(receipt?.status, 'completed', 'the receipt is still written to disk')
  } finally {
    h.close()
  }
})

// ── C. no team.json → do not guess; say so at dispatch and in /mesh/status ────
test('receipt reroute: without team.json the receipt stays file-only and both sides are told', async () => {
  const h = await startHarness({ archiveBefore: [REQ] })
  try {
    const tool = h.tool('mesh_dispatch')
    const result = await tool.execute({ target: WORKER, text: 'nobody will hear this', taskId: 'T-rr-orphan', requester: REQ })
    assert.equal(result.ok, true)
    assert.match(
      String(result.receiptNotice ?? ''),
      /no notification will be sent: requester session-rr-req is archived/,
      'dispatch must disclose the silent outcome up front',
    )
    h.settle(WORKER)
    assert.ok(
      await waitFor(async () => {
        const status = await h.request('/mesh/status')
        return /T-rr-orphan/.test(String(status.json?.lastError ?? '')) && /no successor/.test(String(status.json?.lastError ?? ''))
      }),
      `lastError must name the task and the reason, got ${JSON.stringify((await h.request('/mesh/status')).json?.lastError)}`,
    )
    assert.equal(
      h.state.prompts.filter((prompt) => prompt.sessionId === REQ || prompt.sessionId === SUCC).length,
      0,
      'no guess, no receiptTo fallback, no successor invented',
    )
    const receipt = h.receiptRows().find((row) => row.taskId === 'T-rr-orphan')
    assert.equal(receipt?.status, 'completed', 'the receipt itself is kept on disk')
  } finally {
    h.close()
  }
})

// ── D. file mode self-discloses in the dispatch response ─────────────────────
test('receipt reroute: file mode says no notification will be sent', async () => {
  const h = await startHarness()
  try {
    const tool = h.tool('mesh_dispatch')
    const result = await tool.execute(
      { target: WORKER, text: 'quiet receipt', taskId: 'T-rr-file', requester: REQ, receipt: 'file' },
      { sessionId: REQ },
    )
    assert.equal(result.ok, true)
    assert.match(
      String(result.receiptNotice ?? ''),
      /no notification will be sent \(receipt: file\); poll mesh_tasks \/ receipts\.jsonl/,
    )
    h.settle(WORKER)
    assert.ok(await waitFor(() => h.receiptRows().some((row) => row.taskId === 'T-rr-file')))
    assert.equal(h.state.prompts.filter((prompt) => prompt.sessionId === REQ).length, 0, 'file mode never injects')
  } finally {
    h.close()
  }
})
