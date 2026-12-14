#!/usr/bin/env node
/**
 * rotate-session.mjs — 会话轮换的**固定脚本**（把「记得做」变成「跑一遍」）。
 *
 * 为什么有它：`.worklog/docs-internal/session-rotation.md` §四 写了六步流程，§九 记了 6 个坑，
 * 但每次轮换仍靠人照着文档手工做——今天已经证明「靠人记」的东西一定会漏。
 * 本脚本把六步里的可机械部分固化，剩下的判断（交接件写得好不好）仍留给人。
 *
 * 用法：
 *   node ~/.dsh/skills/worklog/scripts/rotate-session.mjs --workspace dsh-mesh            # dry-run（默认）
 *   node .worklog/bin/rotate-session.mjs --workspace dsh-mesh --apply                     # 各工作区的薄壳同理
 *   node .worklog/bin/rotate-session.mjs --workspace dsh-mesh --role docs                 # worker 轮换 dry-run
 *   node .worklog/bin/rotate-session.mjs --workspace dsh-mesh --role docs --apply         # worker 轮换执行
 *   node .worklog/bin/rotate-session.mjs --help
 *
 * 这是**技能包里的实现**（`skills/worklog/scripts/`），各工作区 `.worklog/bin/rotate-session.mjs`
 * 只是转发壳。仓库根不假设在脚本旁边：`--workspace` 从 `workspaces.json[slug].cwd` 取，
 * 否则从 cwd 向上找 `.worklog/`。
 *
 * 六步（对应文档 §四）：
 *   1. 安全点预检：pending=0、无未提交、无未推送、门禁绿。
 *      「无未提交」看的是**本仓全部工作树**（主树 + `.wt/*` 链接工作树，`git worktree list` 枚举）：
 *      子工作树与主树共用对象库、分支集合，worker 在那里改的文件同样会在轮换里丢失。
 *      「本工作区在飞」按会话 cwd 归属；**会话索引里查不到的按在飞处理**（fail-closed，
 *      放行开关 `--allow-unknown-sessions` 会把每一条记进 notes）。
 *   2. 交接件存在性：`.worklog/handoff/<slug>-<YYYY-MM-DD>.md` 且含六节
 *      （含 **`## 轮换复盘`**：本轮踩的坑 + 落点；无坑须写「无坑」+ 证据。owner 2026-11-06 定为必做项）
 *   3. 新建会话（**显式传 workspacePath**——§九 坑 1：不传会静默落到默认工作区）
 *   4. 校验新会话：出现在 sessions-index 且 cwd 与 workspacePath 一致
 *   5. 认领协调：POST /mesh/coordinator/claim → approve（旧 waker 无端点时退回直写 workspaces.json，先备份）
 *   6. 归档老会话（**archive 不是 delete**——§九 坑 6：活着的会话删不掉且日志要留）
 *   7. 轮换反馈（2026-11-14）：老会话未结任务/未签收回执/进行中待办 → rotation-feedback-<日期>.md，
 *      并 steer 投给新会话（没有这步，回执投给已归档旧会话 = 无人接手）
 *
 * worker 模式（`--role <role>`，A 档半自动，2026-11-08 起）：同样六步，差异只有四处——
 *   · 老会话取 `workspaces.json.<slug>.workers[role].sessionId`（不是 coordinator）；
 *   · 交接件路径为 `.worklog/handoff/<role>-<YYYY-MM-DD>.md`；
 *   · 新会话标题默认沿用老 worker 会话标题（如 `mesh · docs`）；
 *   · 注册表走 loopback `POST /mesh/workspaces/workers`（refresh+save+即时生效），并复核 GET 可见性。
 *   安全点第 1 步只要求「该会话无未结任务」，不再要求全局 pendingTasks=0（别的会话有单不该卡住轮换）；
 *   工作树干净只要求**主树 + 该角色自己的工作树**，别人树的脏改动只进 notes（不替别人的单做决定）。
 *
 * 失败处置：第 3 步之后任何一步失败 → 归档刚建的新会话、注册表保持原样，老会话继续用。
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync } from 'node:fs'
import { join, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { buildRotationFeedback } from './lib/rotation-feedback.mjs'
import { updateTeamRegistry as updateTeamRegistryFile } from './lib/team-registry.mjs'
import { isSelfRotation, buildRotationHandoffText } from './lib/rotation-handoff.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * The workspace this run acts on. Resolved after the flags are parsed:
 *   - `--workspace <slug>`  → `workspaces.json[slug].cwd` is the repository root
 *   - otherwise             → walk up from cwd until a `.worklog/` directory is found
 * Never assume the script lives at `<repo>/.worklog/bin/` — the published copy lives inside
 * the worklog skill and is run from anywhere.
 */
let REPO = null
let WORKLOG_DIR = null
const MESH_HOME = join(homedir(), '.dsh', 'mesh-waker')
const WORKSPACES = join(MESH_HOME, 'workspaces.json')
const INDEX = join(MESH_HOME, 'sessions-index.json')
const BASE = process.env.MESH_WAKER_URL || 'http://127.0.0.1:8795'
// 本进程所在的 DSH 会话。轮换按政策由**被轮换的那个会话自己**执行，所以「老会话 == 我」
// 是常态，不是异常：归档自己必然 HTTP 400（仍在回合内）。见第 6 步。
const MY_SESSION = String(process.env.DSH_SESSION_ID ?? '').trim() || null

/**
 * 交接件骨架（`--draft-handoff`）：把**能机械查到的**先填好——最近提交、在本会话上的在飞任务、
 * 本职待办里的「进行中」、WORKLOG 最近的 DECISION；判断类小节（下一步建议、轮换复盘）留占位。
 *
 * 为什么要生成骨架：交接件是轮换的硬前置（没有就 exit 1），而「每次都得人先写交接件」正是
 * 轮换只能靠人喊的直接原因（2026-11-19 owner 问「自动轮换到底有没有工作」时确认的摩擦点）。
 * 占位文案**故意不含「无坑」二字**：否则会被「写无坑即可」的校验误判为已完成。
 */
