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
 *
 * `tool` is what makes the instruction honest (T-502). Earlier wording said "use THIS REPO's metrics
 * tool" and "have this session run the rotation script", which assumed the recipient's workspace
 * carries one. It often does not: the probe is published but the executor is not, so a coordinator
 * in another workspace was told to run something that does not exist there — the wording turned a
 * packaging gap into a wrong instruction. So the caller passes what it actually found, and the
 * notice has two shapes:
 *   tool.available  -> name the command (advice wins, the detected command is the fallback)
 *   otherwise       -> say plainly that no script is present and tell the reader to report it.
 * Absent `tool` is treated as unavailable: when in doubt, do not claim the rotation can be run.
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
  advice = '',
  tool = null,
} = {}) {
  const label = title ? `「${title}」` : '（无标题）'
  const rolePart = role ? `, ${role}` : ''
  const agePart = Number.isFinite(ageDays) && ageDays >= 0 ? `，已 ${Math.max(0, Math.round(ageDays))} 天未轮换` : ''
  const repeat = Number(lastNotifiedAt) > 0 ? `（上次提醒 ${describeAge(now - Number(lastNotifiedAt))} 前）` : ''

  const available = tool?.available === true
  const detectedCommand = available && typeof tool?.command === 'string' && tool.command.trim() ? tool.command.trim() : ''
  // Explicit configuration always wins; the detected command is only a fallback, so a deployment
  // that wants a wrapper (approval gate, extra flags) keeps control.
  const configured = String(advice ?? '').trim() ? String(advice) : ''
  const command = configured || detectedCommand
  const adviceLine = command ? `\n${command}` : ''

  const evidence =
    '依据=日志大小（waker 只看得到日志体积，看不到 turn / 压缩次数）。' +
    (available ? '精确指标请用本工作区自带的轮换工具。' : '本机未见轮换脚本，精确指标无从获取。')

  // Two shapes, never a single unconditional instruction. "Evaluate -> ask -> run the script" is
  // only true when a script exists; otherwise the honest next step is to report it, because the
  // reader must not conclude that nothing needed doing.
  const nextStep = available
    ? '下一步：评估安全点 → 征求 owner 批准 → 执行轮换脚本（批准是唯一的人工环节）。'
    : '下一步：评估安全点 → 报告 owner「本工作区无轮换脚本」，不要假装已轮换。'

  return `[轮换提醒] ${label}（${sessionId}${rolePart}）日志 ${logMB}MB ≥ 阈值 ${thresholdMB}MB${agePart}${repeat}。${evidence}${nextStep}${adviceLine}`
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
