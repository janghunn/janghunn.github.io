import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkVendor, root, withSiteLock } from './vendor.mjs'

const pages = ['index.html', 'ko/index.html']
const directories = ['_astro', 'ko', 'fonts']
const outputPaths = ['index.html', ...directories]
const marker = '.paper-kit-output'
const fontPaths = ['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
  'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
  .map(name => 'fonts/' + name)
const kitPath = 'kit/paper-kit'
const publicPath = kitPath + '/public'
const stagingPaths = ['public/fonts', '.generated']
const stagingArea = kitPath + '/.astro'
const stagingManifest = stagingArea + '/staging-manifest.json'
const stagedCss = '.generated/fonts.css'
const temporaryName = /^\.(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const hashFile = async path => digest(await readFile(path))

async function readManifest(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

async function writeManifest(path, hashes) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(hashes) + '\n', { flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function statIfPresent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function stagingFiles(directory, path, hash = hashFile) {
  const files = new Map()
  for (const name of (await readdir(directory)).sort()) {
    const target = join(directory, name)
    const relative = kitPath + '/' + path + '/' + name
    if (name === '.git') throw new Error('refusing to clear a nested checkout: ' + relative)
    if (!(await lstat(target)).isFile()) throw new Error('refusing to clear unstaged file: ' + relative)
    files.set(name, await hash(target, name))
  }
  return files
}

export async function inspectStaging(root) {
  const area = join(root, stagingArea)
  if (await statIfPresent(area)) {
    const leftover = (await readdir(area)).find(name => name.startsWith('clear-'))
    if (leftover) {
      throw new Error(`refusing to build: an interrupted cleanup left ${stagingArea}/${leftover}; restore or remove it by hand`)
    }
  }

  const publicDirectory = join(root, publicPath)
  const publicInfo = await statIfPresent(publicDirectory)
  let publicSnapshot = null
  if (publicInfo) {
    if (!publicInfo.isDirectory()) throw new Error('unexpected file in kit/paper-kit/public: ' + publicDirectory)
    const entries = await readdir(publicDirectory, { withFileTypes: true })
    const unexpected = entries.find(entry => entry.name !== 'fonts' || !entry.isDirectory())
    if (unexpected) throw new Error('unexpected file in kit/paper-kit/public: ' + unexpected.name)
    publicSnapshot = { dev: publicInfo.dev, ino: publicInfo.ino, entries: entries.map(entry => entry.name).sort() }
  }

  const manifest = await readManifest(join(root, stagingManifest))
  const snapshot = new Map()
  for (const path of stagingPaths) {
    const directory = join(root, kitPath, path)
    const info = await statIfPresent(directory)
    if (!info) {
      snapshot.set(path, null)
      continue
    }
    if (!info.isDirectory()) throw new Error('refusing to clear unstaged file: ' + kitPath + '/' + path)
    const files = await stagingFiles(directory, path, async (target, name) => {
      const file = path + '/' + name
      const temporary = path === '.generated' ? temporaryName.exec(name)?.[1] : undefined
      const font = 'fonts/' + (temporary ?? name)
      const css = file === stagedCss || temporary === 'fonts.css'
      const knownFont = (path === 'public/fonts' || temporary) && fontPaths.includes(font)
      const unstaged = () => new Error('refusing to clear unstaged file: ' + kitPath + '/' + file)
      if (!knownFont && !css) throw unstaged()
      const hash = await hashFile(target)
      if (!temporary && manifest?.[file] === hash) return hash
      const expected = css
        ? digest((await readFile(join(root, 'kit/dist/fonts.css'), 'utf8')).replaceAll('../assets/fonts/', '/fonts/'))
        : await hashFile(join(root, 'kit/assets', font))
      if (hash !== expected) throw unstaged()
      return hash
    })
    snapshot.set(path, { dev: info.dev, ino: info.ino, files })
  }
  return { publicSnapshot, directories: snapshot }
}

async function verifyPublic(root, before, fontsMoved = false) {
  const directory = join(root, publicPath)
  const info = await statIfPresent(directory)
  if (!info && !before) return
  if (!info?.isDirectory() || !before || info.dev !== before.dev || info.ino !== before.ino) {
    throw new Error('public directory changed')
  }
  const entries = (await readdir(directory)).sort()
  const expected = fontsMoved ? before.entries.filter(name => name !== 'fonts') : before.entries
  if (entries.length !== expected.length || entries.some((name, index) => name !== expected[index])) {
    throw new Error('public directory entries changed')
  }
}

async function restoreMoved(moved) {
  const retained = []
  for (const { original, quarantine } of moved) {
    try {
      if (await statIfPresent(original)) throw new Error('original path is occupied')
      await rename(quarantine, original)
    } catch (error) {
      retained.push(`could not restore ${quarantine} to ${original}: ${error.message}`)
    }
  }
  return retained
}

export async function clearStaging(root, { publicSnapshot, directories }) {
  const moved = []
  let path = publicPath
  try {
    await verifyPublic(root, publicSnapshot)
    for (const [relative, before] of directories) {
      path = kitPath + '/' + relative
      const original = join(root, path)
      if (!before) {
        if (await statIfPresent(original)) throw new Error('staging directory appeared')
        continue
      }
      const quarantine = join(root, stagingArea, 'clear-' + randomUUID())
      await rename(original, quarantine)
      moved.push({ original, quarantine, files: before.files })
      const info = await lstat(quarantine)
      if (!info.isDirectory() || info.dev !== before.dev || info.ino !== before.ino) {
        throw new Error('staging directory identity changed')
      }
      const files = await stagingFiles(quarantine, relative)
      if (files.size !== before.files.size || [...files].some(([name, hash]) => before.files.get(name) !== hash)) {
        throw new Error('staged files changed')
      }
    }
    path = publicPath
    await verifyPublic(root, publicSnapshot, Boolean(directories.get('public/fonts')))
  } catch (cause) {
    const retained = await restoreMoved(moved)
    throw new Error([`refusing to clear ${path}: it changed during the build check`, ...retained].join('\n'), { cause })
  }

  // Verify both directories before deleting any quarantined file.
  for (const { quarantine, files } of moved) {
    for (const name of files.keys()) await rm(join(quarantine, name))
    await rmdir(quarantine)
  }
}

async function writeStagingManifest(root) {
  const manifest = {}
  for (const path of stagingPaths) {
    const directory = join(root, kitPath, path)
    for (const [name, hash] of await stagingFiles(directory, path)) manifest[path + '/' + name] = hash
  }
  await writeManifest(join(root, stagingManifest), manifest)
}

export async function inventory(directory, names = outputPaths, checkDirectory = () => {}) {
  const files = new Map()
  async function visit(path) {
    const target = join(directory, path)
    const info = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (path.split('/').includes('.git')) throw new Error('Git metadata in output: ' + path)
    if (info.isDirectory()) {
      checkDirectory(path)
      for (const child of (await readdir(target)).sort()) await visit(path + '/' + child)
    } else if (info.isFile()) {
      files.set(path, await readFile(target))
    } else {
      throw new Error('Expected regular output file or directory: ' + path)
    }
  }
  for (const name of names) await visit(name)
  return files
}

export function differences(expected, actual) {
  const problems = []
  for (const [path, bytes] of expected) {
    if (!actual.has(path)) problems.push('Missing: ' + path)
    else if (!bytes.equals(actual.get(path))) problems.push('Changed: ' + path)
  }
  for (const path of actual.keys()) {
    if (!expected.has(path)) problems.push('Extra: ' + path)
  }
  return problems
}

export async function validateStaging(stage, assets) {
  const staged = await inventory(stage, (await readdir(stage)).sort(), path => {
    if (!directories.includes(path) && !path.startsWith('_astro/')) {
      throw new Error('Unexpected staged directory: ' + path)
    }
  })
  staged.delete(marker)
  const problems = []
  for (const path of staged.keys()) {
    if (!pages.includes(path) && !fontPaths.includes(path) && !path.startsWith('_astro/')) {
      problems.push('Unexpected staged file: ' + path)
    }
  }
  for (const page of pages) {
    if (!staged.get(page)?.length) problems.push('Missing or empty staged page: ' + page)
  }
  if (![...staged.keys()].some(path => path.startsWith('_astro/'))) problems.push('Missing staged _astro files')
  for (const path of fontPaths) {
    const expected = await readFile(join(assets, path))
    if (!staged.has(path)) problems.push('Missing staged font: ' + path)
    else if (!expected.equals(staged.get(path))) problems.push('Changed staged font: ' + path)
  }
  if (problems.length) throw new Error(problems.join('\n'))
  return staged
}

function build(stage, lock) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ['kit/paper-kit/scripts/build.mjs'], {
      cwd: root,
      env: { ...process.env, PAPER_KIT_OUT: stage },
      stdio: ['inherit', 'inherit', 'inherit', lock],
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) done()
      else reject(new Error('Paper kit build exited with ' + (signal ?? code)))
    })
  })
}

