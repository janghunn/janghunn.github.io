import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, mkdir, readFile, writeFile } from 'node:fs/promises'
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

test('screenshot sizes and registration arguments are validated', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG3sAAAAASUVORK5CYII=', 'base64')
  verifyPng(png, 1, 1)
  assert.throws(() => verifyPng(png, 390, 1), /expected resolution/)
  assert.throws(() => verifyPng(png.subarray(0, -1), 1, 1), /expected resolution/)
  assert.throws(() => verifyPng(Buffer.alloc(50), 1, 1), /expected resolution/)
  assert.equal(outputArgument([], '--shots', 'browser_check'), null)
  assert.equal(outputArgument(['--shots', '/tmp/안'], '--shots', 'browser_check'), '/tmp/안')
  assert.throws(() => outputArgument(['--shots', ''], '--shots', 'browser_check'), /Usage:/)
})

test('screenshot reservation creates absent parents and preserves an existing final directory', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'cv-shots-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const folder = join(temp, '한글', 'screenshots', 'revision-2')
  const attempts = await Promise.allSettled([browser.reserveShots(folder), browser.reserveShots(folder)])
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'EEXIST')
  const marker = join(folder, 'existing.png')
  await writeFile(marker, 'existing')
  await assert.rejects(browser.reserveShots(folder), { code: 'EEXIST' })
  assert.equal(await readFile(marker, 'utf8'), 'existing')
})

test('rendered record comparison rejects a hidden link and text repeated in another publication', () => {
  const expected = [
    { selector: '#paper-one', segments: { Paper: 1, 'Shared detail': 1 }, links: [['/one', 'Paper']] },
    { selector: '#paper-two', segments: { Paper: 1, 'Shared detail': 1 }, links: [['/two', 'Paper']] },
  ]
  function pageRecord(href) {
    const parent = { style: { display: 'block', visibility: 'visible', opacity: '1' } }
    const link = { style: { ...parent.style }, parentElement: parent, innerText: 'Paper',
      getAttribute: () => href, matches: () => false, getClientRects: () => [{ width: 60, height: 44 }] }
    return { style: { ...parent.style }, innerText: 'Paper\nShared   detail', querySelectorAll: () => [link], link }
  }
  const first = pageRecord('/one')
  const second = pageRecord('/two')
  const doc = { querySelectorAll: selector => selector === '#paper-one' ? [first] : [second] }
  const audit = () => browser.renderedRecordProblems(expected,
    browser.readRenderedRecords(expected, doc, element => element.style))
  assert.deepEqual(audit(), [])
  first.link.parentElement.style.display = 'none'
  first.innerText = 'Paper\nShared detail' // The title still uses the link label.
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.parentElement.style.display = 'block'
  first.link.style.visibility = 'hidden'
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.style.visibility = 'visible'
  first.link.getClientRects = () => [{ width: 0, height: 44 }]
  assert.deepEqual(audit(), ['#paper-one: link /one [Paper] expected 1, rendered 0'])
  first.link.getClientRects = () => [{ width: 60, height: 44 }]
  first.innerText = 'Paper'
  assert.deepEqual(audit(), ['#paper-one: text "Shared detail" expected 1, rendered 0'])
  first.innerText = 'Paper\nShared detail\nShared detail'
  assert.deepEqual(audit(), ['#paper-one: text "Shared detail" expected 1, rendered 2'])
})

test('rendered section records exclude entry text and the twin keeps its language flag', () => {
  const style = { display: 'block', visibility: 'visible', opacity: '1' }
  const heading = { style, tagName: 'H2', innerText: 'Software', querySelectorAll: () => [] }
  const section = { style, children: [heading, { tagName: 'UL', innerText: 'Software' }] }
  const twin = { style, getClientRects: () => [{ width: 60, height: 44 }], innerText: 'English',
    matches: () => true, getAttribute: () => '/?lang=en&theme=dark' }
  const header = { style, innerText: 'English', querySelectorAll: () => [twin] }
  const expected = [
    { selector: '#software', excludeEntries: true, segments: { Software: 1 }, links: [] },
    { selector: 'header', segments: { English: 1 }, links: [['/?lang=en', 'English']] },
  ]
  const doc = { baseURI: 'https://example.test/ko/', querySelectorAll: selector => [selector === 'header' ? header : section] }
  const observed = browser.readRenderedRecords(expected, doc, element => element.style)
  assert.deepEqual(browser.renderedRecordProblems(expected, observed), [])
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

test('both built pages cap mobile navigation to a scrollable row with 44 px targets', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /@media screen and \(width < 64rem\)\s*\{\s*#section-nav > ul\s*\{\s*flex-wrap: nowrap;\s*overflow-x: auto;/, page)
    assert.match(html, /#section-nav > ul\s*\{[^}]*column-gap: 0;/, page)
    assert.match(html, /#section-nav a\s*\{\s*padding-inline: var\(--spacing-3\);/, page)
    assert.doesNotMatch(html, /#section-nav a\s*\{[^}]*min-width:/, page)
  }
})

test('both built pages set a shared semibold pill weight', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /\.pk-pill\s*\{\s*font-weight: var\(--font-weight-semibold\);/, page)
  }
})

test('both built pages give the toggle a color-independent state mark and a shared border', async () => {
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8')
    assert.match(html, /\[data-pk="theme-toggle"\]\s*\{[^}]*border: var\(--border-hairline\) solid var\(--color-border-strong\);/, page)
    assert.match(html, /\[data-pk="theme-toggle"\]::before\s*\{[^}]*content: "";[^}]*solid currentColor;/, page)
    assert.match(html, /\[data-pk="theme-toggle"\]\[aria-pressed="true"\]::before\s*\{\s*background: currentColor;/, page)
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
