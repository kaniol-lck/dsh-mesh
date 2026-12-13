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

export const SESSIONS_QUERY_LIMIT_DEFAULT = 50

export const SESSIONS_QUERY_LIMIT_MAX = 200

/**
 * Path identity for "is this the same workspace?" comparisons.
 *
 * Plain string comparison is wrong in both directions: the backslash and the forward-slash
 * spelling name the same directory, a trailing separator is meaningless, and Windows is
 * case-insensitive. Session cwds come from DSH logs and the query comes from a model, so the two
 * spellings rarely agree — comparing them raw makes `mesh_sessions({workspace: '…'})` report
 * "no sessions" while the sessions are right there. Lower-cased, slash-normalised,
 * separator-stripped keys compare the way a person means them. (Symlinked spellings are NOT
 * folded here: that needs a realpath call per row, and this function has to stay pure and cheap.)
 */
export function sessionCwdKey(value, platform = process.platform) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const slashed = raw.replace(/[\\/]+$/, '').replace(/\\/g, '/')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

/**
 * True when `cwdKey` names a directory **strictly inside** `rootKey` — a child, never the root
 * itself. Path-segment comparison, not string prefix: `…/repo-other` must not count as inside
 * `…/repo`. Separators are folded, so a key produced by `workspaceKeyPath()` (backslashes on
 * Windows) and one produced by `sessionCwdKey()` (forward slashes) compare the same way; case
 * folding stays the caller's job, because only the caller knows whether the platform folds it.
 */
export function isStrictlyUnderDir(cwdKey, rootKey) {
  const child = String(cwdKey ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  const root = String(rootKey ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  if (!child || !root || child === root) return false
  return child.startsWith(`${root}/`)
}

/**
 * The registered root a **derived** session belongs to: the *outermost* strict ancestor, or null.
 *
 * Outermost rather than nearest on purpose. A directory like `<repo>/.wt` gets registered as its
 * own workspace the first time anything uses it as a dispatch cwd; if "nearest" won, every
 * worktree under it would report that wrapper as its workspace and answer `parent=unknown`
 * forever. The outermost registered ancestor is the project the work actually belongs to.
 *
 * `roots` is `[{ slug, key }]` with keys already normalized by the caller (`workspaceKeyPath()`
 * in the plugin). Ties on path length — only possible for unrelated roots — break on slug so the
 * answer is deterministic.
 */
export function outermostRootOf(roots, cwdKey) {
  let best = null
  for (const root of Array.isArray(roots) ? roots : []) {
    if (!root?.slug || !isStrictlyUnderDir(cwdKey, root.key)) continue
    const key = String(root.key ?? '')
    if (!best) {
      best = { ...root, key }
      continue
    }
    if (key.length < best.key.length || (key.length === best.key.length && String(root.slug) < String(best.slug))) {
      best = { ...root, key }
    }
  }
  return best
}

/**
 * Filter + cap the local session list for the `mesh_sessions` tool (T-MXGB0XOY).
 *
 * Pure on purpose: the bug this tool exists for was an inference ("I cannot see any other
 * session, so there is none, so I will do the work myself"), and the answer to an inference bug
 * is a function that can be tested without booting a host — fixtures in, rows out.
 *
 * `workspace` accepts the three names a caller can actually have in hand: the registered
 * workspace slug, an absolute cwd, or the DSH storage folder name that a previous listing
 * showed. Anything else filters to nothing, which is reported as `total: 0` — an empty result
 * stays visibly "this query matched nothing", never a silent "no sessions on this machine".
 *
 * Ordering is the caller's: the local listing already arrives newest-activity-first, and
 * re-sorting here would hide that the cap is honest.
 */
export function selectLocalSessions(sessions, query = {}) {
  const rows = Array.isArray(sessions) ? sessions : []
  const rawLimit = query.limit === undefined || query.limit === null || query.limit === '' ? NaN : Number(query.limit)
  const limit = Number.isFinite(rawLimit)
    ? Math.min(SESSIONS_QUERY_LIMIT_MAX, Math.max(1, Math.trunc(rawLimit)))
    : SESSIONS_QUERY_LIMIT_DEFAULT
  const includeArchived = query.includeArchived === true
  const liveFilter = typeof query.live === 'boolean' ? query.live : null
  const wanted = String(query.workspace ?? '').trim()
  const wantedKey = sessionCwdKey(wanted)
  const wantedLower = wanted.toLowerCase()
  let filtered = rows
  if (!includeArchived) filtered = filtered.filter((session) => session?.archived !== true)
  if (liveFilter !== null) filtered = filtered.filter((session) => Boolean(session?.live) === liveFilter)
  if (wanted) {
    filtered = filtered.filter((session) => {
      const storage = String(session?.workspace ?? '').toLowerCase()
      const slug = String(session?.workspaceSlug ?? '').toLowerCase()
      if (storage === wantedLower || slug === wantedLower) return true
      return Boolean(wantedKey) && sessionCwdKey(session?.cwd) === wantedKey
    })
  }
  return { total: filtered.length, limit, sessions: filtered.slice(0, limit) }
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
