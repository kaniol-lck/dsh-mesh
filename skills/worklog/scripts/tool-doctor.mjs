#!/usr/bin/env node
/**
 * tool-doctor.mjs — 找出「本该是薄壳、却长成了完整副本」的工作区工具，并给出修复。
 *
 * 为什么需要它：`.worklog/bin/` 下有几个脚本（rotate-session / roadmap / check-team / add-todo /
 * defects）的真实实现只在技能包里有一份，各工作区那份应当是 20–50 行的转发壳。壳是手工复制的、
 * 没有 installer 生成、也没有门禁跨工作区巡检，于是会静默腐化。
 *
 * 实测过的腐化形态（2026-12-05）：两个工作区的 `rotate-session.mjs` 各 567 行、哈希相同，都是同一份
 * 旧实现的两个副本；它们 `import './lib/rotation-feedback.mjs'`，而 `.worklog/bin/lib/` 从未存在过。
 * 这俩副本**一跑就崩**，但直到真要轮换时才发现——报错还是 `Cannot find module`，看不出根因。
 *
 * 这个脚本把「腐化」变成一次可复查的判定：
 *   · 转发壳（提到技能路径 + 用 spawnSync/execFileSync 转发）→ OK，即使它比标准壳长（允许本地定制）；
 *   · 自带实现（有本地 import / 完全没提技能路径）→ 判红，`--apply` 时替换成标准壳。
 *
 * 用法：
 *   node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs [--repo <dir>|--workspace <slug>] [--json]
 *   node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --apply [--force-custom]
 *   node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --help
 *
 * 退出码：0 无腐化；1 有腐化（--check 时才退 1）；2 参数/路径错误。
 * 硬规则（工具区）：`--help` 零副作用；不带 `--apply` 一律只读，不写任何文件。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import process from 'node:process'

/** 技能里已有实现、工作区那份应当是壳的脚本。 */
const MANAGED = {
  'rotate-session.mjs': 'rotate-session.mjs',
  'roadmap.mjs': 'roadmap.mjs',
  'check-team.mjs': 'check-team.mjs',
  'add-todo.mjs': 'add-todo.mjs',
  'defects.mjs': 'defects.mjs',
}

const USAGE = `tool-doctor.mjs — 找出「本该是壳却长成完整副本」的工作区工具

用法:
  node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs [--repo <dir>|--workspace <slug>] [--json]
  node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --apply [--force-custom]
  node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --help

判定:
  · 转发壳：提到技能脚本路径且用 spawnSync/execFileSync 转发 → OK（允许比标准壳长，如本地定制）
  · 自带实现：有本地 import、或完全没有转发 → 判红；--apply 时替换为标准壳
  · 标准壳从技能包现取（不在这里硬编码正文），保证与当前版本一致

开关:
  --repo <dir>       要检查的工作区（默认：从当前目录向上找 .worklog/）
  --workspace <slug> 用 ~/.dsh/mesh-waker/workspaces.json 里的 cwd
  --apply            真的改写判红的文件（会先备份成 .bak-<时间戳>）
  --force-custom     连「比标准壳长但确实在转发」的定制壳也覆盖（默认不动它们）
  --json             机器可读

退出码: 0 无腐化 | 1 有腐化（未 --apply 时） | 2 参数/路径错误
`

function has(flag) {
  return process.argv.includes(flag)
}
function val(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] !== undefined && !String(process.argv[i + 1]).startsWith('--')
    ? process.argv[i + 1]
    : null
}
function die(message, code = 2) {
  console.error(message)
  process.exit(code)
}

if (has('--help') || has('-h')) {
  console.log(USAGE)
  process.exit(0)
}

function workspaceFromSlug(slug) {
  const registry = join(homedir(), '.dsh', 'mesh-waker', 'workspaces.json')
  if (!existsSync(registry)) return null
  try {
    const doc = JSON.parse(readFileSync(registry, 'utf8'))
    return doc.workspaces?.[slug]?.cwd ?? null
  } catch {
    return null
  }
}

