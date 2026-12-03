import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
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

async function publish(staged, current) {
  const pending = await mkdtemp(join(root, 'kit/paper-kit/.astro/publish-'))
  try {
    for (const [path, bytes] of staged) {
      const target = join(pending, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
    }
    for (const path of staged.keys()) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      const target = join(root, path)
      const info = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info && !info.isFile()) throw new Error('Expected regular output file: ' + path)
    }
    // Install the referenced assets before replacing either HTML entry point.
    const order = [...staged.keys()].filter(path => !pages.includes(path)).concat(pages)
    for (const path of order) await rename(join(pending, path), join(root, path))
    for (const path of current.keys()) {
      if (!staged.has(path)) await rm(join(root, path))
    }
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
      const publicPath = join(root, 'kit/paper-kit/public')
      const publicInfo = await lstat(publicPath).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (publicInfo) {
        if (!publicInfo.isDirectory()) {
          throw new Error('unexpected file in kit/paper-kit/public: ' + publicPath)
        }
        const entries = await readdir(publicPath, { withFileTypes: true })
        const unexpected = entries.find(entry => entry.name !== 'fonts' || !entry.isDirectory())
        if (unexpected) throw new Error('unexpected file in kit/paper-kit/public: ' + unexpected.name)
      }
      await checkVendor(root)
      if (publicInfo) await rm(join(publicPath, 'fonts'), { recursive: true, force: true })
      await rm(join(root, 'kit/paper-kit/.generated'), { recursive: true, force: true })
      const stage = await mkdtemp(join(tmpdir(), 'cv-site-'))
      try {
        await build(stage, lock)
        abort.signal.throwIfAborted()
        const staged = await validateStaging(stage, join(root, 'kit/assets'))
        const current = await inventory(root, undefined, path => {
          if (path === 'index.html') throw new Error('Expected regular output file: ' + path)
        })
        abort.signal.throwIfAborted()
        if (check) {
          const problems = differences(staged, current)
          if (problems.length) throw new Error(problems.join('\n'))
        } else {
          await publish(staged, current)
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
