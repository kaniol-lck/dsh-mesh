/**
 * T-MXGB0XOY — "who else is on this machine?", and the inference it has to stop.
 *
 * The incident: a session asked `list_agents` (only the subagents it spawned itself) and
 * `mesh_peers` (only machine-level agents on the hub) whether anyone else was around. Neither
 * answered the local question, both answers were honest, and the session concluded "there is
 * nobody to dispatch to, so I will just make the change myself" — while seven local sessions
 * sat in its own workspace, visible from `GET /mesh/sessions` all along.
 *
 * So the thing under test is not "a list of sessions" but "an empty list may never be read as
 * an absence". Two layers pin that down:
 *
 *   · `selectLocalSessions()` — pure filter: an empty result is `total: 0`, which is a fact about
 *     the query, never an error and never a claim about the machine;
 *   · the tool contract — the description states all three tools' boundaries, and the two
 *     anti-inference behaviours in the handler (throw on a failed probe instead of returning `[]`;
 *     attach a `note` when nothing matched) exist in the code, not just in prose.
 *
 * The handler itself lives inside the plugin factory and needs a booted host to reach, so those
 * two behaviours are asserted structurally — the same trade-off `dispatch-routing.test.mjs`
 * already makes for the routing branch.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  SESSIONS_QUERY_LIMIT_DEFAULT,
  SESSIONS_QUERY_LIMIT_MAX,
  selectLocalSessions,
  sessionCwdKey,
} from '../plugins/mesh-waker/lib/session.mjs'
import { MESH_SESSIONS_TOOL, SESSIONS_OUTPUT, validateToolSchema } from '../plugins/mesh-waker/lib/tools.mjs'
import { roleKindFor } from '../plugins/mesh-waker/lib/role-line.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = readFileSync(path.join(ROOT, 'plugins', 'mesh-waker', 'index.js'), 'utf8')

/** One row in the shape `listLocalSessions()` produces (plus the slug the handler derives). */
const row = (over = {}) => ({
  id: 'session-a',
  title: 'a',
  cwd: null,
  workspace: null,
  workspaceSlug: null,
  last_active: 0,
  live: true,
  turnOpen: false,
  lastActivityAt: 0,
  archived: false,
  ...over,
})

// One workspace with two live sessions, one archived; a second workspace; one unregistered cwd.
const FIXTURE = [
  row({
    id: 'session-ha',
    title: 'home-intelligence · ha',
    cwd: 'D:\\path\\to\\home-intelligence',
    workspace: '--D-path-to-home-intelligence--',
    workspaceSlug: 'home-intelligence',
    live: true,
    turnOpen: true,
  }),
  row({
    id: 'session-hi-coord',
    title: 'home-intelligence · 协调',
    cwd: 'D:\\path\\to\\home-intelligence',
    workspace: '--D-path-to-home-intelligence--',
    workspaceSlug: 'home-intelligence',
    live: false,
  }),
  row({
    id: 'session-dsh',
    title: 'L1 综合管理',
    cwd: 'D:\\path\\to\\dsh-mesh',
    workspace: '--D-path-to-dsh-mesh--',
    workspaceSlug: 'dsh-mesh',
    live: true,
  }),
  row({
    id: 'session-archived',
    title: 'home-intelligence · 协调 2',
    cwd: 'D:\\path\\to\\home-intelligence',
    workspace: '--D-path-to-home-intelligence--',
    workspaceSlug: 'home-intelligence',
    live: false,
    archived: true,
  }),
  row({
    id: 'session-stranger',
    title: 'unregistered cwd',
    cwd: 'E:\\path\\to\\elsewhere',
    workspace: '--E-path-to-elsewhere--',
    workspaceSlug: null,
    live: false,
  }),
]

const ids = (page) => page.sessions.map((session) => session.id)

test('no filter lists this machine and hides archived rows by default', () => {
  const page = selectLocalSessions(FIXTURE, {})
  assert.equal(page.total, 4, 'four non-archived rows')
  assert.equal(page.limit, SESSIONS_QUERY_LIMIT_DEFAULT)
  assert.ok(!ids(page).includes('session-archived'), 'archived rows are opt-in')
  assert.deepEqual(ids(page), ['session-ha', 'session-hi-coord', 'session-dsh', 'session-stranger'], 'caller ordering is preserved')
})

