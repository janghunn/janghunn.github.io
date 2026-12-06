import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { clearStaging, inspectStaging, inventory, publish } from '../build.mjs'
import { checkVendor, root, withSiteLock } from '../vendor.mjs'

function run(directory, output, ...args) {
  // Regular files also capture Node output where the sandbox disables socket-backed pipes.
  const file = join(output, 'vendor.log')
  const fd = openSync(file, 'w')
  try {
    const child = spawnSync(process.execPath, args, {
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

const stagingPaths = ['public/fonts', '.generated']
const font = 'public/fonts/OFL-Geist.txt'
const css = '.generated/fonts.css'
const uuid = 'deadbeef-1234-4321-abcd-0123456789ab'
const tempCss = `.generated/.fonts.css.${uuid}.tmp`

async function staging(t) {
  const dir = await fixture(t)
  const kit = join(dir, 'kit/paper-kit')
  await mkdir(join(kit, 'public'))
  await cp(join(dir, 'kit/assets/fonts'), join(kit, stagingPaths[0]), { recursive: true })
  await mkdir(join(kit, stagingPaths[1]))
  await mkdir(join(kit, '.astro'))
  const fontsCss = await readFile(join(dir, 'kit/dist/fonts.css'), 'utf8')
  await writeFile(join(kit, css), fontsCss.replaceAll('../assets/fonts/', '/fonts/'))
  return { dir, kit }
}

async function assertStaged(kit, expected) {
  for (const [path, bytes] of expected) assert.deepEqual(await readFile(join(kit, path)), bytes, path)
  assert.deepEqual((await readdir(join(kit, '.astro'))).filter(name => name.startsWith('clear-')), [])
}

test('vendor check passes on the real checkout', async t => {
  const result = run(root, await temporary(t), 'kit/site/vendor.mjs', 'check')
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
  const result = run(dir, dir, 'kit/site/vendor.mjs', 'check')
  assert.equal(result.status, 1, result.output)
  assert.match(result.output, /Hash mismatch: dist\/theme.css/)
  assert.match(result.output, /Cannot verify dist\/fonts.css: ENOENT/)
  assert.ok(result.output.includes('Unlisted kit file: ' + extra))
  await writeFile(join(dir, changed), bytes)
  await cp(join(root, missing), join(dir, missing))
  await rm(join(dir, extra))
  assert.match(run(dir, dir, 'kit/site/vendor.mjs', 'check').output, /VENDOR: PASS/)
})

test('invalid vendor update leaves its previous manifest and files in place', async t => {
  const dir = await fixture(t)
  const before = await readFile(join(dir, 'kit/VENDOR.json'))
  const failed = run(dir, dir, 'kit/site/vendor.mjs', 'update', '--studio', root, '--commit', 'missing!')
  assert.equal(failed.status, 1, failed.output)
  assert.match(failed.output, /rev-parse --verify/)
  assert.deepEqual(await readFile(join(dir, 'kit/VENDOR.json')), before)
  assert.match(run(dir, dir, 'kit/site/vendor.mjs', 'check').output, /VENDOR: PASS/)
})

test('a build with an unexpected public file leaves both generated paths and the file intact', async t => {
  const dir = await fixture(t)
  const kit = join(dir, 'kit/paper-kit')
  const name = 'keep [한글].txt'
  const files = ['public/' + name, 'public/fonts/staged.woff2', '.generated/fonts.css']
  await mkdir(join(kit, 'public/fonts'), { recursive: true })
  await mkdir(join(kit, '.generated'))
  for (const file of files) await writeFile(join(kit, file), file)
  const result = run(dir, dir, 'kit/site/build.mjs', '--check')
  assert.equal(result.status, 1)
  assert.ok(result.output.includes('BUILD: unexpected file in kit/paper-kit/public: ' + name), result.output)
  for (const file of files) assert.equal(await readFile(join(kit, file), 'utf8'), file)
  await assert.rejects(readFile(join(kit, '.astro/build.lock')), { code: 'ENOENT' })
})

test('build cleanup rejects a symlink in place of public or its fonts directory', async t => {
  const dir = await fixture(t)
  const publicPath = join(dir, 'kit/paper-kit/public')
  const target = join(dir, 'outside')
  await mkdir(join(target, 'fonts'), { recursive: true })
  const marker = join(target, 'fonts/data')
  await writeFile(marker, 'keep')
  await symlink(target, publicPath)
  const build = () => run(dir, dir, 'kit/site/build.mjs', '--check')
  assert.match(build().output, /BUILD: unexpected file in kit\/paper-kit\/public:/)
  assert.equal(await readFile(marker, 'utf8'), 'keep')
  await rm(publicPath)
  await mkdir(publicPath)
  await symlink(join(target, 'fonts'), join(publicPath, 'fonts'))
  assert.match(build().output, /BUILD: unexpected file in kit\/paper-kit\/public: fonts/)
  assert.equal(await readFile(marker, 'utf8'), 'keep')
})

test('build cleanup refuses unstaged files, directories and nested checkouts without deleting anything', async t => {
  for (const [path, type, message = 'unstaged file'] of [
    ['public/fonts/keep [한글].txt', 'file'], ['.generated/keep.txt', 'file'],
    ['.generated/nested', 'directory'], [css, 'file'], [font, 'oversized'], [tempCss, 'file'],
    ['.generated/fonts-link', 'symlink'],
    ...stagingPaths.flatMap(path => ['file', 'directory'].map(type => [path + '/.git', type, 'a nested checkout'])),
  ]) {
    await t.test(`${type} at ${path}`, async t => {
      const { dir, kit } = await staging(t)
      const expected = await inventory(kit, stagingPaths)
      const target = join(kit, path)
      if (type === 'directory') {
        await mkdir(target)
        await writeFile(join(target, 'keep'), 'keep')
        expected.set(path + '/keep', Buffer.from('keep'))
      } else if (type === 'symlink') {
        await symlink(join(kit, css), target)
      } else {
        const bytes = type === 'oversized' ? Buffer.alloc(1024 * 1024) : Buffer.from('keep')
        await writeFile(target, bytes)
        expected.set(path, bytes)
      }
      const result = run(dir, dir, 'kit/site/build.mjs', '--check')
      assert.equal(result.status, 1, result.output)
      assert.ok(result.output.includes(`BUILD: refusing to clear ${message}: kit/paper-kit/${path}`), result.output)
      await assertStaged(kit, expected)
      if (type === 'symlink') assert.equal(await readlink(target), join(kit, css))
    })
  }
})

test('build cleanup refuses a leftover quarantine and leaves staging in place', async t => {
  const { dir, kit } = await staging(t)
  const expected = await inventory(kit, stagingPaths)
  const path = '.astro/clear-interrupted'
  await mkdir(join(kit, path))
  await writeFile(join(kit, path, 'keep'), 'keep')
  const result = run(dir, dir, 'kit/site/build.mjs', '--check')
  assert.equal(result.status, 1, result.output)
  assert.ok(result.output.includes(`BUILD: refusing to build: an interrupted cleanup left kit/paper-kit/${path}; restore or remove it by hand`))
  assert.deepEqual(await inventory(kit, stagingPaths), expected)
  assert.equal(await readFile(join(kit, path, 'keep'), 'utf8'), 'keep')
})

test('build cleanup refuses a leftover publication quarantine', async t => {
  const { dir, kit } = await staging(t)
  const path = '.astro/replaced-interrupted'
  await mkdir(join(kit, path))
  await writeFile(join(kit, path, '0'), 'keep')
  const result = run(dir, dir, 'kit/site/build.mjs', '--check')
  assert.equal(result.status, 1, result.output)
  assert.ok(result.output.includes(`BUILD: refusing to build: an interrupted cleanup left kit/paper-kit/${path}; restore or remove it by hand`), result.output)
  assert.equal(await readFile(join(kit, path, '0'), 'utf8'), 'keep')
})

test('build cleanup refuses when public changes after inspection', async t => {
  for (const change of ['appeared', 'new sibling', 'replaced']) {
    await t.test(change, async t => {
      const { dir, kit } = await staging(t)
      const publicPath = join(kit, 'public')
      const outside = join(dir, 'original-public')
      if (change === 'appeared') await rename(publicPath, outside)
      const snapshot = await inspectStaging(dir)
      if (change === 'appeared') {
        await mkdir(join(publicPath, '_astro'), { recursive: true })
        await writeFile(join(publicPath, '_astro/notes.txt'), 'keep')
      } else if (change === 'new sibling') {
        await writeFile(join(publicPath, 'notes.txt'), 'keep')
      } else {
        await rename(publicPath, outside)
        await mkdir(publicPath)
        await rename(join(outside, 'fonts'), join(publicPath, 'fonts'))
      }
      const expected = await inventory(kit, ['public', '.generated'])
      await assert.rejects(clearStaging(dir, snapshot), {
        message: 'refusing to clear kit/paper-kit/public: it changed during the build check',
      })
      assert.deepEqual(await inventory(kit, ['public', '.generated']), expected)
      await assertStaged(kit, expected)
    })
  }
})

test('build cleanup rolls back both quarantines if a public sibling arrives during the moves', async t => {
  const { dir, kit } = await staging(t)
  const expected = await inventory(kit, ['public', '.generated'])
  const snapshot = await inspectStaging(dir)
  const generated = snapshot.directories.get('.generated')
  const files = generated.files
  const added = 'public/late [한글].txt'
  Object.defineProperty(generated, 'files', { get() {
    writeFileSync(join(kit, added), 'keep')
    return files
  } })
  expected.set(added, Buffer.from('keep'))
  await assert.rejects(clearStaging(dir, snapshot), {
    message: 'refusing to clear kit/paper-kit/public: it changed during the build check',
  })
  assert.deepEqual(await inventory(kit, ['public', '.generated']), expected)
  await assertStaged(kit, expected)
})

test('build cleanup refuses a symlink in place of the generated directory', async t => {
  const { dir, kit } = await staging(t)
  const expected = await inventory(kit, stagingPaths)
  const generated = join(kit, '.generated')
  const outside = join(dir, 'outside')
  await rename(generated, outside)
  await symlink(outside, generated)
  const result = run(dir, dir, 'kit/site/build.mjs', '--check')
  assert.equal(result.status, 1, result.output)
  assert.match(result.output, /BUILD: refusing to clear unstaged file: kit\/paper-kit\/\.generated/)
  assert.equal(await readlink(generated), outside)
  await assertStaged(kit, expected)
})

test('build cleanup restores its quarantines when staging changes after inspection', async t => {
  for (const [path, change] of [
    ['public/fonts', 'replacement'], ['public/fonts', 'symlink'], ['.generated', 'replacement'],
    ['public/fonts', 'modified bytes'], ['.generated', 'new file'], ['.generated', 'removed file'],
    ['.generated', 'missing directory'], ['.generated', 'new directory'], ['public/fonts', 'symlinked parent'],
  ]) {
    await t.test(`${change} at ${path}`, async t => {
      const { dir, kit } = await staging(t)
      const target = join(kit, path)
      const outside = join(dir, 'outside')
      const before = await inventory(kit, stagingPaths)
      const originalCss = before.get(css)
      if (change === 'new directory') await rename(target, outside)
      const snapshot = await inspectStaging(dir)
      const saved = path === 'public/fonts' ? join(kit, 'public') : target
      if (change === 'symlinked parent') {
        await rename(saved, outside)
        await symlink(outside, saved)
      } else if (change === 'modified bytes') {
        const changed = Buffer.from(before.get(font))
        changed[0] ^= 1
        await writeFile(join(kit, font), changed)
        before.set(font, changed)
      } else if (change === 'new file') {
        await writeFile(join(kit, '.generated/new.txt'), 'keep')
        before.set('.generated/new.txt', Buffer.from('keep'))
      } else if (change === 'removed file') {
        await rename(join(kit, css), outside)
        before.delete(css)
      } else if (change === 'new directory') {
        await rename(outside, target)
      } else {
        await rename(target, outside)
        if (change === 'replacement') await cp(outside, target, { recursive: true })
        if (change === 'symlink') await symlink(outside, target)
      }

      const expectOutside = await lstat(outside).then(info => info.isDirectory(), () => false)
      const outsideFiles = expectOutside ? await inventory(dir, ['outside']) : null
      const targetPath = change === 'symlinked parent' ? saved : target
      const targetInfo = change === 'missing directory' ? null : await lstat(targetPath)
      await assert.rejects(clearStaging(dir, snapshot), {
        message: `refusing to clear kit/paper-kit/${change === 'symlinked parent' ? 'public' : path}: it changed during the build check`,
      })
      if (change === 'missing directory') {
        await assert.rejects(lstat(target), { code: 'ENOENT' })
        before.delete(css)
      }
      if (targetInfo) assert.equal((await lstat(targetPath)).ino, targetInfo.ino)
      if (change === 'symlink') assert.equal(await readlink(target), outside)
      if (change === 'symlinked parent') assert.equal(await readlink(saved), outside)
      if (change === 'removed file') assert.deepEqual(await readFile(outside), originalCss)
      if (outsideFiles) assert.deepEqual(await inventory(dir, ['outside']), outsideFiles)
      await assertStaged(kit, before)
    })
  }
})

test('cleanup retains the quarantine and names both paths if rollback is blocked', async t => {
  const { dir, kit } = await staging(t)
  const snapshot = await inspectStaging(dir)
  const expected = await inventory(kit, [stagingPaths[0]])
  const original = join(kit, stagingPaths[0])
  const before = snapshot.directories.get(stagingPaths[0])
  // Recreate the original path at the first quarantine's verification.
  const files = before.files
  Object.defineProperty(before, 'files', { get() {
    Object.defineProperty(before, 'files', { value: files })
    mkdirSync(original)
    return files
  } })
  await writeFile(join(kit, css), 'changed')
  const refusal = clearStaging(dir, snapshot)
  await assert.rejects(refusal, /^Error: refusing to clear kit\/paper-kit\/\.generated: it changed during the build check/)
  const quarantines = (await readdir(join(kit, '.astro'))).filter(name => name.startsWith('clear-'))
  assert.equal(quarantines.length, 1)
  const quarantine = join(kit, '.astro', quarantines[0])
  await assert.rejects(refusal, error => error.message.includes(`could not restore ${quarantine} to ${original}: original path is occupied`))
  for (const [path, bytes] of expected) {
    assert.deepEqual(await readFile(join(quarantine, path.split('/').at(-1))), bytes)
  }
  assert.deepEqual(await readdir(original), [])
  assert.equal(await readFile(join(kit, css), 'utf8'), 'changed')
})

test('build cleanup accepts staged font and CSS bytes, temporary files and a previous manifest', async t => {
  const { dir, kit } = await staging(t)
  const expectedCss = await readFile(join(kit, css))
  await writeFile(join(kit, tempCss), expectedCss)
  await cp(join(kit, font), join(kit, `.generated/.OFL-Geist.txt.${uuid}.tmp`))
  const manifest = join(kit, '.astro/staging-manifest.json')
  await writeFile(manifest, '{ malformed')
  const current = await inspectStaging(dir)
  assert.equal(current.directories.get(stagingPaths[1]).files.size, 3)
  const hashes = {}
  for (const path of [font, css]) {
    const bytes = Buffer.from('previous staged bytes for ' + path)
    await writeFile(join(kit, path), bytes)
    hashes[path] = createHash('sha256').update(bytes).digest('hex')
  }
  await writeFile(manifest, JSON.stringify(hashes))
  await writeFile(join(kit, tempCss), 'foreign temporary bytes')
  hashes[tempCss] = createHash('sha256').update('foreign temporary bytes').digest('hex')
  await writeFile(manifest, JSON.stringify(hashes))
  await assert.rejects(inspectStaging(dir), /refusing to clear unstaged file: .*\.fonts\.css\./)
  await writeFile(join(kit, tempCss), expectedCss)
  await clearStaging(dir, await inspectStaging(dir))
  await clearStaging(dir, await inspectStaging(dir))
  for (const path of stagingPaths) await assert.rejects(lstat(join(kit, path)), { code: 'ENOENT' })
  await assertStaged(kit, new Map())
})

test('publish protects untracked or modified stale files before installing any pages', async t => {
  const dir = await fixture(t)
  const kit = join(dir, 'kit/paper-kit')
  await mkdir(join(kit, '.astro'))
  const tracked = 'fonts/OFL-Geist.txt'
  const untracked = 'fonts/OFL-Geist.t?t'
  const protectedFile = 'fonts/SHA256SUMS'
  const staged = new Map([['index.html', Buffer.from('new EN')], ['ko/index.html', Buffer.from('new KO')]])
  for (const path of [...staged.keys(), tracked, protectedFile]) {
    const target = join(dir, path)
    await mkdir(dirname(target), { recursive: true })
    const bytes = execFileSync('git', ['-C', dir, 'show', ':' + path], { stdio: ['ignore', 'pipe', 'pipe'] })
    await writeFile(target, bytes)
  }
  // The tracked file has the same bytes as the untracked path matching its pathspec.
  await cp(join(dir, tracked), join(dir, untracked))
  await writeFile(join(dir, protectedFile), 'modified')
  for (const path of [untracked, protectedFile]) {
    const current = await inventory(dir)
    await assert.rejects(publish(dir, staged, current), { message: 'refusing to remove unrecognized published file: ' + path })
    assert.deepEqual(await inventory(dir), current)
    if (path === untracked) {
      await rm(join(dir, path))
      await writeFile(join(kit, '.astro/published-manifest.json'), '{ malformed')
    }
  }
  await cp(join(root, protectedFile), join(dir, protectedFile))
  await publish(dir, staged, await inventory(dir))
  assert.deepEqual(await inventory(dir), staged)
})

test('publish removes untracked assets from its previous build and protects local edits', async t => {
  const dir = await fixture(t)
  const area = join(dir, 'kit/paper-kit/.astro')
  await mkdir(area)
  const manifest = join(area, 'published-manifest.json')
  const firstAsset = '_astro/first [한글].css'
  const secondAsset = '_astro/second.css'
  const first = new Map([
    ['index.html', Buffer.from('first EN')], ['ko/index.html', Buffer.from('first KO')],
    [firstAsset, Buffer.from('first CSS')],
  ])
  const second = new Map([
    ['index.html', Buffer.from('second EN')], ['ko/index.html', Buffer.from('second KO')],
    [secondAsset, Buffer.from('second CSS')],
  ])
  await publish(dir, first, await inventory(dir))
  await publish(dir, second, await inventory(dir))
  assert.deepEqual(await inventory(dir), second)
  const beforeRetry = await lstat(join(dir, secondAsset))
  await publish(dir, second, await inventory(dir))
  assert.equal((await lstat(join(dir, secondAsset))).ino, beforeRetry.ino)
  const recorded = await readFile(manifest, 'utf8')
  assert.deepEqual(JSON.parse(recorded), Object.fromEntries([...second].map(([path, bytes]) =>
    [path, createHash('sha256').update(bytes).digest('hex')])))

  const scanned = await inventory(dir)
  await writeFile(join(dir, secondAsset), 'local edit')
  const edited = await inventory(dir)
  await assert.rejects(publish(dir, first, scanned), { message: 'refusing to remove unrecognized published file: ' + secondAsset })
  assert.deepEqual(await inventory(dir), edited)
  assert.equal(await readFile(manifest, 'utf8'), recorded)

  await writeFile(join(dir, secondAsset), second.get(secondAsset))
  await publish(dir, first, await inventory(dir))
  assert.deepEqual(await inventory(dir), first)
  assert.deepEqual(await readdir(area), ['published-manifest.json'])
})

test('publish refuses to replace a locally edited tracked font', async t => {
  const dir = await fixture(t)
  await mkdir(join(dir, 'kit/paper-kit/.astro'))
  const tracked = 'fonts/OFL-Geist.txt'
  await mkdir(join(dir, 'fonts'))
  await writeFile(join(dir, tracked), 'local edit')
  const staged = new Map([['index.html', Buffer.from('EN')], ['ko/index.html', Buffer.from('KO')],
    [tracked, await readFile(join(root, tracked))]])
  const current = await inventory(dir)
  await assert.rejects(publish(dir, staged, current), {
    message: 'refusing to overwrite unrecognized published file: ' + tracked,
  })
  assert.deepEqual(await inventory(dir), current)
})

test('publish restores quarantined files when a vouched file changes before moving', async t => {
  const dir = await fixture(t)
  const area = join(dir, 'kit/paper-kit/.astro')
  await mkdir(area)
  const original = new Map([['index.html', Buffer.from('EN')], ['ko/index.html', Buffer.from('KO')]])
  const changed = new Map([['index.html', Buffer.from('new EN')], ['ko/index.html', Buffer.from('new KO')]])
  await publish(dir, original, await inventory(dir))
  const current = await inventory(dir)
  await assert.rejects(publish(dir, changed, current, {
    async movePublished(from, to) {
      if (from === join(dir, 'ko/index.html')) await writeFile(from, 'concurrent edit')
      await rename(from, to)
    },
  }), /refusing to overwrite .*ko\/index\.html.*changed/)
  original.set('ko/index.html', Buffer.from('concurrent edit'))
  assert.deepEqual(await inventory(dir), original)
  assert.deepEqual(await readdir(area), ['published-manifest.json'])
})

test('publish leaves a recovery copy if rollback would overwrite a concurrent file', async t => {
  const dir = await fixture(t)
  const area = join(dir, 'kit/paper-kit/.astro')
  await mkdir(area)
  const original = new Map([['index.html', Buffer.from('EN')], ['ko/index.html', Buffer.from('KO')]])
  const changed = new Map([['index.html', Buffer.from('new EN')], ['ko/index.html', Buffer.from('new KO')]])
  await publish(dir, original, await inventory(dir))
  const occupied = join(dir, 'index.html')
  const publishing = publish(dir, changed, await inventory(dir), {
    async movePublished(from, to) {
      if (from === join(dir, 'ko/index.html')) {
        await writeFile(occupied, 'concurrent English', { flag: 'wx' })
        await writeFile(from, 'concurrent Korean')
      }
      await rename(from, to)
    },
  })
  await assert.rejects(publishing, /refusing to overwrite .*ko\/index\.html.*changed/)
  const quarantine = (await readdir(area)).find(name => name.startsWith('replaced-'))
  assert.ok(quarantine)
  const held = join(area, quarantine, '0')
  await assert.rejects(publishing, error => error.message.includes(`could not restore ${held} to ${occupied}: original path is occupied`))
  assert.deepEqual(await readFile(held), original.get('index.html'))
  assert.equal(await readFile(occupied, 'utf8'), 'concurrent English')
  assert.equal(await readFile(join(dir, 'ko/index.html'), 'utf8'), 'concurrent Korean')
})

test('publish preserves a competing new file and keeps verified recovery copies', async t => {
  const dir = await fixture(t)
  const area = join(dir, 'kit/paper-kit/.astro')
  await mkdir(area)
  const original = new Map([['index.html', Buffer.from('EN')], ['ko/index.html', Buffer.from('KO')],
    ['_astro/old.css', Buffer.from('old asset')]])
  const conflict = '_astro/new.css'
  const staged = new Map([['index.html', Buffer.from('new EN')], ['ko/index.html', Buffer.from('new KO')],
    [conflict, Buffer.from('new asset')]])
  await publish(dir, original, await inventory(dir))
  const manifest = await readFile(join(area, 'published-manifest.json'), 'utf8')
  await assert.rejects(publish(dir, staged, await inventory(dir), {
    async linkPublished(from, to) {
      if (to === join(dir, conflict)) await writeFile(to, 'competing asset', { flag: 'wx' })
      await link(from, to)
    },
  }), /_astro\/new\.css.*replaced-/)
  assert.equal(await readFile(join(dir, conflict), 'utf8'), 'competing asset')
  const quarantine = (await readdir(area)).find(name => name.startsWith('replaced-'))
  assert.ok(quarantine)
  const kept = join(area, quarantine)
  const paths = JSON.parse(await readFile(join(kept, 'paths.json'), 'utf8'))
  assert.deepEqual(new Set(paths), new Set(original.keys()))
  for (const [name, path] of paths.entries()) {
    assert.deepEqual(await readFile(join(kept, String(name))), original.get(path))
  }
  assert.equal(await readFile(join(area, 'published-manifest.json'), 'utf8'), manifest)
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