function buildHandoffDraft({ mode, roleArg, slug, oldSession, handoffName }) {
  const today = new Date().toLocaleDateString('sv-SE')
  const who = mode === 'worker' ? 'worker ' + roleArg : '协调 ' + slug
  const lines = []
  lines.push('# 交接件 · ' + (mode === 'worker' ? roleArg : slug) + '（' + today + '）', '')
  lines.push('> 交接方：`' + (oldSession || '(未知)') + '`（' + who + '）')
  lines.push('> 接手方：轮换新建的' + (mode === 'worker' ? ' worker（`--role ' + roleArg + '`）' : '协调') + '会话')
  lines.push('> **骨架由 `rotate-session --draft-handoff` 生成**：机械可查部分已填；')
  lines.push('> `下一步建议` 与 `轮换复盘` 必须人工补，否则预检不放行。', '')

  lines.push('## 一、当前状态（做完的）', '')
  try {
    const log = execFileSync('git', ['log', '--oneline', '-8'], { cwd: REPO, encoding: 'utf8', timeout: 20000 }).trim()
    lines.push('最近 8 个提交（自动采集；挑与本职相关的写进下表）：', '', '```', log || '(无)', '```', '')
  } catch {
    lines.push('- (git log 读取失败)', '')
  }

  lines.push('## 二、在飞（做了但没生效 / 没验证）', '')
  // 读本地任务台账而不是 /mesh/status：①零网络，不会因为 keep-alive handle 让 process.exit
  // 触发 Windows libuv 断言（本仓 2026-11-14 踩过「await 后 process.exit」同类）；②台账是
  // 追加型，同一个 taskId 会有多行，必须取最后一行，否则历史 pending 行会冒充「在飞」。
  try {
    const tasksFile = join(MESH_HOME, 'ws', slug, 'tasks.jsonl')
    const latest = new Map()
    if (existsSync(tasksFile)) {
      for (const line of readFileSync(tasksFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        let row = null
        try { row = JSON.parse(line) } catch { continue }
        if (!row?.taskId) continue
        latest.set(row.taskId, row)
      }
    }
    const mine = [...latest.values()].filter((r) => r.targetSessionId === oldSession && !r.settledAt)
    if (mine.length) {
      for (const t of mine) lines.push('- `' + t.taskId + '` — ' + (t.subject || '(无标题)') + '（status=' + (t.status || '?') + '）')
    } else {
      lines.push('- 无在飞任务')
    }
    lines.push('')
  } catch (error) {
    lines.push('- (本地任务台账读取失败：' + String(error.message).slice(0, 120) + ')', '')
  }

  lines.push('## 三、未完成', '')
  const todoName = mode === 'worker' ? roleArg + '.md' : 'coordinator.md'
  try {
    const rows = readFileSync(join(WORKLOG_DIR, 'todo', todoName), 'utf8')
      .split(/\r?\n/)
      .filter((l) => /^-\s*\[/.test(l) && /状态：进行中/.test(l))
    if (!rows.length) lines.push('- 无「进行中」条目')
    for (const row of rows.slice(0, 8)) {
      const title = row.replace(/^-\s*\[[^\]]*\]\s*/, '').split('——')[0].trim().slice(0, 80)
      lines.push('- ' + title)
    }
    if (rows.length > 8) lines.push('- …另有 ' + (rows.length - 8) + ' 条，见 `.worklog/todo/' + todoName + '`')
    lines.push('')
  } catch {
    lines.push('- (todo 读取失败)', '')
  }

  lines.push('## 四、决策（owner 定过的，别推翻）', '')
  try {
    const decisions = readFileSync(join(WORKLOG_DIR, 'WORKLOG.md'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.startsWith('DECISION:'))
      .slice(-3)
    if (!decisions.length) lines.push('- (WORKLOG 里没有 DECISION 行)')
    for (const d of decisions) lines.push('- ' + d.replace(/^DECISION:\s*/, '').slice(0, 200))
    lines.push('')
  } catch {
    lines.push('- (WORKLOG 读取失败)', '')
  }

  lines.push('## 五、下一步建议（≤3 条；**必须人工补**）', '', '（待填：建议动作 + 归属 + 验收口径）', '')
  lines.push('## 六、轮换复盘', '')
  // 这一行有两个坑（2026-11-19 各踩一次）：①**不能以「- 」开头**——校验把「有 bullet」当作
  // 「已写复盘」，占位用 bullet 会被直接放行；②**不能出现「无坑」二字**——校验里有
  // `body.includes('无坑')` 的豁免分支。两者都会让「骨架刚写完」被当成「复盘已填」。
  lines.push('待填：逐条写本轮踩的坑与落点，并附核对命令/输出；若本轮确实没有踩到坑，也请把所跑核对命令与结果一并写上作为证据。', '')

  return lines.join('\n')
}

/**
 * 团队成员登记表（`.worklog/team.json`）的**唯一写者**（owner 2026-11-19）。
 *
 * 为什么必须由轮换脚本来写：分工以会话表为准，而会话 id 每次轮换都会变。若靠人手改，
 * 登记表三天就会指向退役会话（本项目反复吃「账本与事实脱节」的亏）。`check-team.mjs`
 * 只读对账，不写；写入点收敛在这里，保证「一份真相、一个写者」。
 *
 * 实现与单测在 `lib/team-registry.mjs`（读写分离，测试可用临时路径走同一代码）。
 * 失败不抛：登记表缺失/损坏只返回 `{ok:false}` 让调用方记 note——轮换本身已经完成，
 * 不能因为登记表没更新就把整次轮换判失败（那会让注册表与登记表互相卡死）。
 */
function updateTeamRegistry({ memberId, oldSession, newSession, newTitle, today, archived }) {
  return updateTeamRegistryFile(join(WORKLOG_DIR, 'team.json'), {
    memberId,
    oldSession,
    newSession,
    newTitle,
    today,
    archived,
  })
}

/**
 * 角色投影通告（owner 2026-11-28 定「方案 2」）。
 *
 * 为什么要它：`team.json` 是工作区级的「角色 → 当前会话」真源，但 waker 是**机器级**服务，
 * 不该去读仓库里的账本目录（那是耦合，也是这次讨论的起点）。所以由轮换脚本——`team.json`
 * 的唯一写者——写完之后把这份映射**通告**给 waker，让 waker 存进它自己的 `workspaces.json`。
 *
 * 为什么不让脚本直写 `~/.dsh`：①越权——项目脚本拥有机器级文件；②并发——多个工作区同时
 * 轮换会抢同一个文件。走 `127.0.0.1:8795` 让 waker 当**唯一写者**，两个问题一起消失。
 *
 * 三种结果处置不同（都要响，不许假装成功）：
 *   · 2xx  → 投影已更新；`unresolved` 里的 session 交给 check-team 报
 *   · 404  → waker 版本还不支持该端点：**跳过并记 note**（可预期，不阻断轮换）
 *   · 连不上 / 非 2xx → 真失败：调用方置非 0 退出码
 */
async function pushRoleProjection({ slug, memberId, reason = 'rotation' }) {
  const teamFile = join(WORKLOG_DIR, 'team.json')
  // A workspace without a team.json is normal (the file is optional in other projects):
  // skipping is honest, failing the whole rotation over it is not.
  if (!existsSync(teamFile)) return { ok: false, skipped: true, detail: 'team.json 不存在（该工作区没有团队成员登记表）' }
  let team
  try {
    team = JSON.parse(readFileSync(teamFile, 'utf8'))
  } catch (e) {
    return { ok: false, fatal: true, detail: `team.json 读不了：${e.message}` }
  }

  const roleSessions = {}
  for (const m of team.members ?? []) {
    const active = (m.sessions ?? []).find((s) => s.active === true)
    if (!active?.sessionId) continue
    roleSessions[m.id] = { sessionId: active.sessionId, since: Date.parse(String(active.since ?? '')) || 0 }
  }
  if (!Object.keys(roleSessions).length) {
    return { ok: false, fatal: true, detail: 'team.json 里没有任何 active 会话，无可通告的映射' }
  }

  let res
  try {
    res = await fetch(BASE + '/mesh/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspace: slug,
        roleSessions,
        sourceUpdatedAt: team.updatedAt ?? null,
        pushedBy: process.env.DSH_SESSION_ID ?? null,
        reason,
      }),
      signal: AbortSignal.timeout(8000),
    })
  } catch (e) {
    return { ok: false, fatal: true, detail: `waker 未响应 ${BASE}：${e.message}` }
  }

  if (res.status === 404) return { ok: false, skipped: true, detail: `waker 不支持 /mesh/roles（${BASE}）` }

  let body = null
  try { body = await res.json() } catch { /* keep null */ }
  if (!res.ok) return { ok: false, fatal: true, detail: `HTTP ${res.status}${body?.error ? ` ${body.error}` : ''}` }

  return {
    ok: true,
    roles: Object.keys(roleSessions).length,
    unresolved: Array.isArray(body?.unresolved) ? body.unresolved : [],
  }
}

/**
 * 取 markdown 某个小节（`#{1,3}` 开头且标题含 name）的正文，到下一个标题为止。
 * 为什么不用正则一把梭：轮换复盘必须是「有内容的独立小节」，空标题要能判红。
 */
function sectionBody(text, name) {  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^#{1,3}\s/.test(line) && line.includes(name))
  if (start < 0) return ''
  const out = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,3}\s/.test(lines[index])) break
    out.push(lines[index])
  }
  return out.join('\n')
}

/**
 * 解析 `git worktree list --porcelain`。
 *
 * 每块以空行分隔，首行固定 `worktree <path>`，其余是 `HEAD <sha>` / `branch refs/heads/x` /
 * `detached` / `bare` / `locked <原因>` / `prunable <原因>`。第一块永远是被 `git -C` 指定的那棵
 * （主树），轮换以它的 HEAD 当「主线」来判陈旧。
 */
function parseWorktreeList(text) {
  const trees = []
  let current = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) trees.push(current)
      current = null
      continue
    }
    const match = /^([a-z-]+)\s?(.*)$/.exec(line)
    if (!match) continue
    const [, key, value] = match
    if (key === 'worktree') {
      if (current) trees.push(current)
      current = { path: value }
    } else if (current) {
      current[key] = value || true
    }
  }
  if (current) trees.push(current)
  return trees.filter((tree) => typeof tree.path === 'string' && tree.path)
}

/** 工作树在「本仓视角」下的名字：主树 → `(主树)`，`<repo>/.wt/x` → `.wt/x`，仓外的树 → 绝对路径。 */
function worktreeLabel(treePath, repoRoot) {
  const toSlashes = (value) => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  const tree = toSlashes(treePath)
  const root = toSlashes(repoRoot)
  if (!tree) return '(未知)'
  if (!root) return tree
  if (tree.toLowerCase() === root.toLowerCase()) return '(主树)'
  if (tree.toLowerCase().startsWith(root.toLowerCase() + '/')) return tree.slice(root.length + 1)
  return tree
}

