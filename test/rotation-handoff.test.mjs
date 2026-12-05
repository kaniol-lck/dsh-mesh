/**
 * 轮换交接的纯逻辑测试。
 *
 * 两条规则都来自 2026-11-30 NAS xiajiang 的真实失败：
 *   1. 轮换由被轮换的会话自己执行 → 归档自己必然 400 → 旧逻辑重试 3 次后把成功轮换报成失败；
 *   2. 工作区没有 scripts/ 也没有 .worklog/bin/ → 旧的 mesh-dispatch 投递静默跳过，新会话
 *      永远不知道有交接件。
 * 这里锁住的是「判据」与「正文必须包含什么」，不是脚本的 IO。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRotationHandoffText, isSelfRotation } from '../skills/worklog/scripts/lib/rotation-handoff.mjs'
import { buildRotationFeedback } from '../skills/worklog/scripts/lib/rotation-feedback.mjs'

test('isSelfRotation: only when both ids are present and equal', () => {
  assert.equal(isSelfRotation('session-a', 'session-a'), true)
  assert.equal(isSelfRotation('session-a', 'session-b'), false)
  // 缺 DSH_SESSION_ID 时无法判定「自己」，必须当作不是（否则会跳过本该做的归档）。
  assert.equal(isSelfRotation(null, 'session-a'), false)
  assert.equal(isSelfRotation('', 'session-a'), false)
  assert.equal(isSelfRotation('session-a', null), false)
  assert.equal(isSelfRotation('  session-a  ', 'session-a'), true)
})

test('handoff text: names the new role and where the handoff lives', () => {
  const text = buildRotationHandoffText({
    slug: 'xiajiang',
    oldSession: 'session-a2208ccb',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-11-30.md',
    feedbackTotal: 3,
  })
  assert.match(text, /你是 xiajiang 的新协调/)
  assert.match(text, /rotation-feedback-2026-11-30\.md（3 项）/)
  assert.match(text, /已 release/)
  // 不需要移交归档时，不能出现归档命令（否则新会话会重复归档）。
  assert.doesNotMatch(text, /sessions\/archive/)
})

test('handoff text: worker mode names the role', () => {
  const text = buildRotationHandoffText({
    slug: 'dsh-mesh',
    mode: 'worker',
    roleArg: 'docs',
    oldSession: 'session-x',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-11-30.md',
  })
  assert.match(text, /新 worker docs/)
})

test('handoff text: carries the archive command when self-archiving is impossible', () => {
  const text = buildRotationHandoffText({
    slug: 'xiajiang',
    oldSession: 'session-a2208ccb',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-11-30.md',
    selfArchiveDeferred: true,
    base: 'http://127.0.0.1:8795',
  })
  assert.match(text, /必须由你执行/)
  assert.match(text, /http:\/\/127\.0\.0\.1:8795\/mesh\/sessions\/archive/)
  assert.match(text, /"session":"session-a2208ccb","archived":true/)
  assert.match(text, /复核 archived:true/)
})

test('handoff text: an old turn that is still open gets a way out (cancel, then archive)', () => {
  // 2026-12-05 实测：老会话的回合一直在等新会话，archive 返回 400 "active (turn)"。
  // 只给 archive 命令 = 新会话撞墙；正文必须带上「先 cancel 再归档」。
  const text = buildRotationHandoffText({
    slug: 'dsh-mesh',
    oldSession: 'session-b153346b',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-12-05.md',
    selfArchiveDeferred: true,
    base: 'http://127.0.0.1:8795',
  })
  assert.match(text, /active \(turn\)/)
  assert.match(text, /\/mesh\/cancel/)
  assert.match(text, /"session":"session-b153346b"/)
})

test('rotation feedback: returns a repo-relative path, never undefined', () => {
  // 2026-12-05：调用方读 feedback.relPath，而这里只返回 path → 交接正文写成
  // 「交接件与老会话尾巴：undefined（20 项）」，新会话不知道去哪读。
  const root = mkdtempSync(join(tmpdir(), 'rotation-feedback-'))
  try {
    const worklogDir = join(root, '.worklog')
    mkdirSync(join(worklogDir, 'todo'), { recursive: true })
    writeFileSync(join(worklogDir, 'todo', 'l1.md'), '- [P1] demo —— 归属：l1；状态：进行中；进展：2026-12-05\n', 'utf8')
    const feedback = buildRotationFeedback({
      worklogDir,
      meshHome: join(root, 'mesh-home'),
      slug: 'dsh-mesh',
      oldSession: 'session-old',
      created: 'session-new',
      mode: 'coordinator',
      today: '2026-12-05',
    })
    assert.equal(feedback.relPath, '.worklog/handoff/rotation-feedback-2026-12-05.md')
    assert.equal(feedback.openTodos, 1)
    assert.notEqual(feedback.relPath, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
