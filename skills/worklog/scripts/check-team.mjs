#!/usr/bin/env node
/**
 * check-team.mjs — 团队成员登记表（`.worklog/team.json`）的机械对账器。
 *
 * 为什么需要它：登记表要回答「谁负责什么、向谁汇报、现在用哪个会话」，而这些都能被
 * 悄悄打破——轮换换了会话、角色被删、汇报链指向不存在的人。没有对账器，登记表几周后
 * 就是一份过时文档（本项目反复吃过「账本与事实脱节」的亏）。
 *
 * 与 workspaces.json 的分工：那里是**路由运行时**（waker 插件维护，字段白名单），
 * 这里是**分工视图**。会话 id 的唯一写者是 rotate-session，本脚本只读并核对两者一致性。
 *
 * 用法：
 *   node ~/.dsh/skills/worklog/scripts/check-team.mjs [--json] [--md] [--repo <dir>|--workspace <slug>]
 *
 * 退出码：0 全过（可含 WARN）；1 有 FAIL；2 参数/文件错误。
 * 硬规则（工具区）：`--help` 零副作用；默认只读，不写任何文件（`--md` 也只是打到 stdout）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import process from 'node:process'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f) => {
  const index = argv.indexOf(f)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : null
}

/**
 * 仓库根不再假设脚本住在 `<repo>/.worklog/bin/`：发布后脚本位于
 * `~/.dsh/skills/worklog/scripts/`，与任何仓库都没有固定相对位置。
 * 解析顺序：`--repo <dir>` → `--workspace <slug>`（取 workspaces.json[slug].cwd）→ 当前目录向上找 `.worklog/`。
 */
