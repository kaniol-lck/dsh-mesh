#!/usr/bin/env node
/**
 * check-release-coverage.mjs — 发版前：每个模块的未发布改动都必须被看见。
 *
 * 为什么需要它（2026-11-29 发版复盘）：
 *   这次只发了 `dsh-mesh-waker`。`hub/` 与 `skills/` 的未发布改动没被发现——因为判断
 *   「要不要发」时只看各模块 `package.json` 有没有被提交，既没看**模块目录里还有没有
 *   发版 commit**，也没看 `CHANGELOG.md` 的 `[未发布]` 是不是非空。两个独立的洞，任何
 *   一个单独看都可能漏：只改文档的提交不会动 `package.json`，而 `[未发布]` 里排着队
 *   的条目也可能对应早已提交、只等发版的代码。
 *
 * 判据（逐模块，全部来自仓库事实，不猜）：
 *   · 最新 tag = 该模块所有 `<module>-x.y.z` 里 SemVer 最大的那个；没有 tag 记为 `(无)`，
 *     并按「从仓库起点算」统计（一个从未 tag 过的模块，本来就没有「已发布」基线）。
 *   · 未发布提交数 = `<tag>..HEAD` 中触及该模块目录的提交数（无 tag 时 = 全部）。
 *   · `[未发布]` 条目数 = 该模块 CHANGELOG 的 `## [未发布]` 段里的 bullet 数；
 *     `暂无变更` 一律按 0 计（`check-changelog` 要求的空段写法）。
 *   · 任一项非 0 → UNRELEASED；若该模块在 defer 清单里且有合法理由 → DEFERRED 放行。
 *
 * defer 的三种来源（优先级从高到低，都是为了「知道它没发，并且有据可查」）：
 *   1. `--defer waker,hub`（一次性，只影响本次运行，不写盘）
 *   2. 环境变量 `MESH_RELEASE_DEFER=waker,hub`
 *   3. `.worklog/release-deferred.json`：`{"waker":{"reason":"…","until":"YYYY-MM-DD","owner":"…"}}`
 *      没有 reason / owner，或 `until` 早于今天 → 视为过期，**不**放行（否则一个文件就能永久静音）。
 *
 * 用法：
 *   node scripts/check-release-coverage.mjs [--json] [--defer a,b] [--root <dir>] [--help]
 *   --help 零副作用、默认只读（不写任何文件）。
 * 退出码：0 全部 OK/DEFERRED；1 有未处置的 UNRELEASED；2 参数错误或不在 git 仓库里。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(HERE, '..')

/** 模块表：dir 是相对仓库根的目录；标签形如 `<module>-x.y.z`。 */
export const MODULES = [
  { name: 'waker', dir: 'plugins/mesh-waker' },
  { name: 'skills', dir: 'skills' },
  { name: 'hub', dir: 'hub' },
  { name: 'approval', dir: 'plugins/mesh-approval' },
]

const USAGE = `check-release-coverage.mjs — 每个模块的未发布改动都要被看见

用法:
  node scripts/check-release-coverage.mjs [--json] [--defer a,b] [--root <dir>]
  node scripts/check-release-coverage.mjs --help

判据:
  最新 tag（<module>-x.y.z 的 SemVer 最大者；无 tag 则从仓库起点算）
  + tag 之后触及该模块目录的提交数
  + CHANGELOG「[未发布]」的条目数（「暂无变更」按 0 计）
  → 任一非 0 = UNRELEASED；defer 清单里有合法理由 = DEFERRED

defer 来源（优先级从高到低）:
  --defer waker,hub
  MESH_RELEASE_DEFER=waker,hub
  .worklog/release-deferred.json  {"waker":{"reason":"…","until":"YYYY-MM-DD","owner":"…"}}

退出码: 0 全部 OK/DEFERRED；1 有未处置的 UNRELEASED；2 参数错误/不在 git 仓库`

