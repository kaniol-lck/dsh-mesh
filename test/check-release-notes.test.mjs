import assert from 'node:assert/strict'
import test from 'node:test'
import { lintReleaseNotes } from '../scripts/check-release-notes.mjs'

const GOOD = `## [0.10.0] - 2026-11-29

### Added

- 轮换看门狗：会话日志超过阈值时提醒该工作区的协调者。

### Fixed

- 闲置角色会话不再被误判为死会话；投递前会先唤醒。

详见 [CHANGELOG](https://example.com/CHANGELOG.md)。
`

test('notes: a Keep-a-Changelog style body passes', () => {
  const result = lintReleaseNotes(GOOD)
  assert.equal(result.ok, true, JSON.stringify(result.problems))
  assert.equal(result.stats.version, '0.10.0')
  assert.equal(result.stats.sections, 2)
  assert.equal(result.stats.bullets, 2)
})

test('notes: a pasted CHANGELOG section is red (multiple version headings)', () => {
  const pasted = `${GOOD}\n## [0.9.0] - 2026-11-28\n\n### Added\n\n- 之前的一整段。\n`
  const result = lintReleaseNotes(pasted)
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('第二个')))
})

test('notes: an overlong bullet is red', () => {
  const long = `## [1.0.0] - 2026-01-01\n\n### Added\n\n- ${'很长的实现细节。'.repeat(40)}\n`
  const result = lintReleaseNotes(long)
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('字符 > 300')))
})

test('notes: a paragraph before/between sections is red', () => {
  const prose = `## [1.0.0] - 2026-01-01\n\n这是变更档案的整段叙述，而不是一条条短句。\n\n### Added\n\n- 一条。\n`
  const result = lintReleaseNotes(prose)
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('footer')))
})

test('notes: a non-whitelisted section is red', () => {
  const result = lintReleaseNotes('## [1.0.0] - 2026-01-01\n\n### Internal\n\n- 一条。\n')
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('不在白名单')))
})

test('notes: no section and no version heading are both reported', () => {
  const result = lintReleaseNotes('- 只有一条，没有标题也没有小节。\n')
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('版本标题之前')))
  assert.ok(result.problems.some((problem) => problem.message.includes('没有任何 `###')))
})

test('notes: an empty section is red', () => {
  const result = lintReleaseNotes('## [1.0.0] - 2026-01-01\n\n### Added\n\n### Fixed\n\n- 一条。\n')
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('没有任何条目')))
})

test('notes: over 4000 characters is red even when every bullet is short', () => {
  const bullets = Array.from({ length: 30 }, () => '- 一条短句。').join('\n')
  const result = lintReleaseNotes(`## [1.0.0] - 2026-01-01\n\n### Added\n\n${bullets}\n${'x'.repeat(4000)}\n`)
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => problem.message.includes('总长')))
})
