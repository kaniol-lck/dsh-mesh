#!/usr/bin/env node
/**
 * gen-board.mjs — read-only task board for this workspace's ledgers.
 *
 * Reads:   .worklog/todo/*.md, .worklog/dispatch/queue.md, .worklog/ops/triage/*.json,
 *          .worklog/gates.json, .worklog/checks.json, .worklog/features.json
 * Fetches: GET /mesh/status, /mesh/sessions?limit=200, /mesh/workspaces (loopback waker)
 * Writes:  nothing unless --out <file> is given (single self-contained HTML file).
 *
 * The page has three tabs — 路线图 / 会话列表 / 派单列表 — plus:
 *   · 关口（阶段性验收）区，与 roadmap.html 的 gates 表同源（gates.json）
 *   · 路线图条目可展开，显示 说明 / 验收 / 进展 / 源文件（roadmap.html 的卡片详情）
 *   · 筛选：优先级、归属、状态、功能 + 全文搜索（roadmap.html 的 chip 筛选 + 搜索）
 *   · 折叠：已完成默认折叠；功能分组可整组折叠（roadmap.html 的 details 能力）
 *   · 重复条目与「进行中但降级」警示（与 roadmap.mjs 同判据）
 *
 * Sessions are claimed by DSH session identity: coordinators[] -> 协调, workers[role] ->
 * that role, everything else -> 未登记. Archived, stopped (live=false) and unregistered
 * sessions are hidden by default; a toggle reveals them and their task history.
 *
 * Usage:
 *   node scripts/gen-board.mjs                    # print stats only (read-only)
 *   node scripts/gen-board.mjs --out .worklog/board.html
 *   node scripts/gen-board.mjs --offline          # skip the waker fetches
 *   node scripts/gen-board.mjs --waker-url http://127.0.0.1:8795
 *
 * No npm dependencies, no CDN: the HTML embeds JSON + plain CSS/JS.
 * Exit codes: 0 ok (also when the waker is unreachable — the board is marked offline), 1 read/write error.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKLOG = process.env.MESH_WORKLOG_DIR ?? path.join(ROOT, '.worklog')
const TODO_DIR = path.join(WORKLOG, 'todo')
const QUEUE_FILE = path.join(WORKLOG, 'dispatch', 'queue.md')
const TRIAGE_DIR = path.join(WORKLOG, 'ops', 'triage')
const GATES_FILE = path.join(WORKLOG, 'gates.json')
const CHECKS_FILE = path.join(WORKLOG, 'checks.json')
const FEATURES_FILE = path.join(WORKLOG, 'features.json')
const DEFAULT_WAKER = process.env.MESH_WAKER_URL ?? 'http://127.0.0.1:8795'
const DEFAULT_MESH_HOME = process.env.MESH_HOME ?? path.join(os.homedir(), '.dsh', 'mesh-waker')
const DEFAULT_QUEUE_THRESHOLD = 10
const DEFAULT_WAIT_THRESHOLD_MIN = 30

const PRIORITIES = ['P0', 'P1', 'P2']
const STATUSES = ['未开始', '进行中', '已完成']
const UNCLASSIFIED = '未分类'
const LIVE_PROGRESS_MAX_DAYS = 14

const USAGE = `gen-board.mjs — read-only task board generated from the workspace ledgers

Usage:
  node scripts/gen-board.mjs                    print stats only (no file written)
  node scripts/gen-board.mjs --out <file>       write the self-contained HTML board
  node scripts/gen-board.mjs --offline          skip waker fetches (ledgers only)
  node scripts/gen-board.mjs --waker-url <url>  waker base URL (default ${DEFAULT_WAKER})
  node scripts/gen-board.mjs --mesh-home <dir>  waker home for tasks.jsonl (default ${DEFAULT_MESH_HOME})
  node scripts/gen-board.mjs --queue-threshold <n>   red row when pending+started > n (default 10)
  node scripts/gen-board.mjs --wait-threshold <min>  red row when oldest wait > min (default 30)

Inputs (relative to this repo): .worklog/todo/*.md, .worklog/dispatch/queue.md,
.worklog/ops/triage/*.json, .worklog/gates.json, .worklog/checks.json, .worklog/features.json.
With a reachable waker it also reads /mesh/status, /mesh/sessions?limit=200 and
/mesh/workspaces; if the waker is down the board is still generated (sessions tab shows
离线) and marked offline.

Tabs: 路线图 (grouped by 功能, with priority/owner/status/feature filters, full-text
search, per-entry details and collapsible groups), 会话列表 (claimed by DSH session;
archived/stopped/unregistered hidden by default), 派单列表 (all queue rows with
status/role filters). 关口 comes from gates.json and is checked against todo entries
exactly like roadmap.mjs.
The queue columns come from <mesh-home>/ws/*/tasks.jsonl: one line per state change,
so counts use the LAST line per taskId (pending+started = queued, oldest wait =
now-createdAt, ETA = median settled durationMs x queue length).
--help prints this text and writes nothing.`

function parseArgs(argv) {
  const options = {
    out: null,
    offline: false,
    wakerUrl: DEFAULT_WAKER,
    meshHome: DEFAULT_MESH_HOME,
    queueThreshold: DEFAULT_QUEUE_THRESHOLD,
    waitThreshold: DEFAULT_WAIT_THRESHOLD_MIN,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      if (argv[index + 1] === undefined) throw new Error(`${arg} requires a value`)
      index += 1
      return argv[index]
    }
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--offline') options.offline = true
    else if (arg === '--out') options.out = value()
    else if (arg === '--waker-url') options.wakerUrl = value().replace(/\/+$/, '')
    else if (arg === '--mesh-home') options.meshHome = value()
    else if (arg === '--queue-threshold') options.queueThreshold = Number(value())
    else if (arg === '--wait-threshold') options.waitThreshold = Number(value())
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Feature vocabulary + title rules, so `功能` resolution matches roadmap.mjs. */
function loadFeatures() {
  const raw = readJson(FEATURES_FILE)
  const vocabulary = Array.isArray(raw?.features) ? raw.features.map(String) : []
  const rules = []
  const source = raw?.rules ?? raw?.patterns ?? null
  if (source && typeof source === 'object') {
    for (const [name, pattern] of Object.entries(source)) {
      try {
        rules.push([name, new RegExp(String(pattern))])
      } catch {
        /* an invalid rule must not break the board */
      }
    }
  }
  return { vocabulary, rules }
}

function resolveFeature(raw, title, description, features) {
  if (raw) {
    if (features.vocabulary.length && !features.vocabulary.includes(raw)) return UNCLASSIFIED
    return raw
  }
  for (const [name, pattern] of features.rules) if (pattern.test(title)) return name
  for (const [name, pattern] of features.rules) if (pattern.test(description)) return name
  return UNCLASSIFIED
}

/** Strip a parenthetical/annotation suffix so titles read cleanly, as roadmap.mjs does. */
function stripAnnotation(title) {
  return String(title ?? '').replace(/\s*[（(][^（()）]{0,40}[)）]\s*$/, '').trim() || String(title ?? '')
}

function readTodoEntries() {
  if (!existsSync(TODO_DIR)) return []
  const features = loadFeatures()
  const entries = []
  for (const name of readdirSync(TODO_DIR).filter((file) => file.endsWith('.md')).sort()) {
    const ownerFile = name.replace(/\.md$/, '')
    const lines = readFileSync(path.join(TODO_DIR, name), 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      const match = /^-\s*\[(P[0-2])\]\s*(.+)$/.exec(line.trim())
      if (!match) return
      const [, priority, rest] = match
      // Split on the full-width semicolon and treat only segment-initial keys as fields,
      // mirroring parseEntry() in skills/worklog/scripts/roadmap.mjs.
      const segments = rest.split('；')
      const fields = { acceptance: null, status: null, owner: null, progress: null, feature: null }
      const descriptionParts = [segments[0]]
      for (const segment of segments.slice(1)) {
        const field = /^(验收|状态|归属|进展|功能)：(.+)$/.exec(segment)
        if (!field) {
          descriptionParts.push(segment)
          continue
        }
        const [, key, value] = field
        if (key === '验收') fields.acceptance = value.trim()
        else if (key === '状态') fields.status = value.trim()
        else if (key === '进展') fields.progress = value.trim()
        else if (key === '功能') fields.feature = value.trim()
        else fields.owner = value.trim()
      }
      // "…；验收：…。功能：X；归属：…" puts 功能 after a period, so it lands inside 验收.
      if (!fields.feature && fields.acceptance) {
        const inline = /功能：([^；。\n]+)/.exec(fields.acceptance)
        if (inline) {
          fields.feature = inline[1].trim()
          fields.acceptance = fields.acceptance.slice(0, inline.index).replace(/[。；]$/, '').trim()
        }
      }
      const head = descriptionParts.join('；')
      const splitAt = head.indexOf('——')
      if (splitAt < 0) return
      const title = head.slice(0, splitAt).trim()
      let description = head.slice(splitAt + 2).trim()
      if (!fields.feature) {
        const inline = /功能：([^；。\n]+)/.exec(description)
        if (inline) {
          fields.feature = inline[1].trim()
          description = description.slice(0, inline.index).replace(/[。；]$/, '').trim()
        }
      }
      if (!title) return
      const status = fields.status
      const owner = fields.owner || ownerFile
      entries.push({
        id: `todo:${name}:${index + 1}`,
        priority,
        title,
        displayTitle: stripAnnotation(title),
        description,
        status,
        role: owner,
        owner,
        explicitOwner: fields.owner !== null,
        feature: resolveFeature(fields.feature, title, description, features),
        acceptance: fields.acceptance || '',
        progress: fields.progress || '',
        file: `.worklog/todo/${name}`,
        line: index + 1,
        source: `.worklog/todo/${name}:${index + 1}`,
      })
    })
  }
  return entries
}

/** `进行中` only counts when it carries an owner and a progress date ≤14 days old. */
function liveProgress(entry, today = new Date()) {
  if (entry.status !== '进行中') return { ok: false, reason: null }
  if (!entry.explicitOwner) return { ok: false, reason: '缺归属' }
  if (!entry.progress) return { ok: false, reason: '缺进展' }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(entry.progress)
  if (!match) return { ok: false, reason: '进展日期无效' }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const stamp = Date.UTC(year, month - 1, day)
  const probe = new Date(stamp)
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return { ok: false, reason: '进展日期无效' }
  }
  const todayStamp = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
  const ageDays = Math.floor((todayStamp - stamp) / 86_400_000)
  if (ageDays > LIVE_PROGRESS_MAX_DAYS) return { ok: false, reason: `进展已过期 ${ageDays} 天` }
  return { ok: true }
}

function markDuplicates(entries) {
  const byTitle = new Map()
  for (const entry of entries) {
    const key = String(entry.displayTitle).replace(/\s+/g, '').toLowerCase()
    if (!byTitle.has(key)) byTitle.set(key, [])
    byTitle.get(key).push(entry)
  }
  for (const group of byTitle.values()) {
    if (group.length < 2) continue
    for (const entry of group) {
      const other = group.find((candidate) => candidate !== entry)
      if (other) entry.duplicateOf = other.source
    }
  }
}

function readQueueRows() {
  if (!existsSync(QUEUE_FILE)) return []
  const rows = []
  const lines = readFileSync(QUEUE_FILE, 'utf8').split(/\r?\n/)
  lines.forEach((line, index) => {
    if (!/^\|\s*[A-Za-z0-9]/.test(line)) return
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 6) return
    rows.push({
      taskId: cells[0],
      role: cells[1],
      subject: cells[2],
      dispatchedAt: cells[3],
      expectation: cells[4],
      status: cells[5],
      line: index + 1,
    })
  })
  return rows
}

async function fetchJson(base, route) {
  try {
    const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` }
    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** sessionId -> role, from workspaces.json semantics (coordinators[] / legacy coordinator / workers). */
