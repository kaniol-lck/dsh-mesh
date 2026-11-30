#!/usr/bin/env node
/**
 * add-todo.mjs — append one todo line to `.worklog/todo/<role>.md` **without** the
 * "。验收：" trap.
 *
 * Why this exists: the same mistake was made four times in one session (and three
 * times on 2026-11-01, see WORKLOG `DEFECT: todo-field-segment`). The parser only
 * treats a field as a field when it starts a `；`-separated segment, so
 * "……。验收：…" silently folds into the previous description and `roadmap --check`
 * then reports a bare "missing 验收：". The error message explains it, but the cost
 * is a full write → check → fix → rewrite round trip each time.
 *
 * Normalising here is mechanical: a field keyword that follows 。 or ， is moved to
 * the segment start, because in this ledger format a field never follows a period.
 * The line is then validated against the real parser before it is written, so a bad
 * entry never reaches the file.
 *
 * Usage:
 *   node .worklog/bin/add-todo.mjs --role docs --entry-file entry.txt
 *   node .worklog/bin/add-todo.mjs --role docs --text '- [P2] …；验收：…；归属：docs；状态：已完成；进展：2026-11-30'
 *   node .worklog/bin/add-todo.mjs --role docs --entry-file entry.txt --dry-run
 *
 * Exit codes: 0 written (or valid under --dry-run), 1 invalid entry / bad args.
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const FIELDS = ['验收', '状态', '归属', '进展', '功能', '证据']

/**
 * 仓库根不再假设脚本住在 `<repo>/.worklog/bin/`：发布后脚本在
 * `~/.dsh/skills/worklog/scripts/`。解析顺序：`--repo <dir>` → `--workspace <slug>`
 * （取 workspaces.json[slug].cwd）→ 当前目录向上找 `.worklog/`。
 */
function resolveRepo(explicitRepo, workspaceSlug) {
  if (explicitRepo) return path.resolve(explicitRepo)
  if (workspaceSlug) {
    try {
      const registry = JSON.parse(readFileSync(path.join(homedir(), '.dsh', 'mesh-waker', 'workspaces.json'), 'utf8'))
      const cwd = registry?.workspaces?.[workspaceSlug]?.cwd
      if (cwd) return path.resolve(cwd)
    } catch {
      /* 注册表读不到就退回 cwd 探测 */
    }
  }
  let dir = path.resolve(process.cwd())
  for (;;) {
    if (existsSync(path.join(dir, '.worklog'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(process.cwd())
    dir = parent
  }
}

const USAGE = `add-todo.mjs — append a validated todo line

Usage:
  node ~/.dsh/skills/worklog/scripts/add-todo.mjs --role <slug> --entry-file <file> [--dry-run]
  node ~/.dsh/skills/worklog/scripts/add-todo.mjs --role <slug> --text '<entry>' [--dry-run]
  （.worklog/bin/add-todo.mjs 是同一实现的薄壳；--repo / --workspace 可指定目标工作区）

What it fixes for you:
  · a field keyword after 。 or ，is moved to the start of a 「；」segment
    (the parser only sees fields at segment starts)
  · the line is parsed by skills/worklog/scripts/roadmap.mjs's rules before writing

Exit codes: 0 ok, 1 invalid entry or bad args.`

function parseArgs(argv) {
  const options = { role: null, text: null, entryFile: null, repo: null, workspace: null, dryRun: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      if (argv[index + 1] === undefined) throw new Error(`${arg} requires a value`)
      index += 1
      return argv[index]
    }
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--role') options.role = value()
    else if (arg === '--text') options.text = value()
    else if (arg === '--entry-file') options.entryFile = value()
    else if (arg === '--repo') options.repo = value()
    else if (arg === '--workspace') options.workspace = value()
    else if (arg === '--dry-run') options.dryRun = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

/** Move `。验收：` / `，验收：` to a `；` segment start. */
export function normalizeEntry(raw) {
  let text = String(raw ?? '').trim()
  for (const field of FIELDS) {
    const pattern = new RegExp(`[。，,.]\\s*${field}：`, 'g')
    text = text.replace(pattern, `；${field}：`)
  }
  return text
}

/** Same structural rules the roadmap parser enforces for one line. */
export function validateEntry(raw) {
  const problems = []
  const line = String(raw ?? '').trim()
  const match = /^- \[(P[0-2])\] (.+)$/.exec(line)
  if (!match) {
    problems.push('must start with "- [P0|P1|P2] "')
    return problems
  }
  const body = match[2]
  const segments = body.split('；')
  const fields = new Map()
  for (const segment of segments.slice(1)) {
    const field = /^(验收|状态|归属|进展|功能|证据)：(.+)$/.exec(segment)
    if (field) fields.set(field[1], field[2].trim())
  }
  if (!body.includes('——')) problems.push('missing " —— " between title and description')
  if (!fields.get('验收')) problems.push('missing 验收：（it must start a 「；」segment）')
  if (!fields.get('归属')) problems.push('missing 归属：')
  const status = fields.get('状态')
  if (!status) problems.push('missing 状态：')
  else if (!['未开始', '进行中', '已完成'].includes(status)) problems.push(`invalid 状态 "${status}"`)
  if (status === '进行中') {
    const progress = fields.get('进展')
    if (!progress) problems.push('状态：进行中 requires 进展：YYYY-MM-DD')
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(progress)) problems.push('进展： must be YYYY-MM-DD')
  }
  return problems
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (!options.role) {
    console.error('missing --role (docs | waker | hub | ops | l1 | l2)')
    return 1
  }
  if (!options.text && !options.entryFile) {
    console.error('need --text or --entry-file')
    return 1
  }
  const raw = options.entryFile ? readFileSync(path.resolve(options.entryFile), 'utf8') : options.text
  const entry = normalizeEntry(raw)
  const problems = validateEntry(entry)
  if (problems.length) {
    console.error('entry 非法：')
    for (const problem of problems) console.error(`  · ${problem}`)
    console.error(`\nentry was:\n${entry}`)
    return 1
  }
  if (options.dryRun) {
    console.log(`OK（dry-run，未写入）:\n${entry}`)
    return 0
  }
  const repo = resolveRepo(options.repo, options.workspace)
  const file = path.join(repo, '.worklog', 'todo', `${options.role}.md`)
  if (!existsSync(file)) {
    console.error(`no such todo file: ${file}`)
    return 1
  }
  const current = readFileSync(file, 'utf8')
  const separator = current.endsWith('\n') ? '' : '\n'
  appendFileSync(file, `${separator}${entry}\n`, 'utf8')
  console.log(`appended to .worklog/todo/${options.role}.md`)
  console.log('next: node .worklog/bin/roadmap.mjs --write')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`ERROR ${error.message}`)
    process.exitCode = 1
  }
}
