/**
 * The rotation precheck must see the linked worktrees and must fail closed on unknown sessions
 * (T-MXGAEEM3).
 *
 * Two ways the precheck used to say "safe point reached" while a sub-worktree was still working:
 *
 *   1. `工作区干净` only ran `git status` in the main tree. A `.wt/<name>` tree is the SAME
 *      repository (shared object database, same branch set), so a worker's uncommitted files were
 *      invisible — the run reported clean with 7 modified files one directory away.
 *   2. The in-flight filter resolved each task's session to a cwd through `/mesh/sessions` and
 *      dropped any row whose session was not in that (asynchronously written) index. "Not found"
 *      was treated as "belongs to another workspace" — exactly the case where a sub-worktree is
 *      busy: its session is brand new.
 *
 * A rotation gate that silently passes is worse than one that says no, so all fixtures here use a
 * real `mkdtemp` + `git init` repository with real linked worktrees, and the script is executed as
 * a child process against a fake waker. Nothing is mocked away: `git worktree list`, `git status`,
 * the HTTP calls and the `homedir()`-derived registry paths are the production code paths.
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const REPO = path.join(import.meta.dirname, '..')
const SCRIPT = path.join(REPO, 'skills', 'worklog', 'scripts', 'rotate-session.mjs')
const SLUG = 'fixture-ws'

const today = () => new Date().toLocaleDateString('sv-SE')

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** A throwaway workspace: real git repo with one commit, plus a `home` for the mesh state dir. */
function makeWorkspace(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.email', 'precheck@example.invalid')
  git(repo, 'config', 'user.name', 'precheck fixture')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worklog/\n.wt/\n')
  fs.writeFileSync(path.join(repo, 'README.md'), '# precheck fixture\n')
  git(repo, 'add', '.gitignore', 'README.md')
  git(repo, 'commit', '-q', '-m', 'init')
  return { root, repo, home }
}

function addWorktree(fx, name, branch) {
  const target = path.join(fx.repo, '.wt', name)
  git(fx.repo, 'worktree', 'add', target, '-b', branch)
  return target
}

function writeWorkspaces(home, workspaces) {
  const dir = path.join(home, '.dsh', 'mesh-waker')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'workspaces.json'), JSON.stringify({ workspaces }, null, 2), 'utf8')
}

/** A handoff that satisfies the six-section + 轮换复盘 checks, so the precheck reaches step 2 clean. */
function writeHandoff(repo, name) {
  const dir = path.join(repo, '.worklog', 'handoff')
  fs.mkdirSync(dir, { recursive: true })
  const body = [
    '# 交接件（测试夹具）',
    '',
    '## 一、当前状态',
    '- 夹具，无真实提交',
    '',
    '## 二、在飞',
    '- 无',
    '',
    '## 三、未完成',
    '- 无',
    '',
    '## 四、决策',
    '- 无',
    '',
    '## 五、下一步建议',
    '1. 无',
    '',
    '## 六、轮换复盘',
    '- 无坑（证据：本夹具没有真实轮换）',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(dir, `${name}-${today()}.md`), body, 'utf8')
}

/** Fake waker: the script only reads `/mesh/status` and `/mesh/sessions`. */
async function startWaker({ status, sessions }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (body) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/mesh/status') return send(status)
    if (url.pathname === '/mesh/sessions') return send({ sessions })
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/**
 * Run the script as a child process.
 *
 * Asynchronous on purpose: the fake waker lives in this process, and `spawnSync` would block the
 * event loop, so the script's own `fetch` could never be answered (it times out at 15s and the
 * precheck reports "waker 未运行" — a fixture bug that looks exactly like a product bug).
 */
function runRotate({ repo, home, base, args = [] }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, '--workspace', SLUG, ...args], {
      cwd: repo,
      env: {
        ...process.env,
        // `homedir()` is where the registry lives; pointing it at the fixture keeps the real
        // `~/.dsh/mesh-waker` out of the test (and makes the fake waker the only source).
        HOME: home,
        USERPROFILE: home,
        MESH_WAKER_URL: base,
        DSH_SESSION_ID: '',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill(), 180_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, out: stdout + stderr })
    })
  })
}

