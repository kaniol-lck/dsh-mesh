import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectCoverage, commitsTouching, compareSemver, fileDeferral, isBookkeepingCommit, latestTag, unreleasedEntryCount } from '../scripts/check-release-coverage.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-release-coverage.mjs')

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

function changelog(unreleased = '暂无变更。') {
  return `# Changelog\n\n## [未发布]\n\n${unreleased}\n\n## [0.1.0] - 2026-01-01\n\n### Added\n\n- x\n`
}

/**
 * 一个临时仓库，目录形状与真实模块表一致（waker / skills / hub / approval）。
 * 只有 waker 有 tag；`waker` 在 tag 之后还有一个提交。
 */
function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'release-coverage-'))
  git(dir, ['init', '-q', '-b', 'dev'])
  git(dir, ['config', 'user.email', 't@example.com'])
  git(dir, ['config', 'user.name', 't'])
  const dirs = ['plugins/mesh-waker', 'skills', 'hub', 'plugins/mesh-approval']
  for (const rel of dirs) {
    mkdirSync(path.join(dir, rel), { recursive: true })
    writeFileSync(path.join(dir, rel, 'CHANGELOG.md'), changelog(), 'utf8')
    writeFileSync(path.join(dir, rel, 'file.txt'), 'v1\n', 'utf8')
  }
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'initial'])
  for (const tag of ['waker-0.1.0', 'skills-0.1.0', 'hub-0.1.0']) git(dir, ['tag', tag])
  writeFileSync(path.join(dir, 'plugins/mesh-waker', 'file.txt'), 'v2\n', 'utf8')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'change after tag'])
  return dir
}

test('coverage: the newest tag is by SemVer, not by string order', () => {
  const dir = fixture()
  git(dir, ['tag', 'waker-0.9.0'])
  git(dir, ['tag', 'waker-0.10.0'])
  assert.equal(latestTag(dir, 'waker').tag, 'waker-0.10.0')
  assert.ok(compareSemver('0.10.0', '0.9.0') > 0)
})

test('coverage: commits touching the directory after the tag are counted', () => {
  const dir = fixture()
  assert.equal(commitsTouching(dir, 'plugins/mesh-waker', 'waker-0.1.0'), 1)
  assert.equal(commitsTouching(dir, 'hub', 'waker-0.1.0'), 0)
})

test('coverage: a post-release banner edit is bookkeeping, not unreleased work', () => {
  const dir = fixture()
  // 现状：tag 之后有一个真提交（fixture 造）+ 一个只改「最新发布」横幅的收尾提交。
  const changelogPath = path.join(dir, 'plugins/mesh-waker', 'CHANGELOG.md')
  const before = '# Changelog\n\n> 最新发布：`0.1.0`（尚未发布）。\n\n## [未发布]\n\n暂无变更。\n\n## [0.1.0] - 2026-01-01\n\n### Added\n\n- x\n'
  writeFileSync(changelogPath, before, 'utf8')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'release bookkeeping'])
  writeFileSync(changelogPath, before.replace('（尚未发布）', ''), 'utf8')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'mark published'])
  // 两个提交都触及模块目录，但只有一个在做真改动。
  assert.equal(commitsTouching(dir, 'plugins/mesh-waker', 'waker-0.1.0'), 2)
  const bannerOnly = git(dir, ['rev-parse', 'HEAD'])
  assert.equal(isBookkeepingCommit(dir, bannerOnly, 'plugins/mesh-waker'), true)
})

test('coverage: 「暂无变更」 counts as zero, real bullets count', () => {
  assert.equal(unreleasedEntryCount(changelog()), 0)
  assert.equal(unreleasedEntryCount(changelog('- a\n- b')), 2)
})

