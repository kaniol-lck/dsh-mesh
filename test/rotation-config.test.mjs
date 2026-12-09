/**
 * The rotation-watchdog thresholds are editable from the waker settings card (T-MXG9UIS5).
 *
 * Until now the three keys lived only in the deployment patch: the card could not change them and
 * `/mesh/status` did not report them, so "why does it nag at 8 MB?" could only be answered by
 * reading `cordis.patch.yml` on the machine. This file pins the three halves that make the field
 * real:
 *
 *   1. the validator in `lib/settings.mjs` — same ranges as the loader, but a typo is an error
 *      instead of a silent default (a card whose save quietly became "8" is a lie);
 *   2. the endpoint — a save goes through the config editor (not through a hand-written patch) and
 *      `/mesh/status` immediately reports the numbers the watchdog is actually using;
 *   3. the browser-side unit conversion — minutes/hours on screen, milliseconds in the config.
 *
 * The endpoint cases boot the real plugin, because the question "does /mesh/status echo what the
 * card just saved" is about wiring, not about the shape of an object.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ROTATION_WATCHDOG_LIMITS, resolveRotationWatchdog, resolveRotationWatchdogPatch } from '../plugins/mesh-waker/lib/settings.mjs'

const REPO = path.join(import.meta.dirname, '..')
const ENTRY = path.join(REPO, 'plugins', 'mesh-waker', 'index.js')
const CLIENT = path.join(REPO, 'plugins', 'mesh-waker', 'client.js')

const DAY_MS = 86_400_000

// ── 1. the validator ──────────────────────────────────────────────────────────────────────

test('save: every documented boundary is accepted and survives the boot-time clamp unchanged', () => {
  // The ranges are the loader's ranges: MB 1–10000, interval 0–1 day, cooldown 0–30 days.
  // 0 is a real value for the two durations ("off"), which is why they do not use clampInterval.
  const cases = [
    { rotationWatchdogMB: 1 },
    { rotationWatchdogMB: 10_000 },
    { rotationWatchdogMs: 0 },
    { rotationWatchdogMs: DAY_MS },
    { rotationWatchdogCooldownMs: 0 },
    { rotationWatchdogCooldownMs: 30 * DAY_MS },
  ]
  for (const value of cases) {
    assert.deepEqual(resolveRotationWatchdogPatch(value), value)
    for (const [key, number] of Object.entries(value)) {
      assert.equal(resolveRotationWatchdog({ [key]: number })[key], number, `${key} must not be rewritten on load`)
    }
  }
})

test('save: the limits table is what the loader clamps with', () => {
  // One table, two callers. If these ever drift apart a save would accept a value that the next
  // boot silently rewrites, and the card would keep showing the number it typed.
  for (const [key, { fallback, min, max }] of Object.entries(ROTATION_WATCHDOG_LIMITS)) {
    assert.equal(resolveRotationWatchdog({})[key], fallback, `${key} default`)
    assert.equal(resolveRotationWatchdog({ [key]: min })[key], min, `${key} min`)
    assert.equal(resolveRotationWatchdog({ [key]: max })[key], max, `${key} max`)
    assert.equal(resolveRotationWatchdog({ [key]: max + 1 })[key], max, `${key} clamps above the range`)
  }
})

test('save: a partial patch only returns the keys it names', () => {
  assert.deepEqual(resolveRotationWatchdogPatch({}), {})
  assert.deepEqual(resolveRotationWatchdogPatch({ workspacePath: 'x', maxWakes: 3 }), {})
  assert.deepEqual(resolveRotationWatchdogPatch({ rotationWatchdogMB: 32 }), { rotationWatchdogMB: 32 })
  assert.deepEqual(resolveRotationWatchdogPatch({ rotationWatchdogMs: 0, rotationWatchdogCooldownMs: DAY_MS }), {
    rotationWatchdogMs: 0,
    rotationWatchdogCooldownMs: DAY_MS,
  })
})

test('save: fractions round exactly like the loader, so a saved value cannot drift on restart', () => {
  assert.deepEqual(resolveRotationWatchdogPatch({ rotationWatchdogMB: 8.4 }), { rotationWatchdogMB: 8 })
  assert.equal(resolveRotationWatchdog({ rotationWatchdogMB: 8.4 }).rotationWatchdogMB, 8)
  assert.deepEqual(resolveRotationWatchdogPatch({ rotationWatchdogMs: 90_000.6 }), { rotationWatchdogMs: 90_001 })
  assert.equal(resolveRotationWatchdog({ rotationWatchdogMs: 90_000.6 }).rotationWatchdogMs, 90_001)
})

test('save: a numeric string is coerced like every other config field, a word is not', () => {
  // resetAfterHours/maxWakes already accept "12" from the HTTP body; keeping that style means the
  // card can post what a text input holds. A word, by contrast, must never land in the file.
  assert.deepEqual(resolveRotationWatchdogPatch({ rotationWatchdogMs: ' 3600000 ' }), { rotationWatchdogMs: 3_600_000 })
  assert.throws(() => resolveRotationWatchdogPatch({ rotationWatchdogMs: 'soon' }), /rotationWatchdogMs must be a finite number/)
})

test('save: out-of-range, negative, NaN and unset-shaped values are rejected, naming the key', () => {
  const bad = [
    [{ rotationWatchdogMB: 0 }, /rotationWatchdogMB must be between 1 and 10000/],
    [{ rotationWatchdogMB: 10_001 }, /rotationWatchdogMB must be between 1 and 10000/],
    [{ rotationWatchdogMs: -1 }, /rotationWatchdogMs must be between 0 and 86400000/],
    [{ rotationWatchdogMs: DAY_MS + 1 }, /rotationWatchdogMs must be between 0 and 86400000/],
    [{ rotationWatchdogCooldownMs: 30 * DAY_MS + 1 }, /rotationWatchdogCooldownMs must be between 0 and 2592000000/],
    [{ rotationWatchdogMs: Number.NaN }, /rotationWatchdogMs must be a finite number/],
    [{ rotationWatchdogMB: Number.POSITIVE_INFINITY }, /rotationWatchdogMB must be a finite number/],
    // `Number(null)` and `Number('')` are both 0 — a legitimate "off" for the durations, so an
    // empty input must be rejected rather than silently switching the watchdog off.
    [{ rotationWatchdogMB: null }, /rotationWatchdogMB must be a number/],
    [{ rotationWatchdogMs: '' }, /rotationWatchdogMs must be a number/],
    [{ rotationWatchdogMs: true }, /rotationWatchdogMs must be a number/],
    [{ rotationWatchdogMs: [] }, /rotationWatchdogMs must be a number/],
  ]
  for (const [patch, pattern] of bad) {
    assert.throws(() => resolveRotationWatchdogPatch(patch), pattern, JSON.stringify(patch))
  }
})

// ── 2. the endpoint: save through the config editor, echo through /mesh/status ────────────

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
 * Boot the real plugin with an isolated HOME.
 *
 * `editor` decides whether the Loader exposes an editable row: with one, a save must go through
 * `configEditor.edit` (the only supported persister); without one the plugin falls back to
 * `~/.dsh/mesh-waker/config.json`, and the cases below check that fallback really replays.
 * `prepareHome` runs before apply() so a case can pre-seed that file.
 */
