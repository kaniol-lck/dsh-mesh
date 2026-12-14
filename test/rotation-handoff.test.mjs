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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('handoff text: 交接件与老会话尾巴是两个文件、各带路径', () => {
  // 2026-12-14 事故：正文把 rotation-feedback 叫成「交接件」，真交接件（六节正文）从未出现，
  // 新协调读到 0 项的尾巴就宣布「交接件为空」，§二第一条（网易云三件）被漏读。
  const handoffRel = '.worklog/handoff/xiajiang-2026-12-14.md'
  const feedbackRel = '.worklog/handoff/rotation-feedback-2026-12-14.md'
  const text = buildRotationHandoffText({
    slug: 'xiajiang',
    oldSession: 'session-a2208ccb',
    handoffRelPath: handoffRel,
    feedbackRelPath: feedbackRel,
    feedbackTotal: 0,
  })
  assert.match(text, /你是 xiajiang 的新协调/)
  assert.match(text, /已 release/)
  // ①「交接件」这一条只指向真交接件，尾巴 0 项不影响它
  const handoffLine = text.split('\n').find((line) => line.includes('交接件（必读）'))
  assert.ok(handoffLine, '正文必须有一条「交接件（必读）」')
  assert.ok(handoffLine.includes(handoffRel), `交接件行没有真交接件路径: ${handoffLine}`)
  assert.ok(!handoffLine.includes(feedbackRel), `交接件行错指尾巴文件: ${handoffLine}`)
  // ② 尾巴单独一条、带路径、明说自己不是交接件
  const feedbackLine = text.split('\n').find((line) => line.includes('老会话尾巴'))
  assert.ok(feedbackLine, '正文必须有一条「老会话尾巴」')
  assert.ok(feedbackLine.includes(feedbackRel), `尾巴行没有尾巴路径: ${feedbackLine}`)
  assert.match(feedbackLine, /（0 项/)
  assert.match(feedbackLine, /不是交接件/)
  assert.match(text, /不代表交接件为空/)
  // 不需要移交归档时，不能出现归档命令（否则新会话会重复归档）。
  assert.doesNotMatch(text, /sessions\/archive/)
})

test('handoff text: 交接件缺失时明说异常，不把尾巴说成交接件', () => {
  const text = buildRotationHandoffText({
    slug: 'home-intelligence',
    oldSession: 'session-x',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-12-14.md',
    feedbackTotal: 0,
  })
  assert.match(text, /交接件缺失（这是异常，不要开始干活，先报告）/)
  assert.match(text, /没有定位到/)
  assert.match(text, /这只是尾巴清单/)
  // 缺交接件时不能有任何一行仍说「交接件（必读）」，更不能把尾巴当成交接件
  assert.doesNotMatch(text, /交接件（必读）/)
})

test('handoff text: 顺序＝交接件 → 尾巴 → 归档命令', () => {
  const text = buildRotationHandoffText({
    slug: 'dsh-mesh',
    oldSession: 'session-b153346b',
    handoffRelPath: '.worklog/handoff/dsh-mesh-2026-12-14.md',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-12-14.md',
    feedbackTotal: 2,
    selfArchiveDeferred: true,
    base: 'http://127.0.0.1:8795',
  })
  const handoffAt = text.indexOf('交接件（必读）')
  const feedbackAt = text.indexOf('老会话尾巴')
  const archiveAt = text.indexOf('归档老会话')
  assert.ok(handoffAt >= 0 && archiveAt >= 0, '三条都必须存在')
  assert.ok(handoffAt < feedbackAt && feedbackAt < archiveAt, `顺序错: 交接件@${handoffAt} 尾巴@${feedbackAt} 归档@${archiveAt}`)
})

test('handoff text: worker mode names the role', () => {
  const text = buildRotationHandoffText({
    slug: 'dsh-mesh',
    mode: 'worker',
    roleArg: 'docs',
    oldSession: 'session-x',
    handoffRelPath: '.worklog/handoff/docs-2026-12-14.md',
    feedbackRelPath: '.worklog/handoff/rotation-feedback-2026-12-14.md',
  })
  assert.match(text, /新 worker docs/)
})

test('handoff text: carries the archive command when self-archiving is impossible', () => {
  const text = buildRotationHandoffText({
    slug: 'xiajiang',
    oldSession: 'session-a2208ccb',
    handoffRelPath: '.worklog/handoff/xiajiang-2026-11-30.md',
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
    handoffRelPath: '.worklog/handoff/dsh-mesh-2026-12-05.md',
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
      handoffRelPath: '.worklog/handoff/dsh-mesh-2026-12-05.md',
    })
    assert.equal(feedback.relPath, '.worklog/handoff/rotation-feedback-2026-12-05.md')
    assert.equal(feedback.openTodos, 1)
    assert.notEqual(feedback.relPath, undefined)
    // 尾巴文件首行自曝身份：只打开这个文件的新会话，不能把「0 项」当成「交接为空」。
    const firstLine = readFileSync(feedback.path, 'utf8').split(/\r?\n/)[0]
    assert.match(firstLine, /不是交接件/)
    assert.ok(firstLine.includes('.worklog/handoff/dsh-mesh-2026-12-05.md'), `首行没指向交接件: ${firstLine}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