test('workspace filter accepts a slug, an absolute cwd (either separator) or the storage folder name', () => {
  const bySlug = selectLocalSessions(FIXTURE, { workspace: 'home-intelligence' })
  assert.deepEqual(ids(bySlug), ['session-ha', 'session-hi-coord'], 'slug match')

  // The failure this guards: DSH logs spell the same directory `X:\path\to\…` while a caller hands
  // back `D:/path/to/…`. Raw string equality calls that "no sessions".
  const byCwd = selectLocalSessions(FIXTURE, { workspace: 'D:/path/to/home-intelligence' })
  assert.deepEqual(ids(byCwd), ['session-ha', 'session-hi-coord'], 'cwd match survives the separator spelling')

  const byStorage = selectLocalSessions(FIXTURE, { workspace: '--D-path-to-home-intelligence--' })
  assert.deepEqual(ids(byStorage), ['session-ha', 'session-hi-coord'], 'storage folder name match')
})

test('live filter splits loaded sessions from idle ones', () => {
  assert.deepEqual(ids(selectLocalSessions(FIXTURE, { live: true })), ['session-ha', 'session-dsh'])
  assert.deepEqual(ids(selectLocalSessions(FIXTURE, { live: false })), ['session-hi-coord', 'session-stranger'])
  assert.equal(selectLocalSessions(FIXTURE, { live: true, workspace: 'home-intelligence' }).total, 1)
})

test('includeArchived adds the archived rows the default hides', () => {
  const page = selectLocalSessions(FIXTURE, { includeArchived: true })
  assert.equal(page.total, 5)
  assert.ok(ids(page).includes('session-archived'))
  // Archived rows are not silently treated as live: the field is reported, the caller decides.
  assert.equal(page.sessions.find((session) => session.id === 'session-archived').live, false)
})

test('a query that matches nothing is total 0, not a failure and not an error object', () => {
  for (const query of [{ workspace: 'no-such-workspace' }, { workspace: 'Z:\\nowhere' }, { live: true, workspace: 'E:' }]) {
    const page = selectLocalSessions(FIXTURE, query)
    assert.equal(page.total, 0, JSON.stringify(query))
    assert.deepEqual(page.sessions, [], 'empty list, still a well-formed page')
    assert.equal(page.limit, SESSIONS_QUERY_LIMIT_DEFAULT, 'paging metadata survives an empty result')
  }
})

test('limit is clamped, total stays the pre-cap count', () => {
  assert.equal(selectLocalSessions(FIXTURE, { limit: 2 }).sessions.length, 2)
  assert.equal(selectLocalSessions(FIXTURE, { limit: 2 }).total, 4, 'total describes the match, not the page')
  assert.equal(selectLocalSessions(FIXTURE, { limit: 0 }).sessions.length, 1, 'limit clamps up to 1')
  assert.equal(selectLocalSessions(FIXTURE, { limit: 10_000 }).limit, SESSIONS_QUERY_LIMIT_MAX)
  assert.equal(selectLocalSessions(FIXTURE, { limit: 'nonsense' }).limit, SESSIONS_QUERY_LIMIT_DEFAULT)
})

test('sessionCwdKey folds separators, trailing slashes and Windows case — and only on Windows', () => {
  assert.equal(sessionCwdKey('D:/path/to/App/', 'win32'), 'd:/path/to/app')
  assert.equal(sessionCwdKey('D:\\path\\to\\App\\', 'win32'), 'd:/path/to/app')
  assert.equal(sessionCwdKey('D:/path/to/App', 'linux'), 'D:/path/to/App', 'case stays significant off Windows')
  assert.equal(sessionCwdKey('', 'win32'), '')
  assert.equal(sessionCwdKey(null, 'win32'), '')
})

test('the description draws all three tool boundaries and says what an empty result means', () => {
  const description = MESH_SESSIONS_TOOL.description
  assert.match(description, /THIS machine/, 'it must name the local scope')
  assert.match(description, /list_agents = only the subagents THIS session spawned/, 'list_agents boundary')
  assert.match(description, /mesh_peers = machine-level agents registered on the hub/, 'mesh_peers boundary')
  assert.match(description, /NOT "this machine has no other sessions"/, 'an empty result must not read as absence')
  assert.match(description, /NOT "the tool is broken"/, 'nor as a broken tool')
  assert.match(description, /permission to do the work yourself/, 'the escalation this bug produced must be named')
  assert.match(description, /Remote agents are never returned/, 'no remote rows, ever')
})

