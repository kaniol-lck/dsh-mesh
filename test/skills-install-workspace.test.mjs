/**
 * `install.mjs --workspace` — 给工作区补 `.worklog/bin/` 转发壳。
 *
 * 为什么这条路径需要测试：轮换「找不到入口」的根因不是实现缺失（实现在技能包里），而是
 * **不同工作区的壳状态不一致**——有的有壳、有的只有三个薄壳、有的连 `.worklog/bin/` 都没有。
 * 于是同一条能力在不同工作区的可执行性不同。安装器补壳是消除这个差异的动作，它必须：
 *   · 默认只补缺失的，**绝不覆盖**工作区里已有的（可能是本地定制）壳；
 *   · `--dry-run` 一个字节都不写；
 *   · 重复跑是幂等的（否则每次 `npm i` 之后都要人看一遍 diff）。
 *
 * 全部用临时目录 + `--dest <tmp>`，不碰本机 `~/.dsh/skills`。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const REPO = path.join(import.meta.dirname, '..')
const INSTALLER = path.join(REPO, 'skills', 'bin', 'install.mjs')
const SKILL_SCRIPTS = path.join(REPO, 'skills', 'worklog', 'scripts')
const SHELL_TOOLS = ['rotate-session.mjs', 'roadmap.mjs', 'check-team.mjs', 'add-todo.mjs', 'defects.mjs']

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [INSTALLER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { code: result.status, text: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-ws-'))
  return { root, dest: path.join(root, 'skills') }
}

const binDir = (workspace) => path.join(workspace, '.worklog', 'bin')
const read = (file) => fs.readFileSync(file, 'utf8')

test('install --workspace: --help documents the flag', () => {
  const { code, text } = run(['--help'])
  assert.equal(code, 0)
  assert.match(text, /--workspace <dir>/)
  assert.match(text, /--dry-run/)
})

test('install --workspace --dry-run: plans the shells but writes nothing', () => {
  const { root, dest } = tempWorkspace()
  try {
    const { code, text } = run(['--workspace', root, '--dest', dest, '--dry-run'])
    assert.equal(code, 0)
    for (const tool of SHELL_TOOLS) assert.match(text, new RegExp(`created ${tool.replace(/\./g, '\\.')}`))
    assert.match(text, /dry-run/)
    assert.equal(fs.existsSync(path.join(root, '.worklog')), false, 'dry-run must not create .worklog')
    assert.equal(fs.existsSync(dest), false, 'dry-run must not create the skills dest either')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install --workspace: writes one forwarding shell per worklog tool, and nothing else', () => {
  const { root, dest } = tempWorkspace()
  try {
    const { code, text } = run(['--workspace', root, '--dest', dest])
    assert.equal(code, 0, text)
    assert.deepEqual(
      fs.readdirSync(binDir(root)).sort(),
      [...SHELL_TOOLS].sort(),
      'exactly the managed worklog tools must appear in .worklog/bin',
    )
    // Only bin/ — the installer is not a project scaffolder: no todo/, no WORKLOG.md.
    assert.deepEqual(fs.readdirSync(path.join(root, '.worklog')), ['bin'])

    for (const tool of SHELL_TOOLS) {
      const body = read(path.join(binDir(root), tool))
      // The marker is what lets tool-doctor tell "our shell" from "a hand-grown copy".
      assert.match(body, /^\/\/ MESH-TOOL-SHELL/m, `${tool} must carry the shell marker`)
      // It must forward, not implement: naming the impl in the skill package is the whole contract.
      assert.match(body, new RegExp(`worklog', 'scripts', '${tool.replace(/\./g, '\\.')}`), `${tool} must point at the skill implementation`)
      assert.match(body, /spawnSync/)
      // A forwarder must not carry a second implementation.
      assert.equal(/^import .*from '\.\//m.test(body), false, `${tool} must not import local modules`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install --workspace: a second run is a no-op and reports why', () => {
  const { root, dest } = tempWorkspace()
  try {
    assert.equal(run(['--workspace', root, '--dest', dest]).code, 0)
    const before = SHELL_TOOLS.map((tool) => read(path.join(binDir(root), tool)))
    const second = run(['--workspace', root, '--dest', dest])
    assert.equal(second.code, 0, second.text)
    assert.match(second.text, /skipped-shell/)
    const after = SHELL_TOOLS.map((tool) => read(path.join(binDir(root), tool)))
    assert.deepEqual(after, before, 'the second run must not rewrite the shells')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install --workspace: an existing foreign file is kept unless --force', () => {
  const { root, dest } = tempWorkspace()
  try {
    const custom = path.join(binDir(root), 'roadmap.mjs')
    fs.mkdirSync(binDir(root), { recursive: true })
    // A local variant (extra default args) is the realistic case: it must not be clobbered.
    const foreign = "#!/usr/bin/env node\n// local variant with extra defaults\nimport './my-roadmap.mjs'\n"
    fs.writeFileSync(custom, foreign, 'utf8')

    const kept = run(['--workspace', root, '--dest', dest])
    assert.equal(kept.code, 0, kept.text)
    assert.match(kept.text, /skipped-foreign roadmap\.mjs/)
    assert.equal(read(custom), foreign, 'the local variant must survive a default run')

    const forced = run(['--workspace', root, '--dest', dest, '--force'])
    assert.equal(forced.code, 0, forced.text)
    assert.match(forced.text, /overwritten roadmap\.mjs/)
    assert.match(read(custom), /^\/\/ MESH-TOOL-SHELL/m, '--force replaces it with the standard shell')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install --workspace: every shell actually forwards to the skill implementation', () => {
  const { root, dest } = tempWorkspace()
  try {
    assert.equal(run(['--workspace', root, '--dest', dest]).code, 0)
    const shell = path.join(binDir(root), 'rotate-session.mjs')
    // WORKLOG_SCRIPTS is the forwarder's first candidate, so this proves the target is real and
    // reachable without depending on whether the machine happens to have the skill installed.
    const forwarded = spawnSync(process.execPath, [shell, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, WORKLOG_SCRIPTS: SKILL_SCRIPTS },
    })
    assert.equal(forwarded.status, 0, `${forwarded.stdout}${forwarded.stderr}`)
    assert.match(`${forwarded.stdout}${forwarded.stderr}`, /rotate-session\.mjs/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install --workspace: repeatable, and a non-directory target is an error', () => {
  const first = tempWorkspace()
  const second = tempWorkspace()
  try {
    const { code, text } = run(['--workspace', first.root, '--workspace', second.root, '--dest', first.dest])
    assert.equal(code, 0, text)
    for (const workspace of [first.root, second.root]) {
      assert.deepEqual(fs.readdirSync(binDir(workspace)).sort(), [...SHELL_TOOLS].sort())
    }

    const missing = path.join(first.root, 'not-a-dir', 'nope')
    const bad = run(['--workspace', missing, '--dest', first.dest])
    assert.equal(bad.code, 2, 'a typo in --workspace must fail loudly instead of creating a stray tree')
    assert.match(bad.text, /not a directory/)
    assert.equal(fs.existsSync(missing), false)
  } finally {
    fs.rmSync(first.root, { recursive: true, force: true })
    fs.rmSync(second.root, { recursive: true, force: true })
  }
})