function parseArgs(argv) {
  const options = { json: false, root: DEFAULT_ROOT, defer: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--defer') {
      const value = argv[index + 1]
      if (value === undefined) {
        console.error(`--defer requires a value\n\n${USAGE}`)
        process.exit(2)
      }
      options.defer.push(...splitList(value))
      index += 1
    } else if (arg === '--root') {
      const value = argv[index + 1]
      if (value === undefined) {
        console.error(`--root requires a value\n\n${USAGE}`)
        process.exit(2)
      }
      options.root = path.resolve(value)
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

function splitList(value) {
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** 比较两个 x.y.z 字符串（不需要预发布号：tag 里只有发布版本）。 */
export function compareSemver(left, right) {
  const a = String(left).split('.').map(Number)
  const b = String(right).split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** `<module>-*` 里 SemVer 最大的 tag；没有则 null。 */
export function latestTag(root, moduleName) {
  let tags = []
  try {
    tags = git(root, ['tag', '--list', `${moduleName}-*`]).split(/\r?\n/).filter(Boolean)
  } catch {
    return null
  }
  const versions = []
  for (const tag of tags) {
    const version = tag.slice(moduleName.length + 1)
    if (/^\d+\.\d+\.\d+$/.test(version)) versions.push({ tag, version })
  }
  if (!versions.length) return null
  versions.sort((a, b) => compareSemver(b.version, a.version))
  return versions[0]
}

/** 有多少提交在 `base` 之后触及 `dir`（base 为 null 时从仓库起点算）。 */
export function commitsTouching(root, dir, base) {
  const range = base ? `${base}..HEAD` : 'HEAD'
  const shas = git(root, ['rev-list', range, '--', dir]).split(/\r?\n/).filter(Boolean)
  // Release bookkeeping lands *after* the tag by construction: the version is published
  // first, then the `> 最新发布：…（尚未发布）` banner is edited to drop the marker. Counting
  // it reports the release that just happened as unreleased — the same false red as
  // treating an empty [未发布] section as work (46a83ff). Anything else still counts.
  let counted = 0
  for (const sha of shas) if (!isBookkeepingCommit(root, sha, dir)) counted += 1
  return counted
}

/** 该提交是否只改了模块 CHANGELOG 顶部的「最新发布」横幅（发版收尾提交）。 */
export function isBookkeepingCommit(root, sha, dir) {
  const diff = git(root, ['show', sha, '--format=', '--unified=0', '--', dir])
  if (!diff.trim()) return false
  let changed = 0
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (!line.startsWith('+') && !line.startsWith('-')) continue
    changed += 1
    if (!/^[+-]> 最新发布：/.test(line)) return false
  }
  return changed > 0
}

/** CHANGELOG 的 `[未发布]` 段里有几条 bullet（`暂无变更` 视为 0）。 */
export function unreleasedEntryCount(text) {
  const lines = String(text).split(/\r?\n/)
  const start = lines.findIndex((line) => /^## \[未发布\]\s*$/.test(line))
  if (start < 0) return 0
  let bullets = 0
  let empty = false
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^## /.test(line)) break
    if (/^\s*[-*]\s+\S/.test(line)) bullets += 1
    if (/暂无变更/.test(line)) empty = true
  }
  return empty ? 0 : bullets
}

/** 读 .worklog/release-deferred.json 里某个模块的 defer 记录；非法/过期返回 null。 */
export function fileDeferral(entry, today = new Date()) {
  if (!entry || typeof entry !== 'object') return null
  const reason = String(entry.reason ?? '').trim()
  const owner = String(entry.owner ?? '').trim()
  const until = String(entry.until ?? '').trim()
  if (!reason || !owner) return null
  if (until) {
    const stamp = Date.parse(`${until}T00:00:00Z`)
    if (!Number.isFinite(stamp)) return null
    const endOfDay = stamp + 86_400_000
    if (endOfDay <= today.getTime()) return null
  }
  return { reason, owner, until: until || null }
}

/**
 * 逐模块收集事实。纯读取，不写盘——CLI 与测试共用同一份判据。
 * `deferredBy` 决定每个模块的 defer 记录（没有则 null）。
 */
export function collectCoverage({ root, modules, deferredBy = () => null }) {
  const rows = []
  for (const module of modules) {
    const tag = latestTag(root, module.name)
    const base = tag ? tag.tag : null
    const commits = commitsTouching(root, module.dir, base)

    const changelogPath = path.join(root, module.dir, 'CHANGELOG.md')
    let unreleased = 0
    let changelogError = null
    if (existsSync(changelogPath)) {
      unreleased = unreleasedEntryCount(readFileSync(changelogPath, 'utf8'))
    } else {
      changelogError = `missing ${path.relative(root, changelogPath)}`
    }

    const deferred = deferredBy(module.name)
    const unreleasedNow = commits > 0 || unreleased > 0
    let verdict = unreleasedNow ? 'UNRELEASED' : 'OK'
    if (unreleasedNow && deferred) verdict = 'DEFERRED'

    rows.push({
      module: module.name,
      dir: module.dir,
      tag: tag ? tag.tag : null,
      version: tag ? tag.version : null,
      commitsSinceTag: commits,
      unreleasedEntries: unreleased,
      changelogError,
      deferred,
      verdict,
    })
  }
  return rows
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const root = options.root

  try {
    git(root, ['rev-parse', '--git-dir'])
  } catch {
    console.error(`不是 git 仓库（或 git 不可用）: ${root}`)
    process.exit(2)
  }

  let deferFile = {}
  const deferPath = path.join(root, '.worklog', 'release-deferred.json')
  if (existsSync(deferPath)) {
    try {
      deferFile = JSON.parse(readFileSync(deferPath, 'utf8'))
    } catch (error) {
      console.error(`WARN: ${path.relative(root, deferPath)} 不是合法 JSON（${error.message}），按无 defer 处理`)
      deferFile = {}
    }
  }

  const cliDefer = new Set(options.defer)
  const envDefer = new Set(splitList(process.env.MESH_RELEASE_DEFER ?? ''))
  const today = new Date()

  const rows = collectCoverage({
    root,
    modules: MODULES,
    deferredBy: (name) => {
      if (cliDefer.has(name)) return { reason: '--defer', owner: 'cli', until: null }
      if (envDefer.has(name)) return { reason: 'MESH_RELEASE_DEFER', owner: 'env', until: null }
      return fileDeferral(deferFile[name], today)
    },
  })

  const failed = rows.filter((row) => row.verdict === 'UNRELEASED')
  const ok = failed.length === 0

  if (options.json) {
    console.log(JSON.stringify({ ok, deferFile: existsSync(deferPath) ? path.relative(root, deferPath) : null, modules: rows }, null, 2))
    process.exit(ok ? 0 : 1)
  }

  console.log('模块        最新 tag           提交  [未发布] 条目  结论')
  for (const row of rows) {
    const tag = (row.tag ?? '(无 tag)').padEnd(18)
    const commitsText = String(row.commitsSinceTag).padStart(3)
    const entriesText = String(row.unreleasedEntries).padStart(3)
    const extra = row.verdict === 'DEFERRED' ? `（${row.deferred.reason}${row.deferred.until ? `，至 ${row.deferred.until}` : ''}）` : ''
    console.log(`${row.module.padEnd(10)} ${tag} ${commitsText}   ${entriesText}        ${row.verdict}${extra}`)
    if (row.changelogError) console.log(`           WARN ${row.changelogError}`)
  }
  const untagged = rows.filter((row) => row.tag === null)
  for (const row of untagged) {
    console.log(`注意：${row.module} 从未打过 <module>-* tag，提交数按仓库起点统计；若它不单独发版，请在 defer 里写明理由`)
  }
  console.log('')

  if (!ok) {
    console.log(`有 ${failed.length} 个模块存在未发布的改动：${failed.map((row) => row.module).join(', ')}`)
    console.log('先决定发不发：发 → 按 release-runbook 发版并打 tag；暂不发 → 在 .worklog/release-deferred.json 写下')
    console.log('{"<module>":{"reason":"为什么","until":"YYYY-MM-DD","owner":"谁批准"}}，或本次运行加 --defer。<module>')
  } else {
    console.log('所有模块的未发布改动都已处置（已发布或已明确延期）')
  }
  process.exit(ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
