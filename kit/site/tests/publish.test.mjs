import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { inventory, publish } from '../build.mjs'

const area = 'kit/paper-kit/.astro'
const published = {
  'index.html': 'EN 1',
  'ko/index.html': 'KO 1',
  '_astro/old.js': 'old asset',
  '_astro/shared.css': 'shared',
  'fonts/a.txt': 'font 1',
}
const staged = new Map(Object.entries({
  'fonts/a.txt': 'font 2',
  '_astro/shared.css': 'shared',
  '_astro/new.js': 'new asset',
  'index.html': 'EN 2',
  'ko/index.html': 'KO 2',
}).map(([path, bytes]) => [path, Buffer.from(bytes)]))

function git(dir, args, env = process.env) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cv-publish-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(t, init = []) {
  const dir = await temporary(t)
  git(dir, ['init', '-q', ...init])
  for (const [path, bytes] of Object.entries(published)) {
    const target = join(dir, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'published'])
  return dir
}

function setEnv(t, name, value) {
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  process.env[name] = value
}

async function pending(dir) {
  const names = await readdir(join(dir, area)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  return names.filter(name => name.startsWith('publish-'))
}

async function assertPlanningRefusal(dir, current, ...lines) {
  const before = await inventory(dir)
  await assert.rejects(publish(dir, staged, current), {
    message: [...lines, 'Commit or restore these files, then rebuild.'].join('\n'),
  })
  assert.deepEqual(await inventory(dir), before)
  assert.deepEqual(await pending(dir), [])
}

test('publish refuses every destination with uncommitted changes before touching output', async t => {
  const cases = [
    ['edited page', dir => writeFile(join(dir, 'index.html'), 'edited'),
      'refusing to replace index.html: it has uncommitted changes'],
    ['edited stale asset', dir => writeFile(join(dir, '_astro/old.js'), 'edited'),
      'refusing to remove _astro/old.js: it has uncommitted changes'],
    ['index-only edit', async dir => {
      await writeFile(join(dir, 'index.html'), 'edited')
      git(dir, ['add', 'index.html'])
      await writeFile(join(dir, 'index.html'), 'EN 1')
    }, 'refusing to replace index.html: it has uncommitted changes'],
    ['executable bit', dir => chmod(join(dir, 'fonts/a.txt'), 0o755),
      'refusing to replace fonts/a.txt: it has uncommitted changes'],
    ['untracked destination', dir => writeFile(join(dir, '_astro/new.js'), 'other'),
      'refusing to replace _astro/new.js: it is not committed'],
    ['two dirty files', async dir => {
      await writeFile(join(dir, 'index.html'), 'edited')
      await writeFile(join(dir, '_astro/old.js'), 'edited')
    }, 'refusing to replace index.html: it has uncommitted changes',
    'refusing to remove _astro/old.js: it has uncommitted changes'],
  ]
  for (const [name, edit, ...lines] of cases) {
    await t.test(name, async t => {
      const dir = await fixture(t)
      await edit(dir)
      const current = await inventory(dir)
      await assertPlanningRefusal(dir, current, ...lines)
    })
  }
})

test('publish refuses a path whose index is unmerged', async t => {
  const dir = await fixture(t)
  const trees = []
  for (const bytes of ['ours', 'theirs']) {
    await writeFile(join(dir, 'index.html'), bytes)
    git(dir, ['add', 'index.html'])
    trees.push(git(dir, ['write-tree']).toString().trim())
  }
  git(dir, ['read-tree', trees[0]])
  git(dir, ['read-tree', '-i', '-m', 'HEAD', ...trees])
  assert.equal(git(dir, ['ls-files', '-u', '--', 'index.html']).toString().trim().split('\n').length, 3)
  await writeFile(join(dir, 'index.html'), 'EN 1')
  await assertPlanningRefusal(dir, await inventory(dir), 'refusing to replace index.html: it has uncommitted changes')
})

test('publish replaces committed output, creates nested assets and skips an identical retry', async t => {
  const dir = await fixture(t)
  const output = new Map(staged).set('_astro/chunks/b.js', Buffer.alloc(0))
  const shared = join(dir, '_astro/shared.css')
  const { ino } = await lstat(shared)
  assert.deepEqual(await publish(dir, output, await inventory(dir)), [])
  assert.deepEqual(await inventory(dir), output)
  assert.equal((await lstat(shared)).ino, ino)
  assert.deepEqual(await pending(dir), [])

  await rmdir(join(dir, area))
  const page = join(dir, 'index.html')
  const before = await lstat(page)
  assert.deepEqual(await publish(dir, output, await inventory(dir)), [])
  assert.equal((await lstat(page)).ino, before.ino)
  await assert.rejects(lstat(join(dir, area)), { code: 'ENOENT' })
})

test('publish hashes raw bytes in a SHA-256 repository with a tab and newline in the filename', async t => {
  const dir = await fixture(t, ['--object-format=sha256'])
  const path = '_astro/tab\tline\n.js'
  await writeFile(join(dir, path), 'old')
  git(dir, ['add', '--', path])
  git(dir, ['commit', '-q', '-m', 'unusual filename'])
  const output = new Map(staged).set(path, Buffer.from('new'))
  assert.deepEqual(await publish(dir, output, await inventory(dir)), [])
  assert.deepEqual(await inventory(dir), output)
})

test('publish refuses a stale asset edited after inventory', async t => {
  const dir = await fixture(t)
  const current = await inventory(dir)
  await writeFile(join(dir, '_astro/old.js'), 'edited')
  await assertPlanningRefusal(dir, current, 'refusing to remove _astro/old.js: it has uncommitted changes')
})

test('publish refuses non-regular replacements and removals discovered during planning', async t => {
  const dir = await fixture(t)
  const current = await inventory(dir)
  for (const path of ['index.html', '_astro/old.js']) {
    await unlink(join(dir, path))
    await mkdir(join(dir, path))
  }
  await assertPlanningRefusal(dir, current, 'refusing to replace index.html: it is not a regular file',
    'refusing to remove _astro/old.js: it is not a regular file')
  for (const path of ['index.html', '_astro/old.js']) assert.ok((await lstat(join(dir, path))).isDirectory())
})

test('publish restores a stale asset edited immediately before take', async t => {
  const dir = await fixture(t)
  const stale = join(dir, '_astro/old.js')
  const take = async (path, saved) => {
    if (path === stale) await writeFile(path, 'edited')
    await rename(path, saved)
  }
  await assert.rejects(publish(dir, staged, await inventory(dir), { take }), {
    message: 'refusing to remove _astro/old.js: it changed during publish',
  })
  assert.deepEqual(await inventory(dir), new Map(staged).set('_astro/old.js', Buffer.from('edited')))
  assert.deepEqual(await pending(dir), [])
})

test('publish retains a taken edit when a newer file occupies the original path', async t => {
  const dir = await fixture(t)
  const stale = join(dir, '_astro/old.js')
  let retained
  const take = async (path, saved) => {
    await rename(path, saved)
    if (path === stale) {
      await writeFile(saved, 'edited', { flag: 'a' })
      await writeFile(path, 'newer')
    }
  }
  await assert.rejects(publish(dir, staged, await inventory(dir), { take }), error => {
    const match = /^refusing to remove _astro\/old\.js: it changed during publish; its bytes are at (.+)$/.exec(error.message)
    assert.ok(match, error.message)
    retained = match[1]
    return true
  })
  assert.equal(await readFile(retained, 'utf8'), 'old assetedited')
  const current = await inventory(dir)
  assert.deepEqual(current, new Map(staged).set('_astro/old.js', Buffer.from('newer')))
  const [name, ...others] = await pending(dir)
  assert.deepEqual(others, [])
  assert.ok(relative(join(dir, area, name), retained).startsWith('kept/'))
  await assert.rejects(publish(dir, staged, current), {
    message: `refusing to publish: an earlier publish left ${area}/${name}; restore or remove it by hand`,
  })
  assert.deepEqual(await inventory(dir), current)
  assert.equal(await readFile(retained, 'utf8'), 'old assetedited')
})

test('publish restores an edit to the English page and leaves the Korean page alone', async t => {
  const dir = await fixture(t)
  const take = async (path, saved) => {
    if (path === join(dir, 'index.html')) await writeFile(path, 'edited')
    await rename(path, saved)
  }
  await assert.rejects(publish(dir, staged, await inventory(dir), { take }), {
    message: 'refusing to replace index.html: it changed during publish',
  })
  assert.equal(await readFile(join(dir, 'index.html'), 'utf8'), 'edited')
  assert.equal(await readFile(join(dir, 'ko/index.html'), 'utf8'), 'KO 1')
  assert.deepEqual(await pending(dir), [])
})

test('publish keeps unstaged output that HEAD does not track, including index additions', async t => {
  const dir = await fixture(t)
  const stray = '_astro/stray [한글].txt'
  const added = '_astro/added.js'
  await writeFile(join(dir, stray), 'stray')
  await writeFile(join(dir, added), 'added')
  git(dir, ['add', '--', added])
  assert.deepEqual(await publish(dir, staged, await inventory(dir)), [added, stray])
  assert.deepEqual(await inventory(dir), new Map(staged).set(stray, Buffer.from('stray')).set(added, Buffer.from('added')))
  assert.deepEqual(await pending(dir), [])
})

test('publish refuses to install a new asset over a file that appeared after planning', async t => {
  const dir = await fixture(t)
  const take = async (path, saved) => {
    if (path === join(dir, 'fonts/a.txt')) await writeFile(join(dir, '_astro/new.js'), 'other')
    await rename(path, saved)
  }
  await assert.rejects(publish(dir, staged, await inventory(dir), { take }), {
    message: 'refusing to install _astro/new.js: a file appeared there during publish',
  })
  assert.equal(await readFile(join(dir, '_astro/new.js'), 'utf8'), 'other')
  assert.equal(await readFile(join(dir, 'index.html'), 'utf8'), 'EN 1')
  assert.deepEqual(await pending(dir), [])
})

test('publish preserves both files when a save follows a take for replacement', async t => {
  const dir = await fixture(t)
  const font = join(dir, 'fonts/a.txt')
  let retained
  const take = async (path, saved) => {
    await rename(path, saved)
    if (path === font) {
      await writeFile(path, 'newer')
    }
  }
  const before = await inventory(dir)
  await assert.rejects(publish(dir, staged, before, { take }), error => {
    const match = /^refusing to replace fonts\/a\.txt: a file appeared there during publish; the committed file is at (.+)$/.exec(error.message)
    assert.ok(match, error.message)
    retained = match[1]
    return true
  })
  assert.equal(await readFile(retained, 'utf8'), 'font 1')
  assert.deepEqual(await inventory(dir), before.set('fonts/a.txt', Buffer.from('newer')))
  assert.equal((await pending(dir)).length, 1)
})

test('publish reports link failures and keeps any taken original', async t => {
  for (const [action, path] of [['replace', 'fonts/a.txt'], ['install', '_astro/new.js']]) {
    await t.test(action, async t => {
      const dir = await fixture(t)
      let savedFont
      const take = async (target, saved) => {
        await rename(target, saved)
        savedFont = saved
        await unlink(join(dirname(dirname(saved)), 'new', path))
      }
      const current = await inventory(dir)
      await assert.rejects(publish(dir, staged, current, { take }), error => {
        assert.ok(error.message.startsWith(`refusing to ${action} ${path}: ENOENT:`), error.message)
        if (action === 'replace') assert.ok(error.message.endsWith(`; the committed file is at ${savedFont}`))
        return true
      })
      if (action === 'replace') {
        assert.equal(await readFile(savedFont, 'utf8'), 'font 1')
        current.delete(path)
      } else {
        current.set('fonts/a.txt', staged.get('fonts/a.txt'))
      }
      assert.deepEqual(await inventory(dir), current)
      assert.equal((await pending(dir)).length, action === 'replace' ? 1 : 0)
    })
  }
})

test('publish checks for a changed skipped file, a recreated stale asset and a late stray', async t => {
  for (const [path, difference] of [
    ['_astro/shared.css', 'Changed'],
    ['_astro/old.js', 'Extra'],
    ['_astro/late.js', 'Extra'],
  ]) {
    await t.test(path, async t => {
      const dir = await fixture(t)
      const trigger = join(dir, difference === 'Changed' ? 'index.html' : '_astro/old.js')
      const target = join(dir, path)
      const take = async (path, saved) => {
        await rename(path, saved)
        if (path === trigger) await writeFile(target, 'edited')
      }
      await assert.rejects(publish(dir, staged, await inventory(dir), { take }), {
        message: `the output changed during publish; rerun the build:\n${difference}: ${path}`,
      })
      assert.equal(await readFile(target, 'utf8'), 'edited')
      assert.deepEqual(await pending(dir), [])
    })
  }
})

test('publish proceeds when a replacement or removal disappears before the take', async t => {
  const dir = await fixture(t)
  const vanished = ['fonts/a.txt', '_astro/old.js'].map(path => join(dir, path))
  const take = async (path, saved) => {
    if (vanished.includes(path)) await unlink(path)
    await rename(path, saved)
  }
  assert.deepEqual(await publish(dir, staged, await inventory(dir), { take }), [])
  assert.deepEqual(await inventory(dir), staged)
  assert.deepEqual(await pending(dir), [])
})

test('publish propagates a failed take and can retry after the cause clears', async t => {
  const dir = await fixture(t)
  const current = await inventory(dir)
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  await assert.rejects(publish(dir, staged, current, { take: async () => { throw error } }), actual => actual === error)
  assert.deepEqual(await inventory(dir), current)
  assert.deepEqual(await pending(dir), [])
  assert.deepEqual(await publish(dir, staged, await inventory(dir)), [])
  assert.deepEqual(await inventory(dir), staged)
})

test('publish restores a taken file when verifying its bytes fails', async t => {
  const dir = await fixture(t)
  const font = join(dir, 'fonts/a.txt')
  const length = 2 ** 32
  const take = async (path, saved) => {
    if (path === font) await truncate(path, length)
    await rename(path, saved)
  }
  await assert.rejects(publish(dir, staged, await inventory(dir), { take }), {
    message: /^refusing to replace fonts\/a\.txt: it changed during publish \(File size .+\)$/,
  })
  assert.equal((await lstat(font)).size, length)
  assert.equal(await readFile(join(dir, 'index.html'), 'utf8'), 'EN 1')
  assert.deepEqual(await pending(dir), [])
})

test('publish refuses to write outside a Git repository', async t => {
  const dir = await temporary(t)
  setEnv(t, 'GIT_CEILING_DIRECTORIES', dirname(dir))
  await writeFile(join(dir, 'index.html'), 'EN 1')
  const current = await inventory(dir)
  await assert.rejects(publish(dir, staged, current), { message: /^refusing to publish: cannot read the last commit: .+/ })
  assert.deepEqual(await inventory(dir), current)
  assert.deepEqual(await pending(dir), [])
})

test('publish uses the real index despite an inherited GIT_INDEX_FILE', async t => {
  const dir = await fixture(t)
  await writeFile(join(dir, 'index.html'), 'edited')
  git(dir, ['add', 'index.html'])
  await writeFile(join(dir, 'index.html'), 'EN 1')
  const alternate = join(await temporary(t), 'index')
  git(dir, ['read-tree', 'HEAD'], { ...process.env, GIT_INDEX_FILE: alternate })
  setEnv(t, 'GIT_INDEX_FILE', alternate)
  await assertPlanningRefusal(dir, await inventory(dir), 'refusing to replace index.html: it has uncommitted changes')
})

test('publish never treats a lossy Git filename as its UTF-8 alias', async t => {
  const dir = await fixture(t)
  const raw = Buffer.concat([Buffer.from(join(dir, '_astro/a')), Buffer.from([0xff]), Buffer.from('.js')])
  const alias = '_astro/a�.js'
  await writeFile(raw, 'same')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'invalid UTF-8 filename'])
  await writeFile(join(dir, alias), 'same')
  assert.deepEqual(await publish(dir, staged, await inventory(dir)), [alias])
  assert.equal(await readFile(raw, 'utf8'), 'same')
  assert.deepEqual(await inventory(dir), new Map(staged).set(alias, Buffer.from('same')))
  assert.deepEqual(await pending(dir), [])
})
