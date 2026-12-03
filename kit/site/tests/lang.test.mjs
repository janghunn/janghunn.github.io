import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../../paper-kit/src/site/lang.js', import.meta.url), 'utf8')

function visit(url, saved = {}, { blocked = false, hreflang, missingLink = false, query = URLSearchParams } = {}) {
  const { pathname, search, hash } = new URL(url, 'https://example.test')
  const writes = { ...saved }
  const redirects = []
  const events = new Map()
  const link = {
    getAttribute: name => { assert.equal(name, 'hreflang'); return hreflang },
    addEventListener: (name, listener) => events.set(name, listener),
  }
  const deny = () => { if (blocked) throw new Error('storage denied') }
  vm.runInNewContext(source, {
    URLSearchParams: query,
    location: { pathname, search, hash, replace: to => redirects.push(to) },
    localStorage: {
      getItem(key) { deny(); return Object.hasOwn(writes, key) ? writes[key] : null },
      setItem(key, value) { deny(); writes[key] = value },
    },
    document: {
      addEventListener: (name, listener) => events.set(name, listener),
      querySelector: selector => {
        assert.equal(selector, '[data-pk="lang-link"]')
        return missingLink ? null : link
      },
    },
    window: { addEventListener: (name, listener) => events.set(name, listener) },
  })
  return { writes, redirects, fire: (name, event) => events.get(name)?.(event), events }
}

test('English aliases honor explicit Korean and then the saved choice, preserving the URL', () => {
  for (const path of ['/', '/index.html']) {
    const explicit = visit(path + '?lang=ko&theme=dark&x=%ED%95%9C#publications', { 'ws-lang': 'en' })
    assert.deepEqual(explicit.redirects, ['/ko/?lang=ko&theme=dark&x=%ED%95%9C#publications'])
    assert.equal(explicit.writes['ws-lang'], 'en')
    for (const search of ['', '?lang=', '?lang=KO', '?lang=%FF']) {
      assert.deepEqual(visit(path + search, { 'ws-lang': 'ko' }).redirects, ['/ko/' + search])
    }
    assert.deepEqual(visit(path + '?lang=en', { 'ws-lang': 'ko' }).redirects, [])
    assert.deepEqual(visit(path, { 'ws-lang': 'fr' }).redirects, [])
    assert.deepEqual(visit(path).redirects, [])
  }
  const longQuery = '?lang=ko&value=' + 'x'.repeat(16384)
  assert.deepEqual(visit('/' + longQuery + '#top').redirects, ['/ko/' + longQuery + '#top'])
  assert.deepEqual(visit('/unrelated/?lang=ko', { 'ws-lang': 'ko' }).redirects, [])
})

test('Korean aliases stay Korean except for explicit English, without redirect loops', () => {
  for (const path of ['/ko/', '/ko/index.html']) {
    for (const search of ['', '?lang=ko', '?lang=invalid']) {
      assert.deepEqual(visit(path + search, { 'ws-lang': 'en' }).redirects, [])
    }
    const [target] = visit(path + '?lang=en#education', { 'ws-lang': 'ko' }).redirects
    assert.equal(target, '/?lang=en#education')
    assert.deepEqual(visit(target, { 'ws-lang': 'ko' }).redirects, [])
  }
  const [target] = visit('/?lang=ko').redirects
  assert.deepEqual(visit(target).redirects, [])
  assert.deepEqual(visit(visit('/', { 'ws-lang': 'ko' }).redirects[0], { 'ws-lang': 'ko' }).redirects, [])
})

test('language link saves its hreflang after DOMContentLoaded', () => {
  for (const [url, hreflang] of [['/', 'ko'], ['/ko/', 'en'], ['/', 'other']]) {
    const page = visit(url, {}, { hreflang })
    assert.equal(page.events.has('click'), false)
    page.fire('DOMContentLoaded')
    page.fire('click')
    assert.equal(page.writes['ws-lang'], hreflang === 'other' ? undefined : hreflang)
    assert.deepEqual(page.redirects, [])
  }
  const missing = visit('/', {}, { missingLink: true })
  missing.fire('DOMContentLoaded')
  assert.equal(missing.events.has('click'), false)
})

test('cross-tab changes redirect only for a valid other language without an explicit choice', () => {
  for (const [url, current, other, target] of [
    ['/?lang=nonsense&theme=dark#about', 'en', 'ko', '/ko/?lang=nonsense&theme=dark#about'],
    ['/ko/?theme=dark#about', 'ko', 'en', '/?theme=dark#about'],
  ]) {
    const page = visit(url)
    for (const newValue of [null, 'xx', current]) page.fire('storage', { key: 'ws-lang', newValue })
    page.fire('storage', { key: 'ws-theme', newValue: other })
    assert.deepEqual(page.redirects, [])
    page.fire('storage', { key: 'ws-lang', newValue: other })
    assert.deepEqual(page.redirects, [target])
    assert.deepEqual(visit(target, { 'ws-lang': other }).redirects, [])
  }
  for (const [url, other] of [['/?lang=en', 'ko'], ['/ko/?lang=ko', 'en']]) {
    const page = visit(url)
    page.fire('storage', { key: 'ws-lang', newValue: other })
    assert.deepEqual(page.redirects, [])
  }
})

test('theme migration only copies a valid old theme to an unset key', () => {
  for (const old of ['light', 'dark']) {
    assert.equal(visit('/?theme=light', { 'ws-theme': old }).writes['paper-kit-theme'], old)
  }
  assert.equal(visit('/', { 'ws-theme': 'dark', 'paper-kit-theme': 'light' }).writes['paper-kit-theme'], 'light')
  assert.equal(visit('/', { 'ws-theme': 'dark', 'paper-kit-theme': '' }).writes['paper-kit-theme'], '')
  assert.equal(visit('/', { 'ws-theme': 'invalid' }).writes['paper-kit-theme'], undefined)
})

test('blocked storage and unavailable query parsing leave language navigation usable', () => {
  const preferences = { 'ws-lang': 'ko', 'ws-theme': 'dark' }
  assert.deepEqual(visit('/?lang=ko', preferences, { blocked: true }).redirects, ['/ko/?lang=ko'])
  const page = visit('/', preferences, { blocked: true, hreflang: 'ko' })
  page.fire('DOMContentLoaded')
  page.fire('click')
  assert.deepEqual(page.redirects, [])
  assert.deepEqual(page.writes, preferences)
  const fallback = visit('/?lang=invalid', preferences, { query: null })
  assert.deepEqual(fallback.redirects, ['/ko/?lang=invalid'])
})

test('both published pages run the exact entry script before the template theme script', () => {
  for (const file of ['../../../index.html', '../../../ko/index.html']) {
    const html = readFileSync(new URL(file, import.meta.url), 'utf8')
    const entry = html.indexOf(source)
    const kit = html.indexOf("saved = localStorage.getItem('paper-kit-theme')")
    assert.ok(entry !== -1 && entry < kit, file)
    assert.equal(html.indexOf(source, entry + 1), -1, file)
  }
})