test('coverage: a deferral needs reason+owner and must not be expired', () => {
  const today = new Date('2026-11-29T00:00:00Z')
  assert.equal(fileDeferral({ reason: 'x', owner: 'docs', until: '2026-12-31' }, today)?.owner, 'docs')
  assert.equal(fileDeferral({ reason: 'x', owner: 'docs', until: '2026-11-01' }, today), null)
  assert.equal(fileDeferral({ owner: 'docs', until: '2026-12-31' }, today), null)
  assert.equal(fileDeferral({ reason: 'x', until: '2026-12-31' }, today), null)
})

test('coverage: 4 modules, only the one with commits after its tag is UNRELEASED', () => {
  const dir = fixture()
  const rows = collectCoverage({
    root: dir,
    modules: [
      { name: 'waker', dir: 'plugins/mesh-waker' },
      { name: 'skills', dir: 'skills' },
      { name: 'hub', dir: 'hub' },
      { name: 'approval', dir: 'plugins/mesh-approval' },
    ],
  })
  const byName = Object.fromEntries(rows.map((row) => [row.module, row]))
  assert.equal(byName.waker.commitsSinceTag, 1)
  assert.equal(byName.waker.verdict, 'UNRELEASED')
  assert.equal(byName.hub.commitsSinceTag, 0)
  assert.equal(byName.hub.verdict, 'OK')
  // 无 tag 的模块从仓库起点算，所以「有历史提交」= 未发布，这是有意的。
  assert.equal(byName.approval.tag, null)
  assert.equal(byName.approval.verdict, 'UNRELEASED')
})

test('coverage: a deferral flips UNRELEASED to DEFERRED', () => {
  const dir = fixture()
  const rows = collectCoverage({
    root: dir,
    modules: [{ name: 'waker', dir: 'plugins/mesh-waker' }],
    deferredBy: (name) => (name === 'waker' ? { reason: 'almost', owner: 'docs', until: null } : null),
  })
  assert.equal(rows[0].verdict, 'DEFERRED')
})

test('coverage CLI: unreleased → exit 1; --defer → exit 0; --json is same-source', () => {
  const dir = fixture()
  const fail = spawnCoverage(dir)
  assert.equal(fail.status, 1, fail.stdout + fail.stderr)
  assert.match(fail.stdout, /UNRELEASED/)

  const defer = spawnCoverage(dir, ['--defer', 'waker,skills,hub,approval'])
  assert.equal(defer.status, 0, defer.stdout + defer.stderr)
  assert.match(defer.stdout, /DEFERRED/)

  const json = spawnCoverage(dir, ['--json'])
  assert.equal(json.status, 1)
  const report = JSON.parse(json.stdout)
  assert.equal(report.ok, false)
  assert.equal(report.modules.find((row) => row.module === 'waker').verdict, 'UNRELEASED')
})

test('coverage CLI: .worklog/release-deferred.json is honoured, expired entries are not', () => {
  const dir = fixture()
  mkdirSync(path.join(dir, '.worklog'), { recursive: true })
  writeFileSync(
    path.join(dir, '.worklog', 'release-deferred.json'),
    JSON.stringify({
      waker: { reason: 'next release', until: '2999-01-01', owner: 'docs' },
      approval: { reason: 'next release', until: '2000-01-01', owner: 'docs' },
    }),
    'utf8',
  )
  const result = spawnCoverage(dir, ['--json'])
  const report = JSON.parse(result.stdout)
  assert.equal(report.modules.find((row) => row.module === 'waker').verdict, 'DEFERRED')
  assert.equal(report.modules.find((row) => row.module === 'approval').verdict, 'UNRELEASED')
})

test('coverage CLI: --help has no side effects and exits 0', () => {
  const dir = fixture()
  const before = git(dir, ['status', '--porcelain'])
  const result = spawnCoverage(dir, ['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--defer/)
  assert.equal(git(dir, ['status', '--porcelain']), before)
})

function spawnCoverage(dir, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, '--root', dir, ...extra], { cwd: dir, encoding: 'utf8' })
}