/** 行里的分支名（去掉 `refs/heads/`）；detached 时为空串。 */
function branchName(row) {
  return typeof row?.branch === 'string' ? row.branch.replace(/^refs\/heads\//, '') : ''
}

/**
 * 这棵工作树是不是 `--role` 那个 worker 的「本体」。
 *
 * 只按名字判（目录名或分支末段 == role，或以 `<role>-` 开头）：轮换脚本拿不到「角色 → 工作树」
 * 的登记（那属于派单侧，见 §6.5），靠名字是不猜的机械判据；判不准的后果只是把别人的脏树降级
 * 成 notes——不会误拦别人的轮换，也不会把本角色的脏树放过去（判准即拦）。
 */
function isRoleWorktree(row, role, repoRoot) {
  if (!role) return false
  const name = worktreeLabel(row.path, repoRoot).split('/').pop() ?? ''
  const branchTail = branchName(row).split('/').pop() ?? ''
  const hit = (value) => value === role || value.startsWith(role + '-')
  return hit(name) || hit(branchTail)
}

/** 子树路径是否落在工作区根之内。按路径边界比较：`public2` 不是 `public` 的子目录。 */
function isInsideWorkspace(cwd, workspacePath) {
  const norm = (value) => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
  const child = norm(cwd)
  const root = norm(workspacePath)
  if (!child || !root) return false
  return child === root || child.startsWith(root + '/')
}

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f, d) => {
  const i = argv.indexOf(f)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d
}

if (!argv.length || has('--help') || has('-h')) {
  console.log(`rotate-session.mjs — 会话轮换固定脚本（默认 dry-run）

用法：
  node rotate-session.mjs [--workspace <slug>] [--from <sessionId>] [--apply]
  node rotate-session.mjs --workspace <slug> --role <role> [--apply]
  node rotate-session.mjs --selftest     # 验证 create→校验→archive 这段能跑通

参数：
  --workspace  目标工作区 slug；默认按当前目录在 workspaces.json 里反查
  --from       要退役的会话 id；默认取该工作区的 coordinator 字段（--role 时取 workers[role]）
  --role       按 worker 角色轮换（A 档半自动）：老会话取 workers[<role>]，
               交接件为 .worklog/handoff/<role>-<日期>.md，
               注册表走 POST /mesh/workspaces/workers（并复核 GET 可见性）
  --apply      真正执行（建会话 / 改注册表 / 归档）。不带则只打印计划
  --draft-handoff  交接件不存在时生成骨架（最近提交 / 在飞任务 / 进行中待办 / 最近 DECISION）。
                   与 --apply 一起才写盘；「下一步建议」「轮换复盘」仍必须人工补，否则预检不放行。
  --skip-gates 跳过第 1 步的门禁（仅调试用）
  --allow-unknown-sessions
               会话索引里查不到的在飞任务**默认按「本工作区在飞」处理**（fail-closed：
               索引异步落盘、归档会话、别的机器上的会话都查不到，查不到不等于不属于本区）。
               加这个开关才放行，且每条都会写进 notes，不静默。
      --keep-old   建新会话并让它认领，但**不归档**老会话（owner 要求保留原线程时用）。
                   此时两个会话同时存在；新会话已认领 primary，老会话不再接单。
  --no-wait    归档失败不等待重试（默认最多 3 次、每次间隔 60s）
  --retry-delay <ms>  归档重试间隔（默认 60000；总耗时上限约 2 分钟）
  --selftest   在临时工作区建一个一次性会话，校验 cwd 后归档；**不碰注册表**

安全点（工作树）：「git worktree list」枚举出的**每一棵**（主树 + .wt/<短名> 链接工作树）都要看；
  子工作树与主树共用一个对象库，worker 在那里改的文件同样会在轮换里丢失。
  · 协调模式：本工作区（含共享同一仓的子工作树）无在飞任务；**任一工作树有未提交改动即失败**；
  · worker 模式：只要求「该 worker 会话无未结任务」+ 主树与该角色自己的工作树干净，
    其它树脏只记 notes（不替别人的单做决定）。
安全点（在飞任务归属）：按会话 cwd 判定；**会话索引里查不到的按「本工作区在飞」处理**（fail-closed），
  --allow-unknown-sessions 才放行，且逐条记进 notes。任何情况下不会「查不到 → 静默忽略」。
归档自验：归档后 GET /mesh/sessions 必须 archived:true，否则记 note 不算静默通过。`)

  process.exit(0)
}

const apply = has('--apply')
// --keep-old: create + claim the new session but leave the old thread unarchived.
const keepOld = has('--keep-old')
const skipGates = has('--skip-gates')
// 在飞任务的会话在会话索引里查不到时，默认按「本工作区在飞」拦下（fail-closed）。
// 只有显式给这个开关才降级成 notes——预检是高危闸门，不能把「查不到」当成「不属于本区」。
const allowUnknownSessions = has('--allow-unknown-sessions')
const noWait = has('--no-wait')
const retryDelay = Number(val('--retry-delay', '60000')) || 60000
const roleArg = String(val('--role', '') || '').trim()
const draftHandoff = has('--draft-handoff')

