/**
 * The rotation notice must not tell a workspace to run something it does not have (T-502).
 *
 * What happened: a coordinator in util4freesub received a reminder ending with "精确指标请用本仓的会话
 * 指标工具" and "由本会话执行轮换脚本". That workspace has no rotation script at all — the probe is
 * published, the executor is not — so the one instruction it was given was unrunnable, and it
 * reasonably reported "轮换脚本不存在".
 *
 * The wording bug is the interesting part: waker had already stopped CARRYING a path (it knows paths
 * drift), but it still ASSUMED a tool existed. "Do not embed a path" and "do not assume a tool" are
 * different guarantees, and only the first had been implemented. So the fix is not a better
 * sentence: it is an input (`tool`) that says what was actually found, and two shapes of notice.
 */

import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CANONICAL_ROTATION_COMMAND, describeRotationNotice } from '../plugins/mesh-waker/lib/rotation-watchdog.mjs'
import { WAIT_AGENT_HINT } from '../plugins/mesh-waker/lib/role-line.mjs'

const BASE = { sessionId: 'session-x', role: 'worker:waker', logMB: 9.3, thresholdMB: 8 }

test('rotation notice: with a tool, it names the command and permits execution', () => {
  const command = 'node .worklog/bin/rotate-session.mjs --workspace x'
  const text = describeRotationNotice({ ...BASE, tool: { available: true, command } })

  assert.match(text, /本工作区自带的轮换工具/)
  assert.match(text, /执行轮换脚本（批准是唯一的人工环节）/)
  // The command itself is present, on its own line, and the notice closes with the wait hint.
  assert.ok(text.includes(command), 'the detected command must appear in the notice')
  assert.equal(text.includes(`\n${command}\n`), true)
  assert.equal(text.endsWith(WAIT_AGENT_HINT), true)
  // And the "no script" wording must NOT appear: the two shapes are exclusive.
  assert.doesNotMatch(text, /无轮换脚本|未见.*轮换脚本|无从获取/)
})

test('rotation notice: without a workspace tool, it says so and still gives the installed entry', () => {
  const text = describeRotationNotice({ ...BASE, tool: { available: false } })

  assert.match(text, /本机未见工作区自带的轮换脚本/)
  assert.match(text, /报告 owner/)
  assert.match(text, /不要假装已轮换/)
  // The unconditional instruction (assume a workspace script) is what misled util4freesub; it must
  // stay gone in this branch — the fallback is the installed entry, not "run the workspace script".
  assert.doesNotMatch(text, /执行轮换脚本/)
  // T-mxg9ksv3: silence was the *other* failure mode. "No shell in this workspace" is not "this
  // machine cannot rotate" — the executor always lives in the skill package once installed, so the
  // notice names that path on its own line instead of telling the reader to give up. The last line
  // is the closing wait hint every notice carries (lib/role-line.mjs).
  assert.equal(text.includes(`\n${CANONICAL_ROTATION_COMMAND}\n`), true, `unexpected tail: ${text.slice(-80)}`)
  assert.equal(text.endsWith(WAIT_AGENT_HINT), true)
  assert.equal(text.split('\n').length, 3, 'the fallback command and the hint sit on their own lines')
})

test('rotation notice: a missing `tool` argument behaves like unavailable', () => {
  // Conservative default: not knowing whether a workspace ships a script is not evidence that it does.
  const omitted = describeRotationNotice(BASE)
  const explicit = describeRotationNotice({ ...BASE, tool: { available: false } })

  assert.match(omitted, /本机未见工作区自带的轮换脚本/)
  assert.doesNotMatch(omitted, /执行轮换脚本/)
  assert.equal(omitted, explicit, 'omitting tool must produce exactly the unavailable wording')
})

test('rotation notice: configured advice wins over the detected command', () => {
  // A deployment that wants a wrapper (approval gate, extra flags) keeps control; detection is only
  // a fallback so the reminder is not silent when the tool is present.
  const configured = 'bash ./guarded-rotate.sh --workspace x'
  const text = describeRotationNotice({
    ...BASE,
    advice: configured,
    tool: { available: true, command: 'node .worklog/bin/rotate-session.mjs' },
  })
  assert.ok(text.includes(configured), 'the configured advice must be the one offered')
  assert.equal(text.includes('node .worklog/bin/rotate-session.mjs'), false)
  assert.equal(text.includes(`\n${configured}\n`), true)
})

test('rotation notice: evidence and its limitation are always stated', () => {
  // Both branches keep the honest part: what waker measured, and what it cannot see.
  for (const tool of [{ available: true, command: 'x' }, { available: false }, null]) {
    const text = describeRotationNotice({ ...BASE, tool })
    assert.match(text, /依据=日志大小/)
    assert.match(text, /只看得到日志体积/)
    assert.match(text, /看不到 turn \/ 压缩次数/)
  }
})

test('rotation notice: no "本仓" assumption returns', () => {
  // The earlier task removed a repo path; this one removes the "this repo has it" assumption. Both
  // are the same coupling, so both are pinned here. (A command supplied BY THE CALLER may name a
  // path — that is the deployment's own file — which is why the path check lives on the module
  // source below, not on arbitrary caller text.)
  for (const tool of [{ available: true, command: 'node tool.mjs' }, { available: false }]) {
    const text = describeRotationNotice({ ...BASE, tool })
    assert.doesNotMatch(text, /本仓/)
  }
  const withTool = describeRotationNotice({ ...BASE, tool: { available: true, command: 'node tool.mjs' } })
  assert.ok(withTool.includes('node tool.mjs'))
})

test('rotation notice: the module itself carries neither 本仓 nor a hardcoded rotation path', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'plugins', 'mesh-waker', 'lib', 'rotation-watchdog.mjs'), 'utf8')
  assert.equal(source.includes('本仓'), false, 'the module must not assume a repo-local tool')
  assert.equal(/\.worklog\/bin/.test(source), false, 'and must not hardcode a rotation path')
})
