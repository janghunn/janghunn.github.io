import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkVendor, root, withSiteLock } from '../vendor.mjs'

function run(directory, output, ...args) {
  // Regular files also capture Node output where the sandbox disables socket-backed pipes.
  const file = join(output, 'vendor.log')
  const fd = openSync(file, 'w')
  try {
    const child = spawnSync(process.execPath, ['kit/site/vendor.mjs', ...args], {
      cwd: directory, stdio: ['ignore', fd, fd],
    })
    if (child.error) throw child.error
    return { status: child.status, output: readFileSync(file, 'utf8') }
  } finally {
    closeSync(fd)
  }
}

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cv-vendor-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(t) {
  const dir = await temporary(t)
  const gitDir = execFileSync('git', ['-C', root, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  await writeFile(join(dir, '.git'), 'gitdir: ' + gitDir + '\n')
  await cp(join(root, '.gitignore'), join(dir, '.gitignore'))
  await cp(join(root, 'kit'), join(dir, 'kit'), {
    recursive: true,
    filter: source => !/(?:^|\/)(?:node_modules|\.astro|\.generated|public)$/.test(source),
  })
  return dir
}

test('vendor check passes on the real checkout', async t => {
  const result = run(root, await temporary(t), 'check')
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /^VENDOR: PASS \(\d+ files, studio [0-9a-f]{40}\)/)
})

test('vendor check reports changed, missing and unlisted files and can be retried', async t => {
  const dir = await fixture(t)
  const changed = 'kit/dist/theme.css'
  const missing = 'kit/dist/fonts.css'
  const extra = 'kit/extra [한글].txt'
  const bytes = await readFile(join(dir, changed))
  const modified = Buffer.from(bytes)
  modified[0] ^= 1
  await writeFile(join(dir, changed), modified)
  await rm(join(dir, missing))
  await writeFile(join(dir, extra), 'extra')
  const result = run(dir, dir, 'check')
  assert.equal(result.status, 1, result.output)
  assert.match(result.output, /Hash mismatch: dist\/theme.css/)
  assert.match(result.output, /Cannot verify dist\/fonts.css: ENOENT/)
  assert.ok(result.output.includes('Unlisted kit file: ' + extra))
  await writeFile(join(dir, changed), bytes)
  await cp(join(root, missing), join(dir, missing))
  await rm(join(dir, extra))
  assert.match(run(dir, dir, 'check').output, /VENDOR: PASS/)
})

test('invalid vendor update leaves its previous manifest and files in place', async t => {
  const dir = await fixture(t)
  const before = await readFile(join(dir, 'kit/VENDOR.json'))
  const failed = run(dir, dir, 'update', '--studio', root, '--commit', 'missing!')
  assert.equal(failed.status, 1, failed.output)
  assert.match(failed.output, /rev-parse --verify/)
  assert.deepEqual(await readFile(join(dir, 'kit/VENDOR.json')), before)
  assert.match(run(dir, dir, 'check').output, /VENDOR: PASS/)
})

test('site lock serializes checks and releases after a failure', async t => {
  const dir = await fixture(t)
  const order = []
  let enter
  let release
  const entered = new Promise(resolve => { enter = resolve })
  const ready = new Promise(resolve => { release = resolve })
  const first = withSiteLock(dir, async () => {
    order.push('update started')
    enter()
    await ready
    order.push('update failed')
    throw new Error('update failed')
  })
  const rejected = assert.rejects(first, /update failed/)
  await entered
  const second = withSiteLock(dir, async () => {
    order.push('check started')
    await checkVendor(dir)
  })
  release()
  await Promise.all([rejected, second])
  assert.deepEqual(order, ['update started', 'update failed', 'check started'])
})