function buildRoleMap(workspaceMap) {
  const roleMap = new Map()
  for (const workspace of Object.values(workspaceMap ?? {})) {
    for (const entry of workspace?.coordinators ?? []) {
      if (entry?.sessionId) roleMap.set(entry.sessionId, '协调')
    }
    if (workspace?.coordinator) roleMap.set(workspace.coordinator, '协调')
    for (const [role, worker] of Object.entries(workspace?.workers ?? {})) {
      if (worker?.sessionId) roleMap.set(worker.sessionId, role)
    }
  }
  return roleMap
}

async function readWaker(base) {
  const [status, sessions, workspaces] = await Promise.all([
    fetchJson(base, '/mesh/status'),
    fetchJson(base, '/mesh/sessions?limit=200'),
    fetchJson(base, '/mesh/workspaces'),
  ])
  const sessionList = sessions.ok ? sessions.data.sessions ?? [] : []
  const workspaceMap = workspaces.ok ? workspaces.data.workspaces ?? {} : {}
  const roleMap = buildRoleMap(workspaceMap)
  const workspaceByCwd = new Map()
  for (const [slug, workspace] of Object.entries(workspaceMap)) {
    if (workspace?.cwd) workspaceByCwd.set(path.resolve(workspace.cwd).toLowerCase(), slug)
  }
  const enriched = sessionList.map((session) => {
    const role = roleMap.get(session.id) ?? '未登记'
    const slug = workspaceByCwd.get(path.resolve(session.cwd ?? '').toLowerCase()) ?? null
    return {
      id: session.id,
      title: session.title ?? '(untitled)',
      cwd: session.cwd ?? '',
      workspace: slug ?? session.workspace ?? null,
      live: Boolean(session.live),
      archived: Boolean(session.archived),
      lastActive: session.last_active ?? null,
      role,
      registered: role !== '未登记',
      hidden: Boolean(session.archived) || !session.live || role === '未登记',
    }
  })
  return {
    online: status.ok || sessions.ok || workspaces.ok,
    errors: [status, sessions, workspaces].filter((item) => !item.ok).map((item) => item.error),
    pendingTasks: status.ok ? status.data.pendingTasks ?? null : null,
    tasksPoll: status.ok ? status.data.tasksPoll ?? null : null,
    sessions: enriched,
    hiddenSessionCount: enriched.filter((session) => session.hidden).length,
    coordinators: enriched.filter((session) => session.role === '协调'),
    workspaces: Object.entries(workspaceMap).map(([slug, workspace]) => ({
      slug,
      cwd: workspace?.cwd ?? '',
      coordinator: workspace?.coordinator ?? null,
      coordinators: (workspace?.coordinators ?? []).map((entry) => entry.sessionId).filter(Boolean),
      workers: Object.keys(workspace?.workers ?? {}),
    })),
  }
}

