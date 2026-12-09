#!/usr/bin/env node
/**
 * dsh-mesh-skills installer — copies the bundled skills into a DSH skills directory,
 * and optionally drops the worklog tool forwarders into workspaces.
 *
 * Zero dependencies: only node:fs / node:path / node:os.
 *
 * Usage:
 *   dsh-mesh-skills install [--dest <dir>] [--workspace <dir>]... [--force] [--dry-run] [--help]
 *
 * Default dest: ~/.dsh/skills. Each skill is copied as <dest>/<skill>/; an existing
 * <dest>/<skill> is skipped unless --force is given. --dry-run prints the plan only.
 *
 * `--workspace <dir>` (repeatable) additionally writes `<dir>/.worklog/bin/<tool>.mjs`
 * forwarders for the worklog tools. The real implementation stays in the skill package;
 * a forwarder only relays, so a workspace never carries a second implementation. Existing
 * files are never touched unless --force, because a workspace may have its own variant.
 * Only `bin/` is created — no todo/, no WORKLOG.md: the installer does not scaffold projects.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { MANAGED_TOOLS, buildShell, isGeneratedShell } from '../worklog/scripts/lib/tool-shell.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS = ['mesh', 'handoff', 'worklog', 'spawn']
const USAGE = `dsh-mesh-skills — install the bundled DSH skills

Usage:
  dsh-mesh-skills install [options]

Options:
  --dest <dir>        target skills directory (default: ~/.dsh/skills)
  --workspace <dir>   also write .worklog/bin/ forwarders into <dir> (repeatable)
  --force             overwrite skills and forwarders that already exist
  --dry-run           print the plan; write nothing
  -h, --help          print this help and exit

Skills: ${SKILLS.join(', ')}
Each skill is copied to <dest>/<skill>/. Existing directories are skipped and
reported; --force replaces them. This installer never touches ~/.dsh/config or
the dsh profile: it only copies files under the target skills directory.

Forwarders: for each --workspace, <dir>/.worklog/bin/<tool>.mjs is written for
${MANAGED_TOOLS.join(' / ')}. Each one forwards to the real implementation in the
skill package — a workspace must never carry a second implementation. Missing files
are created; existing ones are reported and left alone unless --force (a workspace
may already carry its own variant). Only bin/ is created: this is not a project
scaffolder (that is scripts/init-project.mjs).`

function parseArgs(argv) {
  const options = { dest: path.join(os.homedir(), '.dsh', 'skills'), force: false, dryRun: false, help: false, workspaces: [] }
  let command = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      if (argv[index + 1] === undefined) fail(2, `${arg} requires a value\n\n${USAGE}`)
      index += 1
      return argv[index]
    }
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--force') options.force = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--dest') options.dest = path.resolve(value())
    else if (arg === '--workspace') options.workspaces.push(path.resolve(value()))
    else if (!arg.startsWith('-') && command === null) command = arg
    else fail(2, `unknown argument: ${arg}\n\n${USAGE}`)
  }
  if (command !== null && command !== 'install') fail(2, `unknown command: ${command} (only "install" is supported)\n\n${USAGE}`)
  return options
}

function fail(code, message) {
  console.error(message)
  process.exit(code)
}

function installSkills(options) {
  if (!options.dryRun) mkdirSync(options.dest, { recursive: true })
  const results = []
  for (const skill of SKILLS) {
    const source = path.join(PACKAGE_ROOT, skill)
    const target = path.join(options.dest, skill)
    if (!existsSync(source)) {
      results.push({ skill, action: 'missing-source', target })
      continue
    }
    if (existsSync(target) && !options.force) {
      results.push({ skill, action: 'skipped', target })
      continue
    }
    if (options.dryRun) {
      results.push({ skill, action: existsSync(target) ? 'overwritten' : 'copied', target, dryRun: true })
      continue
    }
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    cpSync(source, target, { recursive: true })
    results.push({ skill, action: existsSync(target) ? (options.force ? 'overwritten' : 'copied') : 'copied', target })
  }
  for (const result of results) {
    const suffix = result.dryRun ? ' (dry-run)' : ''
    const note = result.action === 'skipped' ? ' — 已存在，跳过（--force 覆盖）' : ''
    console.log(`${result.action} ${result.skill} -> ${result.target}${note}${suffix}`)
  }
  const summary = results.reduce((counts, result) => {
    counts[result.action] = (counts[result.action] ?? 0) + 1
    return counts
  }, {})
  console.log(`done: ${Object.entries(summary).map(([action, count]) => `${action}=${count}`).join(' ')}`)
}

/**
 * 为每个工作区补 `.worklog/bin/` 转发壳。
 *
 * 判据只有一条：**默认绝不覆盖已有文件**。工作区里的壳可能是本地定制（多几个默认参数），
 * 覆盖它就是在别人的工作区里改行为；要覆盖必须显式 `--force`。
 */
function installForwarders(options) {
  if (!options.workspaces.length) return
  const counts = {}
  for (const workspace of options.workspaces) {
    let isDir = false
    try {
      isDir = statSync(workspace).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) fail(2, `--workspace is not a directory: ${workspace}`)
    const binDir = path.join(workspace, '.worklog', 'bin')
    console.log(`workspace ${workspace}`)
    for (const tool of MANAGED_TOOLS) {
      const target = path.join(binDir, tool)
      const exists = existsSync(target)
      const ours = exists && isGeneratedShell(readFileSync(target, 'utf8'))
      let action
      if (!exists) action = 'created'
      else if (options.force) action = 'overwritten'
      else action = ours ? 'skipped-shell' : 'skipped-foreign'
      counts[action] = (counts[action] ?? 0) + 1
      if (!exists && !options.dryRun) {
        mkdirSync(binDir, { recursive: true })
        writeFileSync(target, buildShell(tool, tool), 'utf8')
      }
      if (exists && options.force && !options.dryRun) writeFileSync(target, buildShell(tool, tool), 'utf8')
      const suffix = options.dryRun ? ' (dry-run)' : ''
      const note =
        action === 'skipped-shell'
          ? ' — 已是本工具的转发壳，跳过（--force 刷新）'
          : action === 'skipped-foreign'
            ? ' — 已存在且不是本工具生成的壳，跳过（--force 覆盖）'
            : ''
      console.log(`${action} ${tool} -> ${target}${note}${suffix}`)
    }
  }
  const order = ['created', 'overwritten', 'skipped-shell', 'skipped-foreign']
  const parts = order.filter((action) => counts[action]).map((action) => `${action}=${counts[action]}`)
  console.log(`forwarders: ${parts.join(' ') || 'none'}`)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  installSkills(options)
  installForwarders(options)
  return 0
}

process.exitCode = main()
