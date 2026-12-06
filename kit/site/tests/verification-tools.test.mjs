import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm, symlink, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import * as browser from '../tools/browser_check.mjs'
import { compare, readRun } from '../tools/lighthouse.mjs'
import { root } from '../vendor.mjs'

const { loopback, outputArgument, staticResponse, verifyPng } = browser
const pages = ['index.html', 'ko/index.html']

test('the static server exposes the built pages and assets, with safe request handling', async t => {
  const request = (url, method = 'GET', directory = root) => staticResponse(directory, { method, url })
  const en = await request('/?theme=dark')
  assert.equal(en.status, 200)
  assert.match(en.body.toString(), /<html lang="en"/)
  const ko = await request('/ko/index.html', 'HEAD')
  assert.equal(ko.status, 200)
  assert.ok(ko.headers['Content-Length'] > 0)
  assert.equal(ko.body, undefined)
  assert.equal((await request('/fonts/Geist-Variable.woff2')).headers['Content-Type'], 'font/woff2')
  assert.equal((await request('/favicon.ico')).status, 204)
  assert.equal((await request('/', 'POST')).status, 405)
  for (const url of ['/fonts/%FF', '/fonts/%00', '/fonts/%5c']) {
    assert.equal((await request(url)).status, 400, url)
  }
  for (const url of ['/kit/VENDOR.json', '/fonts/..%2fkit/VENDOR.json', '/fonts/no-such-file', '/fonts/' + 'x'.repeat(4096)]) {
    assert.equal((await request(url)).status, 404, url)
  }
  const fixture = await mkdtemp(join(tmpdir(), 'cv-server-test-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  await mkdir(join(fixture, 'fonts'))
  await symlink(join(root, 'kit/VENDOR.json'), join(fixture, 'fonts/escape'))
  assert.equal((await request('/fonts/escape', 'GET', fixture)).status, 404)
})

test('browser allowance accepts local requests and rejects external or malformed URLs', () => {
  for (const url of ['http://127.0.0.1:123/', 'ws://127.0.0.1:123/', 'data:,a', 'blob:http://127.0.0.1/a']) {
    assert.ok(loopback(url), url)
  }
  for (const url of ['https://127.0.0.1.example.com/', 'file://127.0.0.1/a', 'invalid']) {
    assert.equal(loopback(url), false, url)
  }
})

test('screenshot sizes and registration arguments are validated', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG3sAAAAASUVORK5CYII=', 'base64')
  verifyPng(png, 1, 1)
  assert.throws(() => verifyPng(png, 390, 1), /expected resolution/)
  assert.throws(() => verifyPng(png.subarray(0, -1), 1, 1), /expected resolution/)
  assert.throws(() => verifyPng(Buffer.alloc(50), 1, 1), /expected resolution/)
  assert.equal(await outputArgument([], '--shots', 'browser_check'), null)
  const base = await mkdtemp(join(tmpdir(), 'cv-shots-test-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const target = await mkdtemp(join(base, 'target-'))
  const alias = join(base, 'link')
  await symlink(target, alias)
  for (const [path, directory] of [[base, base], [alias, target]]) {
    assert.equal(await outputArgument(['--shots', join(path, '안')], '--shots', 'browser_check'),
      join(await realpath(directory), '안'))
  }
  await assert.rejects(async () => outputArgument(['--shots', ''], '--shots', 'browser_check'), /Usage:/)
})

test('both evidence CLI flags reject protected paths before using Chrome', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'cv-protected-evidence-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const alias = join(temp, '공개')
  await symlink(join(root, 'ko'), alias)
  for (const [tool, flag] of [['browser_check', '--shots'], ['lighthouse', '--out']]) {
    for (const blocked of ['kit/paper-kit', 'kit/site/checks', 'index.html', 'ko', '_astro', 'fonts']) {
      const protectedPath = join(root, blocked)
      for (const output of [protectedPath, join(protectedPath, 'missing', 'evidence')]) {
        await assert.rejects(async () => outputArgument([flag, output], flag, tool), /protected path/)
      }
    }
    const output = join(alias, 'missing', 'evidence')
    const logPath = join(temp, tool + '.log')
    const log = await open(logPath, 'w')
    try {
      const run = spawnSync(process.execPath, [`kit/site/tools/${tool}.mjs`, flag, output], {
        cwd: root, env: { ...process.env, CHROME: join(temp, 'no-chrome') },
        stdio: ['ignore', log.fd, log.fd],
      })
      assert.equal(run.status, 1, run.error?.message)
    } finally {
      await log.close()
    }
    assert.match(await readFile(logPath, 'utf8'), new RegExp(`Refusing ${flag} output in a protected path`))
    await assert.rejects(readFile(output), { code: 'ENOENT' })
    assert.equal(await outputArgument([flag, join(root, 'ko-evidence')], flag, tool), join(root, 'ko-evidence'))
  }
})

test('evidence reservation creates absent parents and preserves an existing final directory', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'cv-shots-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const folder = join(temp, '한글', 'screenshots', 'revision-2')
  const attempts = await Promise.allSettled([browser.reserveOutputDirectory(folder), browser.reserveOutputDirectory(folder)])
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'EEXIST')
  const marker = join(folder, 'existing.png')
  await writeFile(marker, 'existing')
  await assert.rejects(browser.reserveOutputDirectory(folder), { code: 'EEXIST' })
  assert.equal(await readFile(marker, 'utf8'), 'existing')
  await assert.rejects(browser.reserveOutputDirectory(join(marker, 'nested', 'next')), { code: 'ENOTDIR' })
  assert.equal(await readFile(marker, 'utf8'), 'existing')
})

const Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 }
const box = { left: 16, top: 12, right: 76, bottom: 56, width: 60, height: 44 }
const textNode = textContent => ({ nodeType: Node.TEXT_NODE, textContent, rects: [box] })

function element(tagName, childNodes, href) {
  const anchor = tagName === 'A'
  const node = {
    nodeType: Node.ELEMENT_NODE, tagName, childNodes,
    children: childNodes.filter(child => child.nodeType === Node.ELEMENT_NODE),
    style: { display: anchor || tagName === 'SPAN' ? 'inline' : 'block', visibility: 'visible', opacity: '1' },
    matches: selector => anchor && (selector === 'a[href]' || (selector === '[data-pk="lang-link"]' && href.startsWith('/?lang=en'))),
    getAttribute: () => href, getClientRects: () => [box], getBoundingClientRect: () => box,
    querySelectorAll: selector => node.children.flatMap(child =>
      [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]),
  }
  for (const child of childNodes) child.parentElement = node
  return node
}

function renderedDocument(records) {
  return {
    baseURI: 'https://example.test/ko/',
    defaultView: { Node, innerWidth: 390, innerHeight: 900 },
    querySelectorAll: selector => records[selector] ? [records[selector]] : [],
    createRange() {
      let text
      return { selectNodeContents: node => { text = node }, getClientRects: () => text.rects }
    },
  }
}

function renderedProblems(expected, doc) {
  return browser.renderedRecordProblems(expected, browser.readRenderedRecords(expected, doc, node => node.style))
}

test('rendered record comparison rejects a hidden link and text repeated in another publication', () => {
  const expected = [
    { selector: '#paper-one', segments: { Paper: 1, 'Shared detail': 1 }, links: [['/one', 'Paper']] },
    { selector: '#paper-two', segments: { Paper: 1, 'Shared detail': 1 }, links: [['/two', 'Paper']] },
  ]
  function pageRecord(href) {
    const link = element('A', [textNode('Paper')], href)
    const detail = textNode('Shared   detail')
    const record = element('LI', [element('P', [detail]), element('DIV', [link])])
    return { link, detail, record }
  }
  const first = pageRecord('/one')
  const second = pageRecord('/two')
  const doc = renderedDocument({ '#paper-one': first.record, '#paper-two': second.record })
  const audit = () => renderedProblems(expected, doc)
  assert.deepEqual(audit(), [])
  // A duplicate title keeps the text count correct while the link itself is hidden.
  const duplicateTitle = textNode('Paper')
  duplicateTitle.parentElement = first.record
  first.record.childNodes.unshift(duplicateTitle)
  first.link.parentElement.style.display = 'none'
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.parentElement.style.display = 'block'
  first.link.style.visibility = 'hidden'
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.style.visibility = 'visible'
  first.record.childNodes.shift()
  first.link.getClientRects = () => [{ width: 0, height: 44 }]
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.getClientRects = () => [box]
  first.detail.rects = []
  assert.deepEqual(audit(), ['#paper-one: text "Shared detail" expected 1, rendered 0'])
  first.detail.rects = [box]
  first.detail.textContent = 'Shared detail\nShared detail'
  assert.deepEqual(audit(), ['#paper-one: text "Shared detail" expected 1, rendered 2'])
})

