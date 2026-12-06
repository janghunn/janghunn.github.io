import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkVendor, root, withSiteLock } from './vendor.mjs'

const pages = ['index.html', 'ko/index.html']
const directories = ['_astro', 'ko', 'fonts']
const marker = '.paper-kit-output'
const fontPaths = ['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
  'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
  .map(name => 'fonts/' + name)
const kitPath = 'kit/paper-kit'
const publicPath = kitPath + '/public'
const stagingPaths = ['public/fonts', '.generated']
const stagingArea = kitPath + '/.astro'
const stagingManifest = stagingArea + '/staging-manifest.json'
const publishedManifest = stagingArea + '/published-manifest.json'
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
    const leftover = (await readdir(area)).find(name => name.startsWith('clear-') || name.startsWith('replaced-'))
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
      if ((await lstat(quarantine)).isDirectory()) {
        await rename(quarantine, original)
      } else {
        await link(quarantine, original)
        await unlink(quarantine)
      }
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

export async function inventory(directory, names = ['index.html', ...directories], checkDirectory = () => {}) {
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

async function trackedAndUnmodified(root, path, bytes, gitInput) {
  const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  try {
    const entry = execFileSync('git', ['-C', root, '--literal-pathspecs', 'ls-files', '-s', '-z', '--', path], options)
    const match = /^100(?:644|755) ([0-9a-f]+) 0\t/.exec(entry)
    if (!match || entry.slice(match[0].length) !== path + '\0') return false
    // Hash the same bytes we will verify after the move. A file descriptor also works without socket-backed pipes.
    await writeFile(gitInput, bytes)
    const input = await open(gitInput, 'r')
    try {
      return execFileSync('git', ['-C', root, 'hash-object', '--stdin', '--path=' + path], {
        ...options, stdio: [input.fd, 'pipe', 'pipe'],
      }).trim() === match[1]
    } finally {
      await input.close()
    }
  } catch (error) {
    return false
  }
}

export async function publish(root, staged, current, { movePublished = rename, linkPublished = link } = {}) {
  const manifestPath = join(root, publishedManifest)
  const manifest = await readManifest(manifestPath)
  const pending = await mkdtemp(join(root, stagingArea, 'publish-'))
  const recovery = join(root, stagingArea, 'replaced-' + randomUUID())
  try {
    const installs = new Map(staged)
    const vouched = new Map()
    for (const path of current.keys()) {
      const original = join(root, path)
      const action = staged.has(path) ? 'overwrite' : 'remove'
      const refused = `refusing to ${action} unrecognized published file: ${path}`
      if (!(await statIfPresent(original))?.isFile()) throw new Error(refused)
      const bytes = await readFile(original)
      if (staged.get(path)?.equals(bytes)) {
        installs.delete(path)
        continue
      }
      const hash = digest(bytes)
      if (hash !== manifest?.[path] && !await trackedAndUnmodified(root, path, bytes, join(pending, '.git-input'))) {
        throw new Error(refused)
      }
      vouched.set(path, { original, hash, action })
    }

    for (const [path, bytes] of installs) {
      const target = join(pending, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
    }

    await mkdir(recovery, { mode: 0o700 })
    const pathsFile = join(recovery, 'paths.json')
    const paths = [...vouched.keys()]
    const moved = []
    let path
    try {
      await writeFile(pathsFile, JSON.stringify(paths, null, 2) + '\n', { flag: 'wx' })
      for (const [index, relative] of paths.entries()) {
        path = relative
        const { original, hash } = vouched.get(path)
        const quarantine = join(recovery, String(index))
        await movePublished(original, quarantine)
        moved.push({ original, quarantine })
        if (!(await lstat(quarantine)).isFile() || await hashFile(quarantine) !== hash) {
          throw new Error('published bytes changed after the ownership check')
        }
      }
    } catch (cause) {
      const retained = await restoreMoved(moved)
      if (!retained.length) {
        await rm(pathsFile, { force: true })
        await rmdir(recovery)
      }
      if (!path) throw cause
      throw new Error([
        `refusing to ${vouched.get(path).action} ${path}: it changed during the publish check`, ...retained,
      ].join('\n'), { cause })
    }

    // Install the referenced assets before replacing either HTML entry point.
    const order = [...installs.keys()].filter(path => !pages.includes(path)).concat(pages.filter(path => installs.has(path)))
    for (const path of order) {
      const target = join(root, path)
      const source = join(pending, path)
      try {
        await mkdir(dirname(target), { recursive: true })
        await linkPublished(source, target)
        await unlink(source)
      } catch (cause) {
        const reason = cause.code === 'EEXIST' ? 'target already exists' : cause.message
        throw new Error(`refusing to install ${path}: ${reason}; recover the previous files from ${recovery}`, { cause })
      }
    }

    for (const { quarantine } of moved) await unlink(quarantine)
    await unlink(pathsFile)
    await rmdir(recovery)
    await writeManifest(manifestPath, Object.fromEntries([...staged].map(([path, bytes]) => [path, digest(bytes)])))
  } finally {
    await rm(pending, { recursive: true, force: true })
  }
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
        const current = await inventory(root, undefined, path => {
          if (path === 'index.html') throw new Error('Expected regular output file: ' + path)
        })
        abort.signal.throwIfAborted()
        if (check) {
          const problems = differences(staged, current)
          if (problems.length) throw new Error(problems.join('\n'))
        } else {
          await publish(root, staged, current)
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
