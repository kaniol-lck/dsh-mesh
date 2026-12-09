/**
 * lib/tool-shell.mjs — 工作区 `.worklog/bin/<tool>.mjs` 转发壳的唯一实现。
 *
 * 为什么壳需要「唯一实现」：一个能力只该有一份真实现，工作区那份只是转发。但**生成壳的地方有两个**
 * （`tool-doctor.mjs --apply` 修腐化、`bin/install.mjs --workspace` 补缺），两边各写一份模板就会
 * 各自漂移——而壳的唯一判据是内容里的标记行，模板一漂移，巡检就认不出自己生成的壳了。
 *
 * 判定与生成都从这里取：`SHELL_MARKER` / `isGeneratedShell()` 给判定侧，`buildShell()` 给生成侧。
 * 壳的转发逻辑（三路兜底：`WORKLOG_SCRIPTS` → 本仓 `skills/` → 已安装技能）与存量手写壳相同，
 * 因此**新生成的壳与存量壳可直接互换**，不需要迁移。
 */

/** 技能里有实现、工作区那份应当只是壳的脚本（工作区文件名 = 技能里的实现名）。 */
export const MANAGED_TOOLS = ['rotate-session.mjs', 'roadmap.mjs', 'check-team.mjs', 'add-todo.mjs', 'defects.mjs']

/** 标记行：生成侧写在壳首，判定侧据此把自己生成的壳与手写副本区分开。 */
export const SHELL_MARKER = '// MESH-TOOL-SHELL'

/** 这段文本是不是本模块生成的壳？只认行首标记，避免正文偶然提到标记就被判成壳。 */
export function isGeneratedShell(text) {
  return /^\/\/ *MESH-TOOL-SHELL/m.test(String(text ?? ''))
}

/**
 * 生成标准转发壳：按 `WORKLOG_SCRIPTS` → 本仓 `skills/` → 已安装技能 三路兜底。
 *
 * 找不到实现时**退 1 并逐条打印找过的路径**——「壳在、实现不在」是最难查的一种失败，
 * 报错必须自己说明它在找什么。
 */
export function buildShell(localName, implName) {
  return `#!/usr/bin/env node
${SHELL_MARKER} — 这是转发壳，不要在这里写实现。
// 真实实现在 worklog 技能包里（skills/worklog/scripts/${implName}）。
// 改实现去技能包；本文件由 tool-doctor.mjs / bin/install.mjs 生成，重新生成会覆盖手改内容。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const candidates = [
  process.env.WORKLOG_SCRIPTS ? path.join(process.env.WORKLOG_SCRIPTS, '${implName}') : null,
  path.join(repo, 'skills', 'worklog', 'scripts', '${implName}'),
  path.join(process.env.HOME || process.env.USERPROFILE || '', '.dsh', 'skills', 'worklog', 'scripts', '${implName}'),
].filter(Boolean)
const impl = candidates.find((file) => existsSync(file))
if (!impl) {
  console.error('${localName} not found. Install the worklog skill or set WORKLOG_SCRIPTS.')
  for (const candidate of candidates) console.error('  - ' + candidate)
  process.exit(1)
}
const result = spawnSync(process.execPath, [impl, ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(result.status ?? 1)
`
}