test('rendered section records exclude entry text and the twin keeps its language flag', () => {
  const heading = element('H2', [textNode('Software')])
  const section = element('SECTION', [heading, element('UL', [textNode('Software')])])
  const twin = element('A', [textNode('English')], '/?lang=en&theme=dark')
  const header = element('HEADER', [twin])
  const expected = [
    { selector: '#software', excludeEntries: true, segments: { Software: 1 }, links: [] },
    { selector: 'header', segments: { English: 1 }, links: [['/?lang=en', 'English']] },
  ]
  assert.deepEqual(renderedProblems(expected, renderedDocument({ header, '#software': section })), [])
})

test('the skip link must receive focus, reveal a visible box in the viewport, and render its own label', () => {
  const selector = 'a[href="#main"]'
  const expected = [{ selector, segments: { 'Skip to content': 1 }, links: [['#main', 'Skip to content']] }]
  const link = element('A', [textNode('Skip to content')], '#main')
  const doc = renderedDocument({ [selector]: link })
  const failure = [selector + ': missing or hidden record']
  const audit = () => renderedProblems(expected, doc)
  assert.deepEqual(audit(), failure)
  doc.activeElement = link
  assert.deepEqual(audit(), [])
  link.style.display = 'none'
  assert.deepEqual(audit(), failure)
  link.style.display = 'inline'
  link.getBoundingClientRect = () => ({ ...box, width: 1, height: 1 })
  assert.deepEqual(audit(), failure)
  link.getBoundingClientRect = () => ({ ...box, left: -1 })
  assert.deepEqual(audit(), failure)
  link.getBoundingClientRect = () => ({ ...box, width: 20, height: 20 })
  link.style.opacity = '0.49'
  assert.deepEqual(audit(), failure)
  link.style.opacity = '0.5'
  assert.deepEqual(audit(), [])
})

function contrastPage(paragraphFailsAtRest = false) {
  const selector = 'a[href="#main"]'
  const skip = element('A', [textNode('Skip to content')], '#main')
  const paragraph = element('P', [textNode('Visible paragraph')])
  const doc = renderedDocument({ [selector]: skip, 'body, body *': paragraph })
  const queryAll = doc.querySelectorAll
  doc.querySelectorAll = selector => selector === 'body, body *' ? [skip, paragraph] : queryAll(selector)
  doc.documentElement = { lang: 'en', dataset: { theme: 'light' }, scrollWidth: 1440 }
  doc.fonts = []
  doc.querySelector = selector => {
    if (selector === 'link[rel="icon"]') return { getAttribute: () => '/favicon.svg' }
    if (selector === '#section-nav') return { querySelector: () => paragraph, querySelectorAll: () => [] }
    return { ...paragraph, getAttribute: () => 'false' }
  }
  skip.closest = selector => selector.includes('.sr-only:not(:focus)') && doc.activeElement !== skip ? skip : null
  skip.blur = () => { doc.activeElement = null }
  paragraph.closest = () => null
  for (const node of [skip, paragraph]) Object.assign(node.style, {
    backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', fontSize: '16px', fontWeight: '600',
    color: node === skip && !paragraphFailsAtRest ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)', paddingBottom: '0px',
  })
  if (paragraphFailsAtRest) {
    Object.defineProperty(paragraph.style, 'color', {
      get: () => doc.activeElement === skip ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)',
    })
  }
  const page = {
    async navigate() {},
    async send(method, { key }) {
      assert.equal(method, 'Input.dispatchKeyEvent')
      assert.equal(key, 'Tab')
      doc.activeElement = skip
    },
    async evaluate(fn, ...args) {
      if (fn === browser.readRenderedRecords) return fn(...args, doc, node => node.style)
      return vm.runInNewContext(`(${fn})()`, {
        document: doc, Node, getComputedStyle: node => node.style, innerWidth: 1440, innerHeight: 900,
        fetch: () => ({ status: 200 }), window: { scrollTo() {} },
      })
    },
  }
  const records = [{ selector, segments: { 'Skip to content': 1 }, links: [['#main', 'Skip to content']] }]
  return { doc, page, records }
}

test('the page audit rejects a focused skip link with the same text and background colors', async () => {
  const { doc, page, records } = contrastPage()
  await assert.rejects(browser.matrixPage(page, 'https://example.test/', 'en', 'light', 1440, null, records),
    /Text contrast: .*"text":"Skip to content","ratio":1/)
  assert.equal(doc.activeElement, null)
})

test('the page audit rejects a paragraph whose contrast only passes with the skip link focused', async () => {
  const { page, records } = contrastPage(true)
  page.send = () => assert.fail('the resting sample must run before Tab')
  await assert.rejects(browser.matrixPage(page, 'https://example.test/', 'en', 'light', 1440, null, records),
    /Resting text contrast: .*"text":"Visible paragraph","ratio":1/)
})

