/**
 * Queued-but-unconsumed digest batches (T-MXDGXPDW).
 *
 * A digest is delivered in `queue` mode: the host appends the text to the session's composer
 * queue and only turns it into a turn when the current one ends — possibly hours later. The
 * ledger had no way to say "queued" as opposed to "delivered", because `notifiedAt` /
 * `notifyCount` were written the moment `promptWithResume()` resolved. Every later trigger
 * (backoff retry, `turn/end` fast path, watchdog last resort) therefore judged a task by the
 * backoff alone and could queue the SAME ids a second time.
 *
 * Production case (2026-12-07, xiajiang `session-cf796d04`): one task was queued at 15:45 while
 * the turn was open, and queued again at 16:03 (`notifyCount` 1 -> 2) while the first notice was
 * still sitting in the queue — the user saw two queued copies of one digest.
 *
 * This module keeps the ids of every batch handed to the host but not yet carried by a turn, so
 * candidate selection can exclude them. A batch is consumed by the first `turn/start` whose
 * timestamp is later than the injection: queue mode always produces a new turn, and that turn is
 * the one carrying the notice.
 *
 * Memory only, on purpose: "a message in this host's queue" is process state. A restart loses the
 * tracking (and with it the duplicate guard for batches already queued before the restart) — the
 * alternative would be persisting host queue state we cannot verify.
 */

/** Batches kept per (session, kind). Older batches are dropped, so a live one is never evicted by a stale one. */
export const DIGEST_QUEUE_CAP = 4

/**
 * How long a batch may block its ids without a `turn/start`.
 *
 * A queued notice normally becomes a turn as soon as the running one ends. If it never does — the
 * user deleted the queued message, the host dropped it — "waiting for consumption" would turn into
 * "silently never remind again", which is worse than the duplicate this ledger exists to stop.
 * After this window the batch stops claiming its ids; the worst case is one extra `[REMINDER]` for
 * a notice that waited over an hour, and the `notifyCount` cap still limits it to two notices.
 */
export const DIGEST_QUEUE_STALE_MS = 60 * 60 * 1000

const KINDS = ['task', 'receipt']

/**
 * True when `taskId` sits in a set (or list) of queued ids. Exported so candidate selection and
 * the "why was nothing injected" diagnostics share one implementation instead of two predicates.
 */
export function isQueuedTaskId(unconsumedIds, taskId) {
  if (!unconsumedIds) return false
  const id = String(taskId ?? '')
  if (!id) return false
  if (unconsumedIds instanceof Set) return unconsumedIds.has(id)
  if (Array.isArray(unconsumedIds)) return unconsumedIds.includes(id)
  return false
}

/**
 * @param opts.cap      how many batches to keep per (session, kind); defaults to DIGEST_QUEUE_CAP
 * @param opts.staleMs  age after which a batch stops claiming its ids; defaults to DIGEST_QUEUE_STALE_MS
 */