function committedOutput(root) {
  const stdio = ['ignore', 'pipe', 'pipe']
  const env = { ...process.env }
  const git = args => execFileSync('git', ['-C', root, '--literal-pathspecs', ...args, '--', ...outputPaths], {
    env, maxBuffer: 64 * 1024 * 1024, stdio,
  })

  function* records(bytes) {
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(0, start)
      const tab = bytes.indexOf(9, start)
      if (end < 0 || tab < 0 || tab >= end) throw new Error('unexpected Git output')
      const rawPath = bytes.subarray(tab + 1, end)
      const path = rawPath.toString('utf8')
      // A lossy name yields no path, so it never stands for its UTF-8 alias.
      yield [rawPath.equals(Buffer.from(path)) ? path : undefined, bytes.toString('ascii', start, tab).split(' '), rawPath]
      start = end + 1
    }
  }

  try {
    const localNames = execFileSync('git', ['rev-parse', '--local-env-vars'], { stdio })
    for (const name of localNames.toString().trim().split('\n')) delete env[name]
    for (const name of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
      delete env[name]
    }

    const index = new Map()
    for (const [path, [mode, oid, stage]] of records(git(['ls-files', '-s', '-z']))) {
      if (path === undefined) continue
      index.set(path, !index.has(path) && stage === '0' ? { mode, oid } : null)
    }
    const tracked = new Set()
    const trackedNames = []
    const committed = new Map()
    for (const [path, [mode, type, oid], rawPath] of records(git(['ls-tree', '-r', '-z', 'HEAD']))) {
      trackedNames.push(rawPath)
      if (path === undefined) continue
      tracked.add(path)
      const entry = index.get(path)
      if (type === 'blob' && (mode === '100644' || mode === '100755') &&
          entry?.mode === mode && entry.oid === oid) {
        committed.set(path, { mode, oid })
      }
    }
    return { tracked, trackedNames, indexed: new Set(index.keys()), committed }
  } catch (error) {
    const message = error.stderr?.toString().trim() || error.message
    throw new Error('refusing to publish: cannot read the last commit: ' + message.split('\n')[0], { cause: error })
  }
}