test('rendered text and link labels require text rects and at least half effective opacity', () => {
  const words = textNode('detail')
  const paragraph = element('P', [words])
  const inner = element('DIV', [paragraph])
  const outer = element('DIV', [inner])
  const label = element('SPAN', [textNode('Paper')])
  const link = element('A', [label], '/paper')
  const record = element('SECTION', [outer, link])
  const expected = [{ selector: '#record', segments: { detail: 1, Paper: 1 }, links: [['/paper', 'Paper']] }]
  const doc = renderedDocument({ '#record': record })
  const audit = () => renderedProblems(expected, doc)
  const missingDetail = ['#record: text "detail" expected 1, rendered 0']
  assert.deepEqual(audit(), [])
  paragraph.style.opacity = '0'
  assert.deepEqual(audit(), missingDetail)
  paragraph.style.opacity = '1'
  label.style.opacity = '0'
  assert.deepEqual(audit(), [
    '#record: text "Paper" expected 1, rendered 0',
    '#record: link /paper [Paper] expected 1, rendered 0',
  ])
  label.style.opacity = '1'
  inner.style.opacity = '0.6'
  outer.style.opacity = '0.6'
  assert.deepEqual(audit(), missingDetail)
  outer.style.opacity = '1'
  assert.deepEqual(audit(), [])
  words.rects = [{ ...box, width: 0 }]
  assert.deepEqual(audit(), missingDetail)
})

