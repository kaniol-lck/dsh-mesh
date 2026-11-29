/**
 * Rotation watchdog (T-mx1lsm37). Pure classification so the policy is testable without a clock,
 * a filesystem or a hub.
 *
 * Why this exists: nothing permanent was watching session size. `l2-scan` only runs when a task
 * settles, `session-rotation.mjs` by default cannot even see the current session, and the soft
 * signals were WARN lines that woke nobody — so rotation only happened when the owner said so.
 * waker is the only always-on component, so this layer lives here.
 *
 * What it deliberately does NOT do (owner 2026-11-29: fix the SIGNAL, keep rotation manual):
 *   - it never rotates, archives or touches a session
 *   - it does not decompress logs, count turns or read maxSeq — that is
 *     `session-rotation.mjs`'s domain, and duplicating it would put two implementations of one
 *     capability in the repo. This is a cheap, coarse, always-on check.
 *
 * The failure modes it must not have, in either direction: never firing (indistinguishable from
 * nothing being wired) and always firing (noise that gets ignored). Both are pinned by tests.
 */

/** Unit conversion kept explicit so the threshold is never mistaken for bytes or KB. */
export const BYTES_PER_MB = 1024 * 1024

/**
 * Decide what should happen for one registered session.
 *
 * Every branch is named and returned, never implied by the absence of a notification: an operator
 * reading the log must be able to tell "checked and fine" from "never checked".
 *
 * @param {object} input
 * @param {boolean} input.registered   appears in the workspace registry as coordinator or worker
 * @param {boolean} input.archived     archived (rotated away); must never be nagged about
 * @param {boolean} input.hasLog       the session log file exists on this machine
 * @param {number}  input.logBytes     size of the session log
 * @param {number}  input.thresholdMB  size at which the session is worth rotating
 * @param {number}  input.cooldownMs   how long one session stays quiet after being notified
 * @param {number}  input.lastNotifiedAt when this session was last notified, 0 if never
 * @param {number}  input.now          clock
 * @returns {{ outcome: 'fire'|'cooldown'|'below-threshold'|'archived'|'not-registered'|'no-log', logMB: number|null }}
 */
export function classifyRotationCandidate({
  registered = false,
  archived = false,
  hasLog = true,
  logBytes = 0,
  thresholdMB = 8,
  cooldownMs = 0,
  lastNotifiedAt = 0,
  now = Date.now(),
} = {}) {
  const logMB = Number.isFinite(logBytes) && logBytes >= 0 ? round1(logBytes / BYTES_PER_MB) : null
  // Order matters: "not registered" is a statement about the session, not about its size, so it
  // wins over every size-based outcome. Archived likewise: nagging about a session that was
  // already rotated is the noise that gets watchdogs ignored.
  if (!registered) return { outcome: 'not-registered', logMB }
  if (archived) return { outcome: 'archived', logMB }
  if (!hasLog || logMB === null) return { outcome: 'no-log', logMB }
  if (logMB < thresholdMB) return { outcome: 'below-threshold', logMB }
  const last = Number(lastNotifiedAt)
  if (Number.isFinite(last) && last > 0 && cooldownMs > 0 && now - last < cooldownMs) {
    return { outcome: 'cooldown', logMB }
  }
  return { outcome: 'fire', logMB }
}

/**
 * The notice text. It states its own evidence and its own limit, because the reader will otherwise
 * assume waker measured everything — it only measured file size.
 */
export function describeRotationNotice({
  title = null,
  sessionId,
  role = null,
  logMB,
  thresholdMB,
  ageDays = null,
  now = Date.now(),
  lastNotifiedAt = 0,
} = {}) {
  const label = title ? `「${title}」` : '（无标题）'
  const rolePart = role ? `, ${role}` : ''
  const agePart = Number.isFinite(ageDays) && ageDays >= 0 ? `，已 ${Math.max(0, Math.round(ageDays))} 天未轮换` : ''
  const repeat = Number(lastNotifiedAt) > 0 ? `（上次提醒 ${describeAge(now - Number(lastNotifiedAt))} 前）` : ''
  return (
    `[轮换提醒] ${label}（${sessionId}${rolePart}）日志 ${logMB}MB ≥ 阈值 ${thresholdMB}MB${agePart}${repeat}。` +
    '依据=日志大小（waker 只看得到这个，不看 turn/压缩次数）；精确指标跑 ' +
    'node .worklog/bin/session-rotation.mjs --json。' +
    '本轮不自动轮换：owner 2026-11-29 决定只修信号、仍人工执行。'
  )
}

function round1(value) {
  return Math.round(value * 10) / 10
}

function describeAge(ms) {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

/**
 * Prune the persisted cooldown ledger (T-mx1lsm37).
 *
 * Two kinds of entry go away, and both matter:
 *   - expired entries, which would otherwise grow the file forever
 *   - entries for a session id that is no longer the one registered for that workspace/role,
 *     i.e. the session was rotated. Keeping those would silence the NEW session for 24h, which is
 *     exactly the "rotation happened and the reminder never came back" bug this must not have.
 *
 * @param {object} ledger   `{ [sessionId]: { at, role?, logMB? } }`
 * @param {Set<string>} currentSessionIds sessions currently registered anywhere
 * @param {number} now
 * @param {number} cooldownMs
 */
export function pruneCooldownLedger(ledger, currentSessionIds, { now = Date.now(), cooldownMs = 0 } = {}) {
  const out = {}
  for (const [sessionId, row] of Object.entries(ledger ?? {})) {
    if (!row || typeof row !== 'object') continue
    const at = Number(row.at)
    if (!Number.isFinite(at) || at <= 0) continue
    if (cooldownMs > 0 && now - at >= cooldownMs) continue
    if (!currentSessionIds.has(sessionId)) continue
    out[sessionId] = { at, ...(row.role ? { role: String(row.role) } : {}), ...(Number.isFinite(Number(row.logMB)) ? { logMB: Number(row.logMB) } : {}) }
  }
  return out
}