function resolveRepo() {
  const explicit = val('--repo')
  if (explicit) return resolve(explicit)
  const slug = val('--workspace')
  if (slug) {
    try {
      const registry = JSON.parse(readFileSync(join(homedir(), '.dsh', 'mesh-waker', 'workspaces.json'), 'utf8'))
      const cwd = registry?.workspaces?.[slug]?.cwd
      if (cwd) return resolve(cwd)
    } catch {
      /* 注册表读不到就退回 cwd 探测 */
    }
  }
  let dir = resolve(process.cwd())
  for (;;) {
    if (existsSync(join(dir, '.worklog'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(process.cwd())
    dir = parent
  }
}

const REPO = resolveRepo()
const TEAM_FILE = join(REPO, '.worklog', 'team.json')
const ROLES_FILE = join(REPO, '.worklog', 'roles.json')
const WAKER_HOME = join(homedir(), '.dsh', 'mesh-waker')
const WORKSPACES = join(WAKER_HOME, 'workspaces.json')
const BASE = process.env.MESH_WAKER_URL || 'http://127.0.0.1:8795'

if (has('--help') || has('-h')) {
  console.log(`check-team.mjs — 团队成员登记表对账（只读）

用法:
  node ~/.dsh/skills/worklog/scripts/check-team.mjs [--json] [--md]

  --json   机器可读：{ ok, fails, warns, members }
  --md     渲染人读表格到 stdout（可直接贴进文档）

检查项:
  T1 schema/必填字段齐全（id/title/description/kind/reportsTo/escalatesTo/sessions）
  T2 id 唯一；roles.json 的 owners 与登记表一致（登记表是超集，owners 应能被它覆盖）
  T3 reportsTo / escalatesTo 指向存在的 id 或 reservedIds（默认 owner）
  T4 每个成员恰好一个 active 会话
  T5 active 会话 id 与 workspaces.json 一致（worker 比 workers[id]，lead 比 coordinator）
  T6 active 会话未归档（查 /mesh/sessions；waker 不可达时降级为 WARN 不误判）
  T7 非 active 会话必须带 archived 或 until（否则等于丢失跟踪）

退出码: 0 全过（可含 WARN）；1 有 FAIL；2 登记表/注册表读不到
`)
  process.exit(0)
}

const jsonOut = has('--json')
const mdOut = has('--md')

const fails = []
const warns = []
const fail = (code, msg) => fails.push({ code, message: msg })
const warn = (code, msg) => warns.push({ code, message: msg })

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

const team = readJson(TEAM_FILE)
if (!team || !Array.isArray(team.members)) {
  console.error(`无法读取团队成员登记表: ${TEAM_FILE}`)
  process.exit(2)
}

const members = team.members
const reserved = new Set(['owner', ...(Array.isArray(team.reservedIds) ? team.reservedIds : [])])
const ids = new Set()
const REQUIRED = ['id', 'title', 'description', 'kind', 'reportsTo', 'escalatesTo', 'sessions']

// ── T1 schema ────────────────────────────────────────────────────────────────
if (team.schema !== 1) fail('T1', `schema 应为 1，实际 ${JSON.stringify(team.schema)}`)
for (const [i, m] of members.entries()) {
  const missing = REQUIRED.filter((k) => m[k] === undefined || m[k] === null || m[k] === '')
  if (missing.length) fail('T1', `members[${i}] (id=${m.id ?? '?'}) 缺字段: ${missing.join(', ')}`)
  if (m.kind && !['lead', 'worker', 'escalation'].includes(m.kind)) {
    fail('T1', `${m.id}: kind 必须是 lead|worker|escalation，实际 ${m.kind}`)
  }
}

// ── T2 id 唯一 + 与 roles.json 对齐 ─────────────────────────────────────────
for (const m of members) {
  if (ids.has(m.id)) fail('T2', `id 重复: ${m.id}`)
  ids.add(m.id)
}
const roles = readJson(ROLES_FILE)
if (!roles || !Array.isArray(roles.owners)) {
  warn('T2', `读不到 .worklog/roles.json 的 owners，跳过对齐检查`)
} else {
  // roles.json 现在还含历史 slug「协调」；登记表不应包含它（那是旧名）
  const openSlugs = new Set(members.map((m) => m.id))
  const orphans = roles.owners.filter((o) => !openSlugs.has(o))
  if (orphans.length) warn('T2', `roles.json.owners 里有登记表没有的 slug: ${orphans.join(', ')}（除「协调」属历史名外，其余应补登记或移除）`)
}

// ── T3 汇报链 ───────────────────────────────────────────────────────────────
const resolvable = (target) => ids.has(target) || reserved.has(target)
for (const m of members) {
  if (!resolvable(m.reportsTo)) fail('T3', `${m.id}.reportsTo 指向不存在的 id: ${m.reportingTo ?? m.reportsTo}`)
  if (!resolvable(m.escalatesTo)) fail('T3', `${m.id}.escalatesTo 指向不存在的 id: ${m.escalatesTo}`)
  if (m.reportsTo === m.id) fail('T3', `${m.id}.reportsTo 指向自己`)
}

// ── T4 常驻成员恰好一个 active；按单派生成员恰好零个 ──────────────────────
// `mode: "per-task"` 表示这个成员不长期持有会话：每件活派生一个新会话，做完归档。
// 它仍然是一个**成员**（有归属、有台账、有角色卡），只是没有「现在用哪个会话」。
// 这类成员若还挂着一个 active 会话，说明常驻模型没退干净，同样算错。
for (const m of members) {
  const actives = (m.sessions ?? []).filter((s) => s.active === true)
  if (m.mode === 'per-task') {
    if (actives.length !== 0) fail('T4', `${m.id} 是按单派生成员，不应有常驻会话，实际 ${actives.length} 个 active`)
    // 角色卡是这类成员唯一可复用的东西：派生会话靠它被 brief，没有它等于边界失传。
    if (!m.roleCard) fail('T4', `${m.id} 是按单派生成员，必须登记 roleCard（派生会话靠它拿到边界）`)
    continue
  }
  if (actives.length !== 1) {
    fail('T4', `${m.id} 的 active 会话应恰好 1 个，实际 ${actives.length} 个`)
  }
}

// ── T5/T7 与 workspaces.json 对齐 ──────────────────────────────────────────
const registry = readJson(WORKSPACES)
const slug = (() => {
  const base = REPO.split(/[\\/]/).filter(Boolean).pop() ?? ''
  const generic = new Set(['public', 'src', 'dist', 'app', 'main', 'build'])
  return generic.has(base.toLowerCase())
    ? (REPO.split(/[\\/]/).filter(Boolean).slice(-2)[0] ?? base)
    : base
})()
const wsEntry = registry?.workspaces?.[slug]

for (const m of members) {
  const active = (m.sessions ?? []).find((s) => s.active === true)
  // 按单派生成员没有常驻会话，也就没有「与注册表对齐」这件事可比（T5 跳过）。
  if (active && m.mode !== 'per-task') {
    if (m.kind === 'worker') {
      const reg = wsEntry?.workers?.[m.id]?.sessionId
      if (!reg) warn('T5', `${m.id} 在 workspaces.json 里没有 workers.${m.id}（可能尚未登记）`)
      else if (reg !== active.sessionId) fail('T5', `${m.id} active 会话与 workspaces.json 不一致：team=${active.sessionId} registry=${reg}`)
    } else {
      const reg = wsEntry?.coordinator
      if (m.id === 'l1') {
        // l1 是 primary 路由位持有者，必须等于 registry.coordinator
        if (reg && reg !== active.sessionId) fail('T5', `l1 active 会话与 registry.coordinator 不一致：team=${active.sessionId} registry=${reg}`)
      } else if (reg === active.sessionId) {
        warn('T5', `${m.id} 是 ${m.kind}，但 active 会话恰好是 registry.coordinator——确认是否有两个 lead 抢同一路由位`)
      }
    }
  }
  for (const s of (m.sessions ?? [])) {
    if (s.active === true) continue
    if (s.archived !== true && !s.until) fail('T7', `${m.id} 的非 active 会话 ${String(s.sessionId).slice(0, 16)} 既没标 archived 也没 until——等于丢失跟踪`)
  }
}

/**
 * 带超时的 JSON 读取：用 AbortController + clearTimeout 显式释放计时器。
 *
 * 说明（2026-11-28 实测）：计时器**不是**崩溃原因——真正的原因是本脚本末尾的
 * `process.exit()` 与 undici 的 keep-alive 连接叠加（见文件末尾注释）。这里显式
 * clearTimeout 只是不要留下无用的计时器，属顺手清理，不改语义。
 */
async function fetchJson(url, ms = 5000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

// ── T6 归档状态（需要 waker；不可达降级 WARN）──────────────────────────────
let sessionRows = null
try {
  const body = await fetchJson(`${BASE}/mesh/sessions?limit=3000`, 8000)
  sessionRows = Array.isArray(body.sessions) ? body.sessions : null
} catch {
  sessionRows = null
}
if (!sessionRows) {
  warn('T6', 'waker 不可达，跳过「active 会话是否已归档」检查（不算通过）')
} else {
  const byId = new Map(sessionRows.map((s) => [s.id, s]))
  for (const m of members) {
    const active = (m.sessions ?? []).find((s) => s.active === true)
    if (!active) continue
    const row = byId.get(active.sessionId)
    if (!row) fail('T6', `${m.id} 的 active 会话 ${active.sessionId.slice(0, 16)} 在 /mesh/sessions 里查不到`)
    else if (row.archived === true) fail('T6', `${m.id} 的 active 会话 ${active.sessionId.slice(0, 16)} 已被归档——登记表指向了退役会话`)
  }
}

// ── T7) 角色投影是否与登记表同步（owner 2026-11-28 方案 2）────────────────────
// 为什么需要它：waker 是机器级服务，**不读** team.json（避免耦合），所以它自己不知道
// 手里的「角色 → 会话」投影已经过期。过期只能在仓库侧发现，这就是本项。
//
// `sourceUpdatedAt` 的契约（T-mwzwrgg5）：**不透明字符串，原样往返**，两侧都不得数值化。
// `team.json.updatedAt` 是 "2026-11-19" 这样的人读日期，`Number()` 会得 NaN——waker 早期
// 版本正是因此把它存成 0，于是这里永远判「过期」。所以下面用宽松比较：
//   · 只比较「是否同一时刻」，**不**做 `Number()`、**不**parseInt、**不**转 Date 再比
//   · null/缺省（从没推送过）单独处理，不与空串混为一谈
//   · 老版本 waker 存下的 0 视为「无值」，避免升级后用一条假红把所有人堵住
//
// 为什么不放进 CI：它依赖**运行中的**本机 waker。waker 不可达时给 WARN 并写明原因，
// 不做「静默通过」——静默通过正是这一周反复修的那个形状。
const asOpaque = (value) => {
  if (value === undefined || value === null) return null
  // 数字：0 是旧版本的坏值（`Number("2026-11-19")` → NaN → 0），**必须先判**再转字符串；
  // 否则 `String(0)` === '0' 会漏过下面的 '0' 检查（2026-11-28 红检实测踩到）。
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0 ? String(value) : null
  const text = String(value).trim()
  if (text === '' || text === '0' || text === 'null' || text === 'undefined') return null
  return text
}

// `unresolved` 的形态以**数组**为准（waker 存的是 sessionId 列表）；也接受数字（兼容精简投影）。
// 注意不能写 `Number(proj.unresolved ?? 0)`：数组转数字是 NaN，NaN > 0 为 false ——
// 那会让「有失效 sessionId」这条**永远不报**，比误报更糟（2026-11-28 红检实测踩到）。
const unresolvedCount = (value) => (Array.isArray(value) ? value.length : Number.isFinite(Number(value)) ? Number(value) : 0)

try {
    // 数据源必须按 slug 取（2026-11-29 实测）：`/mesh/status` 只描述 waker **进程自己所在**的
  // 工作区（本机是 dsh-mesh-inbox）。拿它比 dsh-mesh 会读到别人的空投影，T7 于是长期
  // WARN「还没有任何投影」——判据在跑，比的是别人。`/mesh/roles?workspace=<slug>` 才是
  // 本工作区那份投影（waker 是唯一写者）。旧版 waker 没有该端点时才退回 /mesh/status，
  // 且只有它描述的就是本工作区（或没标工作区）时才采信。
  let proj = null
  try {
    const body = await fetchJson(`${BASE}/mesh/roles?workspace=${encodeURIComponent(slug)}`, 5000)
    if (body && body.ok !== false && body.roleProjection) proj = body.roleProjection
  } catch {
    /* 旧版 waker 没有 /mesh/roles —— 走下面的 /mesh/status 兼容路径 */
  }
  if (!proj) {
    const status = await fetchJson(`${BASE}/mesh/status`, 5000)
    const fallback = status.roleProjection ?? null
    if (fallback && (!fallback.workspace || fallback.workspace === slug)) {
      proj = fallback
    } else if (fallback) {
      warn('T7', `waker 的 /mesh/status 描述的是工作区 ${fallback.workspace}，不是 ${slug}——无法核对本工作区投影（需新版 waker 提供 /mesh/roles?workspace=）`)
    }
  }

  const want = asOpaque(team.updatedAt)
  const got = asOpaque(proj?.sourceUpdatedAt)

  if (!proj) {
    warn('T7', 'waker 未提供 roleProjection（版本较旧）—— 投影比对跳过')
  } else if (!proj.pushedAt && !got) {
    warn('T7', 'waker 侧还没有任何角色投影 —— 跑一次 rotate-session --apply（或手工通告 /mesh/roles）')
  } else if (want !== got) {
    fail('T7', `角色投影过期：team.json.updatedAt=${JSON.stringify(team.updatedAt ?? null)}，waker 记录的是 ${JSON.stringify(got)} —— 重跑 rotate-session 通告，否则 waker 按旧角色投递`)
  } else if (unresolvedCount(proj.unresolved) > 0) {
    // `unresolved` 的语义（2026-11-29 核实）：waker 的 `isLive()` = `Boolean(ctx.agents.get(id))`，
    // 即「此刻是否已加载进内存」；闲置的常驻 worker 本来就不在内存里，所以会被记成 unresolved。
    // 旧判据把「未加载」当「解析不到」直接判红——常驻 worker 一闲置 T7 就永久假红。
    // 改用 /mesh/sessions/<id> 逐个复核：查无此人 / 已归档 → 真红；存在但未加载 → WARN。
    if (!Array.isArray(proj.unresolved)) {
      fail('T7', `角色投影报 ${unresolvedCount(proj.unresolved)} 个未解析 session，但形态不是 id 列表——无法逐个核实`)
    } else {
      const verdicts = await Promise.all(proj.unresolved.map(async (id) => {
        const sid = String(id)
        try {
          const res = await fetch(`${BASE}/mesh/sessions/${encodeURIComponent(sid)}`, { signal: AbortSignal.timeout(5000) })
          if (res.status === 404) return { sid, kind: 'unknown' }
          if (!res.ok) return { sid, kind: 'unprobed' }
          const body = await res.json()
          if (!body?.session) return { sid, kind: 'unknown' }
          return { sid, kind: body.session.archived === true ? 'archived' : 'idle' }
        } catch {
          return { sid, kind: 'unprobed' }
        }
      }))
      const pick = (kind) => verdicts.filter((v) => v.kind === kind).map((v) => v.sid)
      const unknown = pick('unknown')
      const archived = pick('archived')
      const idle = pick('idle')
      const unprobed = pick('unprobed')
      if (unknown.length) fail('T7', `角色投影指向 ${unknown.length} 个查不到的会话（${unknown.join(', ')}）—— team.json 可能指向已删除会话`)
      if (archived.length) fail('T7', `角色投影指向 ${archived.length} 个已归档会话（${archived.join(', ')}）—— team.json 指向了退役会话，需更新 active 会话`)
      if (idle.length) warn('T7', `角色投影里 ${idle.length} 个会话存在但当前未加载（isLive 口径，属正常闲置）：${idle.join(', ')}`)
      if (unprobed.length) warn('T7', `有 ${unprobed.length} 个会话无法核实（waker 未答或超时）：${unprobed.join(', ')}`)
    }
  }
} catch (e) {
  warn('T7', `waker 不可达，跳过角色投影比对（不算通过）：${String(e.message).slice(0, 80)}`)
}

// ── 输出 ────────────────────────────────────────────────────────────────────
const ok = fails.length === 0

if (jsonOut) {
  console.log(JSON.stringify({ ok, slug, fails, warns, memberCount: members.length }, null, 2))
} else if (mdOut) {
  console.log(`# 团队成员登记（${team.updatedAt ?? '?'}）\n`)
  console.log('| 成员 | 职位 | 汇报 | 异常升级 | 当前会话 | 说明 |')
  console.log('|---|---|---|---|---|---|')
  for (const m of members) {
    const a = (m.sessions ?? []).find((s) => s.active === true)
    console.log(`| ${m.id} | ${m.title} | ${m.reportsTo} | ${m.escalatesTo} | ${(a?.sessionId ?? '-').slice(0, 22)} | ${m.description} |`)
  }
  console.log(`\n自动生成：\`node ~/.dsh/skills/worklog/scripts/check-team.mjs --md\``)
} else {
  console.log(`check-team · 工作区 ${slug} · 成员 ${members.length} · ${ok ? 'PASS' : 'FAIL'}（FAIL ${fails.length} / WARN ${warns.length}）`)
  for (const f of fails) console.log(`  [FAIL] ${f.code} — ${f.message}`)
  for (const w of warns) console.log(`  [WARN] ${w.code} — ${w.message}`)
  if (!fails.length && !warns.length) console.log('  全部检查通过')
}

// 用 exitCode 而不是 process.exit()：2026-11-28 实测，本脚本做**两次以上成功 fetch** 后
// 调 process.exit()，在 Windows / Node 24 上必撞 libuv 断言
// `!(handle->flags & UV_HANDLE_CLOSING)`（退出码 -1073740791），进程直接崩掉。
// 崩掉的进程既不 PASS 也不 FAIL——比判红更糟，因为脚本调用方只会看到「挂了」。
// 设 exitCode 让事件循环自然收敛：实测立刻退出（0s）且不崩，退出码语义完全一致。
// 复现最小例：两次 fetch 到 127.0.0.1:8795 后 process.exit(0) → 崩；只设 exitCode → 正常。
process.exitCode = ok ? 0 : 1
