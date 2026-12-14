// 轮换反馈：把老会话的「未结任务 / 未签收回执 / 进行中待办」汇总成一个文件。
// 从 rotate-session.mjs 抽出来是为了可单测（不跑整个轮换也能用真实台账验证）。
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/** tasks.jsonl 是追加日志：同一 taskId 取最后一行（2026-11-14 误报教训）。 */
export function readLastTaskRows({ meshHome, slug }) {
  for (const file of [join(meshHome, 'ws', slug, 'tasks.jsonl'), join(meshHome, 'local', 'tasks.jsonl')]) {
    if (!existsSync(file)) continue
    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
    const latest = new Map()
    for (const row of rows) latest.set(row.taskId, row)
    return [...latest.values()]
  }
  return []
}

/**
 * `relPath` 是相对工作区根（`worklogDir` 的上一级）的路径，给投给新会话的交接正文用：
 * 交接正文里写绝对路径既长又暴露本机拓扑，写 basename 又找不到。
 * @returns {{ path: string, relPath: string, total: number, openTasks: number, unacked: number, openTodos: number }}
 */
export function buildRotationFeedback({
  worklogDir,
  meshHome,
  slug,
  oldSession,
  created,
  mode,
  roleArg,
  today,
  handoffRelPath = null,
  outDir = join(worklogDir, 'handoff'),
}) {
  if (!oldSession) throw new Error('oldSession is required')
  const roles = mode === 'worker' ? [String(roleArg)] : ['协调', 'l1']
  const tasks = readLastTaskRows({ meshHome, slug })
  const openTasks = tasks.filter((row) => row.targetSessionId === oldSession && ['pending', 'started'].includes(row.status))
  // 只认 digest 时代的回执（receiptDigestSessionId 有值）：更早的 queue 回执是立即注入的，
  // 没有 ackedAt 字段不代表「没人签收」（2026-11-14 实测会把 52 条历史单误报成孤儿）。
  const unacked = tasks.filter((row) =>
    row.requester === oldSession && row.settledAt && !row.ackedAt && row.receiptMode === 'queue' && row.receiptDigestSessionId)
  const openTodos = []
  const todoDir = join(worklogDir, 'todo')
  if (existsSync(todoDir)) {
    for (const name of readdirSync(todoDir).filter((n) => n.endsWith('.md'))) {
      const lines = readFileSync(join(todoDir, name), 'utf8').split(/\r?\n/)
      lines.forEach((line, index) => {
        if (!line.startsWith('- [') || !line.includes('状态：进行中')) return
        const owner = /归属：([^；\n]+)/.exec(line)
        if (!owner || !roles.includes(owner[1].trim())) return
        openTodos.push({ file: name, line: index + 1, text: line.slice(0, 140) })
      })
    }
  }
  const total = openTasks.length + unacked.length + openTodos.length
  // 文件自曝身份：只打开这个文件的新会话，不能把「0 项尾巴」读成「交接为空」（2026-12-14 事故）。
  const handoffHint = handoffRelPath ?? `.worklog/handoff/${mode === 'worker' ? roleArg : slug}-${today}.md`
  const out = [
    `> 本文件只列老会话尾巴（未结任务 / 未签收回执 / 进行中待办），**不是交接件**；交接件见 ${handoffHint}。`,
    '',
    `# 轮换反馈 · ${today}`,
    '',
    `> 旧会话 \`${oldSession}\` → 新会话 \`${created}\`（workspace \`${slug}\`）。`,
    '> 接手方 30 分钟内逐条处理：未签收回执用 `mesh_ack`，未结任务用 `mesh_tasks` / `verify-task` 复核。',
    '',
    `## 未结任务（${openTasks.length}）`,
    ...(openTasks.length
      ? openTasks.map((row) => `- ${row.taskId} status=${row.status} target=${String(row.targetSessionId).slice(0, 12)} subject=${String(row.subject ?? '').slice(0, 80)}`)
      : ['- 无']),
    '',
    `## 未签收回执（${unacked.length}）`,
    ...(unacked.length
      ? unacked.map((row) => `- ${row.taskId} settled=${new Date(Number(row.settledAt)).toISOString()} receiptStatus=${row.receiptStatus ?? '-'}`)
      : ['- 无']),
    '',
    `## 进行中待办（${openTodos.length}）`,
    ...(openTodos.length ? openTodos.map((t) => `- ${t.file}:${t.line} ${t.text}`) : ['- 无']),
    '',
  ]
  mkdirSync(outDir, { recursive: true })
  const path = join(outDir, `rotation-feedback-${today}.md`)
  writeFileSync(path, out.join('\n'), 'utf8')
  // 交接正文里要一个能直接读的路径（2026-12-05 实测：调用方读的是 relPath，而这里只返回 path，
  // 于是投给新会话的正文里出现「交接件与老会话尾巴：undefined（20 项）」——新会话根本不知道读哪个文件）。
  const relPath = relative(resolve(worklogDir, '..'), path).replaceAll('\\', '/')
  return { path, relPath, total, openTasks: openTasks.length, unacked: unacked.length, openTodos: openTodos.length }
}