export function createDigestQueue({ cap = DIGEST_QUEUE_CAP, staleMs = DIGEST_QUEUE_STALE_MS } = {}) {
  const parsedCap = Number(cap)
  const limit = Number.isFinite(parsedCap) && parsedCap >= 0 ? Math.floor(parsedCap) : DIGEST_QUEUE_CAP
  const parsedStale = Number(staleMs)
  const stale = Number.isFinite(parsedStale) && parsedStale > 0 ? parsedStale : DIGEST_QUEUE_STALE_MS
  /** sessionId -> { task: batch[], receipt: batch[] } */
  const sessions = new Map()

  function isStale(batch, now) {
    const injectedAt = Number(batch?.injectedAt) || 0
    return injectedAt > 0 && now - injectedAt > stale
  }

  function keyOf(sessionId) {
    return String(sessionId ?? '')
  }

  /** The batch list for one (session, kind); `create` decides whether an absent one is allocated. */
  function listFor(sessionId, kind, create = false) {
    const key = keyOf(sessionId)
    if (!key || !KINDS.includes(kind)) return null
    let entry = sessions.get(key)
    if (!entry) {
      if (!create) return null
      entry = { task: [], receipt: [] }
      sessions.set(key, entry)
    }
    const list = entry[kind]
    return Array.isArray(list) ? list : null
  }

  /**
   * Remember that `ids` were handed to the host's queue. `injectedAt` must be the moment the
   * prompt was submitted (NOT the moment this is called): the host may start the digest turn
   * during the await, and that `turn/start` has to count as consumption.
   */
  function record(sessionId, kind, ids, { injectedAt = Date.now(), turn = null } = {}) {
    const list = listFor(sessionId, kind, true)
    if (!list) return null
    const clean = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id ?? '')).filter(Boolean))]
    if (!clean.length) return null
    const batch = { ids: clean, injectedAt: Number(injectedAt) || Date.now(), turn }
    list.push(batch)
    while (list.length > limit) list.shift()
    return batch
  }

  /**
   * A turn started at `at`: every batch injected strictly before it is now carried by that turn
   * (queue mode cannot splice a message into the running turn, it starts a new one).
   * Returns what was consumed, so the caller can log it — an unobservable latch is not auditable.
   */
  function markConsumed(sessionId, at = Date.now()) {
    const key = keyOf(sessionId)
    const entry = sessions.get(key)
    if (!entry) return []
    const when = Number(at) || 0
    const consumed = []
    for (const kind of KINDS) {
      const list = entry[kind]
      if (!Array.isArray(list) || !list.length) continue
      const stay = []
      for (const batch of list) {
        if (batch.injectedAt < when) consumed.push({ kind, ids: batch.ids, injectedAt: batch.injectedAt, turn: batch.turn })
        else stay.push(batch)
      }
      entry[kind] = stay
    }
    if (!entry.task.length && !entry.receipt.length) sessions.delete(key)
    return consumed
  }

  /** Union of the ids still waiting in the queue for one (session, kind); stale batches stopped counting. */
  function unconsumedIds(sessionId, kind, now = Date.now()) {
    const list = listFor(sessionId, kind, false)
    if (!list || !list.length) return new Set()
    const ids = new Set()
    for (const batch of list) if (!isStale(batch, now)) for (const id of batch.ids) ids.add(id)
    return ids
  }

  /**
   * Drop batches that waited past `staleMs` without a turn. They are NOT consumed (nothing ever
   * read them) — releasing their ids is the deliberate trade: one more reminder beats a notice
   * that is silently never repeated. Returns what expired so the caller can log it.
   */
  function dropStale(now = Date.now()) {
    const expired = []
    for (const [key, entry] of sessions) {
      for (const kind of KINDS) {
        const list = entry[kind]
        if (!Array.isArray(list) || !list.length) continue
        const stay = []
        for (const batch of list) {
          if (isStale(batch, now)) expired.push({ sessionId: key, kind, ids: batch.ids, injectedAt: batch.injectedAt })
          else stay.push(batch)
        }
        entry[kind] = stay
      }
      if (!entry.task.length && !entry.receipt.length) sessions.delete(key)
    }
    return expired
  }

  /** Copy of the pending batches (diagnostics / tests; never the live arrays). */
  function pending(sessionId, kind) {
    const list = listFor(sessionId, kind, false)
    return list ? list.map((batch) => ({ ids: [...batch.ids], injectedAt: batch.injectedAt, turn: batch.turn })) : []
  }

  function forget(sessionId) {
    sessions.delete(keyOf(sessionId))
  }

  function clear() {
    sessions.clear()
  }

  /** Batches currently tracked, across sessions and kinds (diagnostics). */
  function size() {
    let total = 0
    for (const entry of sessions.values()) total += entry.task.length + entry.receipt.length
    return total
  }

  return { record, markConsumed, unconsumedIds, dropStale, pending, forget, clear, size }
}
