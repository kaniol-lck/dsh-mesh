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
 * The three rotation-watchdog thresholds (default + accepted range) as ONE table (T-MXG9UIS5).
 *
 * Two callers must agree on these numbers: `resolveRotationWatchdog` (the loader, which clamps and
 * must never fail) and `resolveRotationWatchdogPatch` (a save from the settings card, which must
 * reject a typo instead of silently substituting a default). Two hand-written copies of "1–10000"
 * is exactly how a card starts accepting values the loader then rewrites.
 */
export const ROTATION_WATCHDOG_LIMITS = {
  rotationWatchdogMs: { fallback: 21_600_000, min: 0, max: 86_400_000 },
  rotationWatchdogMB: { fallback: 8, min: 1, max: 10_000 },
  rotationWatchdogCooldownMs: { fallback: 86_400_000, min: 0, max: 30 * 86_400_000 },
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
  const clamped = (key) => {
    const { fallback, min, max } = ROTATION_WATCHDOG_LIMITS[key]
    return clampDuration(config?.[key], fallback, min, max)
  }
  return {
    rotationWatchdogMs: clamped('rotationWatchdogMs'),
    rotationWatchdogMB: clamped('rotationWatchdogMB'),
    rotationWatchdogCooldownMs: clamped('rotationWatchdogCooldownMs'),
    rotationWatchdogAdvice: advice,
  }
}

/**
 * Validate the three thresholds as they arrive from the settings card (T-MXG9UIS5).
 *
 * Why this exists next to `resolveRotationWatchdog`: a deployment value that is wrong should
 * degrade to the default at boot (that path must never throw), but a save is a direct instruction
 * from the owner, and silently clamping `-5` to `1` or turning `"abc"` into `8` would make the card
 * lie about what it stored. So this one throws a readable error and returns only the keys the
 * caller actually supplied (a partial save must not rewrite the other two).
 *
 * Rounding matches `clampDuration` exactly, so a saved number never disagrees with the number the
 * next boot computes from it. `null` / `''` / booleans / arrays are rejected rather than coerced:
 * `Number(null)` and `Number('')` are both `0`, which is a *legitimate* value for the two duration
 * keys ("disabled") — coercing there would turn an empty input into "turn the watchdog off".
 */
export function resolveRotationWatchdogPatch(patch = {}) {
  const next = {}
  for (const [key, { min, max }] of Object.entries(ROTATION_WATCHDOG_LIMITS)) {
    const raw = patch?.[key]
    if (raw === undefined) continue
    if (raw === null || raw === '' || typeof raw === 'boolean' || Array.isArray(raw)) {
      throw new Error(`${key} must be a number (got ${JSON.stringify(raw)})`)
    }
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) throw new Error(`${key} must be a finite number (got ${JSON.stringify(raw)})`)
    const value = Math.round(parsed)
    if (value < min || value > max) throw new Error(`${key} must be between ${min} and ${max} (got ${value})`)
    next[key] = value
  }
  return next
}

/**
 * Next pull delay (contract section 4, items 4 and 5). Pure so tests can pin the
 * transitions: mail moved -> busy cadence, three empty polls -> idle cadence, otherwise
 * the normal cadence; consecutive failures back off 5s * 2^(n-1), capped at 5 minutes.
 */
