/**
 * The npm package must be runnable from the tarball alone: every runtime entry point is
 * in `files`, and private material (tests, data dir, .env) never ships.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const HUB = join(import.meta.dirname, '..')

function packList() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const raw = execFileSync(npm, ['pack', '--dry-run', '--json'], {
    cwd: HUB,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(raw)[0]
}

test('npm pack ships the runtime and excludes private files', () => {
  const info = packList()
  assert.equal(info.name, 'dsh-mesh-hub')
  const files = info.files.map((entry) => entry.path)
  for (const required of [
    'server.mjs',
    'config.mjs',
    'console/tokens.mjs',
    'scripts/healthcheck.mjs',
    'package.json',
    'README.md',
    'CHANGELOG.md',
    '.env.example',
  ]) {
    assert.ok(files.includes(required), `missing from tarball: ${required}`)
  }
  for (const packed of files) {
    assert.ok(!packed.startsWith('test/'), `test file in tarball: ${packed}`)
    assert.ok(!packed.startsWith('data/'), `data dir in tarball: ${packed}`)
    assert.ok(!packed.startsWith('node_modules/'), `node_modules in tarball: ${packed}`)
    assert.notEqual(packed, '.env', '.env must never be packed')
  }
})