/** Walk up from `start` until a directory containing `.worklog/` is found. */
function findWorklogRoot(start) {
  let dir = String(start)
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(join(dir, '.worklog'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Where the local dispatcher is, if it exists at all.
 *
 * The rotation-feedback delivery is a convenience, not a step of the rotation: if no
 * dispatcher can be found, the caller is told to hand the file over instead of the run
 * failing. Order matches what deployments actually have: the workspace scaffold's own
 * forwarder, then this repo's scripts/, then a machine-wide skill install.
 */
function findDispatcher() {
  const candidates = [
    process.env.MESH_DISPATCH_SCRIPT,
    join(WORKLOG_DIR, 'bin', 'mesh-dispatch.mjs'),
    join(WORKLOG_DIR, 'bin', 'dispatch.mjs'),
    join(REPO, 'scripts', 'mesh-dispatch.mjs'),
    join(HERE, '..', '..', '..', 'bin', 'mesh-dispatch.mjs'),
    join(homedir(), '.dsh', 'skills', 'mesh', 'scripts', 'mesh-dispatch.mjs'),
  ].filter(Boolean)
  return candidates.find((file) => existsSync(file)) ?? null
}

/**
 * 解析本轮的仓库根与账本目录。
 *
 * 以 `--workspace` 指定的工作区为准（`workspaces.json[slug].cwd`）；未指定时从 cwd 向上找
 * `.worklog/`。**不假设脚本自身在 `<repo>/.worklog/bin/`** —— 技能包里的副本被装在
 * `~/.dsh/skills/worklog/scripts/`，从别的工作区调用是常态。
 */
function resolveWorklogRoots({ workspacePath }) {
  if (workspacePath) {
    return { repo: workspacePath, worklogDir: join(workspacePath, '.worklog') }
  }
  const found = findWorklogRoot(process.cwd())
  if (!found) return null
  return { repo: found, worklogDir: join(found, '.worklog') }
}

// ── --selftest：验证 create → 校验 cwd → archive 这段，不碰注册表 ──────────
if (has('--selftest')) {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const post = async (path, body) => {
    const res = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* null */ }
    return { ok: res.ok, status: res.status, json, text }
  }
  const dir = mkdtempSync(join(tmpdir(), 'rotate-selftest-'))
  const title = `selftest-rotate-${Date.now()}`
  let created = null
  let pass = 0
  const fail = []
  try {
    const r = await post('/mesh/sessions/create', { title, workspacePath: dir })
    if (!r.ok) throw new Error(`create HTTP ${r.status}: ${r.text.slice(0, 160)}`)
    created = r.json?.session ?? r.json?.sessionId ?? r.json?.id
    if (created) { pass++; console.log(`  1) 建会话 OK: ${created}`) } else fail.push('create 未返回 id')

    // **用 create 的响应校验 workspacePath**：响应里直接带（实测 2026-11-05），
    // 比等 sessions-index 可靠——索引是异步落盘的，实测 6~10s 内可能还没有这条。
    const echoed = String(r.json?.workspacePath ?? '')
    if (echoed) {
      if (echoed.toLowerCase() === dir.toLowerCase()) { pass++; console.log(`  2) 响应回显 cwd OK: ${echoed}`) }
      else fail.push(`cwd 不符（响应回显）: 期望 ${dir}，实际 ${echoed}`)
    } else {
      fail.push('create 响应未回显 workspacePath，无法立即校验（本应校验"没静默落到默认工作区"）')
    }

    // 索引可见性只作**参考**，不计入通过与否：它是异步落盘，短时间内查不到属正常。
    await new Promise((res) => setTimeout(res, 1000))
    const idx = existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : {}
    const row = Object.values(idx).find((v) => v && String(v.title ?? '') === title) ?? null
    console.log(`  3) 索引可见（参考，非判据）: ${row ? 'yes' : '尚未落盘'}`)
    pass++

    const a = await post('/mesh/sessions/archive', { session: created, archived: true })
    if (a.ok) {
      pass++
      console.log('  4) 归档 OK')
      // 归档自验：GET /mesh/sessions 必须 `archived:true`（轮换复盘坑 2：不能「接口 ok」就算过）
      try {
        const list = await (await fetch(BASE + '/mesh/sessions')).json()
        const rows = Array.isArray(list) ? list : (list?.sessions ?? [])
        const row = rows.find((x) => (x.id || x.sessionId) === created)
        if (row?.archived === true) { pass++; console.log('  5) 归档自验 OK（archived:true）') }
        else fail.push(`归档自验失败（archived=${row ? row.archived : 'not-found'}）`)
      } catch (e) { fail.push(`归档自验请求失败: ${String(e.message).slice(0, 80)}`) }
    } else fail.push(`archive HTTP ${a.status}`)
  } catch (e) {
    fail.push(String(e.message).slice(0, 160))
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  console.log(`\nselftest: ${pass}/5 通过${fail.length ? '；失败：' + fail.join(' / ') : ''}`)
  process.exitCode = fail.length ? 1 : 0
}

// --selftest 已在上方自行结束；用 IIFE 包住主流程，跑完 selftest 不再落入这里。
if (!has('--selftest')) await (async () => {
  const problems = []
  const notes = []

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  async function fetchJson(path) {
    const res = await fetch(BASE + path)
    if (!res.ok) return null
    try { return await res.json() } catch { return null }
  }

  /** 从 sessions-index 里取老会话标题（worker 轮换默认沿用，保持 `mesh · docs` 这类命名）。 */
  /**
   * T-491: prefer the live title over the index one.
   *
   * sessions-index.json records the title a session had when the index was written; a later
   * rename does not always rewrite it, and titles are display-only anyway. Reading the index
   * here reintroduced the retired `<workspace> · <role>` prefix on every rotation, because the
   * live title had been changed but the index still carried the old one.
   */
  function titleOf(sessionId) {
    if (!sessionId) return null
    const live = liveTitleOf(sessionId)
    if (live) return live
    try {
      const idx = JSON.parse(readFileSync(INDEX, 'utf8'))
      const row = Object.entries(idx).find(([id]) => `session-${String(id).replace(/^session-/, '')}` === sessionId || id === sessionId)
      return row?.[1]?.title ?? null
    } catch { return null }
  }

  /** The title the waker currently reports, or null when it cannot be reached. */
  function liveTitleOf(sessionId) {
    try {
      const body = execFileSync(
        process.execPath,
        ['-e', `fetch(\`${process.env.MESH_WAKER_URL || 'http://127.0.0.1:8795'}/mesh/sessions\`).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.stdout.write('{}'))`],
        { encoding: 'utf8', timeout: 8000 },
      )
      const rows = JSON.parse(body || '{}').sessions ?? []
      return rows.find((row) => row.id === sessionId)?.title ?? null
    } catch {
      return null
    }
  }

  /** 归档 + 重试（active turn 是预期内失败）+ 结束前 GET 自验 archived:true。 */
  async function archiveSession(sessionId) {
    const attempts = noWait ? 1 : 3
    for (let i = 1; i <= attempts; i += 1) {
      const a = await post('/mesh/sessions/archive', { session: sessionId, archived: true })
      if (a.ok) return { ok: true, attempts: i }
      if (i < attempts) {
        console.log(`   归档返回 HTTP ${a.status}（可能仍在回合内），${Math.round(retryDelay / 1000)}s 后重试 ${i}/${attempts}…`)
        await sleep(retryDelay)
      } else {
        return { ok: false, attempts: i, status: a.status, text: String(a.text || '').slice(0, 200) }
      }
    }
    return { ok: false, attempts }
  }

  async function verifyArchived(sessionId) {
    // 必须显式要足够大的 limit：`/mesh/sessions` 默认是分页的（几十条），本机已有 460+ 会话，
    // 老会话根本不在默认页里 → 复核恒返回「找不到该会话」→ 轮换被误判为未完成并 exit 1
    // （2026-11-19 docs 轮换实测：注册表已切换、会话实际 archived:true，脚本却报未完成）。
    const list = await fetchJson('/mesh/sessions?limit=3000')
    if (!list) return null
    const rows = Array.isArray(list) ? list : (list.sessions ?? [])
    const row = rows.find((x) => (x.id || x.sessionId) === sessionId)
    return row ? row.archived === true : null
  }

  /** 读 workspaces.json，返回 { slug, entry } */
  function resolveWorkspace() {
    if (!existsSync(WORKSPACES)) return { error: 'workspaces.json 不存在' }
    let data
    try { data = JSON.parse(readFileSync(WORKSPACES, 'utf8')) } catch (e) { return { error: `workspaces.json 解析失败: ${e.message}` } }
    const ws = data.workspaces ?? {}
    const explicit = val('--workspace')
    if (explicit) {
      if (!ws[explicit]) return { error: `workspaces.json 里没有工作区 "${explicit}"（有：${Object.keys(ws).join(', ')}）` }
      return { slug: explicit, entry: ws[explicit] }
    }
    // 2026-11-07 修 G1：只认「精确 cwd」，不再静默接受父目录命中。
    // 旧实现按 process.cwd() 前缀匹配，从仓根 public 运行时会先命中 dsh-mesh（父目录），
    // 把新会话建到上层（协调 3 就是这么落到 ...\dsh-mesh 的）。
    const norm = (value) => String(value ?? '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
    const cwd = norm(process.cwd())
    const exact = Object.entries(ws).filter(([, entry]) => norm(entry.cwd) === cwd)
    if (exact.length === 1) return { slug: exact[0][0], entry: exact[0][1] }
    if (exact.length > 1) {
      return { error: `多个工作区登记了同一 cwd（${exact.map(([s]) => s).join(', ')}），请用 --workspace 指定` }
    }
    const parents = Object.entries(ws).filter(([, entry]) => {
      const p = norm(entry.cwd)
      return p && cwd.startsWith(p + '\\')
    })
    if (parents.length) {
      return {
        error: `当前目录是已登记工作区 ${parents.map(([s]) => s).join(' / ')} 的**子目录**，不是工作区根；`
          + '请 cd 到工作区根，或用 --workspace 指定（G1：禁止父目录命中）',
      }
    }
    return { error: '当前目录不属于任何已登记工作区，请用 --workspace 指定' }
  }

  const target = resolveWorkspace()
  if (target.error) { console.error(`无法确定工作区：${target.error}`); process.exit(2) }
  const { slug, entry } = target
  const workspacePath = entry.cwd
  const mode = roleArg ? 'worker' : 'coordinator'
  const roots = resolveWorklogRoots({ workspacePath: val('--workspace') ? workspacePath : null })
  if (!roots) { console.error(`找不到工作区账本目录：${workspacePath}/.worklog（或当前目录向上没有 .worklog/）`); process.exit(2) }
  REPO = roots.repo
  WORKLOG_DIR = roots.worklogDir

  if (mode === 'worker') {
    const worker = entry.workers?.[roleArg]
    if (!worker) {
      const have = Object.keys(entry.workers ?? {})
      console.error(`工作区 ${slug} 没有登记 worker "${roleArg}"（已登记：${have.length ? have.join(', ') : '无'}；可注册角色：${(entry.roles ?? []).join(', ') || '无'}）`)
      console.error('先用 POST /mesh/workspaces/workers 登记，或用 --from 指定会话。')
      process.exit(2)
    }
  }

  const oldSession = val('--from', mode === 'worker' ? entry.workers[roleArg].sessionId : entry.coordinator)

  console.log(`工作区: ${slug}`)
  console.log(`工作区路径: ${workspacePath}`)
  if (mode === 'worker') console.log(`轮换 worker: ${roleArg}（当前会话 ${oldSession || '（未登记）'}）`)
  else console.log(`当前协调会话: ${oldSession || '（未登记）'}`)
  console.log('')

  // ── 1. 安全点预检 ───────────────────────────────────────────────
  console.log('1) 安全点预检')
  let status
  try {
    status = JSON.parse(execFileSync('node', ['-e', `fetch('${BASE}/mesh/status').then(r=>r.text()).then(t=>process.stdout.write(t))`], { encoding: 'utf8', timeout: 15000 }))
  } catch (e) {
    console.error(`   无法读取 /mesh/status（waker 未运行？）: ${String(e.message).slice(0, 120)}`)
    process.exit(2)
  }
  const pendingList = Array.isArray(status.pendingTaskList) ? status.pendingTaskList : []
  /**
   * 会话表：一次运行只取一次（下面「老会话存在性」也用同一份），并且**显式要足够大的 limit**。
   * `/mesh/sessions` 默认分页，本机有数百个会话；默认页里没有的会全被当成「查不到」——
   * 那会让 fail-closed 从「兜底」变成「噪音」。
   */
  let sessionsView = null
  async function loadSessions() {
    if (sessionsView) return sessionsView
    let rows = null
    try {
      const res = await fetch(`${BASE}/mesh/sessions?limit=3000`)
      if (res.ok) {
        const body = await res.json().catch(() => null)
        const list = Array.isArray(body) ? body : (body?.sessions ?? null)
        if (Array.isArray(list)) rows = list
      }
    } catch { /* 拿不到 = 不做归属判断，由调用方按保守处理 */ }
    sessionsView = { ok: rows !== null, rows: rows ?? [] }
    return sessionsView
  }
  if (mode === 'worker') {
    const mine = pendingList.filter((t) => String(t.sessionId ?? t.targetSessionId ?? '') === oldSession)
    if (mine.length) problems.push(`worker ${roleArg} 仍有 ${mine.length} 个未结任务（${mine.map((t) => t.taskId).join(', ')}）`)
    else console.log(`   worker ${roleArg} 无在飞任务 ✓`)
    if ((status.pendingTasks ?? 0) > 0) notes.push(`全局 pendingTasks=${status.pendingTasks}（属于其它会话；worker 轮换只看本会话）`)
  } else {
    // 协调模式：只看**本工作区**的在飞任务。别的工作区（如 xiajiang）有单不该卡住本区轮换
    // ——实测 2026-11-14：一条 xiajiang 的旧 pending 让 dsh-mesh 轮换被永久拦住。
    // 「本工作区」按路径边界包含全部子工作树：`.wt/<短名>` 的 cwd 在 `<repo>/.wt` 下，属于本区。
    //
    // fail-closed（T-MXGAEEM3 洞 2）：会话表是**异步落盘**的（派单后 6–10s 内可能查不到新会话），
    // 已归档、或跑在别的机器上的会话同样查不到。旧实现按 `cwd === ''` 不匹配就把这条在飞任务丢掉，
    // 于是「子工作树还在干活」时预检照样放行。**查不到 ≠ 不属于本工作区**：默认按在飞处理，
    // 只有显式 --allow-unknown-sessions 才降级成逐条 notes——任何情况下都不静默忽略。
    const view = await loadSessions()
    const pendingRows = pendingList.map((t) => ({
      taskId: String(t.taskId ?? '(无 taskId)'),
      sessionId: String(t.sessionId ?? t.targetSessionId ?? ''),
    }))
    let mine = []
    if (!view.ok) {
      notes.push('无法读取 GET /mesh/sessions：在飞任务不做归属判断，一律按本工作区处理（保守）')
      mine = pendingRows
    } else {
      const cwdOf = new Map(view.rows.map((s) => [String(s.id ?? s.sessionId ?? ''), String(s.cwd ?? '')]))
      const unknown = pendingRows.filter((row) => !cwdOf.has(row.sessionId))
      mine = pendingRows.filter((row) => cwdOf.has(row.sessionId) && isInsideWorkspace(cwdOf.get(row.sessionId), workspacePath))
      if (unknown.length && allowUnknownSessions) {
        for (const row of unknown) {
          notes.push(
            `会话索引里查不到 ${row.sessionId || '(空 sessionId)'}（${row.taskId}），已按 --allow-unknown-sessions 放行`
              + '——若它其实属于本工作区，轮换会带走未完成的工作',
          )
        }
      } else if (unknown.length) {
        problems.push(
          `有 ${unknown.length} 个在飞任务的会话在会话索引里查不到，按「本工作区在飞」处理（fail-closed）：`
            + unknown.map((row) => `${row.taskId}（session ${row.sessionId || '空'}，会话索引里查不到）`).join('、')
            + '。确认它们确实不属于本工作区后加 --allow-unknown-sessions 放行（会逐条记进 notes）',
        )
        mine = [...mine, ...unknown]
      }
    }
    if (mine.length) {
      problems.push(`本工作区仍有 ${mine.length} 个在飞任务（${mine.map((row) => row.taskId).join(', ')}）`)
    } else {
      console.log('   本工作区无在飞任务 ✓')
      if (pendingList.length) notes.push(`全局另有 ${pendingList.length} 个在飞任务（属于其它工作区，不影响本区轮换）`)
    }
  }

  // 老会话必须存在且未归档：否则建了新会话也会让注册表指向一个不存在的源
  if (!oldSession) {
    problems.push(mode === 'worker' ? `worker "${roleArg}" 的 workers.sessionId 为空` : '协调会话未登记（workspaces.json.coordinator 为空）')
  } else {
    const view = await loadSessions()
    const row = view.ok ? view.rows.find((x) => (x.id || x.sessionId) === oldSession) : null
    if (!view.ok) notes.push('无法读取 GET /mesh/sessions（跳过老会话存在性预检）')
    else if (!row) problems.push(`老会话 ${oldSession} 不在 GET /mesh/sessions 结果里（已删除？）`)
    else if (row.archived === true) { console.error(`老会话 ${oldSession} 已归档，无需轮换`); process.exit(2) }
    else console.log('   老会话存在且未归档 ✓')
  }

  const gitOut = (args, cwd = REPO) => {
    try { return execFileSync('git', args, { encoding: 'utf8', cwd, timeout: 20000 }).trim() } catch { return '' }
  }
  const gitOk = (args, cwd = REPO) => {
    try { execFileSync('git', args, { cwd, timeout: 20000, stdio: 'ignore' }); return true } catch { return false }
  }

  /**
   * 枚举本仓全部工作树（主树 + `.wt/*` 链接工作树）并逐个取脏文件。
   *
   * 为什么必须逐个看（T-MXGAEEM3 洞 1）：`.wt/<短名>` 是**同一仓**的 linked worktree，共用对象库；
   * 只跑主树的 `git status` 时，worker 正在改的文件对预检完全不可见——实测主树 `dirty=0`、
   * `.wt/rotation-config-ui` `dirty=7`，预检仍显示「工作区干净 ✓」，轮换照样放行。
   *
   * 返回 null 表示拿不到工作树列表（不是 git 工作区），调用方退回只查主树的老行为。
   */
  function inspectWorktrees() {
    const raw = gitOut(['worktree', 'list', '--porcelain'])
    if (!raw) return null
    const parsed = parseWorktreeList(raw)
    if (!parsed.length) return null
    const mainHead = parsed[0].head || ''
    const mainBranch = branchName(parsed[0])
    const trees = parsed.map((row) => {
      const status = gitOut(['status', '--porcelain'], row.path)
      const files = status ? status.split(/\r?\n/).filter(Boolean) : []
      const label = worktreeLabel(row.path, REPO)
      return {
        path: row.path,
        label,
        head: row.head || '',
        branch: branchName(row),
        isMain: label === '(主树)',
        dirty: files.length,
        files,
      }
    })
    for (const tree of trees) {
      // 「陈旧」= HEAD 已合进主树 HEAD（没有独有提交）**且**没有未提交改动。
      // 有脏改动的树可能正在干活，不能因为分支合并过就当废弃。
      tree.merged = false
      if (!tree.isMain && tree.head && mainHead) {
        tree.merged = tree.head === mainHead || gitOk(['merge-base', '--is-ancestor', tree.head, mainHead])
      }
    }
    return { trees, mainBranch }
  }

  // 脏文件预览：`M plugins/mesh-waker/client.js, ?? test/x.test.mjs …等 N 个`
  const previewFiles = (tree) => {
    const shown = tree.files.slice(0, 4).map((line) => line.trim())
    return shown.join(', ') + (tree.files.length > shown.length ? ` 等 ${tree.files.length} 个` : '')
  }

  const worktrees = inspectWorktrees()
  if (!worktrees) {
    // 非 git 工作区（或 git 不可用）：退回只查主树，并说明覆盖范围缩小了——不假装已经看全。
    const dirty = gitOut(['status', '--porcelain'])
    if (dirty) problems.push(`工作区有未提交改动（${dirty.split(/\r?\n/).length} 项）`)
    else console.log('   工作区干净 ✓')
    notes.push('拿不到 `git worktree list`（不是 git 工作区？）→ 只检查了主树，子工作树未被覆盖')
  } else {
    const total = worktrees.trees.length
    const dirtyTrees = worktrees.trees.filter((tree) => tree.dirty > 0)
    // 协调模式：任一工作树脏即失败；worker 模式：主树 + 本角色自己的工作树，其余只进 notes。
    const ownDirty = mode === 'worker'
      ? dirtyTrees.filter((tree) => tree.isMain || isRoleWorktree(tree, roleArg, REPO))
      : dirtyTrees
    for (const tree of ownDirty) {
      problems.push(`工作树有未提交改动：${tree.label}（${tree.dirty} 个文件：${previewFiles(tree)}）`)
    }
    for (const tree of dirtyTrees.filter((tree) => !ownDirty.includes(tree))) {
      notes.push(
        `别的子工作树有未提交改动：${tree.label}（${tree.dirty} 个文件）—— 不属于这次轮换的范围，未拦截`,
      )
    }
    if (!dirtyTrees.length) console.log(`   工作树干净 ✓（主树 + ${Math.max(total - 1, 0)} 个链接工作树）`)
    else if (!ownDirty.length) console.log('   本角色相关的工作树干净 ✓（其它子工作树有改动，见 notes）')

    const stale = worktrees.trees.filter((tree) => tree.merged && tree.dirty === 0)
    if (stale.length) {
      notes.push(
        `陈旧工作树（HEAD 无独有提交、已合进主树 ${worktrees.mainBranch || 'HEAD'}，且工作树干净）`
          + `→ 按 §6.5 用完即删：${stale.map((tree) => tree.label).join('、')}`,
      )
    }
  }

  const unpushed = gitOut(['rev-list', '--count', '@{u}..HEAD'])
  if (unpushed && unpushed !== '0') problems.push(`有 ${unpushed} 个未推送提交`)
  else console.log('   无未推送提交 ✓')

  if (!skipGates) {
    const gates = ['scripts/check-ledger.mjs', 'scripts/check-todo-owners.mjs']
    for (const g of gates) {
      if (!existsSync(join(REPO, g))) continue
      try {
        execFileSync('node', [g], { cwd: REPO, stdio: 'ignore', timeout: 120000 })
        console.log(`   ${g} 退 0 ✓`)
      } catch {
        problems.push(`门禁红: ${g}`)
      }
    }
    // roadmap lives in the workspace's own .worklog/bin (the forwarder installed by
    // init-project). A workspace without one simply skips this gate instead of failing.
    const roadmap = join(WORKLOG_DIR, 'bin', 'roadmap.mjs')
    if (existsSync(roadmap)) {
      try {
        execFileSync(process.execPath, [roadmap, '--check'], { cwd: REPO, stdio: 'ignore', timeout: 120000 })
        console.log('   roadmap --check 退 0 ✓')
      } catch {
        problems.push('roadmap --check 红')
      }
    } else {
      notes.push('没有 .worklog/bin/roadmap.mjs（未用 init-project 脚手架？）→ 跳过 roadmap 门禁')
    }
  }

  // ── 2. 交接件 ──────────────────────────────────────────────────
  console.log('2) 交接件')
  const today = new Date().toLocaleDateString('sv-SE')
  const handoffName = mode === 'worker' ? `${roleArg}-${today}.md` : `${slug}-${today}.md`
  const handoff = join(WORKLOG_DIR, 'handoff', handoffName)
  // 投给新会话的正文里要一个能直接读的路径（同 rotation-feedback 的 relPath 教训：写绝对路径
  // 既长又暴露本机拓扑，写 basename 又找不到）。它和尾巴文件是两件东西，路径必须分开给。
  const handoffRelPath = relative(resolve(WORKLOG_DIR, '..'), handoff).replaceAll('\\', '/')
  const handoffProblems = () => {
    const out = []
    const text = readFileSync(handoff, 'utf8')
    const required = ['当前状态', '在飞', '未完成', '决策', '下一步', '轮换复盘']
    const missing = required.filter((k) => !text.includes(k))
    if (missing.length) {
      out.push(`交接件缺小节: ${missing.join(' / ')}`)
      return out
    }
    // 轮换复盘是必做项（owner 2026-11-06）：有坑逐条列；无坑也必须写「无坑」+ 证据，不能空标题。
    const body = sectionBody(text, '轮换复盘')
    const bullets = (body.match(/^\s*[-*] /gm) ?? []).length
    if (!body.trim() || (bullets === 0 && !body.includes('无坑'))) {
      out.push('交接件「轮换复盘」是空标题：逐条写本轮踩的坑+落点；无坑写「无坑（证据：跑了哪几条核对）」')
      return out
    }
    const summary = bullets > 0 ? `轮换复盘 ${bullets} 条` : '轮换复盘=无坑（有证据）'
    console.log(`   交接件 OK（${text.split(/\r?\n/).length} 行，六节齐全，${summary}）✓`)
    return out
  }

  if (!existsSync(handoff)) {
    if (!draftHandoff) {
      problems.push(`交接件不存在: .worklog/handoff/${handoffName}（轮换必须先把上下文落盘；加 --draft-handoff 可先生成骨架）`)
    } else {
      const draft = buildHandoffDraft({ mode, roleArg, slug, oldSession, handoffName })
      if (!apply) {
        console.log(`   [dry-run] 将生成 .worklog/handoff/${handoffName}：`)
        console.log(draft.split('\n').map((l) => `     ${l}`).join('\n'))
        problems.push(`交接件尚未生成（dry-run；加 --apply --draft-handoff 写入，再补「轮换复盘」）`)
      } else {
        writeFileSync(handoff, draft, 'utf8')
        console.log(`   已写草稿 .worklog/handoff/${handoffName}（${draft.split('\n').length} 行）`)
        problems.push(...handoffProblems())
      }
    }
  } else {
    problems.push(...handoffProblems())
  }

  if (problems.length) {
    console.error('\n预检未通过：')
    for (const p of problems) console.error('  · ' + p)
    console.error('\n修掉这些再轮换（--skip-gates 只跳过门禁，不跳过其它判据）。')
    process.exit(1)
  }

  // ── 计划 ──────────────────────────────────────────────────────
  // 标题必须**递增**：直接沿用老标题会让新旧会话在侧栏里完全同名，
  // owner 看到两个「L1 综合管理」无法分辨谁是现任（2026-11-14 实测）。
  //
  // T-491：`<workspace> · <role>` 前缀已废弃（owner 2026-11-17：标题只做显示、身份走 session id）。
  // fallback 仍会拼出那种形态，而现役会话标题是「L1 综合管理」这类无前缀名 —— 轮换若沿用
  // 旧 fallback，等于每次轮换都把一个已退役的命名重新引进仓库。
  function bumpTitle(title) {
    const m = /^(.*?)(\d+)$/.exec(String(title ?? '').trim())
    if (m) return `${m[1]}${Number(m[2]) + 1}`
    return `${String(title ?? '').trim()} 2`
  }
  // Only used when the old session has no title at all. Prefer the unprefixed forms the
  // registry/roles now use; never emit `<workspace> · <role>`.
  const fallbackTitle = mode === 'worker' ? roleArg : 'L1 综合管理'
  const newTitle = val('--title', bumpTitle(titleOf(oldSession) ?? fallbackTitle))

  console.log('3) 计划')
  console.log(`   新建会话标题: ${newTitle}`)
  console.log(`   workspacePath: ${workspacePath}   ← 必须显式传（§九 坑 1）`)
  console.log(`   注册表: workspaces.json[${slug}].${mode === 'worker' ? `workers.${roleArg}` : 'coordinators'} = <新 id>（协调走 claim→approve→release 旧）`)
  console.log(
    keepOld
      ? `   归档老会话: 跳过（--keep-old）—— ${oldSession || '(无)'} 保留，新会话已认领，老会话不再接单`
      : `   归档老会话: ${oldSession || '(无)'}   ← archive，不是 delete${noWait ? '（--no-wait：不重试）' : '（失败重试，最多 3 次）'}`,
  )

  if (!apply) {
    // dry-run 也要把 notes 打出来：否则「预检通过」时看不到任何提示——「别的子工作树正在改文件」
    // 「会话索引里查不到的任务已放行」这类信息只有 --apply 才可见，等于让人在只有 dry-run 的阶段瞎猜。
    for (const n of notes) console.log(`注意：${n}`)
    console.log('\ndry-run：未做任何改动（加 --apply 执行）')
    process.exit(0)
  }

  // ── 3~6 执行 ──────────────────────────────────────────────────
  async function post(path, body) {
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* keep null */ }
    return { ok: res.ok, status: res.status, json, text }
  }

  let created = null
  let archiveBlocked = false
  // 老会话就是本会话时，归档必须交给新会话做（第 6 步），这个标记让第 7 步把命令带上。
  let selfArchiveDeferred = false
  // 交接件没投到新会话 = 轮换没完成（新会话不知道要接手什么）。
  let handoffUndelivered = false
  try {
    const r = await post('/mesh/sessions/create', { title: newTitle, workspacePath })
    if (!r.ok) throw new Error(`create HTTP ${r.status}: ${r.text.slice(0, 200)}`)
    created = r.json?.session ?? r.json?.sessionId ?? r.json?.id
    if (!created) throw new Error(`create 未返回会话 id：${r.text.slice(0, 200)}`)
    console.log(`\n4) 已新建: ${created}`)

    // 用 create 的响应校验 workspacePath（响应里直接带，实测 2026-11-05）。
    // 不要用 sessions-index：它异步落盘，实测 6~10s 内可能还没有这条，会误判成失败。
    const echoed = String(r.json?.workspacePath ?? '')
    if (!echoed) throw new Error('create 响应未回显 workspacePath，无法校验"没有静默落到默认工作区"')
    if (echoed.toLowerCase() !== String(workspacePath).toLowerCase()) {
      throw new Error(`新会话 cwd 不符：期望 ${workspacePath}，实际 ${echoed}`)
    }
    console.log(`   校验通过: workspacePath=${echoed} ✓`)

    // 5) 更新注册表（先备份）
    copyFileSync(WORKSPACES, WORKSPACES + '.bak-before-rotate')
    if (mode === 'worker') {
      // 走 loopback 注册端点：内部 refresh+save，立即对 --role 解析生效（不要只手改文件绕过插件内存）。
      const reg = await post('/mesh/workspaces/workers', { slug, role: roleArg, sessionId: created, cwd: workspacePath })
      if (!reg.ok) throw new Error(`登记 worker 失败 HTTP ${reg.status}: ${String(reg.text).slice(0, 200)}`)
      console.log(`5) 已登记 worker: ${slug}.workers.${roleArg} = ${created}`)
    } else {
      // B2（2026-11-10）：协调认领统一走端点（claim→approve→release 旧），不再手改文件与插件内存双写。
      // 旧版 waker 无这些端点（404）时退回直写文件，保证脚本仍可用。
      // permanent 必须走 claim（approve 不给这个开关）：固定 primary 不该有 10 分钟租约，
      // 否则无人续租 10 分钟后 expireCoordinators 把该区唯一协调剪掉（2026-11-18 二次复现）。
      // 注意：waker < 0.8.x 会忽略该字段（只是仍拿到有限租约），不会因此失败。
      const claim = await post('/mesh/coordinator/claim', { session: created, slug, channel: 'rotation', permanent: true })
      if (claim.status === 404) {
        const data = JSON.parse(readFileSync(WORKSPACES, 'utf8'))
        data.workspaces[slug].coordinator = created
        writeFileSync(WORKSPACES, JSON.stringify(data, null, 2) + '\n', 'utf8')
        notes.push('waker 无 /mesh/coordinator/claim（旧版）→ 已退回直写 workspaces.json；重启加载新 waker 后应走端点')
        console.log(`5) 注册表已更新（legacy 直写）: ${slug}.coordinator = ${created}`)
      } else if (!claim.ok) {
        throw new Error(`coordinator claim 失败 HTTP ${claim.status}: ${String(claim.text).slice(0, 200)}`)
      } else {
        let status = claim.json?.status
        if (status === 'pending') {
          // 批准者：退役中的旧协调（仍是 approved 成员）；空区 bootstrap 已在 claim 时自动批准。
          const approve = await post('/mesh/coordinator/approve', {
            session: created,
            slug,
            ...(oldSession ? { by: oldSession } : {}),
          })
          if (!approve.ok) throw new Error(`coordinator approve 失败 HTTP ${approve.status}: ${String(approve.text).slice(0, 200)}`)
          status = approve.json?.status ?? 'approved'
          console.log(`5) 已 claim 并由 ${oldSession || '(bootstrap)'} 批准: ${slug}.coordinators += ${created}（${status}）`)
        } else {
          console.log(`5) 已 claim（${status}）: ${slug}.coordinators += ${created}`)
        }
        if (oldSession && oldSession !== created) {
          const rel = await post('/mesh/coordinator/release', { session: oldSession, slug })
          if (rel.ok) console.log(`5.1) 已 release 旧协调 ${oldSession}`)
          else notes.push(`旧协调 release 失败 HTTP ${rel.status}（继续归档老会话）`)
        }
      }
    }

    // 5.1) 注册表可见性复核（G1 第③条 / `DEFECT: waker-workspace-registry-memory-divergence`）：
    // T-370 起 GET 每次读盘；若这里仍看到旧值，说明插件还在用启动时的内存快照 → 提示重启。
    try {
      const view = await fetchJson('/mesh/workspaces')
      const live = mode === 'worker'
        ? view?.workspaces?.[slug]?.workers?.[roleArg]?.sessionId
        : view?.workspaces?.[slug]?.coordinator
      if (!live) {
        notes.push(`/mesh/workspaces 未返回 ${mode === 'worker' ? `workers.${roleArg}` : 'coordinator'}—— 注册可能未生效，建议重启 DSH 后复核`)
        console.log('   注册表可见性复核：未返回（见 notes）')
      } else if (live !== created) {
        notes.push(`/mesh/workspaces 仍返回旧值 ${live}（文件已是 ${created}）—— 插件内存快照未刷新，建议重启 DSH 后再派活`)
        console.log('   注册表可见性复核：旧值（见 notes）')
      } else {
        console.log('   注册表可见性复核 ✓')
      }
    } catch (e) {
      console.log(`   注册表可见性复核跳过（${String(e.message).slice(0, 80)}）`)
    }

    // 6) 归档老会话（archive 不是 delete；失败重试 + 结束前 GET 自验）
    // --keep-old: the owner may want the old thread readable (it is the audit trail). The new
    // session has already claimed primary, so the old one no longer receives work; skipping the
    // archive must not be read as "rotation did not happen".
    if (oldSession && keepOld) {
      notes.push(`--keep-old：老会话 ${oldSession} 保留未归档（新会话已认领 primary，老会话不再接单）`)
      console.log(`6) 归档：跳过（--keep-old），老会话保留 ${oldSession}`)
    }
    if (oldSession && !keepOld) {
      // 轮换由**被轮换的会话自己**执行（owner 2026-11-29 政策），所以「归档自己」是常态：
      // DSH 对「仍在回合内」的会话返回 400，重试也没用（2026-11-30 NAS xiajiang 实测：3 次全 400，
      // 旧逻辑据此判「轮换未完成」退 1，把一次成功的轮换报成了失败）。
      // 正确语义：这一步**移交**给新会话——它在新回合里归档老会话，并把结果报回来。
      const selfRotation = isSelfRotation(MY_SESSION, oldSession)
      if (selfRotation) {
        selfArchiveDeferred = true
        const cmd = `curl -s -X POST ${BASE}/mesh/sessions/archive -H 'content-type: application/json' -d '{"session":"${oldSession}","archived":true}'`
        console.log(`6) 归档：移交给新会话（${oldSession} 就是本会话，无法在自己的回合里归档自己）`)
        notes.push(`新会话必须归档老会话：${cmd}`)
      } else {
        const arch = await archiveSession(oldSession)
        if (!arch.ok) {
          // 归档没成 = 轮换没成：新旧两个会话会同时活在侧栏里（同名谁也分不清），
          // 所以这必须算失败、退 1，不能像以前那样打一行「注意」然后说「完成」。
          archiveBlocked = true
          notes.push(`老会话归档失败（已试 ${arch.attempts} 次，最后 HTTP ${arch.status}）—— 等其回合结束后手工归档：curl.exe -s -X POST ${BASE}/mesh/sessions/archive -H 'content-type: application/json' -d '{"session":"${oldSession}","archived":true}'`)
        } else {
          const seen = await verifyArchived(oldSession)
          if (seen === true) console.log(`6) 老会话已归档并复核 archived:true: ${oldSession} ✓`)
          else { archiveBlocked = true; notes.push(`归档接口返回 ok，但 GET /mesh/sessions 复核${seen === null ? '找不到该会话' : ' archived 仍非 true'}——不要当已归档`) }
        }
      }
    }

    // 7) 轮换反馈（owner 2026-11-14）：轮换只保证「新会话建出来、老会话归档」不够；
    // 老会话尾巴（未结任务/未签收回执/进行中待办）必须交到新会话，否则成孤儿
    // （实测：L1 评估的回执投给旧协调，旧协调归档后 3 条建议无人接）。
    if (oldSession && created) {
      const feedback = buildRotationFeedback({ worklogDir: WORKLOG_DIR, meshHome: MESH_HOME, slug, oldSession, created, mode, roleArg, today, handoffRelPath: existsSync(handoff) ? handoffRelPath : null })
      console.log(`7) 轮换反馈：${feedback.total} 项 -> ${feedback.relPath}`)
      if (mode !== 'worker') {
        // 新协调是 bootstrap claim 的 10 分钟租约，先续一次（周期续租是另一个缺口，见 todo）。
        try { await post('/mesh/coordinator/heartbeat', { session: created, slug }) } catch { /* 非致命 */ }
      }
      const dispatcher = findDispatcher()
      // 投递优先走 waker 自带的 /mesh/inject：任何装了插件的机器都有，不依赖工作区里是否有
      // scripts/ 或 .worklog/bin/。2026-11-30 NAS xiajiang 实测：四个候选全不存在 → 旧逻辑只记
      // note 然后「成功」退出，新会话永远不知道有交接件，轮换停在半截。
      const archiveLine = ''
      const text = buildRotationHandoffText({
        slug,
        mode,
        roleArg,
        oldSession,
        handoffRelPath: existsSync(handoff) ? handoffRelPath : null,
        feedbackRelPath: feedback.relPath,
        feedbackTotal: feedback.total,
        selfArchiveDeferred,
        base: BASE,
      })
      let delivered = false
      const injected = await post('/mesh/inject', { session: created, mode: 'queue', subject: `轮换交接（${slug}）`, text })
      if (injected.ok) {
        delivered = true
        console.log(`   已投给新会话（inject）: ${String(injected.json?.taskId ?? 'ok')}`)
      } else if (injected.status === 404 && dispatcher) {
        // 旧版 waker 没有 /mesh/inject：退回 dispatch 脚本（工作区恰好有时）。
        try {
          const out = execFileSync(process.execPath, [
            dispatcher,
            // 兜底分支只在新会话投递 404 时才走，最需要可靠；waker 的 bin/dispatch.mjs 只认 --target，
            // 而 scripts/mesh-dispatch.mjs 两种都认 → 统一用 --target（2026-12-05 saros 实测报出 --session 报 unknown argument）。
            '--target', created,
            '--mode', 'steer',
            '--receipt', 'queue',
            '--task', `RF-${Date.now().toString(36)}`,
            '--file', feedback.path,
          ], { cwd: REPO, encoding: 'utf8', timeout: 60000 })
          const last = String(out).trim().split('\n').filter(Boolean).pop() ?? 'ok'
          delivered = true
          console.log(`   已投给新会话（dispatch 退路）: ${last.slice(0, 160)}`)
        } catch (e) {
          notes.push(`轮换反馈投递失败（${String(e.message).slice(0, 120)}）`)
        }
      } else {
        notes.push(`投递失败（/mesh/inject HTTP ${injected.status}${dispatcher ? '' : '；也没有 mesh-dispatch.mjs'}）`)
      }
      if (!delivered) {
        // 交接件没送到 = 轮换没完成：新会话不知道要接手什么，不能只记 note 就说成功。
        handoffUndelivered = true
        notes.push(`新会话需手工读交接件 ${handoffRelPath} 与老会话尾巴 ${feedback.relPath}`)
      }
    }

    // 8) 团队成员登记表（owner 2026-11-19）：分工以会话表为准，轮换后必须把 active 会话换掉，
    // 否则登记表指向退役会话。**这里是会话 id 的唯一写者**（check-team 只读对账）。
    // 放在归档之后：只有归档成功才标 archived:true；归档失败也照样切 active 并记 until，
    // 否则登记表会继续把活派给已退役的会话（until 表示「退役于」，不表示「已确认归档」）。
    if (oldSession && created) {
      const memberId = mode === 'worker' ? roleArg : 'l1'
      const updated = updateTeamRegistry({
        memberId,
        oldSession,
        newSession: created,
        newTitle,
        today,
        archived: !archiveBlocked,
      })
      if (updated.ok) console.log(`8) 登记表已更新：${memberId} → ${String(created).slice(0, 20)}（active）${updated.note ? `（${updated.note}）` : ''}`)
      else if (!existsSync(join(WORKLOG_DIR, 'team.json'))) notes.push('该工作区没有 .worklog/team.json（可选文件）→ 跳过登记表与角色投影')
      else notes.push(`登记表未更新：${updated.reason}—— 手工改 .worklog/team.json 否则 check-team 会红`)

      // 9) 角色投影（owner 2026-11-28 方案 2）：登记表动了才通告，否则通告的是旧映射。
      // 通告失败**不回滚轮换**——轮换本身已经成功，回滚反而是破坏；但要置非 0 退出码并记 note。
      if (updated.ok) {
        const proj = await pushRoleProjection({ slug, memberId })
        if (proj.ok) {
          const un = proj.unresolved.length ? `，未解析 ${proj.unresolved.length} 个（${proj.unresolved.join(', ')}）` : ''
          console.log(`9) 角色投影已通告：${proj.roles} 个角色${un}`)
          if (proj.unresolved.length) {
            notes.push(`角色投影有 ${proj.unresolved.length} 个 session 解析不到（waker 侧已标 unresolved，check-team 会红）`)
          }
        } else if (proj.skipped) {
          notes.push(`角色投影未通告：${proj.detail} —— 升级 waker 并重启后重跑本步，否则 check-team 会提示投影缺失`)
        } else {
          console.error(`9) 角色投影通告失败：${proj.detail}`)
          notes.push(`角色投影通告失败：${proj.detail} —— 轮换本身已完成，但 waker 持有的映射仍是旧的`)
          process.exitCode = 1
        }
      }
    }
  } catch (e) {
    console.error(`\n失败：${e.message}`)
    if (created) {
      console.error(`回滚：归档刚建的新会话 ${created}，注册表保持原样`)
      try {
        await post('/mesh/sessions/archive', { session: created, archived: true })
        console.error('   已归档新会话')
      } catch { console.error('   归档也失败，需手工处理') }
    }
    process.exit(1)
  }

  for (const n of notes) console.log(`注意：${n}`)
  if (handoffUndelivered) {
    console.error(`
  轮换**未完成**：注册表已指向新会话，但交接件没有投递到它手上 —— 新会话不知道要接手什么。
  手工投递或让新会话自己去读，再认为轮换结束。`)
    process.exitCode = 1
  }
  if (selfArchiveDeferred && !archiveBlocked) {
    console.log(`
  归档**已移交**给新会话：老会话 ${oldSession} 在自己的回合里无法归档自己（HTTP 400）。
  新会话收到的那条交接里带了归档命令；它执行完并复核 archived:true 之后，轮换才算收口。`)
  }
  if (archiveBlocked) {
    console.error(`
  轮换**未完成**：注册表已指向新会话，但老会话仍未归档 —— 侧栏会出现两个同名会话。
  等老会话的回合结束后重试归档（或由新会话执行），再认为轮换结束。`)
    process.exit(1)
  }
  console.log(`
  完成。下一步（人工）：
    · 让新会话先复述它理解的状态并挑缺口（§四 第 5 步）
    · 核对无误后再派实际工作${mode === 'worker' ? `
    · 真机核对 --role 解析到新会话：node scripts/mesh-dispatch.mjs --role ${roleArg} --task T-XXX --text ping --dry-run` : ''}
    · 回滚备份：${WORKSPACES}.bak-before-rotate`)

})()