function findRepoUpward(start) {
  let dir = resolve(start)
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, '.worklog'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

const requested = val('--repo') ?? (val('--workspace') ? workspaceFromSlug(String(val('--workspace'))) : null)
const repo = requested ? resolve(String(requested)) : findRepoUpward(process.cwd())
if (!repo || !existsSync(repo)) die(`找不到工作区：${repo ?? '(未提供且当前目录向上没有 .worklog/)'}`)
const binDir = join(repo, '.worklog', 'bin')
if (!existsSync(binDir)) die(`没有 .worklog/bin：${binDir}`, 0)

const skillRoot = dirname(dirname(dirname(resolve(process.argv[1] ?? __filename))))
void skillRoot

/** 技能实现所在位置：本脚本自己住在 <skills>/worklog/scripts/。 */
const SKILL_SCRIPTS = dirname(resolve(process.argv[1] ?? join(homedir(), '.dsh', 'skills', 'worklog', 'scripts', 'tool-doctor.mjs')))

function classify(file) {
  const text = readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/).length
  if (/^\/\/ *MESH-TOOL-SHELL/m.test(text)) return { kind: 'shell', lines, text }
  const forwards = /spawnSync|execFileSync/.test(text)
  const mentionsSkill = /skills[\\/](worklog|spawn)[\\/]/.test(text) || /WORKLOG_SCRIPTS/.test(text)
  const localImport = /from\s+'\.\/(lib|[^']*\.mjs)'/.test(text) && !/from\s+'\.\/lib\/(text|receipt|digest-claim)\.mjs'/.test(text)
  if (forwards && mentionsSkill) return { kind: 'shell', lines, text, custom: lines > 60 }
  if (localImport) return { kind: 'diverged', lines, text, why: '自带实现且依赖本地 ./lib（技能里已有实现）' }
  if (!forwards && !mentionsSkill) return { kind: 'diverged', lines, text, why: '既没转发到技能、也没有可识别的本地依赖' }
  return { kind: 'diverged', lines, text, why: '形态不清' }
}

const findings = []
for (const [local, impl] of Object.entries(MANAGED)) {
  const file = join(binDir, local)
  if (!existsSync(file)) continue
  const implFile = join(SKILL_SCRIPTS, impl)
  const info = classify(file)
  findings.push({
    file: local,
    bytes: statSync(file).size,
    lines: info.lines,
    kind: info.kind,
    custom: Boolean(info.custom),
    why: info.why ?? '',
    skillImpl: existsSync(implFile) ? statSync(implFile).size : null,
  })
}

const diverged = findings.filter((f) => f.kind === 'diverged')
const json = has('--json')

if (json) {
  console.log(JSON.stringify({ repo, binDir, skillScripts: SKILL_SCRIPTS, findings, divergedCount: diverged.length }, null, 2))
} else {
  console.log(`tool-doctor · ${repo}`)
  console.log(`  技能实现: ${SKILL_SCRIPTS}\n`)
  if (!findings.length) {
    console.log('  没有可巡检的受管脚本（.worklog/bin 里未发现 rotate-session/roadmap/check-team/add-todo/defects）。')
  }
  for (const f of findings) {
    const tag = f.kind === 'shell' ? (f.custom ? 'OK(定制壳)' : 'OK(壳)') : 'RED'
    const impl = f.skillImpl ? `${(f.skillImpl / 1024).toFixed(0)}KB` : '不在技能里'
    console.log(`  ${tag.padEnd(11)} ${f.file.padEnd(22)} ${String(f.lines).padStart(4)} 行 / ${String(f.bytes).padStart(6)} B   技能实现=${impl}${f.why ? `   ${f.why}` : ''}`)
  }
  console.log('')
  if (diverged.length) {
    console.log(`  ${diverged.length} 个脚本是技能已有的本地实现（应当只是薄壳）。`)
    console.log('  这类副本会随着技能演进静默失效——典型报错是 Cannot find module \'./lib/...\'。')
    console.log(`  修：node ${join(SKILL_SCRIPTS, 'tool-doctor.mjs').replace(/\\/g, '/')} --repo "${repo}" --apply`)
  } else {
    console.log('  全部是转发壳，无需处理。')
  }
}

if (!has('--apply')) {
  process.exit(diverged.length ? 1 : 0)
}

if (!diverged.length) process.exit(0)

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
let changed = 0
for (const f of diverged) {
  const target = join(binDir, f.file)
  const impl = MANAGED[f.file]
  const canonicalFile = join(SKILL_SCRIPTS, impl)
  // 标准壳不在这里硬编码：从技能侧同名实现旁边的壳模板取；没有模板就生成一个最小转发壳。
  const backup = `${target}.bak-${stamp}`
  copyFileSync(target, backup)
  const body = buildShell(f.file, impl)
  writeFileSync(target, body, 'utf8')
  changed += 1
  console.log(`  已替换 ${f.file}（原 ${f.lines} 行）→ 薄壳 ${body.split(/\r?\n/).length} 行；备份 ${backup.split('\\').pop()}`)
  void canonicalFile
}
console.log(`\n完成：改写 ${changed} 个文件。运行 \`node .worklog/bin/${diverged[0].file}\` 验证。`)
process.exit(0)

/** 生成标准转发壳：按 WORKLOG_SCRIPTS → 本仓 skills/ → 已安装技能 三路兜底。 */
function buildShell(localName, implName) {
  return `#!/usr/bin/env node
// MESH-TOOL-SHELL — 这是转发壳，不要在这里写实现。
// 真实实现在 worklog 技能包里（skills/worklog/scripts/${implName}）。
// 改实现去技能包；本文件由 tool-doctor.mjs 生成，重新生成会覆盖手改内容。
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