test('the content diff permits the role line in the masthead only', () => {
  const [baseline, moved] = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json
import re
import sys
sys.path.insert(0, 'kit/site/checks')
from content_diff import CHECKS, ROOT, compare, reconcile
published = (CHECKS / 'published-9b8d1a8.html.fixture').read_text(encoding='utf-8')
expected = json.loads((CHECKS / 'content-diff-expected.json').read_text(encoding='utf-8'))
expected = [entry for entry in expected if entry['lang'] == 'en']
html = (ROOT / 'index.html').read_text(encoding='utf-8')
headline = re.search(r'<p class="text-lg"[^>]*>Researcher[^<]+</p>', html).group()
moved = re.sub(r'(<section id="about"[^>]*>)', lambda match: match[0] + headline, html.replace(headline, ''), count=1)

def validate(generated):
    differences, problems = compare(published, generated, 'en')
    _, unexpected = reconcile(differences, expected)
    return problems + unexpected

print(json.dumps([validate(html), validate(moved)]))
`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.deepEqual(baseline, [])
  assert.equal(moved.length, 2)
  assert.match(moved[0], /^en about\[0\] added: Researcher/)
  assert.match(moved[1], /^en stale expected added at top\[0\]: Researcher/)
})

test('the segment export counts the skip link as a record with a link of its own', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'cv-segments-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const file = join(temp, 'segments.json')
  execFileSync('python3', ['-B', 'kit/site/checks/content_diff.py', '--segments', file], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exported = JSON.parse(await readFile(file, 'utf8'))
  for (const lang of ['en', 'ko']) {
    const skip = exported[lang].find(record => record.selector === 'a[href="#main"]')
    assert.equal(skip.links.length, 1)
    const [href, label] = skip.links[0]
    assert.equal(href, '#main')
    assert.ok(label)
    assert.deepEqual(skip.segments, { [label]: 1 })
  }
})

test('both built pages link to the restored SVG and the server returns it', async () => {
  const icon = await staticResponse(root, { method: 'GET', url: '/favicon.svg' })
  assert.equal(icon.status, 200)
  assert.equal(icon.headers['Content-Type'], 'image/svg+xml')
  assert.deepEqual(icon.body, await readFile(join(root, 'favicon.svg')))
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /<link rel="icon" href="\/favicon.svg" type="image\/svg\+xml">/, page)
  }
})

test('the built header follows an OS theme change unless pinned by the URL or a toggle click', async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8')
  const script = html.match(/<script[^>]+src="\/(_astro\/SiteHeader[^\"]+)"/)?.[1]
  assert.ok(script)
  const source = await readFile(join(root, script), 'utf8')
  for (const search of ['', '?theme=light']) {
    const html = { dataset: { theme: 'light' } }
    const system = new EventTarget()
    const theme = new EventTarget()
    const attributes = new Map()
    theme.setAttribute = (name, value) => attributes.set(name, value)
    const language = Object.assign(new EventTarget(), { dataset: { twin: '/ko/' } })
    const storage = new Map()
    const location = new URL('https://example.test/' + search)
    vm.runInNewContext(source, {
      URL, URLSearchParams, matchMedia: () => system, window: new EventTarget(), location,
      document: { documentElement: html, querySelector: selector => selector.includes('theme-toggle') ? theme : language },
      localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    })
    const change = matches => system.dispatchEvent(Object.assign(new Event('change'), { matches }))
    change(true)
    assert.equal(html.dataset.theme, search ? 'light' : 'dark')
    assert.equal(attributes.get('aria-pressed'), search ? 'false' : 'true')
    if (!search) {
      change(false)
      assert.equal(html.dataset.theme, 'light')
      theme.dispatchEvent(new Event('click'))
      change(false)
      assert.equal(html.dataset.theme, 'dark')
      assert.equal(attributes.get('aria-pressed'), 'true')
    }
  }
})

test('both built pages print the contact, publication and software URLs with wrapping', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /@media print\s*\{\s*#top a\[href\^="http"\],\s*#publications a\[href\^="http"\],\s*#software a\[href\^="http"\]\s*\{\s*overflow-wrap: anywhere;/, page)
    assert.match(html, /#top a\[href\^="http"\]::after,\s*#publications a\[href\^="http"\]::after,\s*#software a\[href\^="http"\]::after\s*\{\s*content: " \(" attr\(href\) "\)";/, page)
  }
})

test('both built pages remove trailing publication padding on screen', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /@media screen\s*\{\s*#publications li:last-child\s*\{\s*padding-bottom: 0;/, page)
  }
})

test('both built pages wrap the mobile navigation with compact spacing and 44 px targets', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /<ul class="flex flex-wrap gap-x-4">/, page)
    assert.match(html, /#section-nav > ul\s*\{\s*gap: var\(--spacing-1\) var\(--spacing-2\);/, page)
    assert.doesNotMatch(html, /#section-nav > ul\s*\{[^}]*overflow/, page)
    assert.match(html, /#section-nav a\s*\{\s*min-width: var\(--size-target-web\);/, page)
  }
})

test('both built pages set a shared semibold pill weight', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /\.pk-pill\s*\{\s*font-weight: var\(--font-weight-semibold\);/, page)
  }
})

test('both built pages keep the kit’s pressed style with no dot marker', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /\.pk-pill\[aria-pressed=true\]\{[^}]*border-width:var\(--border-selected\)/, page)
    assert.doesNotMatch(html, /\[data-pk="theme-toggle"\](?:\[aria-pressed="true"\])?::before/, page)
  }
})

test('both built pages give software descriptions the timeline text size and color on screen', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /@media screen\s*\{\s*#publications li:last-child\s*\{[^}]*\}\s*#software \.pk-prose\s*\{\s*font-size: var\(--text-sm\);\s*color: var\(--color-text-muted\);/, page)
  }
})

test('the README includes dev dependencies for building and re-vendoring in production CI', async () => {
  const readme = await readFile(join(root, 'README.md'), 'utf8')
  const commands = readme.match(/^npm ci .+$/gm)
  assert.deepEqual(commands, Array(2).fill('npm ci --prefix kit --include=dev'))
})

test('Lighthouse compares three actual route scores per preset with the baseline', () => {
  const url = 'http://127.0.0.1:123/ko/?theme=light'
  const reading = performance => readRun({
    finalDisplayedUrl: url, categories: { performance: { score: performance }, accessibility: { score: 1 } },
  }, url)
  const baseline = {
    mobile: { performance: 100, accessibility: 100 },
    desktop: { performance: 100, accessibility: 100 },
  }
  const mobile = [reading(1), reading(0.98), reading(0.99)]
  const desktop = [reading(1), reading(0.99), reading(1)]
  const rows = compare({ ko: { mobile, desktop } }, baseline)
  assert.deepEqual(rows.map(row => [row.median, row.pass]), [[99, false], [100, true], [100, true], [100, true]])
  assert.equal(mobile[0].finalUrl, url)
  assert.throws(() => reading(2), /Invalid Lighthouse performance score/)
  assert.throws(() => readRun({ finalDisplayedUrl: url }, url.replace('/ko/', '/')), /Expected Lighthouse to reach/)
  assert.throws(() => compare({ ko: { mobile: mobile.slice(1), desktop } }, baseline), /three Lighthouse runs/)
  assert.throws(() => compare({ ko: { mobile, desktop } }, {}), /Invalid Lighthouse baseline/)
})
