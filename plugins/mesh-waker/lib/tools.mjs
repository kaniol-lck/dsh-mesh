// Tool schemas and output validators (T-292): pure data/validation, no plugin state.
import { durationToMs } from './text.mjs'

const TOOL_SCHEMA_CONSTRAINTS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
const TOOL_SCHEMA_ANNOTATIONS = new Set(['description', 'title', 'default', 'examples'])
const TOOL_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])


/**
 * Model-callable dispatch tool. It lives in the plugin so any project gets local
 * multi-session dispatch without this repository's scripts/.
 */
export const MESH_DISPATCH_TOOL = {
  name: 'mesh_dispatch',
  description:
    'Send work to another session. ONE entry for both cases — the plugin routes it for you: ' +
    'target = a local session id → injected locally; target = a known remote agent name (another machine) → ' +
    'sent over the hub. Never hand-pick between "local" and "hub" yourself; that choice is the source of past mistakes. ' +
    'A session title is display text the user can rename at any time, so it never addresses a session: pass the id. ' +
    'Returns immediately with taskId; do NOT poll or wait for the result — the waker writes a receipt when that turn ends (file by default). ' +
    'Pass the same batchId for several tasks to get exactly one aggregate notice after all of them finish (batch barrier). ' +
    'Pass a thread id to group follow-ups: once bound, a later dispatch may omit target and goes to the same session. ' +
    'Set createIfMissing:true to create the session when target does not resolve. A created session always lives in a workspace: it inherits the caller session\u2019s cwd by default, or the absolute path you pass as workspacePath; a cross-workspace create is refused. ' +
    'requester names the session that should receive the receipt (usually passed by the CLI; models may omit it).',
  parameters: {
    target: {
      type: 'string',
      description:
        'Local session id (e.g. session-…), or a registered remote agent name such as "hermes" (hub dispatch). ' +
        'Required unless a known `thread` is given. A title is display text and is rejected. There is no "send to myself": this machine\u2019s own agent id is never a valid target — name the session instead.',
    },
    text: { type: 'string', required: true, description: 'Task text, delivered verbatim after a one-line [TASK …] header (max 64 KiB).' },
    workspacePath: {
      type: 'string',
      description:
        'Absolute workspace path for a session created by createIfMissing, e.g. /path/to/workspace (any platform-absolute form works, including a drive-qualified path on Windows). Omit to inherit the caller session\u2019s workspace. Refused when it points at a different workspace than the caller\u2019s.',
    },
    cwd: { type: 'string', description: 'Alias of workspacePath (absolute path).' },
    thread: {
      type: 'string',
      description: 'Optional follow-up thread id (≤128 bytes, e.g. TH-1). A known thread lets you omit target and keeps binding follow-ups to the same session.',
    },
    requester: {
      type: 'string',
      description:
        'Session id that receives the receipt (the dispatcher); a title is rejected. Usually set by the CLI; the tool handler also uses the caller session when the host exposes it.',
    },
    subject: {
      type: 'string',
      description: 'Readable task title for the registry/panel (≤120 chars). Omit to derive one from the first line of text.',
    },
    createIfMissing: {
      type: 'boolean',
      description: 'Create a session titled with target when it does not resolve (default false).',
    },
    mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) or steer.' },
    taskId: { type: 'string', description: 'Receipt task id; a T-<base36 timestamp> is generated when omitted.' },
    batchId: { type: 'string', description: 'Batch barrier id: one aggregate receipt after every task ends.' },
    receipt: { type: 'string', enum: ['file', 'queue', 'wake'], description: 'Override the plugin receipt mode. Omit to inherit it — the default is queue (the requester gets notified; with receiptDigest on, via the merged digest). Use file for a quiet, JSONL-only receipt with no notification.' },
    receiptSummary: {
      type: 'boolean',
      description:
        'Include the worker\u2019s summary in the receipt notice (default false: the notice is a status line only; error/lost add one reason line). The summary is always stored in receipts.jsonl and readable from GET /mesh/tasks/<id>. For a batch this opts the whole batch into summaries.',
    },
    expectBranch: {
      type: 'string',
      description:
        'Optional branch the target workspace is expected to sit on. A mismatch only produces a warning (dispatch response and receipt); it never blocks the task.',
    },
    artifacts: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Up to 10 paths relative to the target workspace that the task should produce. Settlement lists each as {path, exists, sizeBytes, mtimeMs} in the receipt (and the batch record); missing files are listed with exists:false. Absolute paths and .. are rejected. The plugin never creates files.',
    },
    deadline: { type: 'string', description: 'Batch deadline such as 30m / 2h / 600s.' },
  },
  required: ['text'],
}

