// Role line: every injected dispatch says which layer the receiver is on.
//
// Why it exists — the two halves of one misunderstanding, both observed in real sessions:
//
//  1. Every DSH session's system prompt starts with `You are the root agent. Your name is 'lead'.`
//     A dispatched worker therefore believes it is a lead: it expands its own scope, dispatches
//     further work, and "accepts" its own delivery. The injected text used to say nothing about
//     which layer the receiver occupies, so there was nothing to contradict that belief.
//  2. The dispatcher then waits for the receipt inside the same turn with `wait_agent` — which
//     only ever receives input from subagents *that session itself* spawned. A mesh dispatch
//     comes back as a new turn, so the wait just burns the turn (20 minutes of `{timedOut:true}`
//     in one session).
//
// The fix is a line at the top of every injection — a dispatched task, a digest, a receipt notice,
// a rotation reminder, a wake, a session's first prompt — built from the workspace registry, never
// from a session title (display text, user-renamable). A workspace that cannot be resolved yields
// the empty string: guessing which layer a session is on is exactly the failure being fixed.
//
// "Every" is load-bearing. It was true only of `mesh_dispatch` and `POST /mesh/inject` while seven
// other delivery points injected bare text; a coordinator received a `[轮换提醒]` with no role line
// and immediately did the thing the line exists to prevent. So the module no longer offers a formatter
// each site may or may not call: the transport (`promptWithResume`) has exactly one caller
// (`deliverText` in index.js), and `test/role-line-coverage.test.mjs` fails on a new bare call.

/**
 * Collapse whitespace so a registry value can never break the one-line format.
 * @param {unknown} value
 * @returns {string}
 */
function oneLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The layer a session occupies, in one spelling, from registry facts only.
 *
 * Four outcomes and nothing else (`role` is the registry worker name, never a title):
 *   `primary`      — approved primary of the workspace;
 *   `worker:<role>` — registered in `workers[<role>].sessionId`;
 *   `derived`      — a one-task L1 running *inside* a registered workspace (a worktree such as
 *                    `<repo>/.wt/<name>`, or the shared `.wt`); it owns one brief, not the project;
 *   `member`       — in a workspace but none of the above.
 *
 * The order is the contract: a derived session that is also the primary of its parent workspace
 * is reported as `primary`, and a registered worker never degrades to `derived`. One function
 * answers "which layer?" for the role line and for `mesh_sessions`, so the two cannot drift.
 *
 * @param {{ isPrimaryRouter?: boolean, role?: string|null, derived?: boolean }} input
 * @returns {'primary'|'derived'|'member'|string}
 */
export function roleKindFor({ isPrimaryRouter, role, derived = false } = {}) {
  if (isPrimaryRouter === true) return 'primary'
  const registered = oneLine(role)
  // `derived` is reserved: it names a layer, never a registry role, so a value spelled like it
  // means the caller passed the kind through the `role` field (identityFor's older shape).
  if (registered === 'derived') return 'derived'
  if (registered) return `worker:${registered}`
  if (derived === true) return 'derived'
  return 'member'
}

/**
 * The role line prepended to an injected task. Returns '' when the workspace is unknown.
 *
 * Branch order is primary → registered worker → derived → member, resolved by `roleKindFor()`.
 * `role` is null for an unregistered member; that is the member branch, not a reason to skip the
 * line entirely (the line's whole job is to tell a session it is *not* the lead). `derived` is
 * the one-task L1 case: a session whose cwd lives inside a registered workspace (the typical
 * `<repo>/.wt/<name>` worktree) — it exercises the pre-flight/dispatch/acceptance of its own
 * brief and reports the deliverable back to its parent, so calling it a worker or a member is
 * the exact mislabel that made a sibling L1 treat it as one of its executors.
 *
 * @param {{ role?: string|null, roleKind?: string, derived?: boolean, workspace?: string|null,
 *           isPrimaryRouter?: boolean, primaryRouterSessionId?: string|null }} input
 * @returns {string}
 */