async function matchesCommit(file, entry) {
  if (!entry) return false
  const info = await statIfPresent(file)
  if (!info?.isFile() || Boolean(info.mode & 0o100) !== (entry.mode === '100755')) return false
  const bytes = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!bytes) return false
  const hash = createHash(entry.oid.length === 40 ? 'sha1' : 'sha256')
  return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === entry.oid
}

// Refuse the same entries as inventory without reading bytes, so unreadable strays pass.
// Return the folders that could not be listed; publish refuses one that holds output.
async function checkOutputTrees(root) {
  const prefix = Buffer.from(resolve(root) + '/')
  const separator = Buffer.from('/')
  const gitEntry = Buffer.from('.git')
  const unlisted = []
  const ignoreUnavailable = error => {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error
  }
  async function visit(path, name) {
    const target = Buffer.concat([prefix, path])
    let info
    try {
      info = await lstat(target)
    } catch (error) {
      ignoreUnavailable(error)
      if (error.code === 'ENOENT') return
    }
    // A listed .git name is refused even when its folder cannot be entered.
    if (name.equals(gitEntry)) throw new Error('Git metadata in output: ' + path.toString())
    if (!info) return
    if (info.isDirectory()) {
      const children = await readdir(target, { encoding: 'buffer' }).catch(error => {
        ignoreUnavailable(error)
        if (error.code !== 'ENOENT') unlisted.push({ path, code: error.code })
      })
      for (const child of (children ?? []).sort(Buffer.compare)) {
        await visit(Buffer.concat([path, separator, child]), child)
      }
    } else if (!info.isFile()) {
      throw new Error('Expected regular output file or directory: ' + path.toString())
    }
  }
  for (const name of outputPaths) {
    const path = Buffer.from(name)
    await visit(path, path)
  }
  return unlisted
}

