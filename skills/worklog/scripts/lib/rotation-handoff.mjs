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
 * 投给新会话的交接正文。只放三件事：身份结论、交接件在哪、以及（自己归档不了自己时）
 * 那条必须由它执行的归档命令。
 */
export function buildRotationHandoffText({
  slug,
  mode = 'coordinator',
  roleArg = null,
  oldSession,
  feedbackRelPath,
  feedbackTotal = 0,
  selfArchiveDeferred = false,
  base = 'http://127.0.0.1:8795',
} = {}) {
  const role = mode === 'worker' ? ` worker ${roleArg ?? ''}`.trimEnd() : '协调'
  const head = `[轮换交接] 你是 ${slug} 的新${role}（注册表已切换，老会话 ${oldSession} 已 release）。`
  const where = `\n1) 交接件与老会话尾巴：${feedbackRelPath}（${feedbackTotal} 项）`
  const archive = selfArchiveDeferred
    ? `\n2) 归档老会话（它就在自己的回合里，自己归档不了自己，必须由你执行）：\n` +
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