export function buildRoleLine({ role, roleKind, derived = false, workspace, isPrimaryRouter, primaryRouterSessionId } = {}) {
  const slug = oneLine(workspace)
  if (!slug) return ''
  const kind = oneLine(roleKind) || roleKindFor({ isPrimaryRouter, role, derived })
  if (kind === 'primary') {
    return (
      `[角色] workspace=${slug} role=primary。你负责派单与验收：` +
      'mesh 派出的任务会以**新回合**把回执送回来——本回合派完即可结束，不要用 wait_agent 等它、不要轮询。'
    )
  }
  if (kind.startsWith('worker:')) {
    const registered = kind.slice('worker:'.length)
    return (
      `[角色] workspace=${slug} role=worker(${registered})。你只对本单负责：` +
      '不自行扩大范围、不自行派活、不自行验收；完成用 mesh_complete 回执。' +
      '可以用 subagent 做本轮调研，但交付物必须落盘、回执必须由你自己发（subagent 的产出活不过本回合）。'
    )
  }
  if (kind === 'derived') {
    return (
      `[角色] workspace=${slug} role=derived（专项 L1：本单的预处理/派单/验收归你，` +
      '交付物与回执回父会话；未经 brief 允许不要再派单）。'
    )
  }
  const primary = oneLine(primaryRouterSessionId) || 'unknown'
  return (
    `[角色] workspace=${slug} role=member primary=${primary}。你不是本工作区的 primary：` +
    '只对你收到的任务负责，不自行派活、不自行扩大范围；要派活用 mesh_dispatch 交给 primary。'
  )
}

/**
 * Put the role line in front of the task body (and of the optional role card).
 *
 * One implementation for every delivery point (dispatch, inject, digest, receipt notice, rotation
 * reminder, wake, session creation), so a caller cannot end up with a role line that is formatted
 * differently per transport. A missing role line leaves the text byte-for-byte unchanged.
 *
 * @param {{ roleLine?: string, text?: string, roleCardText?: string }} input
 * @returns {string}
 */
export function composeTaskText({ roleLine, text, roleCardText = '' } = {}) {
  const body = String(text ?? '')
  const card = String(roleCardText ?? '')
  const line = String(roleLine ?? '').trimEnd()
  return line ? `${line}\n${body}${card}` : `${body}${card}`
}

/**
 * Same rule for multi-part content (a text part plus an attachment): the role line rides in front
 * of the first text part, and a file part can never end up before it.
 *
 * The input array is never mutated: the caller keeps the parts it built, and a delivery that is
 * retried or logged later does not silently grow a second role line.
 *
 * @param {{ roleLine?: string, parts?: Array<object> }} input
 * @returns {Array<object>}
 */
export function composePartsWithRoleLine({ roleLine, parts } = {}) {
  const list = Array.isArray(parts) ? parts : []
  const line = String(roleLine ?? '').trimEnd()
  if (!line) return list
  const index = list.findIndex((part) => part?.type === 'text')
  if (index < 0) return [{ type: 'text', text: line }, ...list]
  const copy = list.slice()
  copy[index] = { ...copy[index], text: `${line}\n${copy[index].text ?? ''}` }
  return copy
}

/**
 * The sentence every *notification* (as opposed to a task) must carry.
 *
 * A receipt, a digest or a rotation reminder arrives as its own turn. The dispatcher's own system
 * prompt says it is a root agent, and `wait_agent` looks like "wait for the work I just dispatched"
 * — but it only ever receives input from subagents **this** session spawned. So the reader waits
 * in-turn for something that can only arrive in a new turn, and burns the turn (observed: 20 minutes
 * of `{timedOut:true}`, and a coordinator doing it right after a rotation reminder that said nothing
 * about it). The role line already states this for a primary that dispatches; a notice may reach a
 * worker, a member or a session that never dispatched at all, so it says it too.
 */
export const WAIT_AGENT_HINT =
  '回执/后续会以新回合进来；不要用 wait_agent 等它（它只等本会话自己派生的 subagent）。'