// Callers hold the site lock. Tests replace take and beforeFinalCheck to simulate a save.
export async function publish(root, staged, { take = rename, beforeFinalCheck = async () => {} } = {}) {
  const area = resolve(root, stagingArea)
  if (await statIfPresent(area)) {
    const leftover = (await readdir(area)).find(name => name.startsWith('publish-'))
    if (leftover) {
      const kept = `${stagingArea}/replaced-${leftover.slice('publish-'.length)}`
      const location = (await statIfPresent(join(root, kept)))?.isDirectory()
        ? `; the files it moved are in ${kept}` : ''
      throw new Error(`refusing to publish: an earlier publish left ${stagingArea}/${leftover}; restore or remove it by hand${location}`)
    }
  }
  const unlisted = await checkOutputTrees(root)
  const { tracked, trackedNames, indexed, committed } = committedOutput(root)
  // A folder that cannot be listed may hide a .git entry or a link beside a published or committed file.
  const outputNames = [...staged.keys()].map(path => Buffer.from(path)).concat(trackedNames)
  for (const { path, code } of unlisted) {
    const folder = Buffer.concat([path, Buffer.from('/')])
    if (outputNames.some(name => name.subarray(0, folder.length).equals(folder))) {
      throw new Error(`refusing to publish: cannot list ${path.toString()} (${code}), which holds published or committed files`)
    }
  }
  const steps = []
  const refusals = []
  const checkedAncestors = new Map()
  const removals = [...tracked].filter(path => !staged.has(path))

  async function checkAncestors(path) {
    let ancestor = ''
    for (const part of path.split('/').slice(0, -1)) {
      ancestor = join(ancestor, part)
      if (!checkedAncestors.has(ancestor)) {
        const info = await statIfPresent(join(root, ancestor))
        checkedAncestors.set(ancestor, info)
        if (info && !info.isDirectory()) refusals.push(`refusing to publish: ${ancestor} is not a directory`)
      }
      const info = checkedAncestors.get(ancestor)
      if (!info) break
      if (!info.isDirectory()) return false
    }
    return true
  }

  // Install the referenced assets before replacing either HTML entry point.
  const order = [...staged.keys()].filter(path => !pages.includes(path)).concat(pages.filter(path => staged.has(path)))
  for (const path of order) {
    if (!await checkAncestors(path)) continue
    const target = join(root, path)
    const info = await statIfPresent(target)
    if (info && !info.isFile()) {
      refusals.push(`refusing to replace ${path}: it is not a regular file`)
      continue
    }
    const bytes = info && await readFile(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!bytes) {
      if (tracked.has(path) || indexed.has(path)) refusals.push(`refusing to replace ${path}: it has uncommitted changes`)
      else steps.push({ action: 'create', path })
    } else if (bytes.equals(staged.get(path))) continue
    else if (await matchesCommit(target, committed.get(path))) steps.push({ action: 'replace', path })
    else {
      const reason = tracked.has(path) ? 'it has uncommitted changes' : 'it is not committed'
      refusals.push(`refusing to replace ${path}: ${reason}`)
    }
  }
  for (const path of removals) {
    if (!await checkAncestors(path)) continue
    const target = join(root, path)
    const info = await statIfPresent(target)
    if (!info) continue
    if (!info.isFile()) refusals.push(`refusing to remove ${path}: it is not a regular file`)
    else if (await matchesCommit(target, committed.get(path))) steps.push({ action: 'remove', path })
    else refusals.push(`refusing to remove ${path}: it has uncommitted changes`)
  }
  if (refusals.length) throw new Error([...refusals, 'Commit or restore these files, then rebuild.'].join('\n'))

  async function check() {
    const problems = []
    for (const [path, expected] of staged) {
      const bytes = await readFile(join(root, path)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!bytes) problems.push('Missing: ' + path)
      else if (!bytes.equals(expected)) problems.push('Changed: ' + path)
    }
    for (const path of removals) {
      if (await statIfPresent(join(root, path))) problems.push('Extra: ' + path)
    }
    if (problems.length) {
      throw new Error(['the output changed during publish; rerun the build:', ...problems].join('\n'))
    }
  }

  if (!steps.length) {
    await beforeFinalCheck()
    await check()
    return null
  }

  await mkdir(area, { recursive: true })
  const pending = await mkdtemp(join(area, 'publish-'))
  const incoming = join(pending, 'new')
  const kept = `${stagingArea}/replaced-${basename(pending).slice('publish-'.length)}`
  const recovery = resolve(root, kept)
  const keptDirectories = new Set()
  let moved = 0
  try {
    for (const { action, path } of steps) {
      if (action === 'remove') continue
      const source = join(incoming, path)
      await mkdir(dirname(source), { recursive: true })
      await writeFile(source, staged.get(path))
    }
    for (const { action, path } of steps) {
      const target = join(root, path)
      if (action !== 'remove') await mkdir(dirname(target), { recursive: true })
      let taken
      if (action !== 'create') {
        if (!keptDirectories.size) {
          await mkdir(recovery, { mode: 0o700 })
          keptDirectories.add(recovery)
        }
        let parent = recovery
        for (const part of path.split('/').slice(0, -1)) {
          parent = join(parent, part)
          keptDirectories.add(parent)
        }
        await mkdir(parent, { recursive: true })
        taken = join(recovery, path)
        try {
          // Keep every original so late writes through open descriptors survive.
          await take(target, taken)
          moved++
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          if (action === 'remove') continue
          throw new Error(`refusing to replace ${path}: it changed during publish`)
        }
        let detail = ''
        const unchanged = await matchesCommit(taken, committed.get(path)).catch(error => {
          detail = ` (${error.message})`
          return false
        })
        if (!unchanged) {
          await link(taken, target).catch(() => {})
          throw new Error(`refusing to ${action} ${path}: it changed during publish${detail}; its bytes are at ${taken}`)
        }
      }
      if (action === 'remove') continue
      try {
        await link(join(incoming, path), target)
      } catch (error) {
        const reason = error.code === 'EEXIST' ? 'a file appeared there during publish' : error.message
        if (taken) throw new Error(`refusing to replace ${path}: ${reason}; the committed file is at ${taken}`)
        throw new Error(`refusing to install ${path}: ${reason}`)
      }
    }

    await beforeFinalCheck()
    await check()
  } catch (error) {
    if (moved) error.message += `\nKept the replaced and removed files in ${kept}`
    throw error
  } finally {
    await rm(incoming, { recursive: true, force: true }).catch(() => {})
    await rmdir(pending).catch(() => {})
    if (!moved) {
      for (const directory of [...keptDirectories].reverse()) await rmdir(directory).catch(() => {})
    }
  }
  return moved ? kept : null
}