async function startHarness({ config = {}, editor = true, prepareHome = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waker-rotation-config-'))
  const sessionsRoot = path.join(tmp, 'sessions')
  const tokenDir = path.join(tmp, 'state')
  const home = path.join(tmp, 'home')
  const workspace = path.join(tmp, 'ws')
  const logFile = path.join(tmp, 'waker.log')
  for (const dir of [sessionsRoot, tokenDir, home, workspace]) fs.mkdirSync(dir, { recursive: true })

  const tokenFile = path.join(tokenDir, 'token')
  fs.writeFileSync(tokenFile, 'test-token')

  const editorState = { edits: [], stored: {} }
  const configEditor = editor
    ? {
        entries: () => [{ id: 'mesh-waker', patchId: 'mesh-waker', config: { ...editorState.stored } }],
        async edit(entry, updater) {
          editorState.stored = updater({ ...(entry.config ?? {}) })
          editorState.edits.push(editorState.stored)
          return editorState.stored
        },
      }
    : undefined

  const previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MESH_WAKER_SESSIONS_ROOT: process.env.MESH_WAKER_SESSIONS_ROOT,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MESH_WAKER_SESSIONS_ROOT = sessionsRoot
  if (typeof prepareHome === 'function') prepareHome(home)

  const disposers = []
  const toolsService = { register: () => () => {} }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => {
      if (name === 'configEditor') return configEditor
      if (name === 'tools') return toolsService
      return undefined
    },
    configEditor,
    tools: toolsService,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on: () => () => {},
    commands: { register: () => () => {} },
    sessionController: {
      async create() {
        return { sessionId: 'session-rotation-config' }
      },
      async prompt() {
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
    receiptMode: 'queue',
    logFile,
    ...config,
  })

  const base = `http://127.0.0.1:${port}`
  // Wait for the listener, not for a pass: every assertion here is about the status/save wiring.
  const status = async () => {
    const res = await fetch(`${base}/mesh/status`, { cache: 'no-store' })
    assert.equal(res.status, 200, 'the listener must answer /mesh/status')
    return await res.json()
  }
  const postConfig = async (body) => {
    const res = await fetch(`${base}/mesh/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, json: await res.json() }
  }
  const ready = await waitFor(async () => {
    try {
      return (await status()) ?? null
    } catch {
      return null
    }
  }, { timeoutMs: 20_000, intervalMs: 50 })
  assert.ok(ready, 'the plugin must boot far enough to answer /mesh/status')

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
  return { base, home, configEditor, editorState, status, postConfig, close }
}

test('status: the card gets the thresholds even before the first watchdog pass runs', async () => {
  const h = await startHarness()
  try {
    const body = await h.status()
    assert.equal(body.rotationWatchdog.mb, 8)
    assert.equal(body.rotationWatchdog.intervalMs, 21_600_000)
    assert.equal(body.rotationWatchdog.cooldownMs, 86_400_000)
    // Additive only: the old fields keep their meaning, and `checkedAt` staying null is exactly
    // what says "no pass yet" now that the thresholds are readable regardless.
    assert.equal(typeof body.rotationWatchdog.enabled, 'boolean')
    assert.equal(body.rotationWatchdog.checkedAt, null)
  } finally {
    h.close()
  }
})

test('status: the card reports the configured values, not the defaults', async () => {
  const h = await startHarness({ config: { rotationWatchdogMB: 32, rotationWatchdogMs: 0, rotationWatchdogCooldownMs: 7_200_000 } })
  try {
    const body = await h.status()
    assert.equal(body.rotationWatchdog.mb, 32)
    assert.equal(body.rotationWatchdog.intervalMs, 0, '0 = off must be reported as 0, not as "missing"')
    assert.equal(body.rotationWatchdog.cooldownMs, 7_200_000)
    // 0 disables the pass, and the pre-existing field still says so.
    assert.equal(body.rotationWatchdog.enabled, false)
  } finally {
    h.close()
  }
})

test('config: a save goes through the config editor and the status echoes it at once', async () => {
  const h = await startHarness()
  try {
    const result = await h.postConfig({ rotationWatchdogMB: 16, rotationWatchdogMs: 900_000, rotationWatchdogCooldownMs: 7_200_000 })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true, JSON.stringify(result.json))
    assert.equal(result.json.persisted, true, 'the editor was available, so the save must be persisted through it')
    assert.equal(result.json.reason, null)

    assert.equal(h.editorState.edits.length, 1, 'exactly one editor write')
    assert.deepEqual(h.editorState.stored, {
      rotationWatchdogMB: 16,
      rotationWatchdogMs: 900_000,
      rotationWatchdogCooldownMs: 7_200_000,
    })

    const body = await h.status()
    assert.equal(body.rotationWatchdog.mb, 16)
    assert.equal(body.rotationWatchdog.intervalMs, 900_000)
    assert.equal(body.rotationWatchdog.cooldownMs, 7_200_000)
    assert.equal(body.rotationWatchdog.enabled, true, 'a non-zero interval wires the pass')
    // Persisted through the editor means the local JSON fallback was never touched.
    assert.equal(fs.existsSync(path.join(h.home, '.dsh', 'mesh-waker', 'config.json')), false)
  } finally {
    h.close()
  }
})

test('config: an invalid threshold is refused out loud, without an editor write or a status change', async () => {
  const h = await startHarness()
  try {
    for (const [body, pattern] of [
      [{ rotationWatchdogMs: -1 }, /rotationWatchdogMs must be between 0 and 86400000/],
      [{ rotationWatchdogMB: 0 }, /rotationWatchdogMB must be between 1 and 10000/],
      [{ rotationWatchdogCooldownMs: 'forever' }, /rotationWatchdogCooldownMs must be a finite number/],
      [{ rotationWatchdogMs: null }, /rotationWatchdogMs must be a number/],
    ]) {
      const result = await h.postConfig(body)
      assert.equal(result.json.ok, false, `${JSON.stringify(body)} must not be accepted`)
      assert.match(result.json.error, pattern)
    }
    assert.equal(h.editorState.edits.length, 0, 'a rejected save must not write the config')
    const after = await h.status()
    assert.equal(after.rotationWatchdog.mb, 8, 'the running instance keeps its values')
    assert.equal(after.rotationWatchdog.intervalMs, 21_600_000)
  } finally {
    h.close()
  }
})

test('restart: what the editor stored is what the next boot uses', async () => {
  const first = await startHarness()
  let stored = null
  try {
    await first.postConfig({ rotationWatchdogMB: 24, rotationWatchdogMs: 1_800_000, rotationWatchdogCooldownMs: 3 * DAY_MS })
    stored = first.editorState.stored
  } finally {
    first.close()
  }
  // The Loader replays the edited row as the plugin's config on the next boot.
  const second = await startHarness({ config: stored })
  try {
    const body = await second.status()
    assert.equal(body.rotationWatchdog.mb, 24)
    assert.equal(body.rotationWatchdog.intervalMs, 1_800_000)
    assert.equal(body.rotationWatchdog.cooldownMs, 3 * DAY_MS)
  } finally {
    second.close()
  }
})

test('config.json fallback: no editor means the values are saved to disk and replayed, still clamped', async () => {
  // A Loader that exposes no editable row (or an older host) is a real state; the save must not
  // pretend to have persisted while the values evaporate on restart.
  const h = await startHarness({ editor: false })
  const savedPath = path.join(h.home, '.dsh', 'mesh-waker', 'config.json')
  try {
    const result = await h.postConfig({ rotationWatchdogMB: 16, rotationWatchdogMs: 900_000 })
    assert.equal(result.json.ok, true, JSON.stringify(result.json))
    assert.equal(result.json.persisted, true, `reason=${result.json.reason}`)
    // The client distinguishes the editor path (plugin will reload) from this fallback (effective
    // only after a restart) by `reason`, so the fallback must actually name itself.
    assert.match(String(result.json.reason ?? ''), /config\.json/, 'the fallback must say where it stored the values')
    const saved = JSON.parse(fs.readFileSync(savedPath, 'utf8'))
    assert.equal(saved.rotationWatchdogMB, 16)
    assert.equal(saved.rotationWatchdogMs, 900_000)
    const body = await h.status()
    assert.equal(body.rotationWatchdog.mb, 16)
  } finally {
    h.close()
  }

  // A human may hand-edit that file. The boot path clamps it, and /mesh/status reports the clamped
  // value, so the card never shows a number the watchdog is not using.
  const tampered = await startHarness({
    editor: false,
    prepareHome: (home) => {
      const dir = path.join(home, '.dsh', 'mesh-waker')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ rotationWatchdogMB: 50_000, rotationWatchdogMs: -5 }))
    },
  })
  try {
    const body = await tampered.status()
    assert.equal(body.rotationWatchdog.mb, 10_000, 'above the range must clamp, not be trusted')
    assert.equal(body.rotationWatchdog.intervalMs, 21_600_000, 'a negative interval falls back to the default')
  } finally {
    tampered.close()
  }
})

// ── 3. the card: minutes/hours on screen, milliseconds in the config ──────────────────────

/** Evaluate client.js in a VM (no React) and return its opt-in test helpers. */
function loadClientHelpers() {
  const source = fs.readFileSync(CLIENT, 'utf8')
  let helpers = null
  const sandbox = {
    console,
    document: { currentScript: null },
    window: {
      __DSH_BOOT__: { entries: [] },
      __ModuleLoader__: { load: () => {} },
    },
    __meshWakerTestHook: (value) => {
      helpers = value
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return helpers
}

test('client: minutes and hours convert both ways, and 0 stays 0 (= off)', () => {
  const helpers = loadClientHelpers()
  assert.ok(helpers, 'client.js must expose the conversion helpers to the test hook')
  assert.equal(helpers.rotationMinutesToMs('360'), 21_600_000, 'the default 6h interval shows as 360 minutes')
  assert.equal(helpers.rotationMinutesToMs('15'), 900_000)
  assert.equal(helpers.rotationMinutesToMs('0'), 0)
  assert.equal(helpers.rotationMsToMinutes(21_600_000), 360)
  assert.equal(helpers.rotationMsToMinutes(900_000), 15)
  assert.equal(helpers.rotationMsToMinutes(0), 0)
  assert.equal(helpers.rotationHoursToMs('24'), 86_400_000, 'the default 24h cooldown shows as 24 hours')
  assert.equal(helpers.rotationHoursToMs('1.5'), 5_400_000)
  assert.equal(helpers.rotationHoursToMs('0'), 0)
  assert.equal(helpers.rotationMsToHours(86_400_000), 24)
  assert.equal(helpers.rotationMsToHours(2_592_000_000), 720, '30 days is still readable as hours')
})

test('client: an unusable field becomes null, never NaN, so the save fails visibly', () => {
  const helpers = loadClientHelpers()
  for (const value of ['abc', '', null, undefined, -1, Number.NaN, '1e999']) {
    assert.equal(helpers.rotationMinutesToMs(value), null, `minutes ${JSON.stringify(value)}`)
    assert.equal(helpers.rotationHoursToMs(value), null, `hours ${JSON.stringify(value)}`)
  }
  for (const value of ['abc', null, undefined, -5, Number.NaN]) {
    assert.equal(helpers.rotationMsToMinutes(value), null, `minutes from ms ${JSON.stringify(value)}`)
    assert.equal(helpers.rotationMsToHours(value), null, `hours from ms ${JSON.stringify(value)}`)
  }
})
