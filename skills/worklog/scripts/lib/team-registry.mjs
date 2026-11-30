/**
 * team-registry.mjs — 团队成员登记表的读写与轮换更新（`rotate-session` 是唯一写者）。
 *
 * 拆两层：
 *   - `applyTeamRotation(team, rotation)`：纯函数，只算「轮换后登记表应该长什么样」；
 *   - `updateTeamRegistry(filePath, rotation)`：读文件 → 纯函数 → 写文件。
 * 这样测试可以给 `updateTeamRegistry` 一个临时路径，走**和生产完全相同的代码**，不碰真表。
 *
 * 为什么需要这个模块：分工以会话表为准，而会话 id 每次轮换都会变。若靠人手改，
 * 登记表三天就会指向退役会话（本项目反复吃「账本与事实脱节」的亏）。核对侧是同包的
 * `scripts/check-team.mjs` —— 它只读对账，不写；写入点收敛在这里，保证「一份真相、一个写者」。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

/**
 * @param {object} team            当前 team.json 内容（不会被就地修改）
 * @param {object} rotation
 * @param {string} rotation.memberId   成员 id（worker 用 role，协调用 'l1'）
 * @param {string} rotation.oldSession 退役会话
 * @param {string} rotation.newSession 新会话
 * @param {string} [rotation.newTitle] 新会话标题
 * @param {string} rotation.today      ISO 日期（YYYY-MM-DD）
 * @param {boolean} rotation.archived  老会话是否已**复核确认**归档
 * @returns {{ok:boolean, team?:object, reason?:string, note?:string}}
 */
export function applyTeamRotation(team, { memberId, oldSession, newSession, newTitle, today, archived }) {
  if (!team || !Array.isArray(team.members)) return { ok: false, reason: '登记表缺 members 数组' }
  if (!memberId || !oldSession || !newSession) return { ok: false, reason: 'memberId/oldSession/newSession 必填' }
  if (oldSession === newSession) return { ok: false, reason: 'oldSession 与 newSession 相同，不是轮换' }

  const next = JSON.parse(JSON.stringify(team))
  const member = next.members.find((m) => m.id === memberId)
  if (!member) return { ok: false, reason: `登记表里没有成员 "${memberId}"` }
  if (!Array.isArray(member.sessions)) member.sessions = []

  const notes = []

  // 老会话 → history。`until` 表示「退役于」，`archived` 只在复核通过时写 true：
  // 两者语义不同，混用会让「没归档」这件事从账上消失。
  const prev = member.sessions.find((s) => s.sessionId === oldSession)
  if (prev) {
    prev.active = false
    prev.until = today
    if (archived) prev.archived = true
    else notes.push('老会话未确认归档（已标 until，未标 archived）')
  } else {
    member.sessions.push({ sessionId: oldSession, active: false, until: today, ...(archived ? { archived: true } : {}) })
    notes.push('老会话原不在登记表，已补为 history')
  }

  // 新会话 → 唯一 active。先把所有其它 active 降级，保证「恰好一个」恒成立
  // （check-team.mjs 的 T4；少这一步，历史上手动维护的重复 active 会一直残留）。
  for (const s of member.sessions) {
    if (s.sessionId !== newSession) s.active = false
  }
  const fresh = member.sessions.find((s) => s.sessionId === newSession)
  if (fresh) {
    fresh.active = true
    fresh.since = today
    if (newTitle) fresh.title = newTitle
    delete fresh.until
    delete fresh.archived
  } else {
    member.sessions.push({ sessionId: newSession, ...(newTitle ? { title: newTitle } : {}), active: true, since: today })
  }

  next.updatedAt = today
  return { ok: true, team: next, note: notes.length ? notes.join('；') : null }
}

/**
 * 读文件 → 应用轮换 → 写回。失败不抛（轮换本身已完成，不能因为登记表没更新就判整次失败）。
 * @returns {{ok:boolean, note?:string, reason?:string}}
 */
export function updateTeamRegistry(filePath, rotation) {
  if (!existsSync(filePath)) return { ok: false, reason: `${filePath} 不存在` }
  let team
  try {
    team = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    return { ok: false, reason: `解析失败：${error.message}` }
  }
  const result = applyTeamRotation(team, rotation)
  if (!result.ok) return result
  try {
    writeFileSync(filePath, JSON.stringify(result.team, null, 2) + '\n', 'utf8')
  } catch (error) {
    return { ok: false, reason: `写入失败：${error.message}` }
  }
  return { ok: true, note: result.note }
}