const EMPTY_WAKER = {
  online: false,
  errors: [],
  pendingTasks: null,
  tasksPoll: null,
  sessions: [],
  hiddenSessionCount: 0,
  coordinators: [],
  workspaces: [],
}

function readTriage() {
  if (!existsSync(TRIAGE_DIR)) return []
  const rows = []
  for (const name of readdirSync(TRIAGE_DIR).filter((file) => file.endsWith('.json')).sort()) {
    const data = readJson(path.join(TRIAGE_DIR, name))
    if (!data) continue
    rows.push({ taskId: name.replace(/\.json$/, ''), ...data })
  }
  return rows
}

function gateRows(gates, entries) {
  const gateList = Array.isArray(gates?.gates) ? gates.gates : []
  return gateList.map((gate) => {
    const requires = Array.isArray(gate.requires) ? gate.requires : []
    const hits = requires.map((requirement) => {
      const needle = String(requirement.match ?? '').toLowerCase()
      if (!needle) return { match: requirement.match, found: true }
      const found = entries.filter((entry) =>
        `${entry.title} ${entry.description} ${entry.acceptance}`.toLowerCase().includes(needle))
      return { match: requirement.match, found: found.length > 0, count: found.length }
    })
    const met = hits.filter((hit) => hit.found).length
    return {
      id: gate.id,
      name: gate.name,
      question: gate.question,
      total: hits.length,
      met,
      satisfied: hits.length > 0 && met === hits.length,
      missing: hits.filter((hit) => !hit.found).map((hit) => hit.match),
    }
  })
}

