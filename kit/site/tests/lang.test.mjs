import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../../paper-kit/src/site/lang.js', import.meta.url), 'utf8')

function visit(url, saved = {}, { blocked = false, hreflang, missingLink = false, missingBrand = false, blockedHistory = false, query = URLSearchParams } = {}) {
  const redirects = []
  const location = { replace: to => redirects.push(to) }
  function setLocation(to) {
    const { pathname, search, hash, href } = new URL(to, 'https://example.test')
    Object.assign(location, { pathname, search, hash, href })
  }
  setLocation(url)
  const writes = { ...saved }
  const events = new Map()
  const captured = new Map()
  const historyWrites = []
  const attrs = new Map(Object.entries({ hreflang, 'data-twin': location.pathname.startsWith('/ko/') ? '/?lang=en' : '/ko/' }))
  const link = {
    getAttribute: name => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, value),
    addEventListener: (name, listener) => events.set(name, listener),
  }
  const brand = { href: '/', closest: () => brand }
  // SiteHeader always derives its href from data-twin and the current theme and hash.
  function rewriteLink(current) {
    const at = new URL(current, 'https://example.test')
    const to = new URL(attrs.get('data-twin'), at)
    const theme = at.searchParams.get('theme')
    if (theme === 'light' || theme === 'dark') to.searchParams.set('theme', theme)
    to.hash = at.hash
    link.href = to.pathname + to.search + to.hash
  }
  rewriteLink(url)
  const deny = () => { if (blocked) throw new Error('storage denied') }
  vm.runInNewContext(source, {
    URL, URLSearchParams: query,
    location,
    history: {
      state: { sample: 1 },
      replaceState(state, title, to) {
        if (blockedHistory) throw new Error('history denied')
        assert.deepEqual(state, { sample: 1 })
        setLocation(to)
        historyWrites.push(location.pathname + location.search + location.hash)
      },
    },
    localStorage: {
      getItem(key) { deny(); return Object.hasOwn(writes, key) ? writes[key] : null },
      setItem(key, value) { deny(); writes[key] = value },
    },
    document: {
      addEventListener: (name, listener, capture) => (capture ? captured : events).set(name, listener),
      querySelector: selector => {
        if (selector === 'header a' || selector === 'header a[href="/"]') return missingBrand ? null : brand
        assert.equal(selector, '[data-pk="lang-link"]')
        return missingLink ? null : link
      },
    },
    window: { addEventListener: (name, listener) => events.set(name, listener) },
  })
  return { writes, redirects, historyWrites, location, setLocation, events, brand, link, rewriteLink,
    fire(name, event = { target: link }) { captured.get(name)?.(event); events.get(name)?.(event) },
    capture: (name, target = brand) => captured.get(name)?.({ target }),
  }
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

test('brand activation uses live pins in capture before DOMContentLoaded', () => {
  const saved = { 'ws-lang': 'ko' }
  const page = visit('/?lang=en&theme=dark&x=%ED%95%9C#about', saved)
  page.capture('click', { closest: () => page.brand })
  assert.equal(page.brand.href, '/?lang=en&theme=dark')
  page.setLocation('/?lang=en&x=%ED%95%9C#about')
  page.capture('auxclick')
  assert.equal(page.brand.href, '/?lang=en')
  assert.deepEqual(visit(page.brand.href, saved).redirects, [])
  page.setLocation('/?lang=en&theme=light#publications')
  page.capture('contextmenu')
  assert.equal(page.brand.href, '/?lang=en&theme=light')
  page.setLocation('/?lang=en&theme=sepia')
  page.capture('click', { closest: () => page.link })
  assert.equal(page.brand.href, '/?lang=en&theme=light')
  page.capture('contextmenu')
  assert.equal(page.brand.href, '/?lang=en')
  page.capture('click', null)

  const plain = visit('/index.html?theme=light#about')
  plain.capture('click')
  assert.equal(plain.brand.href, '/?theme=light')
  visit('/?lang=en', {}, { missingBrand: true }).capture('click')
})

test('saved English clears a redundant query pin and allows later Korean storage updates', () => {
  const pinned = '/?lang=en&theme=dark&x=%ED%95%9C#about'
  const page = visit(pinned, { 'ws-lang': 'en' })
  assert.deepEqual(page.historyWrites, ['/?theme=dark&x=%ED%95%9C#about'])
  page.fire('storage', { key: 'ws-lang', newValue: 'ko' })
  assert.deepEqual(page.redirects, ['/ko/?theme=dark&x=%ED%95%9C#about'])

  for (const saved of [{}, { 'ws-lang': 'ko' }]) {
    const newTab = visit(pinned, saved)
    assert.deepEqual(newTab.historyWrites, [])
    newTab.fire('storage', { key: 'ws-lang', newValue: 'ko' })
    assert.deepEqual(newTab.redirects, [])
  }

  const restricted = visit(pinned, { 'ws-lang': 'en' }, { blockedHistory: true })
  assert.deepEqual(restricted.historyWrites, [])
  restricted.fire('storage', { key: 'ws-lang', newValue: 'ko' })
  assert.deepEqual(restricted.redirects, [])
})

test('the served Korean header has an explicit English twin before scripts run', () => {
  const html = readFileSync(new URL('../../../ko/index.html', import.meta.url), 'utf8')
  const link = html.match(/<a[^>]*data-pk="lang-link"[^>]*>/)?.[0] ?? ''
  assert.match(link, /data-twin="\/\?lang=en"/)
  assert.match(link, / href="\/\?lang=en"/)
  assert.deepEqual(visit('/?lang=en', { 'ws-lang': 'ko' }).redirects, [])
})

test('the English twin stays explicit for new tabs and after each header rewrite', () => {
  const saved = { 'ws-lang': 'ko' }
  for (const path of ['/ko/', '/ko/index.html']) {
    const page = visit(path + '?theme=dark#about', saved, { hreflang: 'en' })
    page.fire('DOMContentLoaded')
    let twin = new URL(page.link.href, 'https://example.test')
    assert.equal(twin.searchParams.get('lang'), 'en')
    assert.equal(twin.searchParams.get('theme'), 'dark')
    assert.equal(twin.hash, '#about')
    assert.deepEqual(visit(page.link.href, saved).redirects, [])
    assert.equal(page.writes['ws-lang'], 'ko')
    page.rewriteLink(path + '?theme=dark#software')
    assert.equal(page.link.href, '/?lang=en&theme=dark#software')
    page.rewriteLink(path + '#software')
    assert.equal(page.link.href, '/?lang=en#software')
    page.fire('click')
    page.rewriteLink(path + '#software')
    assert.equal(page.link.href, '/?lang=en#software')
    assert.equal(page.writes['ws-lang'], 'en')
  }
  const english = visit('/?lang=en&theme=dark#about', {}, { hreflang: 'ko' })
  english.fire('DOMContentLoaded')
  assert.equal(english.link.href, '/ko/?theme=dark#about')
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