function cleanup(fx) {
  try {
    fs.rmSync(fx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* temp dir left behind is noise, not a test failure */
  }
}

test('coordinator: a dirty linked worktree fails the precheck and is named in the message', async (t) => {
  const fx = makeWorkspace('rotation-precheck-dirty-')
  const waker = await startWaker({
    status: { pendingTasks: 0, pendingTaskList: [] },
    sessions: [{ id: 'session-old', cwd: fx.repo, title: 'L1 综合管理 4', archived: false }],
  })
  t.after(async () => {
    await waker.close()
    cleanup(fx)
  })

  const tree = addWorktree(fx, 'rotation-config-ui', 'chore/rotation-config-ui')
  fs.writeFileSync(path.join(tree, 'README.md'), '# precheck fixture\n\nchanged by a worker\n')
  writeWorkspaces(fx.home, { [SLUG]: { cwd: fx.repo, coordinator: 'session-old' } })
  writeHandoff(fx.repo, SLUG)

  const run = await runRotate({ ...fx, base: waker.base })

  assert.equal(run.code, 1, run.out)
  assert.match(run.out, /\.wt\/rotation-config-ui/, 'the dirty sub-worktree must be named, not just counted')
  assert.match(run.out, /1 个文件/, 'and its dirty file count must be reported')
  assert.doesNotMatch(run.out, /工作树干净 ✓/, 'a dirty worktree must never be summarised as clean')
})

test('coordinator: every worktree clean lets the precheck through', async (t) => {
  const fx = makeWorkspace('rotation-precheck-clean-')
  const waker = await startWaker({
    status: { pendingTasks: 0, pendingTaskList: [] },
    sessions: [{ id: 'session-old', cwd: fx.repo, title: 'L1 综合管理 4', archived: false }],
  })
  t.after(async () => {
    await waker.close()
    cleanup(fx)
  })

  addWorktree(fx, 'clean', 'chore/clean')
  writeWorkspaces(fx.home, { [SLUG]: { cwd: fx.repo, coordinator: 'session-old' } })
  writeHandoff(fx.repo, SLUG)

  const run = await runRotate({ ...fx, base: waker.base })

  assert.equal(run.code, 0, run.out)
  assert.match(run.out, /工作树干净 ✓/)
  assert.match(run.out, /dry-run：未做任何改动/)
})

test('coordinator: an unknown session counts as in flight unless explicitly allowed', async (t) => {
  const fx = makeWorkspace('rotation-precheck-unknown-')
  const waker = await startWaker({
    status: {
      pendingTasks: 1,
      pendingTaskList: [{ taskId: 'T-GHOST', sessionId: 'session-ghost', subject: 'ghost task' }],
    },
    sessions: [{ id: 'session-old', cwd: fx.repo, title: 'L1 综合管理 4', archived: false }],
  })
  t.after(async () => {
    await waker.close()
    cleanup(fx)
  })

  writeWorkspaces(fx.home, { [SLUG]: { cwd: fx.repo, coordinator: 'session-old' } })
  writeHandoff(fx.repo, SLUG)

  // Default: fail-closed. The session index is written asynchronously, so "not in the index" is
  // not evidence of "belongs to another workspace" — it is evidence of "cannot tell yet".
  const strict = await runRotate({ ...fx, base: waker.base })
  assert.equal(strict.code, 1, strict.out)
  assert.match(strict.out, /T-GHOST/)
  assert.match(strict.out, /查不到/)
  assert.match(strict.out, /--allow-unknown-sessions/, 'the message must name the way out')

  // Explicit opt-in: pass, but every skipped task is still reported.
  const allowed = await runRotate({ ...fx, base: waker.base, args: ['--allow-unknown-sessions'] })
  assert.equal(allowed.code, 0, allowed.out)
  assert.match(allowed.out, /本工作区无在飞任务 ✓/)
  assert.match(allowed.out, /T-GHOST/)
  assert.match(allowed.out, /放行/)
})

test('coordinator: a task whose session lives in another workspace still does not block', async (t) => {
  const fx = makeWorkspace('rotation-precheck-other-')
  const elsewhere = path.join(fx.root, 'some-other-repo')
  fs.mkdirSync(elsewhere, { recursive: true })
  const waker = await startWaker({
    status: {
      pendingTasks: 1,
      pendingTaskList: [{ taskId: 'T-ELSEWHERE', sessionId: 'session-other', subject: 'other workspace' }],
    },
    sessions: [
      { id: 'session-old', cwd: fx.repo, title: 'L1 综合管理 4', archived: false },
      { id: 'session-other', cwd: elsewhere, title: 'L1 另一个区', archived: false },
    ],
  })
  t.after(async () => {
    await waker.close()
    cleanup(fx)
  })

  writeWorkspaces(fx.home, { [SLUG]: { cwd: fx.repo, coordinator: 'session-old' } })
  writeHandoff(fx.repo, SLUG)

  const run = await runRotate({ ...fx, base: waker.base })

  assert.equal(run.code, 0, run.out)
  assert.match(run.out, /本工作区无在飞任务 ✓/)
  assert.match(run.out, /全局另有 1 个在飞任务/)
})

test('worker: own worktree must be clean, another tree is only a note', async (t) => {
  const fx = makeWorkspace('rotation-precheck-worker-')
  const waker = await startWaker({
    status: { pendingTasks: 0, pendingTaskList: [] },
    sessions: [
      { id: 'session-docs', cwd: path.join(fx.repo, '.wt'), title: 'mesh · docs', archived: false },
    ],
  })
  t.after(async () => {
    await waker.close()
    cleanup(fx)
  })

  const own = addWorktree(fx, 'docs', 'chore/docs')
  const other = addWorktree(fx, 'other-task', 'chore/other-task')
  writeWorkspaces(fx.home, {
    [SLUG]: {
      cwd: fx.repo,
      coordinator: 'session-old',
      roles: ['docs'],
      workers: { docs: { sessionId: 'session-docs' } },
    },
  })
  writeHandoff(fx.repo, 'docs')

  // Someone else's tree is dirty: the docs rotation must not be held hostage, but it must be said.
  fs.writeFileSync(path.join(other, 'README.md'), '# precheck fixture\n\nother worker\n')
  const pass = await runRotate({ ...fx, home: fx.home, repo: fx.repo, base: waker.base, args: ['--role', 'docs'] })
  assert.equal(pass.code, 0, pass.out)
  assert.match(pass.out, /本角色相关的工作树干净 ✓/)
  assert.match(pass.out, /\.wt\/other-task/, 'the other tree must appear in the notes')
  assert.match(pass.out, /不属于这次轮换的范围/)

  // The role's own tree is dirty: that one blocks.
  fs.writeFileSync(path.join(own, 'README.md'), '# precheck fixture\n\nown worker\n')
  const blocked = await runRotate({ ...fx, home: fx.home, repo: fx.repo, base: waker.base, args: ['--role', 'docs'] })
  assert.equal(blocked.code, 1, blocked.out)
  assert.match(blocked.out, /工作树有未提交改动：\.wt\/docs/)
  assert.doesNotMatch(blocked.out, /工作树有未提交改动：\.wt\/other-task/, 'other trees are notes, never blockers')
})
