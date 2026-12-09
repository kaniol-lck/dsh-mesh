#!/usr/bin/env node
/**
 * check-skill-triggers.mjs — standing invariant: a skill's capabilities must be reachable
 * from its `description` (the only thing the catalog shows and matches on).
 *
 * Why this exists. A skill is loaded because its `description` matched what the session
 * said; sections inside `SKILL.md` are invisible until then. Nothing tied the two together,
 * so capabilities accumulated in the body while the one-line description stayed at its first
 * draft. Measured: `worklog` documents `rotate-session.mjs` (§9), `check-team.mjs` (§10) and
 * `tool-doctor.mjs` (§13), yet its description said only 「台账 / 路线图 / 缺陷统计」 — a
 * session told to 「轮换」 never saw the skill, and the ability was effectively absent.
 * `mesh` had the same gap for its rotation watchdog (§19).
 *
 * Patching those descriptions is the stopgap. The mechanism is: every `skills/<name>/SKILL.md`
 * declares `triggers:` in frontmatter, and this gate fails when a trigger is missing from the
 * description — so adding a section without touching the trigger list goes red instead of
 * silently rotting.
 *
 * Rules, per `skills/<name>/SKILL.md`:
 *   1. frontmatter declares `triggers` as a non-empty list — flow (`[a, b]`, may wrap lines)
 *      or block (`- a`) style; no YAML dependency, this file carries a minimal reader;
 *   2. every trigger appears in `description` — case-insensitive substring, because Chinese
 *      has no word breaks (and Latin command names are matched the same way);
 *   3. `name` equals the directory name.
 *
 * Usage:
 *   node scripts/check-skill-triggers.mjs [--root <dir>] [--json]
 *   node scripts/check-skill-triggers.mjs --help
 *
 * Exit codes: 0 clean, 1 violations, 2 usage or target error.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

let ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = `check-skill-triggers.mjs — every declared skill trigger must reach the description

Usage:
  node check-skill-triggers.mjs [--root <dir>] [--json]
  node check-skill-triggers.mjs --help

Checks (per skills/<name>/SKILL.md):
  frontmatter declares triggers as a non-empty list (flow or block style)
  every trigger appears in description (case-insensitive substring)
  name equals the directory name

Exit codes: 0 all good, 1 violations, 2 usage or target error.`

function parseArgs(argv) {
  const options = { json: false, root: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--root') {
      options.root = argv[index + 1]
      if (options.root === undefined) {
        console.error('--root requires a value\n\n' + USAGE)
        process.exit(2)
      }
      index += 1
    } else if (arg === '-h' || arg === '--help') {
      console.log(USAGE)
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}\n\n${USAGE}`)
      process.exit(2)
    }
  }
  return options
}

/** Frontmatter between the first two `---` lines, or null when the file has none. */
export function splitFrontmatter(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if ((lines[0] ?? '').trim() !== '---') return null
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '---' || line === '...') return { lines: lines.slice(1, index) }
  }
  return null
}

const KEY = /^([A-Za-z][A-Za-z0-9_-]*)\s*:(.*)$/

/**
 * Minimal frontmatter reader: `key: value` at column 0, everything indented after it belongs
 * to that key. Enough for name / description / triggers; deliberately not a YAML parser.
 */
function readFields(lines) {
  const fields = new Map()
  let current = null
  for (const line of lines) {
    if (!line.trim()) continue
    if (!/^\s/.test(line)) {
      const match = KEY.exec(line)
      if (match) {
        current = match[1]
        if (!fields.has(current)) fields.set(current, [])
        fields.get(current).push(match[2])
        continue
      }
    }
    if (current && fields.has(current)) fields.get(current).push(line)
  }
  return fields
}

function unquote(value) {
  const text = value.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1).trim()
  }
  return text
}

/** Fold a scalar (single line, wrapped plain scalar, or `|` / `>` block) into one line. */
function foldValue(lines) {
  const head = (lines[0] ?? '').trim()
  if (/^[|>][-+]?\d*\s*$/.test(head)) {
    return lines.slice(1).map((line) => line.trim()).filter(Boolean).join(' ')
  }
  return [head.replace(/^\s*/, ''), ...lines.slice(1).map((line) => line.trim())]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
}

/** Split a flow sequence body on commas that are outside quotes. */
function splitFlow(body) {
  const parts = []
  let buffer = ''
  let quote = null
  for (const char of body) {
    if (quote) {
      buffer += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      buffer += char
      continue
    }
    if (char === ',') {
      parts.push(buffer)
      buffer = ''
      continue
    }
    if (char === '\n' || char === '\r') {
      buffer += ' '
      continue
    }
    buffer += char
  }
  if (buffer.trim()) parts.push(buffer)
  return parts.map((part) => unquote(part)).filter(Boolean)
}