function readQueueState(meshHome) {
  const state = new Map()
  if (!meshHome) return state
  const wsDir = path.join(meshHome, 'ws')
  if (!existsSync(wsDir)) return state
  for (const dir of readdirSync(wsDir)) {
    const file = path.join(wsDir, dir, 'tasks.jsonl')
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        continue
      }
      if (!row?.taskId) continue
      state.set(row.taskId, row)
    }
  }
  return state
}

function attachQueue(waker, queueState) {
  const perRole = new Map()
  for (const session of waker.sessions) {
    if (session.role === '未登记') continue
    if (!perRole.has(session.role)) perRole.set(session.role, [])
    perRole.get(session.role).push(session)
  }
  for (const session of waker.sessions) {
    const rows = []
    for (const [taskId, row] of queueState) {
      if (row.role !== session.role) continue
      rows.push({ taskId, ...row })
    }
    const queued = rows.filter((row) => row.status === 'pending' || row.status === 'started')
    const waits = queued.map((row) => Date.now() - Number(row.createdAt ?? Date.now())).filter((value) => value > 0)
    const settled = rows.filter((row) => Number.isFinite(Number(row.durationMs))).map((row) => Number(row.durationMs))
    const median = settled.length
      ? [...settled].sort((left, right) => left - right)[Math.floor(settled.length / 2)]
      : null
    session.queue = {
      queued: queued.length,
      oldestWaitMin: waits.length ? Math.round(Math.max(...waits) / 60_000) : null,
      etaMin: median === null ? null : Math.round((median * queued.length) / 60_000),
    }
  }
}

