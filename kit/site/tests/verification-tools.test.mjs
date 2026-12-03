import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loopback, outputArgument, staticResponse, verifyPng } from '../tools/browser_check.mjs'
import { compare, readRun } from '../tools/lighthouse.mjs'
import { root } from '../vendor.mjs'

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
