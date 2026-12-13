/**
 * The role line every injected dispatch carries.
 *
 * The bug this pins down: a dispatched session is told by its own system prompt that it is the
 * root agent, and the injected task used to carry no role or boundary — so workers expanded
 * scope and accepted their own delivery, while dispatchers waited for a receipt inside the same
 * turn with `wait_agent` (which only ever receives input from subagents of that same session).
 * Both halves are a missing sentence in the injected text.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { buildRoleLine, composeTaskText, roleKindFor } from '../plugins/mesh-waker/lib/role-line.mjs'
import { isStrictlyUnderDir, outermostRootOf } from '../plugins/mesh-waker/lib/session.mjs'

test('primary: dispatch and accept in another turn, never wait_agent', () => {
  const line = buildRoleLine({ workspace: 'dsh-mesh', isPrimaryRouter: true, primaryRouterSessionId: 'session-a' })
  assert.match(line, /^\[角色\] workspace=dsh-mesh role=primary。/)
  assert.match(line, /新回合/, 'the receipt is a new turn, and the line must say so')
  assert.match(line, /不要用 wait_agent 等它/, 'waiting for a mesh receipt in-turn is the bug')
  assert.match(line, /不要轮询/)
})

test('registered worker: one task only, deliver on disk, receipt from the worker itself', () => {
  const line = buildRoleLine({ workspace: 'dsh-mesh', role: 'docs', isPrimaryRouter: false, primaryRouterSessionId: 'session-a' })
  assert.match(line, /^\[角色\] workspace=dsh-mesh role=worker\(docs\)。/)
  assert.match(line, /只对本单负责/)
  assert.match(line, /不自行派活/, 'a worker must not dispatch further work')
  assert.match(line, /不自行验收/)
  assert.match(line, /mesh_complete/)
  assert.match(line, /交付物必须落盘/, 'a subagent result does not survive the turn')
  assert.match(line, /回执必须由你自己发/)
  assert.match(line, /subagent 的产出活不过本回合/)
})

test('unregistered member: not the primary here, dispatch goes to the primary', () => {
  const line = buildRoleLine({ workspace: 'dsh-mesh', role: null, isPrimaryRouter: false, primaryRouterSessionId: 'session-a' })
  assert.match(line, /^\[角色\] workspace=dsh-mesh role=member primary=session-a。/)
  assert.match(line, /你不是本工作区的 primary/)
  assert.match(line, /只对你收到的任务负责/)
  assert.match(line, /要派活用 mesh_dispatch 交给 primary/)
})

test('member without a known primary says unknown instead of inventing an id', () => {
  const line = buildRoleLine({ workspace: 'dsh-mesh', isPrimaryRouter: false, primaryRouterSessionId: null })
  assert.match(line, /role=member primary=unknown。/)
})

test('derived: a one-task L1 of this workspace — preprocessing/dispatch/acceptance, no nesting', () => {
  const line = buildRoleLine({ workspace: 'dsh-mesh', roleKind: 'derived', primaryRouterSessionId: 'session-a' })
  assert.match(line, /^\[角色\] workspace=dsh-mesh role=derived（专项 L1：/)
  assert.match(line, /本单的预处理\/派单\/验收归你/, 'it owns its own brief')
  assert.match(line, /交付物与回执回父会话/, 'and reports to its parent, not to the primary it is not')
  assert.match(line, /未经 brief 允许不要再派单/, 'no nested dispatch without the brief saying so')
  assert.ok(!/role=worker|role=member/.test(line), 'a derived session must not be handed the worker/member wording')
  // The same line whether the layer arrives as a kind or as the `derived` flag (one resolver).
  assert.equal(buildRoleLine({ workspace: 'dsh-mesh', derived: true, primaryRouterSessionId: 'session-a' }), line)
})

test('roleKindFor: four layers, in the contract order', () => {
  assert.equal(roleKindFor({ isPrimaryRouter: true, role: 'docs', derived: true }), 'primary', 'the routing position outranks everything')
  assert.equal(roleKindFor({ role: 'docs', derived: true }), 'worker:docs', 'a registered worker never degrades to derived')
  assert.equal(roleKindFor({ derived: true }), 'derived')
  assert.equal(roleKindFor({ role: 'derived' }), 'derived', 'the layer may also arrive through the role field')
  assert.equal(roleKindFor({}), 'member')
  assert.equal(roleKindFor(), 'member')
})

test('derived cwd: strictly below a registered root, and the outermost root is the workspace', () => {
  const ROOT = 'd:/path/to/dsh-mesh/public'
  // `wt` is registered because dispatch uses `.wt` as a cwd; it is a wrapper, not a project.
  const roots = [
    { slug: 'dsh-mesh', key: ROOT },
    { slug: 'wt', key: `${ROOT}/.wt` },
  ]
  assert.equal(outermostRootOf(roots, `${ROOT}/.wt`)?.slug, 'dsh-mesh', 'the shared .wt reports the project')
  assert.equal(outermostRootOf(roots, `${ROOT}/.wt/derived-role`)?.slug, 'dsh-mesh', 'a worktree inside .wt reports the project')
  assert.equal(outermostRootOf(roots, ROOT), null, 'the root itself is not derived (primary/member semantics stay)')
  assert.equal(outermostRootOf(roots, 'd:/path/to/dsh-mesh/public-other'), null, 'segment-wise, not string-prefix')
  assert.equal(outermostRootOf(roots, 'd:/path/to/elsewhere/.wt'), null, 'below an unregistered directory is not derived')
  assert.equal(outermostRootOf([], `${ROOT}/x`), null)
  assert.equal(isStrictlyUnderDir(`${ROOT}/.wt`, ROOT), true)
  assert.equal(isStrictlyUnderDir(`${ROOT}\\.wt\\x`, ROOT), true, 'separator spelling does not matter')
  assert.equal(isStrictlyUnderDir(ROOT, ROOT), false, 'never the root itself')
  assert.equal(isStrictlyUnderDir(`${ROOT}2/x`, ROOT), false, 'a sibling with the same prefix is outside')
  assert.equal(isStrictlyUnderDir('', ROOT), false)
  assert.equal(isStrictlyUnderDir(`${ROOT}/x`, ''), false)
})

test('unknown workspace: empty string, no guessing', () => {
  assert.equal(buildRoleLine({ workspace: '', isPrimaryRouter: true, primaryRouterSessionId: 'session-a' }), '')
  assert.equal(buildRoleLine({ workspace: null, role: 'docs' }), '')
  assert.equal(buildRoleLine(), '')
})

test('the composed dispatch starts with the role line and keeps body + role card after it', () => {
  const roleLine = buildRoleLine({ workspace: 'dsh-mesh', role: 'docs', primaryRouterSessionId: 'session-a' })
  const composed = composeTaskText({
    roleLine,
    text: '[TASK T-1 · THREAD - · BATCH - · FROM session-a] 2026-12-06T10:00+08:00\n\n做这件事\n',
    roleCardText: '\n\n## 角色卡（自动注入 · docs）\n只改 docs\n',
  })
  assert.ok(composed.startsWith('[角色] '), 'the injected text must start with the role line')
  assert.match(composed, /role=worker\(docs\)/)
  const lineEnd = composed.indexOf('\n')
  assert.match(composed.slice(lineEnd + 1), /^\[TASK T-1/, 'the task body follows the role line unchanged')
  assert.ok(composed.endsWith('只改 docs\n'), 'the role card stays last')
})

test('no role line leaves the existing text byte-for-byte unchanged', () => {
  assert.equal(composeTaskText({ roleLine: '', text: 'abc', roleCardText: '\ncard' }), 'abc\ncard')
  assert.equal(composeTaskText({ text: 'abc' }), 'abc')
})

test('both injection points deliver through the single door, and the line still comes first', () => {
  const index = readFileSync(new URL('../plugins/mesh-waker/index.js', import.meta.url), 'utf8')
  assert.match(index, /function roleLineFor\(/, 'the line is built from the workspace registry')
  assert.match(index, /async function deliverText\(/, 'one door composes the line for every delivery')
  // mesh_dispatch and /mesh/inject hand their body to the same door, so a caller cannot tell which
  // transport delivered the task by reading the text.
  assert.equal(index.match(/await deliverText\(session\.id, deliveredText, \{/g)?.length, 1)
  assert.equal(index.match(/await deliverText\(target\.id, deliveredText, \{/g)?.length, 1)
  // The role line must come FIRST: a body-then-line concatenation is the bug this replaces.
  assert.ok(!index.includes('deliveredText + roleCardText'), 'no hand-made concatenation may survive')
  // Coverage of the other delivery paths (digest, receipt, rotation reminder, wake, ...) is pinned
  // mechanically in role-line-coverage.test.mjs.
})
