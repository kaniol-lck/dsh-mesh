#!/usr/bin/env node
/**
 * gen-board tests — the board is the only HTML view now (owner 2026-11-29 A), so it must keep
 * 1:1 with roadmap.mjs on the facts that matter: entry parsing, feature resolution, "进行中"
 * demotion, duplicate detection, gates, and the offline degradation.
 *
 * The tests run the real generator against a throwaway worklog dir (MESH_WORKLOG_DIR), so they
 * never read or write this repo's ledgers.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BOARD = path.join(REPO, 'scripts', 'gen-board.mjs')

function worklogFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-test-'))
  mkdirSync(path.join(dir, 'todo'), { recursive: true })
  mkdirSync(path.join(dir, 'dispatch'), { recursive: true })
  mkdirSync(path.join(dir, 'ops', 'triage'), { recursive: true })
  writeFileSync(path.join(dir, 'dispatch', 'queue.md'), [
    '| 编号 | 会话 | 任务 | 时间 | 预期 | 状态 |',
    '|---|---|---|---|---|---|',
    '| T-1 | waker | do a thing | 2026-11-01 10:00 | ok | done |',
    '',
  ].join('\n'))
  writeFileSync(path.join(dir, 'gates.json'), JSON.stringify({
    gates: [{ id: 'G1', name: '闭环', question: '能跑通吗？', requires: [{ match: 'do a thing' }, { match: 'missing thing' }] }],
  }))
  writeFileSync(path.join(dir, 'features.json'), JSON.stringify({ features: ['协作编排', '文档'] }))
  return dir
}

function runBoard(dir, extra = []) {
  const result = spawnSync(process.execPath, [BOARD, '--offline', '--out', path.join(dir, 'board.html'), ...extra], {
    encoding: 'utf8',
    env: { ...process.env, MESH_WORKLOG_DIR: dir, MESH_HOME: path.join(dir, 'no-mesh-home') },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, html: () => readFileSync(path.join(dir, 'board.html'), 'utf8') }
}

test('board: parses entries, resolves features, and flags duplicate titles', () => {
  const dir = worklogFixture()
  try {
    writeFileSync(path.join(dir, 'todo', 'waker.md'), [
      '- [P0] 修一个东西 —— 说明；验收：能跑；功能：协作编排；状态：已完成；归属：waker；进展：2026-11-20',
      '- [P1] 修一个东西 —— 重复标题；验收：能跑；功能：文档；状态：未开始；归属：waker',
      '- [P2] 第三个 —— 无功能标签；验收：能跑；状态：未开始；归属：waker',
    ].join('\n'))
    const run = runBoard(dir)
    assert.equal(run.status, 0, run.stderr)
    const html = run.html()
    assert.match(html, /修一个东西/)
    assert.match(html, /疑似重复/, 'duplicate titles are marked')
    assert.match(html, /未分类/, 'unknown feature falls back to 未分类')
    assert.match(html, /协作编排/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board: a stale 进行中 is demoted and marked like roadmap.mjs', () => {
  const dir = worklogFixture()
  try {
    writeFileSync(path.join(dir, 'todo', 'waker.md'), [
      '- [P0] 陈旧进行中 —— 说明；验收：x；状态：进行中；归属：waker；进展：2020-01-01',
    ].join('\n'))
    const run = runBoard(dir)
    assert.equal(run.status, 0, run.stderr)
    const html = run.html()
    assert.match(html, /进展已过期/, 'the stale progress reason is surfaced')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board: gates render with met/total and missing requirements', () => {
  const dir = worklogFixture()
  try {
    writeFileSync(path.join(dir, 'todo', 'waker.md'), [
      '- [P0] 做 do a thing —— 说明；验收：x；状态：已完成；归属：waker',
    ].join('\n'))
    const run = runBoard(dir)
    assert.equal(run.status, 0, run.stderr)
    const html = run.html()
    assert.match(html, /关口/)
    assert.match(html, /1\/2/)
    assert.match(html, /missing thing/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board: offline still renders and marks itself offline', () => {
  const dir = worklogFixture()
  try {
    writeFileSync(path.join(dir, 'todo', 'waker.md'), '- [P0] x —— y；验收：z；状态：未开始；归属：waker')
    const run = runBoard(dir)
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.html(), /waker 离线/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board: --help writes nothing', () => {
  const dir = worklogFixture()
  try {
    const result = spawnSync(process.execPath, [BOARD, '--help'], { encoding: 'utf8' })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /gen-board\.mjs/)
    assert.doesNotMatch(result.stdout, /board=/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
