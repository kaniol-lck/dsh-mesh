// Config values and small pure helpers (T-292): no plugin state.

export const LOG_MAX_BYTES_DEFAULT = 2 * 1024 * 1024

export function normalizeSha(value) {
  return String(value ?? '')
    .replace(/[\s:]/g, '')
    .toLowerCase()
}

export function clampInterval(value, fallback, min, max) {
  // T-mwxcog4: the two unread-watchdog keys called this with three arguments, so `max` was
  // undefined and every clamp returned NaN. The watchdog never registered, the threshold
  // test was `age > NaN` (always false), and nothing anywhere said a word. A mis-wired
  // clamp is a programming error, so it fails at the call site instead of degrading quietly.
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
    throw new TypeError(`clampInterval(value, fallback, min, max) needs a finite min/max (got min=${min}, max=${max})`)
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

/**
 * Same clamp, but 0 is a legitimate value instead of "unset" (T-mwxcog4): the unread
 * watchdog documents `0` as "disabled", which clampInterval cannot express because it maps
 * anything <= 0 to the fallback. Missing or unparseable input still falls back, so a typo
 * cannot silently switch the watchdog off.
 */
export function clampDuration(value, fallback, min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
    throw new TypeError(`clampDuration(value, fallback, min, max) needs a finite min/max (got min=${min}, max=${max})`)
  }
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

/**
 * The unread-watchdog pair, resolved together so the wiring is testable without booting
 * the plugin. `watchdogMs` says how often to reconcile, `overdueMs` how old unread mail
 * must be before it counts as "nobody was woken for this".
 */
export function resolveUnreadWatchdog(config = {}) {
  return {
    unreadWatchdogMs: clampDuration(config?.unreadWatchdogMs, 300_000, 0, 3_600_000),
    unreadOverdueMs: clampDuration(config?.unreadOverdueMs, 1_800_000, 60_000, 86_400_000),
  }
}

/**
 * The rotation watchdog (T-mx1lsm37).
 *
 * `watchdogMs` 0 disables the timer entirely (and the check returns before touching the disk), so
 * "off" is a real state rather than a very long interval. `maxMB` is the size at which a session is
 * worth rotating; it goes through clampDuration for the same reason the unread pair does — the
 * integer clamp helpers treat 0 as "unset", and here 0 must be able to mean "never fire".
 */
export function resolveRotationWatchdog(config = {}) {
  // The advice line is a STRING, not a duration, and it is kept verbatim: a deployment fills in
  // whatever command is right for that machine, and waker must not rewrite it. Empty (the default)
  // means the notice says nothing about how to rotate — waker cannot assume a tool exists and must
  // not carry a path that could drift (T-mx1nsuk7).
  const rawAdvice = config?.rotationWatchdogAdvice
  const advice = rawAdvice === undefined || rawAdvice === null ? '' : String(rawAdvice)
  return {
    rotationWatchdogMs: clampDuration(config?.rotationWatchdogMs, 21_600_000, 0, 86_400_000),
    rotationWatchdogMB: clampDuration(config?.rotationWatchdogMB, 8, 1, 10_000),
    rotationWatchdogCooldownMs: clampDuration(config?.rotationWatchdogCooldownMs, 86_400_000, 0, 30 * 86_400_000),
    rotationWatchdogAdvice: advice,
  }
}

/**
 * Next pull delay (contract section 4, items 4 and 5). Pure so tests can pin the
 * transitions: mail moved -> busy cadence, three empty polls -> idle cadence, otherwise
 * the normal cadence; consecutive failures back off 5s * 2^(n-1), capped at 5 minutes.
 */