/**
 * Model-callable "ask the human" tool. This is a coordination channel, not a security
 * gate: approvals stay on approval/request and fail closed.
 */
export const MESH_ASK_TOOL = {
  name: 'mesh_ask',
  description:
    'Ask a human a question through the mesh inbox and wait for an answer. Use it when a decision needs the owner (ship or not, which option, continue or stop); it is NOT a security gate — dangerous commands must keep going through approvals. ' +
    'Accepts free text or 2–6 numbered options; the answer comes back as text. On timeout it returns {status:"unanswered"} and never guesses a default.',
  parameters: {
    question: { type: 'string', required: true, description: 'Question text, at most 2000 characters.' },
    options: { type: 'array', items: { type: 'string' }, description: 'Optional 2–6 choices; the answer may be a number.' },
    to: { type: 'string', description: 'Peer to ask; defaults to questionBridge.to.' },
    timeoutSeconds: { type: 'number', description: 'How long to wait (30–3600, default questionBridge.timeoutSeconds).' },
  },
  required: ['question'],
}

/**
 * The host enforces a JSON Schema subset: one scalar `type`, `oneOf`, object
 * `properties`/`required`/boolean `additionalProperties`, array `items`, scalar
 * `enum`/`const`, plus annotations. `type: ['string', 'null']` is valid JSON Schema but
 * NOT in that subset — it silently kept mesh_dispatch from ever registering (T-236).
 */
