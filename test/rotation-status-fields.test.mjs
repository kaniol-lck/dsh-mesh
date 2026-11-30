/**
 * `adviceConfigured` and `toolAvailable` must be real state, not prose (T-502).
 *
 * Both kinds of "the reminder carried no command" used to be silent: an operator could not tell
 * missing configuration from a missing tool from a bug. These two fields answer two different
 * questions, and this file checks them where they are observable — /mesh/status — rather than
 * trusting the code to set them.
 *
 * The tool detector is exercised through the real plugin: it reads the filesystem, so a fixture
 * directory is more honest than stubbing `existsSync`.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const REPO = path.join(import.meta.dirname, '..')
const ENTRY = path.join(REPO, 'plugins', 'mesh-waker', 'index.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, { timeoutMs = 20_000, intervalMs = 100 } = {}) {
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
 * Boot the plugin with a chosen workspace cwd, so the detector sees or does not see a rotation
 * script. `withRotation` writes a dummy executor at the first path the detector probes.
 */
async function startHarness({ withRotation = false, advice = '' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waker-tool-'))
  const sessionsRoot = path.join(tmp, 'sessions')
  const tokenDir = path.join(tmp, 'state')
  const home = path.join(tmp, 'home')
  const workspace = path.join(tmp, 'ws')
  const logFile = path.join(tmp, 'waker.log')
  for (const dir of [sessionsRoot, tokenDir, home, workspace]) fs.mkdirSync(dir, { recursive: true })

  if (withRotation) {
    const bin = path.join(workspace, '.worklog', 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'rotate-session.mjs'), '// dummy executor for the probe\n')
  }

  const tokenFile = path.join(tokenDir, 'token')
  fs.writeFileSync(tokenFile, 'test-token')

  const state = { prompts: [], tools: [] }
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
        return { sessionId: 'session-tool-auto' }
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
      archivedSessionIds: () => new Set(),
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
    hubUrl: `http://127.0.0.1:${await freePort()}`,
    workspacePath: workspace,
    sessionCwd: workspace,
    receiptFile: path.join(tmp, 'receipts.jsonl'),
    batchFile: path.join(tmp, 'batches.json'),
    catchUpOnStart: false,
    catchUpDelayMs: 600000,
    historySyncIntervalMs: 3600000,
    registerIntervalMs: 3600000,
    pollIntervalMs: 3_600_000,
    pollIdleIntervalMs: 3_600_000,
    unreadWatchdogMs: 0,
    // Short interval so the real timer runs the pass during the test; nothing is over threshold, so
    // it fires no notice — this file is about the status shape, not about firing.
    rotationWatchdogMs: 300,
    rotationWatchdogMB: 8,
    rotationWatchdogAdvice: advice,
    receiptMode: 'queue',
    logFile,
    ...{},
  })

  const base = `http://127.0.0.1:${port}`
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
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return { status, close, tmp, workspace }
}

test('status: rotationWatchdog reports adviceConfigured and toolAvailable as booleans', async () => {
  const h = await startHarness({ withRotation: false, advice: '' })
  try {
    const ready = await waitFor(async () => {
      const body = await h.status()
      return body.rotationWatchdog?.checkedAt ? body : null
    })
    assert.ok(ready, 'the watchdog pass must have run so the fields are populated')
    const watchdog = ready.rotationWatchdog
    // Both present and boolean — a consumer must not have to distinguish "false" from "missing".
    assert.equal(typeof watchdog.adviceConfigured, 'boolean')
    assert.equal(typeof watchdog.toolAvailable, 'boolean')
    // No executor in this fixture, no advice configured.
    assert.equal(watchdog.toolAvailable, false)
    assert.equal(watchdog.adviceConfigured, false)
    // The pre-existing fields keep their meaning.
    assert.equal(watchdog.enabled, true)
    assert.equal(typeof watchdog.fired, 'number')
    assert.equal(typeof watchdog.suppressed, 'number')
    assert.equal(watchdog.lastError, null)
  } finally {
    h.close()
  }
})

test('status: a workspace that HAS a rotation script reports toolAvailable true', async () => {
  const h = await startHarness({ withRotation: true, advice: '' })
  try {
    const ready = await waitFor(async () => {
      const body = await h.status()
      return body.rotationWatchdog?.checkedAt ? body : null
    })
    assert.ok(ready)
    assert.equal(ready.rotationWatchdog.toolAvailable, true, 'the detector must find .worklog/bin/rotate-session.mjs')
    // Advice is unrelated: the tool exists, the deployment just did not configure a hint.
    assert.equal(ready.rotationWatchdog.adviceConfigured, false)
  } finally {
    h.close()
  }
})

test('status: configured advice is reported separately from tool availability', async () => {
  const h = await startHarness({ withRotation: false, advice: 'node ./my-rotate.mjs --apply' })
  try {
    const ready = await waitFor(async () => {
      const body = await h.status()
      return body.rotationWatchdog?.checkedAt ? body : null
    })
    assert.ok(ready)
    assert.equal(ready.rotationWatchdog.adviceConfigured, true, 'non-empty advice must be visible')
    assert.equal(ready.rotationWatchdog.toolAvailable, false, 'and must not be confused with a detected tool')
  } finally {
    h.close()
  }
})

test('status: the rotationWatchdog shape is present as soon as the plugin boots', async () => {
  // §19's principle: "nothing is overdue" and "the watchdog never ran" must stay distinguishable,
  // so the shape must exist even before the first pass has completed (checkedAt null).
  // (The pass is enabled in this fixture; what is asserted is early availability, not disablement.)
  const h = await startHarness({ withRotation: true, advice: '' })
  try {
    const body = await h.status()
    assert.ok('rotationWatchdog' in body)
    assert.equal(body.rotationWatchdog.enabled, true)
  } finally {
    h.close()
  }
})