async function main(args) {
  const check = args.length === 1 && args[0] === '--check'
  if (args.length && !check) throw new Error('Usage: node kit/site/build.mjs [--check]')
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    await withSiteLock(root, async lock => {
      abort.signal.throwIfAborted()
      const snapshot = await inspectStaging(root)
      await checkVendor(root)
      await clearStaging(root, snapshot)
      const stage = await mkdtemp(join(tmpdir(), 'cv-site-'))
      try {
        await build(stage, lock)
        abort.signal.throwIfAborted()
        const staged = await validateStaging(stage, join(root, 'kit/assets'))
        await writeStagingManifest(root)
        if (check) {
          const current = await inventory(root, undefined, path => {
            if (path === 'index.html') throw new Error('Expected regular output file: ' + path)
          })
          abort.signal.throwIfAborted()
          const problems = differences(staged, current)
          if (problems.length) throw new Error(problems.join('\n'))
        } else {
          abort.signal.throwIfAborted()
          const kept = await publish(root, staged)
          if (kept) console.log(`Kept the replaced and removed files in ${kept}`)
        }
        console.log(`BUILD${check ? '-CHECK' : ''}: PASS (${staged.size} files)`)
      } finally {
        await rm(stage, { recursive: true, force: true })
      }
    })
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error('BUILD: ' + error.message)
    process.exitCode = 1
  })
}
