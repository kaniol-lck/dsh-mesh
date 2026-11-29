#!/usr/bin/env node
/**
 * check-release-notes.mjs — GitHub Release 正文必须是 Keep a Changelog 式短条目，不是 CHANGELOG 全文。
 *
 * 为什么需要它（2026-11-29 发版复盘）：
 *   上一轮把 `CHANGELOG.md` 的整段长文直接贴进了 GitHub Release。Release 是**面向使用者**的
 *   一页摘要，不是变更档案：读者要的是「这次变了什么、对我有什么影响」，不是实现过程。
 *   这类正文没法靠人每次都记得精简，所以给一个机械判据。
 *
 * 合法形状（严格，只有这五种行）：
 *   · 一个版本标题：`## [x.y.z] - YYYY-MM-DD`（一份 notes 只描述一个版本）
 *   · 小节标题：`### Added|Changed|Fixed|Deprecated|Removed|Security`（与 Keep a Changelog 对齐）
 *   · 条目：`- ` 开头的**单行**短句，每行 ≤300 字符
 *   · 空行
 *   · 末尾 footer：最多 3 行非空、非标题、非条目的普通文字（如「详见 CHANGELOG」链接），每行 ≤300 字符
 *
 * 判红：
 *   · 没有 `## [x.y.z] - YYYY-MM-DD` 标题，或一份 notes 里出现第二个 `## `
 *   · 没有 `###` 小节；小节名不在白名单；小节里没有任何条目
 *   · 任意条目 >300 字符（典型：整段 CHANGELOG 段落被贴成一条）
 *   · 段落出现在小节之前、或夹在小节中间（只能作为末尾 footer）
 *   · 总长 >4000 字符
 *
 * 用法：
 *   node scripts/check-release-notes.mjs --check <file>   # 校验；红 → exit 1
 *   node scripts/check-release-notes.mjs [--json]         # 打印模板到 stdout，零副作用
 *   node scripts/check-release-notes.mjs --help
 * 退出码：0 通过/打印模板；1 校验失败；2 用法错误（文件不存在、缺参数）。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const CATEGORIES = ['Added', 'Changed', 'Fixed', 'Deprecated', 'Removed', 'Security']
const MAX_BULLET_CHARS = 300
const MAX_TOTAL_CHARS = 4000
const MAX_FOOTER_LINES = 3

const TEMPLATE = `## [x.y.z] - YYYY-MM-DD

### Added

- 一句话说清「多了什么 + 对使用者有什么影响」（单行，≤300 字符）。

### Changed

- 行为/默认值/接口的变化；有迁移动作就写清「旧写法 → 新写法」。

### Fixed

- 修了什么、之前的表现是什么。

详见 [CHANGELOG](https://github.com/<owner>/<repo>/blob/dev/<path>/CHANGELOG.md)。
`

const USAGE = `check-release-notes.mjs — GitHub Release 正文的 Keep a Changelog 校验

用法:
  node scripts/check-release-notes.mjs --check <file>   # 校验，红 → exit 1
  node scripts/check-release-notes.mjs [--json]         # 打印模板（stdout，零副作用）
  node scripts/check-release-notes.mjs --help

合法形状:
  ## [x.y.z] - YYYY-MM-DD
  ### ${CATEGORIES.join(' | ')}
  - 单行短条目（≤${MAX_BULLET_CHARS} 字符）
  末尾最多 ${MAX_FOOTER_LINES} 行普通文字（如「详见 CHANGELOG」）

退出码: 0 通过/打印模板；1 校验失败；2 用法错误`

function parseArgs(argv) {
  const options = { json: false, check: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') {
      const value = argv[index + 1]
      if (value === undefined) {
        console.error(`--check requires a file path\n\n${USAGE}`)
        process.exit(2)
      }
      options.check = value
      index += 1
    } else if (arg === '--json') options.json = true
    else if (arg === '-h' || arg === '--help') options.help = true
    else {
      console.error(`unknown argument: ${arg}\n\n${USAGE}`)
      process.exit(2)
    }
  }
  return options
}

const VERSION_HEADING = /^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/
const SECTION_HEADING = /^### (.+)$/
const BULLET = /^- (.*)$/

/**
 * 校验 release notes 正文。返回 { ok, problems: [{ line, message }], stats }。
 * 纯函数，不读盘、不写盘——测试与 CLI 共用同一份判据。
 */
