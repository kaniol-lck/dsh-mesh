/**
 * 轮换交接的纯逻辑：谁在轮换、交接正文长什么样。
 *
 * 为什么单独成文件：`rotate-session.mjs` 一被 import 就会跑主流程（它顶层的 argv 解析与
 * selftest 分支都在模块作用域里），所以那两个判断只能靠「抽出来」才测得到。
 *
 * 两条规则都有实证：
 *   · 老会话就是执行者自己 —— 轮换按政策由被轮换的会话执行，所以这是常态。DSH 对「仍在
 *     回合内」的会话返回 HTTP 400，重试没有意义（2026-11-30 NAS xiajiang：3 次全 400，
 *     旧逻辑据此把一次成功轮换报成失败）。归档必须**移交**给新会话。
 *   · 交接件必须真的投到新会话 —— 2026-11-30 同一台机器上，工作区没有 scripts/ 也没有
 *     .worklog/bin/，旧的 mesh-dispatch 投递静默跳过，新会话永远不知道有交接件。
 */

/**
 * 执行者是不是「正在被轮换的那个会话」。
 * @param {string|null} mySessionId 执行者所在会话（DSH_SESSION_ID）
 * @param {string|null} oldSessionId 被轮换的会话
 */
export function isSelfRotation(mySessionId, oldSessionId) {
  const mine = String(mySessionId ?? '').trim()
  const old = String(oldSessionId ?? '').trim()
  return Boolean(mine) && Boolean(old) && mine === old
}

/**
 * 投给新会话的交接正文。放四件事：身份结论、**交接件**在哪、老会话尾巴在哪、以及
 * （自己归档不了自己时）那条必须由它执行的归档命令。
 *
 * 交接件与尾巴是两件东西，必须分开写、各带路径：交接件是 `<slug|role>-<date>.md` 的六节正文；
 * 尾巴是 `rotation-feedback-<date>.md`，只列未结任务/未签收回执/进行中待办。2026-12-14 实测：
 * 正文把尾巴叫成「交接件」、又没给真交接件的路径，新协调读到 0 项的尾巴就宣布「交接件为空」，
 * 真正的交接件（§二第一条）被漏读——它据以判断自己接了什么，正文是唯一入口。
 */
export function buildRotationHandoffText({
  slug,
  mode = 'coordinator',
  roleArg = null,
  oldSession,
  handoffRelPath = null,
  feedbackRelPath,
  feedbackTotal = 0,
  selfArchiveDeferred = false,
  base = 'http://127.0.0.1:8795',
} = {}) {
  const role = mode === 'worker' ? ` worker ${roleArg ?? ''}`.trimEnd() : '协调'
  const head = `[轮换交接] 你是 ${slug} 的新${role}（注册表已切换，老会话 ${oldSession} 已 release）。`
  const where = handoffRelPath
    ? `\n1) **交接件（必读）**：${handoffRelPath} —— 六节：当前状态 / 在飞 / 未完成 / 决策与坑 / 下一步建议 / 轮换复盘。` +
      `\n2) **老会话尾巴（不是交接件）**：${feedbackRelPath}（${feedbackTotal} 项：未结任务 / 未签收回执 / 进行中待办）。` +
      `\n   尾巴 0 项只表示「没有欠账」，**不代表交接件为空**；交接件不存在才是异常。`
    : // 交接件路径缺失时绝不允许退化成「只给尾巴清单」——新会话会把尾巴当成交接件（2026-12-14 事故）。
      `\n1) **交接件缺失（这是异常，不要开始干活，先报告）**：没有定位到 .worklog/handoff/<slug|role>-<日期>.md。` +
      `\n2) **老会话尾巴（不是交接件）**：${feedbackRelPath}（${feedbackTotal} 项：未结任务 / 未签收回执 / 进行中待办）。` +
      `\n   这只是尾巴清单，不能用来判断交接件的内容；先让派单方补交接件再接手。`
  const archive = selfArchiveDeferred
    ? `\n3) 归档老会话（它就在自己的回合里，自己归档不了自己，必须由你执行）：\n` +
      `   curl -s -X POST ${base}/mesh/sessions/archive -H 'content-type: application/json' ` +
      `-d '{"session":"${oldSession}","archived":true}'\n` +
      // 2026-12-05 实测：老会话的回合因等待新会话而一直开着，archive 直接返回 400 "active (turn)"；
      // 只写 archive 命令等于让新会话撞墙，必须先收敛它的回合（cancel 只停回合，不删会话）。
      `   若返回 "active (turn)"（它还在回合里出不来），先 curl -s -X POST ${base}/mesh/cancel ` +
      `-H 'content-type: application/json' -d '{"session":"${oldSession}","reason":"rotation handoff"}' 再重试归档；\n` +
      `   最后 GET /mesh/sessions 复核 archived:true。`
    : ''
  return head + where + archive
}
