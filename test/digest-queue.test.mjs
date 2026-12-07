/**
 * T-MXDGXPDW: a digest that is still sitting in the host's queue must not be queued a second time.
 *
 * The policy lives in pure helpers on purpose: the duplicate needed an 18-minute backoff window to
 * appear in production (xiajiang `session-cf796d04`, 2026-12-07), so a real-time test would have to
 * wait ten minutes. Here the clock is an argument.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createDigestQueue, isQueuedTaskId } from '../plugins/mesh-waker/lib/digest-queue.mjs'
import { buildDigestText, digestCandidates, isReminderDigest } from '../plugins/mesh-waker/lib/task-digest.mjs'
import {
  buildReceiptDigestText,
  isReminderReceiptDigest,
  receiptDigestCandidates,
} from '../plugins/mesh-waker/lib/receipt-digest.mjs'

const MINUTE = 60 * 1000

/** A declaredOnly digest task that was announced once, at `notifiedAt`. */
function digestTask(id, overrides = {}) {
  const notifiedAt = 1_000_000
  return {
    row: {
      taskId: id,
      subject: `subject of ${id}`,
      targetSessionId: 's1',
      status: 'pending',
      declaredOnly: true,
      mode: 'queue',
      createdAt: notifiedAt - MINUTE,
      notifiedAt,
      notifyCount: 1,
      ...overrides,
    },
    notifiedAt,
  }
}

test('queue ledger: a batch keeps its ids until a turn that started after it', () => {
  const queue = createDigestQueue()
  // An explicit clock: the default `now` is real time, and this fixture lives at t=1000ms.
  const now = 1500
  assert.ok(queue.record('s1', 'task', ['T-a', 'T-b'], { injectedAt: 1000 }))
  assert.deepEqual([...queue.unconsumedIds('s1', 'task', now)].sort(), ['T-a', 'T-b'])
  // Kinds and sessions are separate: a receipt notice must not un-list a task digest.
  assert.equal(queue.unconsumedIds('s1', 'receipt', now).size, 0)
  assert.equal(queue.unconsumedIds('s2', 'task', now).size, 0)

  // A turn that started BEFORE (or exactly when) the batch was handed over cannot have carried
  // it: queue mode starts a NEW turn, so the running turn is not a consumption signal.
  assert.deepEqual(queue.markConsumed('s1', 999), [])
  assert.deepEqual(queue.markConsumed('s1', 1000), [])
  assert.equal(queue.unconsumedIds('s1', 'task', now).size, 2)

  const consumed = queue.markConsumed('s1', 1001)
  assert.deepEqual(consumed, [{ kind: 'task', ids: ['T-a', 'T-b'], injectedAt: 1000, turn: null }])
  assert.equal(queue.unconsumedIds('s1', 'task', now).size, 0)
  assert.equal(queue.size(), 0, 'an emptied session is forgotten instead of lurking')
})

test('queue ledger: only the newest batches survive the cap, and empty batches are not recorded', () => {
  const queue = createDigestQueue({ cap: 2 })
  for (const [index, id] of ['T-1', 'T-2', 'T-3'].entries()) {
    queue.record('s', 'task', [id], { injectedAt: index + 1 })
  }
  assert.deepEqual(
    queue.pending('s', 'task').map((batch) => batch.ids[0]),
    ['T-2', 'T-3'],
  )
  // Duplicates collapse; a batch with nothing to list is refused instead of allocating state.
  assert.deepEqual(queue.record('s', 'receipt', ['T-9', 'T-9', ''], { injectedAt: 10 }).ids, ['T-9'])
  assert.equal(queue.record('s', 'receipt', [], { injectedAt: 11 }), null)
  assert.deepEqual(queue.pending('s', 'receipt').map((batch) => batch.ids), [['T-9']])
  queue.forget('s')
  assert.equal(queue.size(), 0)
  queue.record('s', 'task', ['T-x'], { injectedAt: 12 })
  queue.clear()
  assert.equal(queue.unconsumedIds('s', 'task', 13).size, 0)
})

test('queue ledger: isQueuedTaskId accepts the set it is given and rejects anything else', () => {
  const ids = new Set(['T-a'])
  assert.equal(isQueuedTaskId(ids, 'T-a'), true)
  assert.equal(isQueuedTaskId(ids, 'T-b'), false)
  assert.equal(isQueuedTaskId(['T-a'], 'T-a'), true, 'a plain array works too')
  assert.equal(isQueuedTaskId(null, 'T-a'), false)
  assert.equal(isQueuedTaskId(ids, ''), false)
})

test('queue ledger: a batch nobody ever consumed expires instead of silencing the notice forever', () => {
  const queue = createDigestQueue({ staleMs: 60 * MINUTE })
  queue.record('s', 'task', ['T-lost'], { injectedAt: 1000 })

  // Inside the window it still claims its id (this is the duplicate guard).
  assert.deepEqual([...queue.unconsumedIds('s', 'task', 1000 + 59 * MINUTE)], ['T-lost'])
  assert.deepEqual(queue.dropStale(1000 + 59 * MINUTE), [])
  assert.equal(queue.size(), 1)

  // Past it, the batch releases the id and is dropped; the category is "expired", not "consumed".
  assert.deepEqual([...queue.unconsumedIds('s', 'task', 1000 + 61 * MINUTE)], [])
  assert.deepEqual(queue.dropStale(1000 + 61 * MINUTE), [{ sessionId: 's', kind: 'task', ids: ['T-lost'], injectedAt: 1000 }])
  assert.equal(queue.size(), 0)
  assert.deepEqual(queue.markConsumed('s', 1000 + 70 * MINUTE), [], 'an expired batch is not consumable')

  // A batch queued later keeps working while an old one expires: only the stale one is dropped.
  const mixed = createDigestQueue({ staleMs: 60 * MINUTE })
  mixed.record('s', 'task', ['T-old'], { injectedAt: 0 + 1 })
  mixed.record('s', 'task', ['T-new'], { injectedAt: 50 * MINUTE })
  mixed.dropStale(61 * MINUTE)
  assert.deepEqual([...mixed.unconsumedIds('s', 'task', 61 * MINUTE)], ['T-new'])
})

