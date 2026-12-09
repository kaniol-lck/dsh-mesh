import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'check-skill-triggers.mjs')

/** Build a throwaway <root>/skills/<name>/SKILL.md tree (one mini repo per case). */
function fixture(skills) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skill-triggers-'))
  for (const [name, frontmatter] of Object.entries(skills)) {
    const target = path.join(dir, 'skills', name)
    mkdirSync(target, { recursive: true })
    writeFileSync(path.join(target, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# ${name}\n`, 'utf8')
  }
  return dir
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
}

test('skill-triggers: every skill in this repo passes', () => {
  const result = run([])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /全部 4 个技能通过/)
})

test('skill-triggers: a trigger missing from the description fails with the exact word in the message', () => {
  const root = fixture({
    worklog: [
      'name: worklog',
      'triggers: [轮换, 待办]',
      'description: 台账工具链：todo/<角色>.md 记待办。',
    ].join('\n'),
  })
  const result = run(['--root', root])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /worklog: trigger "轮换" 未出现在 description/)
  assert.doesNotMatch(result.stdout, /待办" 未出现在/)
})

test('skill-triggers: a skill without triggers fails', () => {
  const root = fixture({
    mesh: ['name: mesh', 'description: 协作约定：收件箱、黑板。'].join('\n'),
  })
  const result = run(['--root', root])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /mesh: 缺少 triggers 声明/)
})

test('skill-triggers: an empty triggers list fails', () => {
  const root = fixture({
    mesh: ['name: mesh', 'triggers: []', 'description: 协作约定：收件箱、黑板。'].join('\n'),
  })
  const result = run(['--root', root])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /mesh: triggers 为空/)
})

test('skill-triggers: a name that does not match the directory fails', () => {
  const root = fixture({
    mesh: ['name: something-else', 'triggers: [收件箱]', 'description: 开工查收件箱。'].join('\n'),
  })
  const result = run(['--root', root])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /name "something-else" 与目录名不一致/)
})

test('skill-triggers: block-style triggers are read, and matching ignores case', () => {
  const root = fixture({
    handoff: [
      'name: handoff',
      'triggers:',
      '  - Handoff',
      '  - "换机器"',
      'description: 打一个 handoff bundle，或者换机器继续干活。',
    ].join('\n'),
  })
  const result = run(['--root', root])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /全部 1 个技能通过/)
})

test('skill-triggers: --json is parseable and reports the failing skill', () => {
  const root = fixture({
    worklog: ['name: worklog', 'triggers: [轮换]', 'description: 只有待办。'].join('\n'),
    mesh: ['name: mesh', 'triggers: [黑板]', 'description: 维护共享黑板。'].join('\n'),
  })
  const result = run(['--root', root, '--json'])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, false)
  assert.equal(report.skillCount, 2)
  assert.equal(report.failedSkillCount, 1)
  assert.equal(report.triggerCount, 2)
  assert.deepEqual(
    report.rows.map((row) => row.skill),
    ['mesh', 'worklog'],
  )
  const failing = report.rows.find((row) => row.skill === 'worklog')
  assert.equal(failing.ok, false)
  assert.equal(failing.triggers[0], '轮换')
  assert.equal(failing.errors[0].kind, 'trigger')
  assert.equal(failing.errors[0].trigger, '轮换')
})

test('skill-triggers: --json on a clean tree is ok', () => {
  const result = run(['--json'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.failedSkillCount, 0)
  assert.equal(report.skillCount, report.rows.length)
})

test('skill-triggers: a missing skills directory is a usage error, not a pass', () => {
  const empty = mkdtempSync(path.join(os.tmpdir(), 'skill-triggers-empty-'))
  const result = run(['--root', empty])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stderr, /找不到 skills 目录/)
})