export const DISPATCH_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      // Always present, null when the dispatch carried no taskId (host validates the value,
      // not just presence: a null under `type: string` throws ToolOutputError).
      taskId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      batchId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      mode: { type: 'string' },
      created: { type: 'boolean' },
      warning: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      requester: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      // T-402 fields: always present, null when unknown (declared so the contract is explicit).
      workspacePath: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      workspace: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      // T-mws1zens: the ledger tier the task row was actually written to.
      ledgerScope: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      ledgerWorkspace: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      // Dispatch-time git snapshot (T-416); null when the target cwd is not a git repo.
      git: {
        oneOf: [
          {
            type: 'object',
            properties: {
              cwd: { type: 'string' },
              branch: { type: 'string' },
              head: { type: 'string' },
              dirty: { type: 'boolean' },
            },
            required: ['cwd', 'branch', 'head', 'dirty'],
          },
          { type: 'null' },
        ],
      },
      warnings: { type: 'array', items: { type: 'string' } },
      // Always present: what the caller does right after dispatching. The receipt is a new turn,
      // so the correct next step is to end this one — not to wait for a subagent that does not exist.
      nextStep: { type: 'string' },
      // T-MXB81Y0Q: present only when this dispatch provably cannot notify anyone (file mode, or
      // an archived/gone requester with no same-member successor). One sentence, no contradiction.
      receiptNotice: { type: 'string' },
    },
    required: ['ok', 'sessionId', 'taskId', 'mode', 'created'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

export const ASK_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      answer: { type: 'string' },
      by: { type: 'string' },
      ms: { type: 'number' },
      questionId: { type: 'string' },
      timeoutSeconds: { type: 'number' },
    },
    required: ['status', 'questionId'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Worker-side completion tool (0.7.31): the session doing the work declares the outcome
 * instead of waker guessing from turn/end. `summary` is whatever the worker writes (receipt
 * file only); `detail` becomes the reason line for blocked tasks.
 */
export const MESH_COMPLETE_TOOL = {
  name: 'mesh_complete',
  description:
    'Declare the outcome of a task dispatched to THIS session. status done|partial|blocked settles the task immediately with source=declared; summary is your own ≤300-char summary for the receipt file. For a consultation — a task whose deliverable IS the answer — pass the full text as answer: it is stored in the receipt and served as receiptAnswer by GET /mesh/tasks/<id>, while the notice the dispatcher receives carries the summary plus one line saying where to read the whole answer. answer is optional and bounded (20k chars; beyond that it is cut and flagged answerTruncated). Unknown tasks, tasks of other sessions, and already-settled tasks are rejected (already-settled returns alreadySettled:true). Tasks that never call this still settle from turn/end with source=observed. Use it to REPORT ON A TASK, not as a chat channel: do not manufacture a task with mesh_dispatch just to say one sentence, and do not write progress narration into summary/detail — there is no local note primitive yet, so if you only need to tell the dispatcher something, say so plainly in your turn instead of inventing a task.',
  parameters: {
    taskId: { type: 'string', required: true, description: 'Task id from the [TASK …] header.' },
    status: { type: 'string', required: true, enum: ['done', 'partial', 'blocked'], description: 'done | partial | blocked' },
    summary: { type: 'string', description: 'Your own summary (≤300 chars), stored in receipts.jsonl only.' },
    detail: { type: 'string', description: 'One-line reason when blocked (goes into the receipt reasonDetail).' },
    answer: {
      type: 'string',
      description: 'Full answer text for a consultation task (bounded at 20k chars). Stored in the receipt and returned as receiptAnswer by GET /mesh/tasks/<id>; the dispatcher notice says where to read it. Omit for ordinary work tasks — summary alone is then exactly as before.',
    },
  },
  required: ['taskId', 'status'],
}

export const COMPLETE_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      taskId: { type: 'string' },
      status: { type: 'string' },
      receiptStatus: { type: 'string' },
      source: { type: 'string' },
      alreadySettled: { type: 'boolean' },
      // T-mwtaoe4s: which row status a declaration just settled (lost/pending/started/waiting-lock).
      recovered: { type: 'boolean' },
      declaredRowStatus: { type: 'string' },
      summary: { type: 'string' },
      answerChars: { type: 'number' },
    },
    required: ['ok', 'taskId', 'status'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Worker-side thread tool (0.7.23): a worker can see, take over, or hand back a thread.
 * `list` is read-only; `subscribe` binds the caller session (refuses to steal); `release`
 * unbinds only for the current owner, after which dispatches without target hit
 * "unknown thread" — that is the hand-back-to-coordinator semantics.
 */
export const MESH_THREAD_TOOL = {
  name: 'mesh_thread',
  description:
    'Inspect or change thread bindings. list (scope mine|all) shows bindings; subscribe binds the calling session to a thread (refused when another session owns it); release unbinds a thread only for its current owner, after which dispatches without target report unknown thread.',
  parameters: {
    action: { type: 'string', required: true, enum: ['list', 'subscribe', 'release'], description: 'list | subscribe | release' },
    thread: { type: 'string', description: 'Thread id for subscribe/release (≤128 bytes, e.g. TH-1).' },
    scope: { type: 'string', enum: ['mine', 'all'], description: 'list scope: mine (default) or all.' },
  },
  required: ['action'],
}

export const THREAD_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      thread: { type: 'string' },
      released: { type: 'boolean' },
      scope: { type: 'string' },
      threads: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            thread: { type: 'string' },
            // A thread may be bound before anything is dispatched and its binding row may
            // predate a field: the host rejects null under `type: string` (T-413).
            targetSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            targetTitle: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            settledAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            receiptStatus: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            receiptNotifiedAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            receiptNotifyCount: { type: 'number' },
            count: { type: 'number' },
            lastTaskId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            updatedAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            subscribedBy: { type: 'string' },
            taskIds: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    required: ['ok', 'action'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}


/**
 * Rebind an inbound conversation's delivery target (T-mwzfxyb7).
 *
 * Distinct from mesh_thread on purpose: a thread groups TASK work ("the same line of work"), while
 * a conversation is the hub-side dialogue id that inbound mail arrives under. Rebinding a
 * conversation redirects where its mail lands; it does not touch tasks at all.
 *
 * Calling it with no `to` binds the conversation to the calling session — the self-takeover path
 * for a session that was auto-created for a conversation which really belongs elsewhere.
 */
export const MESH_REBIND_TOOL = {
  name: 'mesh_rebind',
  description:
    'Point an inbound conversation at a session. conversation is the hub conversation id from the inbound message. With no to, it binds to the CALLING session — use that when this session was auto-created for a conversation that belongs elsewhere. With to, it binds to that session id (a title is display text and is rejected; an unresolvable id is an error, never a silent no-op). replay:true also delivers the conversation backlog parked in unbound.jsonl into the new target and clears it, then marks those messages read. deliverRole names a role instead of a session (for example waker): when the bound session dies the conversation follows whoever holds that role now, per the workspace role projection pushed by rotate-session. Rebinding a conversation that already points at a live session is allowed (the caller may know better) but is always logged with old→new and the caller. Boundary: mesh_thread manages TASK threads; mesh_rebind manages where INBOUND conversations are delivered.',
  parameters: {
    conversation: { type: 'string', required: true, description: 'Hub conversation id (the value the inbound message carried).' },
    to: { type: 'string', description: 'Target session id. Omit to bind to the calling session.' },
    replay: { type: 'boolean', description: 'After binding, deliver the parked backlog for this conversation into the target and clear it.' },
    deliverRole: { type: 'string', description: 'Role this conversation follows when its session dies (e.g. waker). Empty string clears it.' },
  },
  required: ['conversation'],
}

export const REBIND_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      conversation: { type: 'string' },
      sessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      previousSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      rebound: { type: 'boolean' },
      replayed: { type: 'number' },
      cleared: { type: 'number' },
      pendingUnbound: { type: 'number' },
      deliverRole: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['ok', 'conversation', 'sessionId'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Stop the turn behind a dispatched task (T-403). This is NOT session deletion: the session
 * stays alive so it can receive the next task. Deleting a session remains /mesh/sessions/delete.
 */
export const MESH_CANCEL_TOOL = {
  name: 'mesh_cancel',
  description:
    'Stop the running turn of a dispatched task (or of an explicit session) and settle its receipt as aborted. ' +
    'Pass task (task id) or session (session id); at least one is required, and both must resolve to the same session. ' +
    'This stops the turn only: the session stays alive and is NOT deleted or archived — use /mesh/sessions/delete to remove a session. ' +
    'Returns turnWasOpen/turnStopped/sessionLive and the receipt status; 404 for an unknown task, 409 when there is nothing to cancel. ' +
    'dryRun:true answers the same question WITHOUT stopping anything: it returns turnWasOpen/turn/sessionLive and changes no state — no cancel, no receipt, no task row. Use it to check whether a session is still running.',
  parameters: {
    task: { type: 'string', description: 'Task id whose target session should be stopped (e.g. T-mwasu2ot).' },
    session: { type: 'string', description: 'Session id to stop (a title is display text and is rejected).' },
    reason: { type: 'string', description: 'Short reason recorded in the receipt (reasonDetail: "cancelled by <caller>: <reason>").' },
    dryRun: {
      type: 'boolean',
      description: 'Read-only probe: report whether a turn is running here and change nothing (no cancel, no receipt, no row update). Defaults to false — the real cancel.',
    },
  },
  required: [],
}

export const CANCEL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      taskId: { type: 'string' },
      sessionId: { type: 'string' },
      by: { type: 'string' },
      turnWasOpen: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      turn: { type: 'number' },
      turnStopped: { type: 'boolean' },
      sessionLive: { type: 'boolean' },
      taskStatus: { type: 'string' },
      receipt: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['taskId', 'status'],
      },
    },
    required: ['ok', 'action'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Advisory workspace lock (T-418). Owner decision B+C: lock a workspace so git-changing tasks
 * run one at a time, without the plugin creating worktrees or switching branches.
 */
export const MESH_LOCK_TOOL = {
  name: 'mesh_lock',
  description:
    'Advisory workspace lock. acquire serialises git-changing dispatches in one workspace: new dispatches to a locked workspace queue as waiting-lock instead of racing the worktree (they are not rejected). release frees the lock; status shows the holder and expiry. In-memory per process (a restart drops every lock), never blocks reads, and never creates worktrees or switches branches.',
  parameters: {
    action: { type: 'string', required: true, enum: ['acquire', 'release', 'status'], description: 'acquire | release | status' },
    workspace: { type: 'string', description: 'Workspace slug or cwd; defaults to the calling session\u2019s workspace.' },
    ttlMs: { type: 'number', description: 'Lock lifetime in ms (default workspaceLockTtlMs, clamped 10s\u20131h).' },
    reason: { type: 'string', description: 'Why the workspace is locked (visible to waiters).' },
  },
  required: ['action'],
}

export const LOCK_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      workspace: { type: 'string' },
      released: { type: 'boolean' },
      renewed: { type: 'boolean' },
      lock: {
        oneOf: [
          {
            type: 'object',
            properties: {
              workspace: { type: 'string' },
              ownerSessionId: { type: 'string' },
              ownerLabel: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              reason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              acquiredAt: { type: 'number' },
              expiresAt: { type: 'number' },
            },
            required: ['workspace', 'ownerSessionId', 'acquiredAt', 'expiresAt'],
          },
          { type: 'null' },
        ],
      },
    },
    required: ['ok', 'action', 'workspace'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/** Board-side task listing for the session that received the work (T-459). */
export const MESH_TASKS_TOOL = {
  name: 'mesh_tasks',
  description:
    'List tasks dispatched to this session (or an explicit session). status=unacked (default) lists tasks that are unacked and not closed, so it is the board a digest points at: open tasks plus settled tasks whose receipt is still unacked (receiptDigest); status=all lists every task of the session. Every row carries requester (the dispatcher session id — the address to reply to), requesterTitle (null when that session is gone or archived) and targetSessionId, so "who sent me this?" is answered here instead of by asking a human. include=text adds each task body, and a body whose file is gone comes back with textMissing:true instead of failing. count is the number of returned rows and unackedCount is how many of those rows are unacked — both computed from the same list.',
  parameters: {
    session: { type: 'string', description: 'Session id to inspect (coordinator use); defaults to the calling session.' },
    include: { type: 'string', enum: ['meta', 'text'], description: 'meta (default) = ids/titles; text also returns each task body.' },
    status: {
      type: 'string',
      enum: ['unacked', 'all'],
      description: 'unacked (default) = ackedAt empty and (not settled, or settled with an unacked receipt digest); all = every task of the session.',
    },
    limit: { type: 'number', description: 'Maximum rows (1–100, default 20).' },
  },
  required: [],
}

export const TASKS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      include: { type: 'string' },
      status: { type: 'string' },
      count: { type: 'number' },
      unackedCount: { type: 'number' },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
            subject: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            status: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            acked: { type: 'boolean' },
            ackedAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            ackBy: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            notifiedAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            notifyCount: { type: 'number' },
            createdAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            targetTitle: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            settledAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            receiptStatus: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            receiptNotifiedAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            receiptNotifyCount: { type: 'number' },
            text: { type: 'string' },
            textMissing: { type: 'boolean' },
          },
          required: ['taskId', 'acked', 'notifyCount'],
        },
      },
    },
    required: ['ok', 'sessionId', 'count', 'unackedCount', 'tasks'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Ack is a *board marker* (T-459): it tells the waker "I have seen this notice, stop waking me
 * for it". It never completes the task, never writes a receipt and never wakes anybody.
 */
export const MESH_ACK_TOOL = {
  name: 'mesh_ack',
  description:
    'Mark TASKS as acknowledged on the board: no receipt, no injection, no waiting — it only stops future digests for those tasks. This is task sign-off, NOT "message read": the hub has its own mesh_ack with the same name that marks inbox MESSAGES read, and the two do not affect each other. Acking is NOT completion: the task still needs mesh_complete, and an ack does NOT stop the unclaimed-task watchdog (T-485) — that alarm exists precisely for the announced-but-never-declared window after an ack. Defaults to tasks of the calling session; force:true lets a coordinator ack another session\u2019s tasks (risk: the worker stops being reminded). dismissClaim:true is a different action: the requesting side explicitly stops watching a task, so the watchdog never warns about it (the target session cannot dismiss its own task). At most 50 ids per call; returns {acked, skipped:[{id, reason}]} with reason one of not-found | not-mine | already-acked | settled (dismissClaim returns {dismissed, skipped} with reason dismiss-is-requester-side).',
  parameters: {
    ids: { type: 'array', items: { type: 'string' }, required: true, description: 'Task ids to acknowledge (≤50).' },
    force: { type: 'boolean', description: 'Allow acking tasks that belong to another session (coordinator only; hides the reminder from the worker).' },
    dismissClaim: {
      type: 'boolean',
      description: 'Stop the unclaimed-task watchdog for these tasks (requester side only; a worker cannot silence its own task). Distinct from an ack: dismissal says "do not warn me about this one", ack says "I saw it".',
    },
  },
  required: ['ids'],
}

export const ACK_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      acked: { type: 'array', items: { type: 'string' } },
      dismissed: { type: 'array', items: { type: 'string' } },
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['id', 'reason'],
        },
      },
    },
    required: ['ok', 'skipped'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * "Who else is on THIS machine?" (T-MXGB0XOY).
 *
 * The failure being fixed: a session checked `list_agents` (only its own subagents) and
 * `mesh_peers` (machine-level hub agents), saw neither the six sibling sessions in its own
 * workspace, and concluded "there is nobody to dispatch to, so I will just make the change
 * myself". Both tools were honest; the gap was that nothing answered the local question, and
 * "I could not see one" silently became "there is none" — which then justified expanding its
 * own scope. So the boundary of all three tools is stated here, in the one place a model reads
 * before choosing, and a filtered-empty result says what it does and does not mean.
 */
export const MESH_SESSIONS_TOOL = {
  name: 'mesh_sessions',
  description:
    'List the sessions that live on THIS machine — the waker\u2019s own local session list, the same source as GET /mesh/sessions. ' +
    'Read it before dispatching: a dispatch target is a session id, and the ids of the sessions on this box are here. ' +
    'The three "who is there?" tools are NOT interchangeable: mesh_sessions = local sessions on this machine (this tool); ' +
    'list_agents = only the subagents THIS session spawned (no subagents means "I spawned none", never "this machine has no other session"); ' +
    'mesh_peers = machine-level agents registered on the hub, i.e. other boxes (a peer name is not a session id). ' +
    'An empty result means "no session matched this query" — NOT "this machine has no other sessions" and NOT "the tool is broken": ' +
    'widen the filter (drop workspace/live, raise limit, includeArchived) or read GET /mesh/sessions before concluding anything. ' +
    'Never treat "I could not see a session" as permission to do the work yourself; if you still cannot confirm, say so instead of guessing. ' +
    'Each row carries `role`: `primary` / `worker:<role>` / `derived` (a one-task L1 whose cwd sits under a registered workspace, e.g. a `.wt/<name>` worktree) / `member` — resolved from the workspace registry, never from a title. ' +
    'Rows are ordered by last activity. Remote agents are never returned.',
  parameters: {
    workspace: {
      type: 'string',
      description:
        'Filter to one workspace: a registered workspace slug, an absolute cwd, or the DSH storage folder name shown in a row\u2019s `workspace` field (a previous listing is the easy way to get it). Omit to list every workspace on this machine.',
    },
    live: {
      type: 'boolean',
      description: 'true = only sessions whose agent is loaded and live; false = only sessions that are not live (idle/closed). Omit for both. Archived sessions are excluded unless includeArchived is true.',
    },
    includeArchived: { type: 'boolean', description: 'Include archived sessions (default false).' },
    limit: { type: 'number', description: 'Maximum rows (1\u2013200, default 50). `total` reports how many matched before the cap.' },
  },
  required: [],
}

export const SESSIONS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      total: { type: 'number' },
      count: { type: 'number' },
      limit: { type: 'number' },
      // Present only when nothing matched; it is the sentence that keeps a caller from reading
      // an empty array as "there is nobody on this machine".
      note: { type: 'string' },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            cwd: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            // The DSH storage folder name, exactly as GET /mesh/sessions reports it.
            workspace: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            // The mesh registry slug for that cwd, null when the cwd is not registered.
            workspaceSlug: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            // The layer this session occupies, from identityFor()/roleKindFor():
            // `primary` | `worker:<role>` | `derived` | `member`.
            role: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            live: { type: 'boolean' },
            turnOpen: { type: 'boolean' },
            archived: { type: 'boolean' },
            lastActivityAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          },
          required: ['sessionId', 'live', 'turnOpen', 'archived'],
        },
      },
    },
    required: ['ok', 'total', 'count', 'limit', 'sessions'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Validate a tool output definition against the host's enforced JSON Schema subset.
 * Returns `{ ok, issues }`; this is the guard test that would have caught T-236
 * (`type: ['string','null']` is rejected by the host, not by JSON Schema).
 */
export function validateToolSchema(definition, path = 'schema') {
  const issues = []
  const walk = (node, at) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      issues.push(`${at} must be a schema object`)
      return
    }
    for (const key of Object.keys(node)) {
      if (!TOOL_SCHEMA_CONSTRAINTS.has(key) && !TOOL_SCHEMA_ANNOTATIONS.has(key)) {
        issues.push(`${at}.${key} is not supported by the host schema subset`)
      }
    }
    if (node.type !== undefined) {
      if (Array.isArray(node.type)) {
        issues.push(`${at}.type must be a single type string (type arrays are not supported)`)
      } else if (!TOOL_SCHEMA_TYPES.has(node.type)) {
        issues.push(`${at}.type must be one of ${[...TOOL_SCHEMA_TYPES].join(', ')}`)
      }
    }
    if (node.oneOf !== undefined) {
      if (!Array.isArray(node.oneOf) || node.oneOf.length === 0) issues.push(`${at}.oneOf must be a non-empty array`)
      else node.oneOf.forEach((child, index) => walk(child, `${at}.oneOf[${index}]`))
    }
    if (node.properties !== undefined) {
      if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
        issues.push(`${at}.properties must be an object`)
      } else {
        for (const [key, child] of Object.entries(node.properties)) walk(child, `${at}.properties.${key}`)
      }
    }
    if (node.items !== undefined) walk(node.items, `${at}.items`)
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      issues.push(`${at}.additionalProperties must be a boolean`)
    }
    if (node.required !== undefined && !Array.isArray(node.required)) issues.push(`${at}.required must be an array`)
  }
  walk(definition && definition.schema, path)
  if (!definition || !definition.schema || definition.schema.type !== 'object') {
    issues.push(`${path} must be an object-rooted schema for tool output`)
  }
  return { ok: issues.length === 0, issues }
}

export function buildDispatchMeta({ taskId, batchId, deadline } = {}, now = Date.now()) {
  return {
    taskId: String(taskId ?? '').trim() || `T-${now.toString(36)}`,
    batchId: String(batchId ?? '').trim() || null,
    deadlineMs: durationToMs(deadline),
  }
}
