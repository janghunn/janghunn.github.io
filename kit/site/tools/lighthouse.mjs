import { execFile } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromePath, outputArgument, reserveOutputDirectory, siteCommit, startStaticServer, stopServer } from './browser_check.mjs'
import { root } from '../vendor.mjs'

const exec = promisify(execFile)
const lighthouse = path.join(root, 'kit/node_modules/.bin/lighthouse')
const presets = ['mobile', 'desktop']
const categories = ['performance', 'accessibility']
const chromeFlags = '--headless=new --lang=en-US'
const repeats = 3

export function readRun(report, expectedUrl) {
  if (report.finalDisplayedUrl !== expectedUrl) {
    throw new Error(`Expected Lighthouse to reach ${expectedUrl}, got ${report.finalDisplayedUrl}`)
  }
  const scores = Object.fromEntries(categories.map(category => {
    const score = report.categories?.[category]?.score
    if (!Number.isFinite(score) || score < 0 || score > 1) {
      throw new Error('Invalid Lighthouse ' + category + ' score: ' + score)
    }
    return [category, score * 100]
  }))
  return { finalUrl: report.finalDisplayedUrl, scores }
}

export function compare(runs, baseline) {
  const rows = []
  for (const [lang, batches] of Object.entries(runs)) {
    for (const preset of presets) {
      if (batches[preset]?.length !== repeats) throw new Error('Expected three Lighthouse runs per preset')
      for (const category of categories) {
        const scores = batches[preset].map(run => run.scores[category]).sort((a, b) => a - b)
        const minimum = baseline[preset]?.[category]
        if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) {
          throw new Error('Invalid Lighthouse baseline for ' + preset + ' ' + category)
        }
        const median = scores[1]
        rows.push({ lang, preset, category, median, minimum, pass: median >= minimum })
      }
    }
  }
  return rows
}

async function main() {
  const out = await outputArgument(process.argv.slice(2), '--out', 'lighthouse')
  const chrome = await chromePath()
  const baseline = JSON.parse(await readFile(new URL('../checks/lighthouse-baseline.json', import.meta.url), 'utf8'))
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  let server
  const run = async (command, args) => {
    try {
      const { stdout } = await exec(command, args, {
        signal: abort.signal, timeout: 120000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, CHROME_PATH: chrome },
      })
      return stdout.trim()
    } catch (error) {
      abort.signal.throwIfAborted()
      throw new Error(error.stderr?.trim() || error.message)
    }
  }
  try {
    const version = await run(lighthouse, ['--version'])
    if (version !== '13.7.0') throw new Error('Expected Lighthouse 13.7.0, got ' + version)
    const chromeVersion = await run(chrome, ['--version'])
    if (out) await reserveOutputDirectory(out)
    server = await startStaticServer(root)
    const origin = 'http://127.0.0.1:' + server.address().port
    const runs = {}
    for (const [lang, route] of [['en', '/'], ['ko', '/ko/']]) {
      const url = origin + route + '?theme=light'
      runs[lang] = {}
      for (const preset of presets) {
        const batch = runs[lang][preset] = []
        for (let runNumber = 1; runNumber <= repeats; runNumber++) {
          const raw = await run(lighthouse, [
            url, '--chrome-flags=' + chromeFlags, '--only-categories=' + categories.join(','),
            '--output=json', '--output-path=stdout', ...(preset === 'desktop' ? ['--preset=desktop'] : []),
          ])
          const reading = readRun(JSON.parse(raw), url)
          batch.push(reading)
          console.log(`${lang} ${preset} ${runNumber}: performance=${reading.scores.performance} accessibility=${reading.scores.accessibility}`)
        }
      }
    }
    const medians = compare(runs, baseline)
    const pass = medians.every(row => row.pass)
    console.log('| Language | Preset | Category | Median | Baseline |')
    console.log('| --- | --- | --- | ---: | ---: |')
    for (const { lang, preset, category, median, minimum } of medians) {
      console.log(`| ${lang} | ${preset} | ${category} | ${median} | ${minimum} |`)
    }
    if (out) {
      const report = { commit: await siteCommit(), chrome: chromeVersion, lighthouse: version, baseline, runs, medians, pass }
      const pending = path.join(out, '.lighthouse.json')
      await writeFile(pending, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
      await rename(pending, path.join(out, 'lighthouse.json'))
    }
    console.log('LIGHTHOUSE: ' + (pass ? 'PASS' : 'FAIL'))
    process.exitCode = pass ? 0 : 1
  } finally {
    if (server) await stopServer(server)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    console.error('LIGHTHOUSE: FAIL')
    process.exitCode = 1
  })
}
