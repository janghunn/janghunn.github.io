import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../../paper-kit/src/site/lang.js', import.meta.url), 'utf8')

function visit(url, saved = {}, {
  blocked = false, blockedWrites = false, hreflang, missingBrand = false,
  query = URLSearchParams, printing = false, missingToggle = false, screenTheme = 'dark',
  session = {}, blockedSession = false, referrer = '', now = 20000,
} = {}) {
  const redirects = []
  const navigations = []
  const reloads = []
  const location = {
    replace: to => redirects.push(to),
    assign: to => navigations.push(to),
    reload: () => reloads.push(location.pathname + location.search + location.hash),
  }
  function setLocation(to) {
    const { pathname, search, hash, href, origin } = new URL(to, 'https://example.test')
    Object.assign(location, { pathname, search, hash, href, origin })
  }
  setLocation(url)
  const writes = { ...saved }
  const events = new Map()
  const captured = new Map()
  const historyWrites = []
  const storageWrites = []
  const sessionWrites = []
  const attrs = new Map(Object.entries({ hreflang, 'data-twin': location.pathname.startsWith('/ko/') ? '/?lang=en' : '/ko/' }))
  const link = {
    getAttribute: name => attrs.get(name),
    hasAttribute: name => attrs.has(name),
    setAttribute: (name, value) => attrs.set(name, value),
    closest: selector => selector === 'a' || selector === 'header a[data-pk="lang-link"]' ? link : null,
  }
  const brand = { href: '/', closest: selector => selector === 'a' ? brand : null }
  let observer
  const root = { dataset: new Proxy(screenTheme === null ? {} : { theme: screenTheme }, {
    set(dataset, name, value) {
      dataset[name] = value
      if (name === 'theme') observer?.records.push({ attributeName: 'data-theme' })
      return true
    },
  }) }
  const toggle = { pressed: 'true', setAttribute: (name, value) => {
    assert.equal(name, 'aria-pressed')
    toggle.pressed = value
  } }
  const printMedia = Object.assign(new EventTarget(), { matches: printing })
  const systemTheme = { matches: false }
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
  const denySession = () => { if (blockedSession) throw new Error('session storage denied') }
  vm.runInNewContext(source, {
    URL, URLSearchParams: query,
    Date: { now: () => now },
    location,
    history: {
      state: { sample: 1 },
      replaceState(state, title, to) {
        assert.deepEqual(state, { sample: 1 })
        setLocation(to)
        historyWrites.push(location.pathname + location.search + location.hash)
      },
    },
    localStorage: {
      getItem(key) { deny(); return Object.hasOwn(writes, key) ? writes[key] : null },
      setItem(key, value) {
        deny()
        if (blockedWrites) throw new Error('storage write denied')
        storageWrites.push([key, value])
        writes[key] = value
      },
    },
    sessionStorage: {
      getItem(key) { denySession(); return session[key] ?? null },
      setItem(key, value) {
        denySession()
        sessionWrites.push(['set', key, value])
        session[key] = value
      },
      removeItem(key) {
        denySession()
        sessionWrites.push(['remove', key])
        delete session[key]
      },
    },
    document: {
      documentElement: root,
      referrer,
      addEventListener(name, listener, capture) {
        assert.equal(capture, true)
        captured.set(name, [...(captured.get(name) ?? []), listener])
      },
      querySelector: selector => {
        if (selector === 'header a') return missingBrand ? null : brand
        assert.equal(selector, '[data-pk="theme-toggle"]')
        return missingToggle ? null : toggle
      },
    },
    window: { addEventListener: (name, listener) => events.set(name, listener) },
    matchMedia: media => media === 'print' ? printMedia : systemTheme,
    MutationObserver: class {
      records = []
      constructor(callback) { this.callback = callback }
      observe(target, options) {
        assert.equal(target, root)
        assert.equal(options.attributes, true)
        assert.deepEqual([...options.attributeFilter], ['data-theme'])
        observer = this
      }
      takeRecords() { return this.records.splice(0) }
      disconnect() {
        observer = undefined
        this.takeRecords()
      }
    },
  })
  function dispatch(name, event) {
    for (const listener of captured.get(name) ?? []) listener(event)
    events.get(name)?.(event)
  }
  return { writes, storageWrites, redirects, navigations, reloads, historyWrites, setLocation, brand, link, rewriteLink,
    root, toggle, systemTheme, session, sessionWrites, fire: dispatch,
    flushMutations() {
      const records = observer?.takeRecords()
      if (records?.length) observer.callback(records)
    },
    capture: (name, target = brand) => dispatch(name, { target }),
    click(overrides, name = 'click') {
      const event = { target: link, button: 0, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true }, ...overrides }
      dispatch(name, event)
      return event.defaultPrevented
    },
    printMedia(matches) {
      printMedia.matches = matches
      printMedia.dispatchEvent(Object.assign(new Event('change'), { matches }))
    },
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

test('primary capture clicks save and navigate before DOMContentLoaded, keeping only a valid theme and the hash', () => {
  for (const [url, hreflang, expected] of [
    ['/ko/index.html?theme=dark&lang=ko&x=1#한글', 'en', '/?theme=dark#%ED%95%9C%EA%B8%80'],
    ['/?theme=light&lang=en#about', 'ko', '/?theme=light#about'],
    ['/?theme=%FF#top', 'ko', '/#top'],
    ['/?theme=#top', 'ko', '/#top'],
  ]) {
    const page = visit(url, {}, { hreflang })
    assert.equal(page.click({ target: { closest: page.link.closest } }), true)
    assert.deepEqual(page.storageWrites, [['ws-lang', hreflang]])
    assert.deepEqual(page.navigations, [expected])
    assert.deepEqual(page.redirects, [])
  }
})

test('a second tab’s English choice wins when an earlier Korean navigation arrives', () => {
  const first = visit('/?lang=en&theme=dark#education', { 'ws-lang': 'en' }, { hreflang: 'ko' })
  assert.equal(first.click(), true)
  const [arrival] = first.navigations
  assert.deepEqual(visit(arrival, first.writes).redirects, ['/ko/?theme=dark#education'])
  const second = visit('/ko/', first.writes, { hreflang: 'en' })
  assert.equal(second.click(), true)
  assert.equal(second.writes['ws-lang'], 'en')
  assert.equal(arrival, '/?theme=dark#education')
  assert.deepEqual(visit(arrival, second.writes).redirects, [])
})

test('choosing Korean reloads the unpinned English URL when the destination is identical', () => {
  for (const url of ['/', '/?theme=dark#about']) {
    const page = visit(url, {}, { hreflang: 'ko' })
    assert.equal(page.click(), true)
    assert.deepEqual(page.reloads, [url])
    assert.deepEqual(page.navigations, [])
    assert.deepEqual(visit(url, page.writes).redirects, ['/ko' + url])
  }
})

test('a second tab’s Korean choice wins when an earlier English navigation arrives', () => {
  const first = visit('/ko/?theme=dark#education', { 'ws-lang': 'ko' }, { hreflang: 'en' })
  assert.equal(first.click(), true)
  const [arrival] = first.navigations
  assert.deepEqual(visit(arrival, first.writes).redirects, [])
  const second = visit('/', first.writes, { hreflang: 'ko' })
  assert.equal(second.click(), true)
  assert.deepEqual(visit(arrival, second.writes).redirects, ['/ko/?theme=dark#education'])
})

test('modified, middle, targeted and context-menu activations leave the served English href and storage alone', () => {
  const page = visit('/ko/?theme=dark#about', { 'ws-lang': 'ko' }, { hreflang: 'en' })
  const href = page.link.href
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    assert.equal(page.click({ [modifier]: true }), false, modifier)
  }
  assert.equal(page.click({ button: 1 }), false)
  assert.equal(page.click({ button: 1 }, 'auxclick'), false)
  assert.equal(page.click({ button: 2 }, 'contextmenu'), false)
  page.link.setAttribute('target', '_blank')
  assert.equal(page.click(), false)
  assert.deepEqual(page.navigations, [])
  assert.deepEqual(page.storageWrites, [])
  assert.equal(page.link.href, href)
  assert.deepEqual(visit(href, page.writes).redirects, [])
})