test('task digest: a batch in the queue is not listed again, then becomes a [REMINDER]', () => {
  // The production timeline: announced at T while the turn was open, retry 18 minutes later.
  const { row, notifiedAt } = digestTask('T-mxdfx4yl')
  const later = notifiedAt + 18 * MINUTE
  const queue = createDigestQueue()

  // Without the ledger the backoff alone lets the row through again — this is the bug.
  assert.equal(digestCandidates([row], { sessionId: 's1', now: later }).length, 1)

  queue.record('s1', 'task', [row.taskId], { injectedAt: notifiedAt })
  const queued = digestCandidates([row], {
    sessionId: 's1',
    now: later,
    unconsumedIds: queue.unconsumedIds('s1', 'task', later),
  })
  assert.equal(queued.length, 0, 'the same id must not be queued twice')

  // The turn carrying the notice finally starts: a reminder is legal, and it must say it is one.
  assert.equal(queue.markConsumed('s1', later).length, 1)
  const reminder = digestCandidates([row], {
    sessionId: 's1',
    now: later,
    unconsumedIds: queue.unconsumedIds('s1', 'task', later),
  })
  assert.equal(reminder.length, 1)
  assert.equal(isReminderDigest(reminder), true)
  const text = buildDigestText(reminder, { reminder: isReminderDigest(reminder) })
  assert.match(text, /^\[TASK-DIGEST\] 1 条待办（未签收） \[REMINDER\]/)
  assert.match(text, /重提/)
  assert.match(text, /- T-mxdfx4yl /, 'the reminder still carries the id to ack')

  // The cap is untouched: notifyCount 2 is the last notice, whatever the clock says.
  assert.equal(
    digestCandidates([{ ...row, notifyCount: 2 }], { sessionId: 's1', now: later + 60 * MINUTE }).length,
    0,
  )
})

test('task digest: a first notice is never tagged, and new work still gets through', () => {
  const { row, notifiedAt } = digestTask('T-old')
  assert.equal(isReminderDigest([{ ...row, notifyCount: 0 }]), false)
  assert.doesNotMatch(buildDigestText([{ ...row, notifyCount: 0 }]), /\[REMINDER\]/)

  // A fresh task dispatched while the old batch waits is not in that batch: it must be announced.
  const queue = createDigestQueue()
  queue.record('s1', 'task', ['T-old'], { injectedAt: notifiedAt })
  const fresh = {
    taskId: 'T-new',
    subject: 'fresh work',
    targetSessionId: 's1',
    status: 'pending',
    declaredOnly: true,
    mode: 'queue',
    createdAt: notifiedAt + MINUTE,
  }
  const picked = digestCandidates([row, fresh], {
    sessionId: 's1',
    now: notifiedAt + 11 * MINUTE,
    unconsumedIds: queue.unconsumedIds('s1', 'task', notifiedAt + 11 * MINUTE),
  })
  assert.deepEqual(
    picked.map((entry) => entry.taskId),
    ['T-new'],
  )
  assert.equal(isReminderDigest(picked), false)
})

test('receipt digest: the same queue rule, with its own reminder marker', () => {
  const injectedAt = 2_000_000
  const row = {
    taskId: 'T-r1',
    receiptDigestSessionId: 'req',
    settledAt: injectedAt - 2 * MINUTE,
    receiptNotifyCount: 1,
    receiptNotifiedAt: injectedAt,
  }
  const later = injectedAt + 18 * MINUTE
  const queue = createDigestQueue()

  assert.equal(receiptDigestCandidates([row], { sessionId: 'req', now: later }).length, 1)
  queue.record('req', 'receipt', [row.taskId], { injectedAt })
  assert.equal(
    receiptDigestCandidates([row], {
      sessionId: 'req',
      now: later,
      unconsumedIds: queue.unconsumedIds('req', 'receipt', later),
    }).length,
    0,
  )

  queue.markConsumed('req', later)
  const reminder = receiptDigestCandidates([row], {
    sessionId: 'req',
    now: later,
    unconsumedIds: queue.unconsumedIds('req', 'receipt', later),
  })
  assert.equal(reminder.length, 1)
  assert.equal(isReminderReceiptDigest(reminder), true)
  assert.match(
    buildReceiptDigestText(reminder, { reminder: isReminderReceiptDigest(reminder) }),
    /^\[RECEIPT-DIGEST\] 1 条任务已完成（未签收） \[REMINDER\]/,
  )
  // First-time receipts stay byte-identical to the pre-T-MXDGXPDW text.
  assert.equal(isReminderReceiptDigest([{ ...row, receiptNotifyCount: 0 }]), false)
  assert.doesNotMatch(buildReceiptDigestText([{ ...row, receiptNotifyCount: 0 }]), /\[REMINDER\]/)
  assert.equal(
    receiptDigestCandidates([{ ...row, receiptNotifyCount: 2 }], { sessionId: 'req', now: later + 60 * MINUTE }).length,
    0,
  )
})