function summarize(todos, queue, triage, waker) {
  const done = todos.filter((todo) => todo.status === '已完成').length
  const doing = todos.filter((todo) => todo.status === '进行中').length
  const hidden = waker.sessions.filter((session) => session.hidden).length
  const queued = waker.sessions.map((session) => session.queue ?? {}).filter((queueState) => queueState.queued)
  const oldest = queued.map((queueState) => queueState.oldestWaitMin).filter((value) => value !== null && value !== undefined)
  return {
    todoCount: todos.length,
    doingCount: doing,
    doneCount: done,
    queueCount: queue.length,
    triageCount: triage.length,
    onlineSessionCount: waker.sessions.filter((session) => session.live).length,
    coordinatorCount: waker.sessions.filter((session) => session.role === '协调').length,
    hiddenSessionCount: hidden,
    queuePendingStarted: queued.reduce((sum, queueState) => sum + Number(queueState.queued || 0), 0),
    queueOldestWaitMin: oldest.length ? Math.max(...oldest) : null,
    wakerOnline: waker.online,
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
}

function renderHtml(model) {
  const { generatedAt, stats, todos, queue, triage, waker, thresholds, gates, checks } = model
  const payload = JSON.stringify({ todos, queue, triage, waker, stats, thresholds, gates, checks }).replace(/</g, '\\u003c')
  const roles = [...new Set(todos.map((todo) => todo.role))].sort()
  const features = [...new Set(todos.map((todo) => todo.feature))].sort((left, right) => left.localeCompare(right, 'zh'))
  const gateRowsData = gateRows(gates, todos)
  const openGates = gateRowsData.filter((row) => !row.satisfied)
  const failingChecks = Object.entries(checks?.results ?? {})
    .flatMap(([gate, items]) => (Array.isArray(items) ? items.map((item) => ({ gate, ...item })) : []))
    .filter((item) => item && item.ok === false && !item.optional)

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>任务板 · dsh-mesh</title>
<style>
  :root { color-scheme: light; --bg:#f6f7f9; --card:#fff; --line:#e5e7eb; --text:#111827; --muted:#6b7280;
          --green:#15803d; --green-bg:#dcfce7; --blue:#1d4ed8; --blue-bg:#dbeafe; --gray:#4b5563; --gray-bg:#f3f4f6;
          --amber:#b45309; --amber-bg:#fef3c7; --red:#b91c1c; --red-bg:#fee2e2; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  main { max-width:1180px; margin:0 auto; padding:20px 16px 48px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:12px; margin-bottom:16px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin-bottom:18px; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 14px; }
  .stat b { display:block; font-size:22px; }
  .stat span { color:var(--muted); font-size:12px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; margin-bottom:16px; }
  .card h2 { font-size:14px; margin:0 0 10px; }
  .tabs { display:flex; gap:6px; margin:0 0 14px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  .tab { border:1px solid transparent; border-bottom:none; background:transparent; border-radius:10px 10px 0 0; padding:8px 14px; font-size:13px; color:var(--muted); cursor:pointer; }
  .tab.active { background:var(--card); border-color:var(--line); color:var(--text); font-weight:600; margin-bottom:-1px; }
  .panel { display:none; }
  .panel.active { display:block; }
  .filters { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; align-items:center; }
  button { border:1px solid var(--line); background:var(--card); color:var(--text); border-radius:999px; padding:5px 12px; font-size:12px; cursor:pointer; }
  button.active { border-color:#93c5fd; background:#eff6ff; color:#1d4ed8; }
  .toggle { margin-left:auto; font-size:12px; color:var(--muted); }
  input[type=search] { flex:1 1 220px; min-width:180px; border:1px solid var(--line); border-radius:999px; padding:6px 12px; font-size:12.5px; background:var(--card); color:var(--text); }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; font-size:12.5px; }
  th { color:var(--muted); font-weight:600; font-size:11.5px; white-space:nowrap; }
  td.num { white-space:nowrap; color:var(--muted); }
  .chip { display:inline-block; border-radius:999px; padding:1px 8px; font-size:11px; white-space:nowrap; }
  .chip.done { color:var(--green); background:var(--green-bg); }
  .chip.doing { color:var(--blue); background:var(--blue-bg); }
  .chip.todo { color:var(--gray); background:var(--gray-bg); }
  .chip.blocked { color:var(--amber); background:var(--amber-bg); }
  .chip.fail { color:var(--red); background:var(--red-bg); }
  .muted { color:var(--muted); }
  .empty { color:var(--muted); font-size:12px; padding:8px 0; }
  .warn-mark { color:var(--amber); font-weight:700; cursor:help; }
  .feature { margin:0; padding:9px 12px; font-size:13px; font-weight:600; cursor:pointer; display:flex; gap:8px; align-items:center; background:#fbfbfc; border:1px solid var(--line); border-radius:10px; }
  .feature span { color:var(--muted); font-weight:400; font-size:12px; }
  .feature::before { content:'▸'; color:var(--muted); font-size:11px; }
  .group.open > .feature::before { content:'▾'; }
  .group { margin:14px 0 6px; }
  .group > .body { display:none; }
  .group.open > .body { display:block; }
  details.entry { border-bottom:1px solid var(--line); }
  details.entry > summary { display:flex; flex-wrap:wrap; gap:8px; align-items:baseline; padding:7px 8px; cursor:pointer; list-style:none; }
  details.entry > summary::-webkit-details-marker { display:none; }
  details.entry > summary:hover { background:#fafafa; }
  details.entry .prio { font-weight:700; font-size:11.5px; color:var(--muted); }
  details.entry .badge { margin-left:auto; }
  details.entry .detail { padding:4px 8px 12px 26px; color:#374151; font-size:12.5px; }
  details.entry .detail dt { color:var(--muted); font-size:11.5px; margin-top:6px; }
  details.entry .detail dd { margin:2px 0 0; }
  details.entry .detail code { font-size:11.5px; color:var(--muted); }
  .session-row { cursor:pointer; }
  .session-row:hover { background:#fafafa; }
  .session-row.hot td { background:#fef2f2; }
  .history { background:#fafafa; }
  .history ul { list-style:none; margin:6px 0; padding:0 0 0 12px; border-left:2px solid var(--line); }
  .history li { padding:3px 0; font-size:12px; }
  @media (max-width: 760px) { th, td { padding:6px 4px; } td.accept, th.accept { display:none; } }
</style>
</head>
<body>
<main>
  <h1>任务板 · dsh-mesh</h1>
  <div class="sub">生成于 ${escapeHtml(generatedAt)} · 数据源：todo / queue / triage / gates${waker.online ? '' : ' · waker 离线（仅账本）'}</div>
  <section class="grid">
    <div class="stat"><b>${stats.todoCount}</b><span>待办条目</span></div>
    <div class="stat"><b>${stats.doingCount}</b><span>进行中</span></div>
    <div class="stat"><b>${stats.doneCount}</b><span>已完成</span></div>
    <div class="stat"><b>${stats.queueCount}</b><span>派单</span></div>
    <div class="stat"><b>${stats.onlineSessionCount}</b><span>在线会话</span></div>
    <div class="stat"><b>${stats.coordinatorCount}</b><span>协调</span></div>
    <div class="stat"><b>${stats.hiddenSessionCount}</b><span>隐藏会话</span></div>
    <div class="stat"><b>${gateRowsData.length - openGates.length}/${gateRowsData.length}</b><span>关口达成</span></div>
    <div class="stat"><b>${stats.queuePendingStarted ?? '—'}</b><span>排队 pending+started</span></div>
    <div class="stat"><b>${stats.queueOldestWaitMin === null || stats.queueOldestWaitMin === undefined ? '—' : stats.queueOldestWaitMin + 'm'}</b><span>最老等待</span></div>
  </section>

  <nav class="tabs">
    <button class="tab active" data-tab="roadmap">路线图</button>
    <button class="tab" data-tab="gates">关口</button>
    <button class="tab" data-tab="sessions">会话列表</button>
    <button class="tab" data-tab="queue">派单列表</button>
  </nav>

  <section class="panel active" id="panel-roadmap">
    <div class="card">
      <h2>路线图（${todos.length} 条，按功能分组）</h2>
      <div class="filters">
        <input type="search" id="searchBox" placeholder="搜索标题 / 说明 / 验收 / 功能…（/ 聚焦）">
        <button id="expandAll">全部展开</button>
        <button id="collapseAll">全部折叠</button>
      </div>
      <div class="filters" id="priorityFilters"><button data-priority="全部" class="active">全部优先级</button>${PRIORITIES.map((priority) => `<button data-priority="${priority}">${priority}（${todos.filter((todo) => todo.priority === priority && todo.status !== '已完成').length}）</button>`).join('')}</div>
      <div class="filters" id="statusFilters"><button data-status="全部" class="active">全部状态</button>${STATUSES.map((status) => `<button data-status="${status}">${status}（${todos.filter((todo) => todo.status === status).length}）</button>`).join('')}</div>
      <div class="filters" id="roleFilters"><button data-role="全部" class="active">全部归属</button>${roles.map((role) => `<button data-role="${escapeHtml(role)}">${escapeHtml(role)}</button>`).join('')}</div>
      <div class="filters" id="featureFilters"><button data-feature="全部" class="active">全部功能</button>${features.map((feature) => `<button data-feature="${escapeHtml(feature)}">${escapeHtml(feature)}</button>`).join('')}</div>
      <div class="filters">
        <button id="toggleDone">显示已完成（${todos.filter((todo) => todo.status === '已完成').length}）</button>
        <span class="toggle" id="roadmapHint">默认折叠已完成；点分组标题可整组折叠</span>
      </div>
      <div id="roadmapBody"></div>
      <div class="empty" id="roadmapEmpty" hidden>没有匹配的条目</div>
    </div>
  </section>

  <section class="panel" id="panel-gates">
    <div class="card">
      <h2>关口（阶段性验收，${gateRowsData.length - openGates.length}/${gateRowsData.length} 达成）</h2>
      <table>
        <thead><tr><th>关口</th><th>问题</th><th>状态</th><th>还差什么</th></tr></thead>
        <tbody>
${gateRowsData.map((row) => `          <tr><td><b>${escapeHtml(row.id)}</b> ${escapeHtml(row.name)}</td><td>${escapeHtml(row.question)}</td><td>${row.satisfied ? '<span class="chip done">✅ 达成</span>' : `<span class="chip doing">⏳ ${row.met}/${row.total}</span>`}</td><td>${row.satisfied ? '—' : escapeHtml(row.missing.slice(0, 3).join('；')) + (row.missing.length > 3 ? ` 等 ${row.missing.length} 条` : '')}</td></tr>`).join('\n')}
        </tbody>
      </table>
      ${failingChecks.length ? `<h2 style="margin-top:14px">未通过的检查（${failingChecks.length}）</h2><table><thead><tr><th>检查</th><th>项</th><th>说明</th></tr></thead><tbody>${failingChecks.map((item) => `<tr><td>${escapeHtml(item.gate)}</td><td>${escapeHtml(item.name ?? item.id ?? '—')}</td><td class="muted">${escapeHtml(item.detail ?? item.message ?? '')}</td></tr>`).join('')}</tbody></table>` : ''}
    </div>
  </section>

  <section class="panel" id="panel-sessions">
    <div class="card">
      <h2>会话列表（${waker.sessions.length} 个，隐藏 ${stats.hiddenSessionCount}）</h2>
      <div class="filters">
        <button id="showAllSessions">显示全部会话</button>
        <span class="toggle" id="sessionHint">默认隐藏 archived / 停用 / 未登记（被轮换）会话</span>
      </div>
      <div id="sessionsBody"></div>
    </div>
  </section>

  <section class="panel" id="panel-queue">
    <div class="card">
      <h2>派单列表（${queue.length} 条）</h2>
      <div class="filters" id="queueStatusFilters">
        <button data-status="全部" class="active">全部</button>
        <button data-status="done">done</button>
        <button data-status="dispatched">dispatched</button>
        <button data-status="committed">committed</button>
        <button data-status="其他">其他</button>
      </div>
      <div class="filters" id="queueRoleFilters"><button data-role="全部" class="active">全部角色</button>${[...new Set(queue.map((row) => row.role))].sort().map((role) => `<button data-role="${escapeHtml(role)}">${escapeHtml(role)}</button>`).join('')}</div>
      <table>
        <thead><tr><th>编号</th><th>会话</th><th>任务</th><th>时间</th><th>状态</th></tr></thead>
        <tbody id="queueBody"></tbody>
      </table>
      <div class="empty" id="queueEmpty" hidden>没有匹配的派单</div>
    </div>
  </section>
</main>
<script>
const DATA = ${payload};
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const STATUS_ORDER = ['进行中', '未开始', '已完成'];
const statusRank = (status) => {
  const index = STATUS_ORDER.findIndex((item) => String(status).includes(item));
  return index === -1 ? 1 : index;
};
const chipClass = (status) => {
  const value = String(status ?? '');
  if (value.includes('已完成') || value.includes('done') || value.includes('deployed')) return 'chip done';
  if (value.includes('进行中') || value.includes('started') || value.includes('committed')) return 'chip doing';
  if (value.includes('阻塞') || value.includes('blocked')) return 'chip blocked';
  return 'chip todo';
};
const relTime = (value) => {
  if (!value) return '—';
  const delta = Date.now() - Number(value);
  if (Number.isNaN(delta)) return '—';
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' 小时前';
  return Math.floor(hours / 24) + ' 天前';
};
const cwdTail = (cwd) => String(cwd ?? '').split(/[\\\\/]/).filter(Boolean).slice(-2).join('/') || '—';

let activePriority = '全部';
let activeStatus = '全部';
let activeRole = '全部';
let activeFeature = '全部';
let activeQueueStatus = '全部';
let activeQueueRole = '全部';
let showAllSessions = false;
let showDone = false;
let searchText = '';

function matchesFilters(todo) {
  if (activePriority !== '全部' && todo.priority !== activePriority) return false;
  if (activeRole !== '全部' && todo.role !== activeRole) return false;
  if (activeFeature !== '全部' && todo.feature !== activeFeature) return false;
  if (!showDone && todo.status === '已完成') return false;
  if (activeStatus !== '全部' && todo.status !== activeStatus) return false;
  if (searchText) {
    const haystack = [todo.displayTitle, todo.description, todo.acceptance, todo.feature, todo.role, todo.progress]
      .join(' ').toLowerCase();
    if (!haystack.includes(searchText)) return false;
  }
  return true;
}

function renderEntry(todo) {
  const live = todo.liveInProgress;
  const mark = todo.duplicateOf
    ? '<span class="warn-mark" title="与 ' + esc(todo.duplicateOf) + ' 疑似重复">⚠</span>'
    : (todo.status === '进行中' && live && live.ok === false && live.reason
        ? '<span class="warn-mark" title="进行中但' + esc(live.reason) + '，按待办处理">⚠</span>'
        : '');
  const detail = '<div class="detail"><dl>' +
    '<dt>功能</dt><dd>' + esc(todo.feature) + '</dd>' +
    (todo.description ? '<dt>说明</dt><dd>' + esc(todo.description) + '</dd>' : '') +
    '<dt>验收</dt><dd>' + esc(todo.acceptance || '—') + '</dd>' +
    '<dt>归属</dt><dd>' + esc(todo.role) + '</dd>' +
    (todo.progress ? '<dt>进展</dt><dd>' + esc(todo.progress) + '</dd>' : '') +
    '<dt>源文件</dt><dd><code>' + esc(todo.source) + '</code></dd>' +
    '</dl></div>';
  return '<details class="entry"><summary>' +
    '<span class="prio">' + esc(todo.priority) + '</span>' +
    '<span class="muted">' + esc(todo.role) + '</span>' +
    '<span>' + esc(todo.displayTitle) + '</span>' +
    '<span class="badge ' + chipClass(todo.status) + '">' + esc(todo.status || '—') + '</span>' +
    mark + '</summary>' + detail + '</details>';
}

function renderRoadmap() {
  const rows = DATA.todos.filter(matchesFilters);
  const groups = new Map();
  for (const todo of rows) {
    const key = todo.feature || '未分类';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(todo);
  }
  const html = [...groups.entries()].sort(([left], [right]) => left.localeCompare(right, 'zh')).map(([feature, items]) => {
    const sorted = [...items].sort((left, right) => statusRank(left.status) - statusRank(right.status));
    const done = sorted.filter((item) => item.status === '已完成').length;
    return '<div class="group open"><div class="feature">' + esc(feature) +
      ' <span>· ' + sorted.length + ' 条（已完成 ' + done + '）</span></div>' +
      '<div class="body">' + sorted.map(renderEntry).join('') + '</div></div>';
  }).join('');
  document.getElementById('roadmapBody').innerHTML = html;
  document.getElementById('roadmapEmpty').hidden = rows.length > 0;
  document.querySelectorAll('.group > .feature').forEach((header) => header.addEventListener('click', () => {
    header.parentElement.classList.toggle('open');
  }));
}

function queueHistoryFor(session) {
  if (session.role === '未登记') return [];
  return DATA.queue.filter((row) => row.role === session.role).slice(-15).reverse();
}

function renderSessions() {
  const rows = DATA.waker.sessions
    .filter((session) => showAllSessions || !session.hidden)
    .sort((left, right) => Number(right.live) - Number(left.live) || Number(right.lastActive ?? 0) - Number(left.lastActive ?? 0));
  document.getElementById('sessionsBody').innerHTML = rows.length === 0
    ? '<div class="empty">waker 离线或没有会话数据</div>'
    : '<table><thead><tr><th>会话</th><th>角色</th><th>状态</th><th>最近活跃</th><th>排队</th><th>最老等待</th><th>ETA</th><th>cwd</th></tr></thead><tbody>' +
      rows.map((session) => {
        const history = queueHistoryFor(session);
        const queue = session.queue || {};
        const queued = Number(queue.queued || 0);
        const waitMin = queue.oldestWaitMin === null || queue.oldestWaitMin === undefined ? null : Number(queue.oldestWaitMin);
        const etaMin = queue.etaMin === null || queue.etaMin === undefined ? null : Number(queue.etaMin);
        const hot = queued > DATA.thresholds.queueThreshold || (waitMin !== null && waitMin > DATA.thresholds.waitThreshold);
        const queueCell = queued ? String(queued) : '—';
        const waitCell = waitMin === null ? '—' : waitMin + 'm';
        const etaCell = etaMin === null ? '—' : '~' + etaMin + 'm';
        const historyHtml = '<tr class="history" hidden><td colspan="8"><ul>' +
          (history.length ? history.map((row) => '<li><span class="muted">' + esc(row.taskId) + '</span> ' + esc(row.subject) +
            ' <span class="' + chipClass(row.status) + '">' + esc(row.status) + '</span></li>').join('')
            : '<li class="muted">无关联派单记录</li>') +
          '</ul></td></tr>';
        return '<tr class="session-row' + (hot ? ' hot' : '') + '" data-session="' + esc(session.id) + '">' +
          '<td>' + esc(session.title) + ' <span class="muted">' + esc(String(session.id).replace(/^session-/, '').slice(0, 8)) + '</span></td>' +
          '<td>' + esc(session.role) + '</td>' +
          '<td>' + (session.live ? 'live' : 'idle') + (session.archived ? ' · archived' : '') + (session.registered ? '' : ' · 未登记') + '</td>' +
          '<td>' + relTime(session.lastActive) + '</td>' +
          '<td>' + queueCell + '</td><td>' + waitCell + '</td><td>' + etaCell + '</td>' +
          '<td class="muted">' + esc(cwdTail(session.cwd)) + '</td></tr>' + historyHtml;
      }).join('') + '</tbody></table>';
  document.querySelectorAll('.session-row').forEach((row) => row.addEventListener('click', () => {
    const next = row.nextElementSibling;
    if (next && next.classList.contains('history')) next.hidden = !next.hidden;
  }));
}

function queueStatusBucket(status) {
  const value = String(status ?? '').toLowerCase();
  if (value.includes('done')) return 'done';
  if (value.includes('dispatched')) return 'dispatched';
  if (value.includes('committed')) return 'committed';
  return '其他';
}

function renderQueue() {
  const rows = DATA.queue.filter((row) =>
    (activeQueueStatus === '全部' || queueStatusBucket(row.status) === activeQueueStatus) &&
    (activeQueueRole === '全部' || row.role === activeQueueRole));
  document.getElementById('queueBody').innerHTML = rows.map((row) =>
    '<tr><td class="num">' + esc(row.taskId) + '</td><td>' + esc(row.role) + '</td><td>' + esc(row.subject) + '</td>' +
    '<td class="num">' + esc(row.dispatchedAt) + '</td>' +
    '<td><span class="' + chipClass(row.status) + '">' + esc(row.status) + '</span></td></tr>').join('');
  document.getElementById('queueEmpty').hidden = rows.length > 0;
}

function bindFilterGroup(selector, stateKey) {
  document.querySelectorAll(selector + ' button').forEach((button) => button.addEventListener('click', () => {
    const value = button.dataset[selector.includes('priority') ? 'priority' : selector.includes('status') ? 'status' : selector.includes('feature') ? 'feature' : 'role'];
    if (stateKey === 'priority') activePriority = value;
    else if (stateKey === 'status') activeStatus = value;
    else if (stateKey === 'role') activeRole = value;
    else if (stateKey === 'feature') activeFeature = value;
    else if (stateKey === 'queueStatus') activeQueueStatus = value;
    else if (stateKey === 'queueRole') activeQueueRole = value;
    document.querySelectorAll(selector + ' button').forEach((item) => item.classList.toggle('active', item === button));
    if (stateKey === 'queueStatus' || stateKey === 'queueRole') renderQueue();
    else renderRoadmap();
  }));
}

function bindTabs() {
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === tab));
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === 'panel-' + tab.dataset.tab));
  }));
  bindFilterGroup('#priorityFilters', 'priority');
  bindFilterGroup('#statusFilters', 'status');
  bindFilterGroup('#roleFilters', 'role');
  bindFilterGroup('#featureFilters', 'feature');
  bindFilterGroup('#queueStatusFilters', 'queueStatus');
  bindFilterGroup('#queueRoleFilters', 'queueRole');
  document.getElementById('toggleDone').addEventListener('click', (event) => {
    showDone = !showDone;
    event.target.classList.toggle('active', showDone);
    event.target.textContent = showDone ? '隐藏已完成' : '显示已完成（' + DATA.todos.filter((todo) => todo.status === '已完成').length + '）';
    renderRoadmap();
  });
  document.getElementById('expandAll').addEventListener('click', () => {
    document.querySelectorAll('.group').forEach((group) => group.classList.add('open'));
    document.querySelectorAll('details.entry').forEach((entry) => { entry.open = true; });
  });
  document.getElementById('collapseAll').addEventListener('click', () => {
    document.querySelectorAll('.group').forEach((group) => group.classList.remove('open'));
    document.querySelectorAll('details.entry').forEach((entry) => { entry.open = false; });
  });
  const searchBox = document.getElementById('searchBox');
  searchBox.addEventListener('input', () => {
    searchText = searchBox.value.trim().toLowerCase();
    renderRoadmap();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== searchBox) {
      event.preventDefault();
      searchBox.focus();
    }
  });
  document.getElementById('showAllSessions').addEventListener('click', () => {
    showAllSessions = !showAllSessions;
    document.getElementById('showAllSessions').classList.toggle('active', showAllSessions);
    document.getElementById('showAllSessions').textContent = showAllSessions ? '隐藏未登记/停用会话' : '显示全部会话';
    renderSessions();
  });
}

bindTabs();
renderRoadmap();
renderSessions();
renderQueue();
</script>
</body>
</html>
`
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const todos = readTodoEntries()
  markDuplicates(todos)
  const today = new Date()
  for (const todo of todos) todo.liveInProgress = liveProgress(todo, today)
  const queue = readQueueRows()
  const triage = readTriage()
  const gates = readJson(GATES_FILE)
  const checks = readJson(CHECKS_FILE)
  return (async () => {
    const waker = options.offline ? EMPTY_WAKER : await readWaker(options.wakerUrl)
    attachQueue(waker, options.offline ? readQueueState(null) : readQueueState(options.meshHome))
    const stats = summarize(todos, queue, triage, waker)
    const thresholds = { queueThreshold: options.queueThreshold, waitThreshold: options.waitThreshold }
    const gateData = gateRows(gates, todos)
    const summary = `todo=${stats.todoCount} doing=${stats.doingCount} done=${stats.doneCount} queue=${stats.queueCount} sessions=${waker.sessions.length} hiddenSessions=${stats.hiddenSessionCount} coordinators=${stats.coordinatorCount} gates=${gateData.filter((row) => row.satisfied).length}/${gateData.length} pendingStarted=${stats.queuePendingStarted ?? '—'} oldestWaitMin=${stats.queueOldestWaitMin ?? '—'} waker=${stats.wakerOnline ? 'online' : 'offline'}`
    if (!options.out) {
      console.log(summary)
      return 0
    }
    const model = { generatedAt: new Date().toISOString(), stats, todos, queue, triage, waker, thresholds, gates, checks }
    const out = path.resolve(options.out)
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, renderHtml(model), 'utf8')
    console.log(`${summary}\nboard=${out}`)
    return 0
  })()
}

Promise.resolve()
  .then(main)
  .then((code) => {
    process.exitCode = code ?? 0
  })
  .catch((error) => {
    console.error(`ERROR ${error.message}`)
    process.exitCode = 1
  })