test('parameter specs stay inside the host schema subset and match the declared required list', () => {
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])
  const declared = Object.keys(MESH_SESSIONS_TOOL.parameters)
  for (const name of MESH_SESSIONS_TOOL.required) {
    assert.ok(declared.includes(name), `required name ${name} must be a declared parameter`)
  }
  for (const [name, spec] of Object.entries(MESH_SESSIONS_TOOL.parameters)) {
    assert.ok(allowed.has(spec.type), `${name}.type must be a single scalar type, got ${JSON.stringify(spec.type)}`)
    assert.equal(typeof spec.description, 'string', `${name} needs a description (it is the model's only hint)`)
    if (spec.enum) assert.ok(!MESH_SESSIONS_TOOL.required.includes(name) || spec.enum.length > 0)
    if ('required' in spec) assert.equal(typeof spec.required, 'boolean', `${name}.required is the defineTool flag, not an array`)
  }
  assert.deepEqual(MESH_SESSIONS_TOOL.required, [], 'every filter is optional: the call with no arguments lists the machine')
})

test('the output schema passes the host JSON Schema subset guard', () => {
  const result = validateToolSchema(SESSIONS_OUTPUT)
  assert.deepEqual(result.issues, [], 'a type array or a stray key here would silently keep the tool unregistered (T-236)')
  assert.ok(SESSIONS_OUTPUT.schema.required.includes('note') === false, '`note` is present only on an empty match')
})

test('every row carries role, and its four states come from the one resolver', () => {
  assert.ok(
    SESSIONS_OUTPUT.schema.properties.sessions.items.properties.role,
    'a row that cannot say which layer a session is on repeats the incident this tool exists for',
  )
  // The four values are the contract: a `.wt` session used to be reported (and called) a member.
  assert.equal(roleKindFor({ isPrimaryRouter: true }), 'primary')
  assert.equal(roleKindFor({ role: 'waker' }), 'worker:waker')
  assert.equal(roleKindFor({ derived: true }), 'derived')
  assert.equal(roleKindFor({}), 'member')
})

test('the handler reuses identityFor instead of growing a second derived rule', () => {
  const handler = INDEX.slice(INDEX.indexOf('function meshSessions('))
  const body = handler.slice(0, handler.indexOf('\n  /** mesh_tasks'))
  assert.match(body, /identityFor\(session\.id/, 'the layer comes from the one identity resolver')
  assert.match(body, /identity\.roleKind/, 'and from the one kind resolver, not a local copy')
  assert.match(body, /role,/, 'the row projection exposes it')
  assert.ok(!/isStrictlyUnderDir|outermostRootOf|role === 'derived'/.test(body), 'the derived rule must not be duplicated inside the tool')
  assert.match(body, /role unresolved/, 'a row whose role cannot be resolved is logged, not silently mislabelled')
})

test('the handler throws on a failed probe instead of answering "no sessions"', () => {
  // `cachedLocalSessions()` swallows a failed scan into `[]`; that is precisely the shape that
  // produced the wrong conclusion, so the tool must not reach for it here.
  assert.match(INDEX, /本机会话列表读取失败/, 'a probe failure must surface as an error')
  assert.match(INDEX, /不能据此认为「本机没有别的会话」/, 'and must say what the caller may not infer')
  const handler = INDEX.slice(INDEX.indexOf('function meshSessions('))
  const body = handler.slice(0, handler.indexOf('\n  /** mesh_tasks'))
  assert.match(body, /listLocalSessions\(\)/, 'reads the same source as GET /mesh/sessions')
  assert.ok(!/cachedLocalSessions\(\)/.test(body), 'never the cached variant that answers [] on failure')
  assert.match(body, /本机没有匹配的会话/, 'an empty match carries the note that stops the inference')
  assert.ok(!/dispatchOverHub|resolveRemoteAgentTarget|mesh_peers/.test(body), 'never the hub: this is the local list')
})

test('mesh_dispatch points at a tool that exists', () => {
  assert.match(INDEX, /mesh_sessions/, 'the dispatch errors must name the real tool')
  assert.ok(!/list_local_sessions/.test(INDEX), 'list_local_sessions never existed; the hint must not point at it')
})