export function lintReleaseNotes(text) {
  const problems = []
  const lines = String(text).split(/\r?\n/)
  const totalChars = String(text).length
  const stats = { version: null, sections: 0, bullets: 0, maxBulletChars: 0, footerLines: 0 }

  if (totalChars > MAX_TOTAL_CHARS) {
    problems.push({ line: 0, message: `总长 ${totalChars} 字符 > ${MAX_TOTAL_CHARS}；Release 是摘要，长文请留给 CHANGELOG` })
  }

  let sawVersion = false
  let currentSection = null
  let currentSectionLine = 0
  let currentSectionBullets = 0
  let inFooter = false
  let footerLines = 0

  const closeSection = () => {
    if (currentSection === null) return
    if (currentSectionBullets === 0) {
      problems.push({ line: currentSectionLine, message: `### ${currentSection} 小节下没有任何条目` })
    }
    currentSection = null
    currentSectionBullets = 0
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const line = index + 1
    const value = raw.trim()
    if (!value) continue

    if (value.startsWith('## ')) {
      closeSection()
      if (sawVersion) {
        problems.push({ line, message: '一份 notes 只描述一个版本；这里出现了第二个 `## ` 标题（整段 CHANGELOG 贴进来了？）' })
        continue
      }
      const match = VERSION_HEADING.exec(value)
      if (!match) {
        problems.push({ line, message: `版本标题必须是 "## [x.y.z] - YYYY-MM-DD"（收到 "${value.slice(0, 60)}"）` })
      } else {
        sawVersion = true
        stats.version = match[1]
      }
      continue
    }

    const section = SECTION_HEADING.exec(value)
    if (section) {
      if (inFooter) {
        problems.push({ line, message: 'footer 之后又出现 `###` 小节；footer 只能是文末几行普通文字' })
        continue
      }
      closeSection()
      currentSection = section[1].trim()
      currentSectionLine = line
      stats.sections += 1
      if (!CATEGORIES.includes(currentSection)) {
        problems.push({ line, message: `小节 "${currentSection}" 不在白名单（${CATEGORIES.join(' / ')}）` })
      }
      continue
    }

    if (!sawVersion) {
      problems.push({ line, message: '版本标题之前有其它内容；第一行必须是 `## [x.y.z] - YYYY-MM-DD`' })
      continue
    }

    const bullet = BULLET.exec(value)
    if (bullet) {
      if (inFooter) {
        problems.push({ line, message: 'footer 之后又出现条目；footer 只能是文末几行普通文字' })
        continue
      }
      if (currentSection === null) {
        problems.push({ line, message: '条目出现在任何 `###` 小节之前' })
        continue
      }
      const length = [...bullet[1]].length
      stats.bullets += 1
      stats.maxBulletChars = Math.max(stats.maxBulletChars, length)
      currentSectionBullets += 1
      if (length > MAX_BULLET_CHARS) {
        problems.push({ line, message: `条目 ${length} 字符 > ${MAX_BULLET_CHARS}；拆成短句，或把细节留给 CHANGELOG` })
      }
      continue
    }

    // 普通文字：只能出现在「当前小节的条目之后」，即作为末尾 footer（如「详见 CHANGELOG」）。
    // 小节里、条目之前出现段落 → 红；整段 CHANGELOG 直接贴进来就会在这里被抓到。
    if (currentSection === null || currentSectionBullets === 0) {
      problems.push({ line, message: '段落只能作为末尾 footer；小节里只允许 `- ` 单行条目（整段 CHANGELOG 不能直接贴）' })
      continue
    }
    inFooter = true
    footerLines += 1
    stats.footerLines = footerLines
    if (footerLines > MAX_FOOTER_LINES) {
      problems.push({ line, message: `footer 超过 ${MAX_FOOTER_LINES} 行` })
    }
    if ([...value].length > MAX_BULLET_CHARS) {
      problems.push({ line, message: `footer 行 ${[...value].length} 字符 > ${MAX_BULLET_CHARS}` })
    }
  }
  closeSection()

  if (!sawVersion) problems.push({ line: 1, message: '缺少版本标题 `## [x.y.z] - YYYY-MM-DD`' })
  if (stats.sections === 0) problems.push({ line: 1, message: '没有任何 `### Added|Changed|Fixed|…` 小节' })

  const ok = problems.length === 0
  return { ok, problems: problems.sort((a, b) => a.line - b.line), stats }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return
  }
  if (options.check === null) {
    console.log(TEMPLATE)
    return
  }

  if (!existsSync(options.check)) {
    console.error(`文件不存在: ${options.check}`)
    process.exit(2)
  }
  const text = readFileSync(options.check, 'utf8')
  const result = lintReleaseNotes(text)

  if (options.json) {
    console.log(JSON.stringify({ file: options.check, ...result }, null, 2))
    process.exit(result.ok ? 0 : 1)
  }

  if (result.ok) {
    const { version, sections, bullets, maxBulletChars, footerLines } = result.stats
    console.log(`OK ${options.check}：版本 ${version} / 小节 ${sections} / 条目 ${bullets}（最长 ${maxBulletChars} 字符）/ footer ${footerLines} 行`)
    return
  }
  for (const problem of result.problems) console.log(`${options.check}:${problem.line}: ${problem.message}`)
  console.log('')
  console.log('修法：保留「变了什么 + 有什么影响」的一句话，细节指向 CHANGELOG；模板见 node scripts/check-release-notes.mjs')
  process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