/**
 * Triggers from the raw frontmatter lines of the key. Returns { items } or { error }.
 * An empty list is not an error here — the caller reports it with its own message.
 */
export function parseTriggers(lines) {
  const joined = lines.join('\n')
  const trimmed = joined.trim()
  if (trimmed.startsWith('[')) {
    const close = trimmed.lastIndexOf(']')
    if (close < 0) return { error: 'triggers 的流式数组缺少闭合的 `]`' }
    return { items: splitFlow(trimmed.slice(1, close)) }
  }
  const items = []
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^\s*-\s+(.*)$/.exec(line)
    if (!match) return { error: 'triggers 不是流式数组 `[a, b]`，也不是块式 `- a` 列表' }
    const item = unquote(match[1])
    if (item) items.push(item)
  }
  return { items }
}

/**
 * Check one SKILL.md text against the trigger rules. Pure: takes the directory name the file
 * lives in, returns { skill, ok, triggers, errors }. Each error carries the message the gate
 * prints, so tests can assert on it without going through the CLI.
 */
export function checkSkillText(skill, text) {
  const errors = []
  const report = (kind, message, extra = {}) => errors.push({ kind, message, ...extra })

  const frontmatter = splitFrontmatter(text)
  if (!frontmatter) {
    report('frontmatter', `${skill}: 缺少 frontmatter（文件必须以 --- 开头，内含 name / triggers / description）`)
    return { skill, ok: false, triggers: [], errors }
  }

  const fields = readFields(frontmatter.lines)
  const name = fields.has('name') ? unquote(foldValue(fields.get('name'))) : ''
  const description = fields.has('description') ? unquote(foldValue(fields.get('description'))) : ''
  let triggers = []

  if (!description) report('description', `${skill}: 缺少 description（技能目录靠它匹配，缺了等于不加载）`)
  if (name !== skill) report('name', `${skill}: name "${name}" 与目录名不一致`)

  if (!fields.has('triggers')) {
    report('missing', `${skill}: 缺少 triggers 声明（frontmatter 需要 triggers: [词1, 词2]）`)
  } else {
    const parsed = parseTriggers(fields.get('triggers'))
    if (parsed.error) report('parse', `${skill}: ${parsed.error}`)
    triggers = parsed.items ?? []
    if (!parsed.error && triggers.length === 0) {
      report('empty', `${skill}: triggers 为空（至少声明一个用户真会说的词）`)
    }
  }

  if (description) {
    const lowered = description.toLowerCase()
    for (const trigger of triggers) {
      if (!lowered.includes(trigger.toLowerCase())) {
        report('trigger', `${skill}: trigger "${trigger}" 未出现在 description`, { trigger })
      }
    }
  }

  return { skill, ok: errors.length === 0, triggers, errors }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.root) ROOT = path.resolve(options.root)
  const skillsDir = path.join(ROOT, 'skills')
  if (!existsSync(skillsDir)) {
    console.error(`找不到 skills 目录：${skillsDir}`)
    process.exit(2)
  }

  const names = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(skillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort()
  if (names.length === 0) {
    console.error(`skills 目录下没有 <name>/SKILL.md：${skillsDir}`)
    process.exit(2)
  }

  const rows = names.map((name) => checkSkillText(name, readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8')))
  const failed = rows.filter((row) => !row.ok)
  const triggerCount = rows.reduce((total, row) => total + row.triggers.length, 0)

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: failed.length === 0,
          skillsDir,
          skillCount: rows.length,
          failedSkillCount: failed.length,
          triggerCount,
          rows,
        },
        null,
        2,
      ),
    )
  } else {
    console.log(`check-skill-triggers · ${skillsDir}`)
    for (const row of rows) {
      if (row.ok) console.log(`  OK    ${row.skill.padEnd(9)} ${row.triggers.length} 个触发词，均在 description 中`)
      else console.log(`  FAIL  ${row.skill.padEnd(9)} ${row.errors.length} 处问题`)
    }
    for (const row of failed) for (const error of row.errors) console.log(error.message)
    console.log('')
    if (failed.length === 0) console.log(`全部 ${rows.length} 个技能通过（共 ${triggerCount} 个触发词）`)
    else console.log(`✗ ${failed.length}/${rows.length} 个技能不通过 —— 补 description 或用词，别只改 triggers`)
  }
  process.exit(failed.length ? 1 : 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
