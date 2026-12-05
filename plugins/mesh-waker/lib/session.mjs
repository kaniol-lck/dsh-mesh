// Session/title/thread helpers (T-292): pure functions, no plugin state.

/**
 * Where the hub's own console lives, for the settings panel's "open console" link.
 * Display value only: it carries no token and the plugin never proxies admin calls.
 * null when this install has no hub configured.
 */
export function hubConsoleUrlFor(hubUrl) {
  const base = String(hubUrl ?? '').trim().replace(/\/+$/, '')
  return base ? `${base}/console` : null
}

export const SESSION_PAGE_DEFAULT = 80

export const SESSION_PAGE_MAX = 500

/**
 * Filter + page the local session list for GET /mesh/sessions.
 * `archived`: '1' only archived, '0' only active, anything else no filter.
 * `limit` is clamped to 1..SESSION_PAGE_MAX (default 80); `offset` to >= 0.
 * `q` is a case-insensitive title substring; `cwd` is an exact match.
 */
export function paginateSessions(sessions, query = {}) {
  const rawLimit = query.limit === undefined || query.limit === null || query.limit === '' ? NaN : Number(query.limit)
  const rawOffset = query.offset === undefined || query.offset === null || query.offset === '' ? NaN : Number(query.offset)
  const limit = Number.isFinite(rawLimit) ? Math.min(SESSION_PAGE_MAX, Math.max(1, Math.trunc(rawLimit))) : SESSION_PAGE_DEFAULT
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
  let filtered = Array.isArray(sessions) ? sessions : []
  if (query.archived === '1' || query.archived === '0') {
    const want = query.archived === '1'
    filtered = filtered.filter((session) => session.archived === want)
  }
  const cwd = typeof query.cwd === 'string' && query.cwd.trim() ? query.cwd.trim() : ''
  if (cwd) filtered = filtered.filter((session) => session.cwd === cwd)
  const needle = typeof query.q === 'string' ? query.q.trim().toLowerCase() : ''
  if (needle) filtered = filtered.filter((session) => String(session.title ?? '').toLowerCase().includes(needle))
  return { total: filtered.length, limit, offset, sessions: filtered.slice(offset, offset + limit) }
}

/**
 * Thread ids group follow-up dispatches. Trimmed; max 128 UTF-8 bytes; null when empty.
 * A malformed value throws instead of silently dropping the identity.
 */
export function normalizeThread(value) {
  const thread = String(value ?? '').trim()
  if (!thread) return null
  const bytes = new TextEncoder().encode(thread)
  if (bytes.length > 128) throw new Error('thread must be at most 128 UTF-8 bytes')
  if (/[\u0000-\u001f]/.test(thread)) throw new Error('thread must not contain control characters')
  return thread
}

/**
 * One machine-readable header line prepended to an injected prompt, so the receiving session
 * knows which task/batch it is running without guessing from prose. The body after the blank
 * line stays byte-for-byte unchanged.
 *
 * T-mwxn99u7: `FROM` says who sent the task but not how to answer. Workers therefore reached for
 * the hub's `mesh_send` (which cannot address a local session at all) or went back to the owner
 * to ask which session to reply to — the friction owner reported. One extra line names the tools
 * that actually work. Deliberately ONE line: the longer the preamble, the likelier the worker
 * skims past the actual work.
 */
export function withTaskHeader(text, { taskId, batchId, requester, thread, origin, now = new Date() } = {}) {
  const pad = (value) => String(value).padStart(2, '0')
  const offset = -now.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  const task = taskId || '-'
  const threadLabel = thread || '-'
  const batch = batchId || '-'
  // `requester` is who should receive the receipt. A caller that has none (plain /mesh/inject,
  // CLI, curl) still knows where it came from: show that instead of a bare `unknown` (T-415).
  const from = requester || (origin ? `unknown(${origin})` : 'unknown')
  const hubWarning = '不要用 mesh_send／mesh_inbox（跨机 hub agent 通道，本地会话不在其中）'
  const reply =
    task === '-'
      ? `REPLY: mesh_tasks 查看派给自己的单（含 requester，即回信对象）· ${hubWarning}`
      : `REPLY: 回信＝mesh_complete({taskId:'${task}'})（交付结果并终结本单，回执直接投给 ${from}）· mesh_tasks 查看派给自己的单 · ${hubWarning}`
  return `[TASK ${task} · THREAD ${threadLabel} · BATCH ${batch} · FROM ${from}] ${stamp}\n${reply}\n\n${text}`
}

/**
 * Role names the workspace registry may carry. Roles are registered explicitly
 * (`workers[<role>]` / an entry's `roles` list) — never parsed out of a session title
 * (owner 2026-12-05: a title is display text, so it cannot claim a role).
 */
export const ROLE_NAMES = Object.freeze(['waker', 'hub', 'docs', 'ops', 'approval', 'deploy', 'pipeline', 'verify'])

/**
 * Legacy read cap for `rolesUnrecognized` in the registry. Kept because old registries still
 * carry that list and the loader must not grow it without bound; nothing writes it any more.
 */
export const ROLE_UNRECOGNIZED_MAX = 20
