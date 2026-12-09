/**
 * Receipt digest (T-467): with `receiptDigest: 'on'` a queue-mode receipt is no longer injected
 * one by one. The receipt row is still written to receipts.jsonl unchanged; the task row is
 * marked as "receipt waiting for review" (receiptDigestSessionId) and the requester gets one
 * merged notice — idle after the debounce, or after its next turn/end.
 *
 * Ack (`mesh_ack`) writes the same board marker (ackedAt) the task digest uses, so one call
 * silences both; ack never produces a new receipt and never completes anything.
 */

import { isQueuedTaskId } from './digest-queue.mjs'
import { WAIT_AGENT_HINT } from './role-line.mjs'

export const RECEIPT_DIGEST_MAX_NOTIFY = 2
/** Backoff before the *next* reminder: after the 1st = 10 min, after the 2nd = 30 min. */
export const RECEIPT_DIGEST_BACKOFF_MS = [10 * 60 * 1000, 30 * 60 * 1000]

export function receiptBackoffMs(notifyCount) {
  const count = Number(notifyCount) || 0
  if (count <= 0) return 0
  return RECEIPT_DIGEST_BACKOFF_MS[Math.min(count, RECEIPT_DIGEST_BACKOFF_MS.length) - 1]
}

export function isReceiptDigestCandidate(row, { sessionId, now = Date.now(), unconsumedIds = null } = {}) {
  if (!row || typeof row !== 'object') return false
  if (!sessionId || row.receiptDigestSessionId !== sessionId) return false
  if (!row.settledAt) return false
  // T-476: `ackedAt` belongs to the executing session (task digest). The requester has its
  // own marker, otherwise a worker acking its task would silently cancel the receipt notice
  // — which is exactly what happened to T-472/T-473/T-475 on 2026-11-14.
  if (row.receiptAckedAt) return false
  // Backward compatibility for rows acked before the split: only an ack made by the receipt
  // recipient itself may suppress the receipt notice.
  if (row.ackedAt && row.ackBy && row.ackBy === row.receiptDigestSessionId) return false
  // T-MXDGXPDW: already queued by an earlier notice and not yet carried by a turn. Same reason
  // as the task digest: `queue` delivery is not consumption, so re-listing it duplicates the
  // message the requester is about to read anyway.
  if (unconsumedIds && isQueuedTaskId(unconsumedIds, row.taskId)) return false
  const count = Number(row.receiptNotifyCount) || 0
  if (count >= RECEIPT_DIGEST_MAX_NOTIFY) return false
  return now - Number(row.receiptNotifiedAt || 0) >= receiptBackoffMs(count)
}

export function receiptDigestCandidates(rows, { sessionId, now = Date.now(), limit = 20, unconsumedIds = null } = {}) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => isReceiptDigestCandidate(row, { sessionId, now, unconsumedIds }))
    .sort((left, right) => Number(left.settledAt ?? 0) - Number(right.settledAt ?? 0))
    .slice(0, limit)
}

function formatDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '-'
  if (value < 1000) return `${Math.round(value)}ms`
  if (value < 60_000) return `${Math.round(value / 1000)}s`
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.round((value % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

/** A reminder repeats receipts that were already announced once (and read). */
export function isReminderReceiptDigest(rows) {
  return (Array.isArray(rows) ? rows : []).some((row) => Number(row?.receiptNotifyCount) > 0)
}

/** The exact merged notice; the ids are what `mesh_ack({ids})` expects. */
export function buildReceiptDigestText(rows, { reminder = false } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const lines = list.map(
    (row) => `- ${row.taskId} ${row.receiptStatus ?? row.reasonKind ?? row.status ?? 'settled'}（${row.requester ?? '—'}）${formatDuration(row.durationMs)}`,
  )
  return [
    // Same rule as the task digest: a repeat must be recognisable as a repeat, not as a second
    // completion event for the same task (T-MXDGXPDW).
    `[RECEIPT-DIGEST] ${list.length} 条任务已完成（未签收）${reminder ? ' [REMINDER]' : ''}`,
    ...(reminder ? ['（重提：下面这些回执已在上一轮通知里列出、仍未被签收；不是新的完成事件。）'] : []),
    ...lines,
    "明细/正文：mesh_tasks({status:'unacked'}) → 看完用 mesh_ack({ids:[...]})",
    // Same reason as the task digest: a merged receipt notice is the moment a dispatcher is most
    // tempted to wait for the rest of its batch inside this turn.
    WAIT_AGENT_HINT,
  ].join('\n')
}