test('missing and malformed language controls and canceled clicks leave navigation alone', () => {
  for (const hreflang of [undefined, '', 'other', 'EN']) {
    const page = visit('/', {}, { hreflang })
    assert.equal(page.click(), false)
    assert.deepEqual(page.navigations, [])
    assert.deepEqual(page.storageWrites, [])
  }
  const page = visit('/', {}, { hreflang: 'ko' })
  assert.equal(page.click({ target: null }), false)
  page.click({ defaultPrevented: true })
  assert.deepEqual(page.navigations, [])
  assert.deepEqual(page.storageWrites, [])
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

test('middle-clicking English keeps its query pin with saved English and a later Korean choice', () => {
  const original = visit('/ko/?theme=dark#about', { 'ws-lang': 'en' }, { hreflang: 'en' })
  assert.equal(original.click({ button: 1 }, 'auxclick'), false)
  assert.deepEqual(original.storageWrites, [])
  const pinned = visit(original.link.href, original.writes)
  assert.deepEqual(pinned.historyWrites, [])
  const otherTab = visit('/', original.writes, { hreflang: 'ko' })
  assert.equal(otherTab.click(), true)
  pinned.writes['ws-lang'] = otherTab.writes['ws-lang']
  pinned.fire('storage', { key: 'ws-lang', newValue: 'ko' })
  assert.deepEqual(pinned.redirects, [])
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
    assert.equal(page.click(), true)
    page.rewriteLink(path + '#software')
    assert.equal(page.link.href, '/?lang=en#software')
    assert.equal(page.writes['ws-lang'], 'en')
  }
  const english = visit('/?lang=en&theme=dark#about', {}, { hreflang: 'ko' })
  assert.equal(english.link.href, '/ko/?theme=dark#about')
})

test('queued storage events follow the live other language only on an unpinned URL', () => {
  for (const [url, current, other, target] of [
    ['/?lang=nonsense&theme=dark#about', 'en', 'ko', '/ko/?lang=nonsense&theme=dark#about'],
    ['/ko/?theme=dark#about', 'ko', 'en', '/?theme=dark#about'],
  ]) {
    const page = visit(url, { 'ws-lang': current })
    for (const value of [null, 'xx', current]) {
      page.writes['ws-lang'] = value
      page.fire('storage', { key: 'ws-lang', newValue: other })
    }
    assert.deepEqual(page.redirects, [])
    page.writes['ws-lang'] = other
    page.fire('storage', { key: 'ws-theme', newValue: other })
    assert.deepEqual(page.redirects, [])
    page.fire('storage', { key: 'ws-lang', newValue: current })
    assert.deepEqual(page.redirects, [target])
    assert.deepEqual(visit(target, { 'ws-lang': other }).redirects, [])
  }
  for (const [url, other] of [['/?lang=en', 'ko'], ['/ko/?lang=ko', 'en']]) {
    const page = visit(url)
    page.writes['ws-lang'] = other
    page.fire('storage', { key: 'ws-lang', newValue: other })
    assert.deepEqual(page.redirects, [])
  }
})

const redirectKey = 'pk-lang-redirect'
const enReturn = '/?theme=dark#education'
const koReturn = '/ko/?theme=dark#education'
const marker = (to = koReturn) => JSON.stringify({ to })

test('a slow Korean arrival still rechecks the language saved by another tab', () => {
  const english = visit(enReturn, { 'ws-lang': 'ko' })
  const arrival = visit(koReturn, { 'ws-lang': 'en' }, {
    session: english.session, referrer: 'https://example.test' + enReturn, now: 3600000,
  })
  assert.deepEqual(arrival.redirects, [enReturn])
  assert.deepEqual(arrival.session, {})
})

test('the startup redirect rechecks the language saved by another tab before arrival', () => {
  const english = visit(enReturn, { 'ws-lang': 'ko' })
  assert.deepEqual(english.redirects, [koReturn])
  assert.deepEqual(english.sessionWrites, [['remove', redirectKey], ['set', redirectKey, marker()]])
  english.writes['ws-lang'] = 'en'
  const arrival = visit(koReturn, english.writes, {
    session: english.session, referrer: 'https://example.test' + enReturn,
  })
  assert.deepEqual(arrival.redirects, [enReturn])
  assert.deepEqual(arrival.sessionWrites, [['remove', redirectKey]])
  assert.deepEqual(english.session, {})
  assert.deepEqual(visit(enReturn, english.writes, { session: english.session }).redirects, [])
})

test('a storage event redirect also rechecks the saved language on arrival', () => {
  const english = visit('/index.html' + enReturn.slice(1), { 'ws-lang': 'en' })
  english.writes['ws-lang'] = 'ko'
  english.fire('storage', { key: 'ws-lang', newValue: 'ko' })
  assert.deepEqual(english.redirects, [koReturn])
  assert.equal(english.session[redirectKey], marker())
  english.writes['ws-lang'] = 'en'
  const arrival = visit(koReturn, english.writes, {
    session: english.session, referrer: 'https://example.test/index.html' + enReturn.slice(1),
  })
  assert.deepEqual(arrival.redirects, [enReturn])
  assert.deepEqual(arrival.session, {})
})

test('a Korean arrival consumes its marker and follows later storage events', () => {
  const english = visit(enReturn, { 'ws-lang': 'ko' })
  const options = { session: english.session, referrer: 'https://example.test' + enReturn }
  const arrival = visit(koReturn, english.writes, options)
  assert.deepEqual(arrival.redirects, [])
  assert.deepEqual(arrival.session, {})
  arrival.writes['ws-lang'] = 'en'
  assert.deepEqual(visit(koReturn, arrival.writes, options).redirects, [])
  arrival.fire('storage', { key: 'ws-lang', newValue: 'en' })
  assert.deepEqual(arrival.redirects, [enReturn])
})

test('only matching markers with an English referrer affect an unpinned arrival', () => {
  const saved = { 'ws-lang': 'en' }
  const referrer = 'https://example.test' + enReturn
  for (const [value, from] of [
    [undefined, referrer], [marker(), ''], [marker(), 'not a URL'],
    [marker(), 'https://outside.test/'], [marker(), 'https://example.test/ko/'],
    [marker('/ko/#different'), referrer], ['{', referrer], ['null', referrer],
  ]) {
    const session = value === undefined ? {} : { [redirectKey]: value }
    const korean = visit(koReturn, saved, { session, referrer: from })
    assert.deepEqual(korean.redirects, [], JSON.stringify({ value, from }))
    assert.deepEqual(session, {})
  }

  const explicit = visit('/?lang=ko', saved, { session: { [redirectKey]: marker() } })
  assert.deepEqual(explicit.redirects, ['/ko/?lang=ko'])
  assert.deepEqual(explicit.sessionWrites, [['remove', redirectKey]])
  for (const [url, preference, redirects] of [
    ['/ko/?lang=ko', saved, []], ['/ko/?lang=en', { 'ws-lang': 'ko' }, ['/?lang=en']],
    ['/?lang=en', { 'ws-lang': 'ko' }, []], [enReturn, saved, []],
  ]) {
    const page = visit(url, preference, { session: { [redirectKey]: marker(url) }, referrer })
    assert.deepEqual(page.redirects, redirects)
    assert.deepEqual(page.session, {})
  }

  const blocked = { blockedSession: true, session: { [redirectKey]: marker() }, referrer }
  const english = visit(enReturn, { 'ws-lang': 'ko' }, blocked)
  assert.deepEqual(english.redirects, [koReturn])
  assert.deepEqual(english.sessionWrites, [])
  assert.deepEqual(visit(koReturn, saved, blocked).redirects, [])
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
  assert.equal(page.click(), false)
  assert.deepEqual(page.redirects, [])
  assert.deepEqual(page.navigations, [])
  assert.deepEqual(page.writes, preferences)
  page.fire('storage', { key: 'ws-lang', newValue: 'ko' })
  assert.deepEqual(page.redirects, [])
  const readOnly = visit('/ko/', preferences, { blockedWrites: true, hreflang: 'en' })
  assert.equal(readOnly.click(), false)
  assert.deepEqual(readOnly.navigations, [])
  assert.deepEqual(visit(readOnly.link.href, preferences).redirects, [])
  const fallback = visit('/?lang=invalid', preferences, { query: null })
  assert.deepEqual(fallback.redirects, ['/ko/?lang=invalid'])
})

test('print forces light across repeated events and restores theme writes from another script', () => {
  const page = visit('/', { 'paper-kit-theme': 'light' }, { screenTheme: 'light' })
  for (let attempt = 0; attempt < 2; attempt++) {
    page.fire('beforeprint')
    page.printMedia(true)
    assert.equal(page.root.dataset.theme, 'light')
    page.root.dataset.theme = 'dark'
    page.toggle.pressed = 'false'
    page.flushMutations()
    assert.equal(page.root.dataset.theme, 'light')
    if (attempt === 0) {
      page.fire('afterprint')
      assert.equal(page.root.dataset.theme, 'light')
      page.printMedia(false)
    } else {
      page.printMedia(false)
      assert.equal(page.root.dataset.theme, 'light')
      page.fire('afterprint')
    }
    page.flushMutations()
    assert.equal(page.root.dataset.theme, 'dark')
    assert.equal(page.toggle.pressed, 'true')
  }
  assert.deepEqual(page.storageWrites, [])
})

test('print exit restores this tab’s theme after another tab saves a different theme', () => {
  const page = visit('/', { 'paper-kit-theme': 'dark' })
  page.printMedia(true)
  page.flushMutations()
  assert.equal(page.root.dataset.theme, 'light')
  page.writes['paper-kit-theme'] = 'light'
  page.fire('storage', { key: 'paper-kit-theme', newValue: 'light' })
  page.printMedia(false)
  assert.equal(page.root.dataset.theme, 'dark')
  assert.equal(page.toggle.pressed, 'true')
  assert.deepEqual(page.storageWrites, [])
})

test('print exit captures a queued theme write even when print start events overlap', () => {
  const page = visit('/', {}, { screenTheme: 'light' })
  page.fire('beforeprint')
  page.root.dataset.theme = 'dark'
  page.printMedia(true)
  page.fire('afterprint')
  page.printMedia(false)
  page.flushMutations()
  assert.equal(page.root.dataset.theme, 'dark')
  assert.equal(page.toggle.pressed, 'true')
  assert.deepEqual(page.storageWrites, [])
})

test('a page loaded while printing captures its theme when the template sets it', () => {
  const page = visit('/', {}, { printing: true, screenTheme: null })
  assert.equal(page.root.dataset.theme, 'light')
  page.root.dataset.theme = 'dark'
  page.flushMutations()
  assert.equal(page.root.dataset.theme, 'light')
  page.printMedia(false)
  assert.equal(page.root.dataset.theme, 'dark')
  assert.equal(page.toggle.pressed, 'true')
  assert.deepEqual(page.storageWrites, [])
})

test('print exit falls back to the query, saved or system theme when the screen theme is unset', () => {
  for (const [url, saved, matches, theme] of [
    ['/?theme=dark', 'light', false, 'dark'], ['/ko/?theme=', 'dark', false, 'dark'],
    ['/ko/', 'invalid', true, 'dark'], ['/ko/', 'invalid', false, 'light'],
  ]) {
    const page = visit(url, { 'paper-kit-theme': saved }, { printing: true, screenTheme: null })
    assert.equal(page.root.dataset.theme, 'light')
    page.systemTheme.matches = matches
    page.printMedia(false)
    assert.equal(page.root.dataset.theme, theme)
    assert.equal(page.toggle.pressed, String(theme === 'dark'))
    assert.deepEqual(page.storageWrites, [])
  }
  const blocked = visit('/', {}, { blocked: true, missingToggle: true })
  blocked.fire('afterprint')
  assert.equal(blocked.root.dataset.theme, 'dark')
  blocked.fire('beforeprint')
  blocked.fire('afterprint')
  assert.equal(blocked.root.dataset.theme, 'dark')
  assert.deepEqual(blocked.storageWrites, [])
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
