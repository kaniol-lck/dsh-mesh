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
// The fix is a line at the top of every injected task, built from the workspace registry — never
// from a session title (display text, user-renamable). A workspace that cannot be resolved yields
// the empty string: guessing which layer a session is on is exactly the failure being fixed.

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
 * The role line prepended to an injected task. Returns '' when the workspace is unknown.
 *
 * Branch order is primary → registered worker → member. `role` is null for an unregistered
 * member; that is the member branch, not a reason to skip the line entirely (the line's whole
 * job is to tell a session it is *not* the lead).
 *
 * @param {{ role?: string|null, workspace?: string|null, isPrimaryRouter?: boolean,
 *           primaryRouterSessionId?: string|null }} input
 * @returns {string}
 */
export function buildRoleLine({ role, workspace, isPrimaryRouter, primaryRouterSessionId } = {}) {
  const slug = oneLine(workspace)
  if (!slug) return ''
  if (isPrimaryRouter === true) {
    return (
      `[角色] workspace=${slug} role=primary。你负责派单与验收：` +
      'mesh 派出的任务会以**新回合**把回执送回来——本回合派完即可结束，不要用 wait_agent 等它、不要轮询。'
    )
  }
  const registered = oneLine(role)
  if (registered) {
    return (
      `[角色] workspace=${slug} role=worker(${registered})。你只对本单负责：` +
      '不自行扩大范围、不自行派活、不自行验收；完成用 mesh_complete 回执。' +
      '可以用 subagent 做本轮调研，但交付物必须落盘、回执必须由你自己发（subagent 的产出活不过本回合）。'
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
 * One implementation for both injection points (`mesh_dispatch` and `POST /mesh/inject`), so a
 * caller cannot end up with a role line that is formatted differently per transport. A missing
 * role line leaves the text byte-for-byte unchanged.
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
