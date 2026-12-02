/**
 * Claim state of a digest task (T-mwgtchp6).
 *
 * A declaredOnly task is announced by a digest and only closed by `mesh_complete`, so
 * "announced, never declared" has no natural alarm: no turn/end settlement, no stall watchdog.
 * This pure helper decides what the watchdog should do, so the policy is testable without
 * waiting for real 30-minute windows.
 */

export const CLAIM_OK = 'ok'
export const CLAIM_WARN = 'warn'
export const CLAIM_STALL = 'stall'
/** Announced, the worker OPENED a turn / read the board, and still never declared. */
export const CLAIM_UNFULFILLED = 'unfulfilled'

/**
 * @param row     task row (needs notifiedAt; settledAt or an explicit claimDismissedAt end
 *                the watch — an ack does NOT, see below)
 * @param opts.now       clock
 * @param opts.windowMs  digestClaimWarnMs
 * @param opts.warnedAt  when the advisory was sent (0/undefined = not yet)
 * @param opts.stalledAt when the row was marked stalled (0/undefined = not yet)
 */
export function claimState(row, { now = Date.now(), windowMs = 1_800_000, warnedAt = 0, stalledAt = 0 } = {}) {
  if (!row || typeof row !== 'object') return CLAIM_OK
  // T-485: an ack is "I saw it", not "it is done". The worker is REQUIRED to ack first, so
  // treating ackedAt as a resolution silenced the watchdog for exactly the window it exists
  // to watch (announced -> declared). Only a declaration (settledAt) or an explicit
  // dismissal by the requesting side ends the watch.
  if (row.settledAt || row.claimDismissedAt) return CLAIM_OK
  // `startedAt` / `seenAt` are NOT resolutions. Earlier this returned CLAIM_OK whenever
  // `startedAt` was set, on the theory that "a started task is watched by the stall watchdog
  // instead". Two things were wrong with that:
  //   1. the stall watchdog only watches injected tasks — a declaredOnly task has no stall
  //      timer at all (armStallTimer is never armed for it), so nobody watched it;
  //   2. for a digest task `startedAt` did not even mean "the worker is on it" — any turn
  //      opening in that session stamped every announced row (see handleSessionEvent).
  // Both signals now merely say "the board was read", which is exactly the window this
  // watchdog exists to cover: announced -> declared.
  const notifiedAt = Number(row.notifiedAt) || 0
  if (!notifiedAt) return CLAIM_OK
  const waited = now - notifiedAt
  if (waited < windowMs) return CLAIM_OK
  // Two different silences, and they must not be reported as one:
  //   · nobody ever touched it        -> CLAIM_WARN ("unclaimed", may be a misroute)
  //   · read / acked, never declared  -> CLAIM_UNFULFILLED ("signed for, not delivered")
  // The second used to be indistinguishable from progress because an ack and a turn both
  // counted as resolutions. They are evidence of attention, not of work.
  const attended = Number(row.ackedAt) > 0 || Number(row.startedAt) > 0 || Number(row.seenAt) > 0
  if (attended) {
    if (Number(row.unfulfilledAt) > 0) return CLAIM_OK
    return CLAIM_UNFULFILLED
  }
  if (!warnedAt) return CLAIM_WARN
  if (!stalledAt && waited >= windowMs * 2) return CLAIM_STALL
  return CLAIM_OK
}
