import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { normalizeRelativeTime } from '../skills/worklog/scripts/roadmap.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'skills', 'worklog', 'scripts', 'roadmap.mjs')

/** A 「进行中」 entry whose 进展 is long past the 14-day window, so the render prints 过期 <N> 天. */
const STALE_ENTRY =
  '- [P1] 相对天数不该自红 —— 说明；验收：`--check` 为 0；状态：进行中；归属：docs；进展：2020-01-01；功能：台账'

function fixture(entries = [STALE_ENTRY]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roadmap-reltime-'))
  mkdirSync(path.join(dir, '.worklog', 'todo'), { recursive: true })
  writeFileSync(
    path.join(dir, '.worklog', 'todo', 'docs.md'),
    `<!-- session: docs · updated: 2020-01-01 -->\n${entries.join('\n')}\n`,
    'utf8',
  )
  writeFileSync(path.join(dir, 'ROADMAP.md'), '# demo\n\n<!-- AUTO:TODO START -->\n<!-- AUTO:TODO END -->\n', 'utf8')
  return dir
}

function run(dir, mode) {
  return spawnSync(process.execPath, [SCRIPT, '--worklog-dir', path.join(dir, '.worklog'), '--out', path.join(dir, 'ROADMAP.md'), mode, '--no-html'], {
    cwd: dir,
    encoding: 'utf8',
  })
}

function roadmapPath(dir) {
  return path.join(dir, 'ROADMAP.md')
}

/** Rewrite the rendered 过期 <N> 天 to a different N — what a day passing looks like, with no todo edit. */
function ageRenderedBlock(dir, days) {
  const file = roadmapPath(dir)
  const before = readFileSync(file, 'utf8')
  const after = before.replace(/过期\s*\d+\s*天/g, `过期 ${days} 天`)
  assert.notEqual(after, before, 'fixture must render at least one 过期 <N> 天 fragment')
  writeFileSync(file, after, 'utf8')
}

test('normalizeRelativeTime: flattens the day count, keeps the wording', () => {
  const a = normalizeRelativeTime('（进行中·进展已过期 19 天，按待办处理）')
  const b = normalizeRelativeTime('（进行中·进展已过期 20 天，按待办处理）')
  assert.equal(a, b)
  assert.equal(a, '（进行中·进展已过期 <N> 天，按待办处理）')

  // 3 → 4 also collapses (the brief's case), and the no-space variant is the same text.
  assert.equal(normalizeRelativeTime('进展已过期 3 天'), '进展已过期 <N> 天')
  assert.equal(normalizeRelativeTime('进展已过期 4 天'), '进展已过期 <N> 天')
  assert.equal(normalizeRelativeTime('进展已过期19天'), '进展已过期 <N> 天')
})

test('normalizeRelativeTime: leaves genuine numbers alone', () => {
  assert.equal(normalizeRelativeTime('进展：2020-01-01'), '进展：2020-01-01')
  assert.equal(normalizeRelativeTime('更新「进展：YYYY-MM-DD」（14 天内有效）'), '更新「进展：YYYY-MM-DD」（14 天内有效）')
  assert.equal(normalizeRelativeTime('- [P2] 3 天前想做的事 —— 说明'), '- [P2] 3 天前想做的事 —— 说明')
})

test('check: a day passing in the rendered stale-day count is not drift', () => {
  const dir = fixture()
  const written = run(dir, '--write')
  assert.equal(written.status, 0, written.stdout + written.stderr)

  // Same todos, block rendered on a later day: 过期 N 天 → 过期 N+7 天.
  ageRenderedBlock(dir, 99)
  const result = run(dir, '--check')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /OK: ROADMAP auto section matches todo/)
})

test('check: a missing or extra todo entry is still drift', () => {
  const dir = fixture()
  assert.equal(run(dir, '--write').status, 0)

  // Add an entry without rewriting the block: normalization must not mask a content change.
  writeFileSync(
    path.join(dir, '.worklog', 'todo', 'docs.md'),
    `<!-- session: docs · updated: 2020-01-01 -->\n${STALE_ENTRY}\n- [P2] 新增一条 —— 说明；验收：看得见；状态：未开始；归属：docs；功能：台账\n`,
    'utf8',
  )
  const result = run(dir, '--check')
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /drift detected/)
})

test('check: editing a title is still drift, and the output shows raw day numbers', () => {
  const dir = fixture()
  assert.equal(run(dir, '--write').status, 0)
  ageRenderedBlock(dir, 77)

  // Real content drift on the very line that carries the day count.
  writeFileSync(
    path.join(dir, '.worklog', 'todo', 'docs.md'),
    `<!-- session: docs · updated: 2020-01-01 -->\n${STALE_ENTRY.replace('相对天数不该自红', '相对天数改了标题')}\n`,
    'utf8',
  )
  const result = run(dir, '--check')
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /drift detected/)
  // The reader needs the real numbers: `<N>` is a comparison-only placeholder.
  assert.match(result.stderr, /过期 77 天/)
  assert.doesNotMatch(result.stderr, /<N>/)
})
