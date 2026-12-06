import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { root } from '../vendor.mjs'

const exec = promisify(execFile)
const siteFormats = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
}
const languageLink = '[data-pk="lang-link"]'
const protectedPaths = ['kit/paper-kit', 'kit/site/checks', 'index.html', 'ko', '_astro', 'fonts']
  .map(name => path.join(root, name))

export async function reserveOutputDirectory(directory) {
  await mkdir(path.dirname(directory), { recursive: true })
  await mkdir(directory)
}

async function canonicalOutput(directory) {
  try {
    return await realpath(directory)
  } catch (error) {
    const parent = path.dirname(directory)
    if (error.code !== 'ENOENT' || parent === directory) throw error
    return path.join(await canonicalOutput(parent), path.basename(directory))
  }
}

export async function outputArgument(args, flag, tool) {
  if (!args.length) return null
  if (args.length !== 2 || args[0] !== flag || !args[1] || args[1].startsWith('--')) {
    throw new Error(`Usage: node kit/site/tools/${tool}.mjs [${flag} <new dir>]`)
  }
  function requireAllowed(directory) {
    if (protectedPaths.some(blocked => directory === blocked || directory.startsWith(blocked + path.sep))) {
      throw new Error(`Refusing ${flag} output in a protected path: ${directory}`)
    }
  }
  const directory = path.resolve(args[1])
  requireAllowed(directory)
  const canonical = await canonicalOutput(directory)
  requireAllowed(canonical)
  return canonical
}

export async function chromePath() {
  const commands = process.env.CHROME ? [process.env.CHROME] :
    ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  for (const command of commands) {
    const candidates = command.includes('/') ? [path.resolve(command)] :
      (process.env.PATH ?? '').split(path.delimiter).map(dir => path.resolve(dir, command))
    for (const file of candidates) {
      try {
        await access(file, constants.X_OK)
        if ((await stat(file)).isFile()) return file
      } catch (error) {
        if (!['EACCES', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
      }
    }
  }
  throw new Error('Chrome or Chromium executable not found. Set CHROME to its path.')
}

export async function siteCommit() {
  const { stdout } = await exec('git', ['-C', root, 'rev-parse', 'HEAD'])
  return stdout.trim()
}

// The static server and CDP helpers are adapted from web-style-studio's browser check.
export async function staticResponse(directory, { method, url }) {
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { Allow: 'GET, HEAD' } }
  let pathname
  try {
    pathname = decodeURIComponent(new URL(url, 'http://127.0.0.1').pathname)
    if (pathname.includes('\0') || pathname.includes('\\')) return { status: 400 }
  } catch {
    return { status: 400 }
  }
  if (pathname === '/favicon.ico') return { status: 204 }
  if (pathname === '/' || pathname === '/ko/') pathname += 'index.html'
  if (!/^\/(?:index\.html|ko\/index\.html|favicon\.svg|(?:_astro|fonts)\/.+)$/.test(pathname) ||
      pathname.split('/').some(part => ['.', '..', '.git'].includes(part))) return { status: 404 }
  try {
    const requested = path.resolve(directory, '.' + pathname)
    const file = await realpath(requested)
    if (file !== requested || !(await stat(file)).isFile()) return { status: 404 }
    const body = await readFile(file)
    return {
      status: 200,
      headers: { 'Content-Type': siteFormats[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': body.length },
      body: method === 'HEAD' ? undefined : body,
    }
  } catch (error) {
    return { status: ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(error.code) ? 404 : 500 }
  }
}

export async function startStaticServer(directory, beforeResponse) {
  directory = await realpath(directory)
  const server = createServer(async (request, response) => {
    await beforeResponse?.(request)
    const { status, headers, body } = await staticResponse(directory, request)
    response.writeHead(status, headers).end(body)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, resolve)
  })
  return server
}

export function stopServer(server) {
  return new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  })
}

async function waitFor(check, description, signal, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + description);
    await sleep(50, undefined, {signal});
  }
}

class CDP {
  constructor(socket, signal) {
    this.socket = socket;
    this.signal = signal;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method) {
        for (const listener of this.listeners) listener(message);
      } else {
        this.pending.get(message.id)?.(message.error && new Error(message.error.message), message.result);
      }
    });
    const cancel = error => {
      for (const finish of this.pending.values()) finish(error);
    };
    socket.addEventListener('close', () => cancel(new Error('Chrome DevTools disconnected')));
    signal.addEventListener('abort', () => cancel(signal.reason), {once: true});
  }

  send(method, params = {}, sessionId) {
    this.signal.throwIfAborted();
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('DevTools timed out: ' + method)), 20000);
      this.pending.set(id, finish);
      try {
        this.socket.send(JSON.stringify({id, method, params, sessionId}));
      } catch (error) {
        finish(error);
      }
    });
  }
}

export function visibleText() {
  const records = [];
  for (const element of document.querySelectorAll('body, body *')) {
    if (element.closest('details:not([open]) > :not(summary), .sr-only:not(:focus)')) continue;
    const styles = getComputedStyle(element);
    if (styles.visibility !== 'visible' || element.closest('script, style, template, noscript')) continue;
    const text = [...element.childNodes].filter(node => {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) return false;
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    });
    if (!text.length) continue;
    const layers = [];
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      layers.push({color: style.backgroundColor, image: style.backgroundImage, opacity: Number(style.opacity)});
    }
    if (layers.some(layer => layer.opacity === 0)) continue;
    const svg = element.namespaceURI === 'http://www.w3.org/2000/svg';
    const fillOpacity = svg ? Number(styles.fillOpacity) : 1;
    records.push({
      element: element.id ? '#' + element.id : element.tagName.toLowerCase(),
      text: text.map(node => node.textContent.trim()).join(' ').slice(0, 100),
      foreground: svg ? styles.fill : (styles.webkitTextFillColor || styles.color),
      svg,
      fillOpacity,
      font_size: parseFloat(styles.fontSize),
      weight: parseFloat(styles.fontWeight),
      layers,
    });
  }
  return records;
}

function parseColor(css) {
  const match = /^([\w-]+)\(([^)]+)\)$/.exec(css);
  if (!match) throw new Error('unsupported color ' + css);
  const [, kind, body] = match;
  const parts = body.trim().split(/[\s,/]+/);
  if (kind === 'color' && parts.shift() !== 'srgb') throw new Error('unsupported color ' + css);
  if (parts.length < 3 || parts.length > 4) throw new Error('malformed color ' + css);
  const rgb = kind === 'rgb' || kind === 'rgba';
  const number = (value, scale = 1) => {
    if (value === 'none') return 0;
    const result = value.endsWith('%') ? Number(value.slice(0, -1)) / 100 : Number(value) / scale;
    if (!Number.isFinite(result)) throw new Error('malformed color ' + css);
    return result;
  };
  const channels = parts.slice(0, 3).map(value => number(value, rgb ? 255 : 1));
  const alpha = parts.length === 4 ? number(parts[3]) : 1;
  if (rgb || kind === 'color') return [...channels, alpha];
  if (kind !== 'oklch' && kind !== 'oklab') throw new Error('unsupported color ' + css);
  let [L, a, b] = channels;
  if (kind === 'oklch') {
    const angle = b * Math.PI / 180;
    [a, b] = [a * Math.cos(angle), a * Math.sin(angle)];
  }
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
  const transfer = v => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return [...linear.map(value => transfer(Math.min(1, Math.max(0, value)))), alpha];
}

function over(top, bottom) {
  const uncovered = bottom[3] * (1 - top[3]);
  const alpha = top[3] + uncovered;
  if (!alpha) return [0, 0, 0, 0];
  return [...top.slice(0, 3).map((value, i) => (value * top[3] + bottom[i] * uncovered) / alpha), alpha];
}

function luminance(channels) {
  const [r, g, b] = channels.map(value => value <= 0.04045 ?
    value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastFor(record) {
  const {element, text, foreground, svg, fillOpacity, layers, font_size, weight} = record;
  const minimum = font_size >= 24 || (font_size >= 18.66 && weight >= 700) ? 3 : 4.5;
  let face;
  try {
    face = parseColor(foreground);
  } catch (error) {
    if (svg) throw new Error('unhandled svg paint');
    throw error;
  }
  face[3] *= fillOpacity;
  let backdrop = [0, 0, 0, 0];
  for (const [index, layer] of layers.entries()) {
    if (layer.image !== 'none' && backdrop[3] < 1) throw new Error('unhandled background');
    const paint = parseColor(layer.color);
    face = over(face, paint);
    backdrop = over(backdrop, paint);
    face[3] *= layer.opacity;
    backdrop[3] *= layer.opacity;
    if (backdrop[3] === 1 && layers.slice(index + 1).every(ancestor => ancestor.opacity === 1)) break;
  }
  if (backdrop[3] !== 1) throw new Error('no opaque background');
  const a = luminance(face);
  const b = luminance(backdrop);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return {element, text, ratio, minimum, pass: ratio >= minimum};
}

function auditContrast(text) {
  const records = text.map(record => {
    try {
      return contrastFor(record);
    } catch (error) {
      return {element: record.element, text: record.text, error: error.message, pass: false};
    }
  });
  const weakest = records.reduce((best, record) => record.ratio < (best?.ratio ?? Infinity) ? record : best, null);
  const failures = records.filter(record => !record.pass);
  return {records, minimum_ratio: weakest?.ratio ?? null, weakest, failures,
    elements_read: records.length, pass: records.length > 0 && failures.length === 0};
}
async function paperFonts({evaluate, send}) {
  const loaded = await evaluate(() => [...document.fonts].filter(face => face.status === 'loaded')
    .map(face => face.family.replace(/^["']|["']$/g, '')));
  const {root: documentNode} = await send('DOM.getDocument', {depth: -1});
  const parents = [];
  function visit(node) {
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD'].includes(node.nodeName)) return;
    const children = node.children ?? [];
    if (node.nodeType === 1 && children.some(child => child.nodeType === 3 && child.nodeValue.trim())) {
      parents.push(node.nodeId);
    }
    for (const child of children) visit(child);
  }
  visit(documentNode);
  const glyphs = {};
  for (let i = 0; i < parents.length; i += 24) {
    const readings = await Promise.all(parents.slice(i, i + 24).map(nodeId => send('CSS.getPlatformFontsForNode', {nodeId})));
    for (const {fonts} of readings) {
      for (const {familyName, glyphCount, isCustomFont} of fonts) {
        if (isCustomFont && glyphCount) glyphs[familyName] = (glyphs[familyName] ?? 0) + glyphCount;
      }
    }
  }
  const count = pattern => Object.entries(glyphs).reduce((sum, [family, glyphs]) =>
    sum + (pattern.test(family) ? glyphs : 0), 0);
  const totals = {geist: count(/^geist(?: variable)?$/i), s_core_dream: count(/s[ -]?core|dream|에스코어/i)};
  return {loaded, glyphs, totals, text_nodes_read: parents.length,
    pass: loaded.includes('Geist Variable') && loaded.includes('S-Core Dream') &&
      totals.geist > 0 && totals.s_core_dream > 0};
}


export function loopback(url) {
  try {
    const parsed = new URL(url)
    return ['data:', 'blob:'].includes(parsed.protocol) ||
      (['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) && parsed.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

async function withChrome(chrome, signal, execute) {
  const profile = await mkdtemp(path.join(tmpdir(), 'cv-chrome-'))
  let child, closed, socket
  try {
    child = spawn(chrome, [
      '--headless=new', '--disable-gpu', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      '--disable-extensions', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-features=Translate,OptimizationHints,MediaRouter', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    closed = new Promise(resolve => child.once('close', () => resolve(true)))
    let stderr = ''
    let spawnError
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
    child.once('error', error => { spawnError = error })
    const address = await waitFor(() => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Chrome exited before DevTools started: ' + stderr.trim())
      }
      return stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1]
    }, 'Chrome DevTools', signal)
    socket = new WebSocket(address)
    const connection = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    await new Promise((resolve, reject) => {
      connection.throwIfAborted()
      connection.addEventListener('abort', () => reject(connection.reason), { once: true })
      socket.addEventListener('open', resolve, { once: true, signal: connection })
      socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools')),
        { once: true, signal: connection })
    })
    const cdp = new CDP(socket, signal)
    const { product } = await cdp.send('Browser.getVersion')
    return await execute(cdp, product)
  } finally {
    socket?.close()
    try {
      if (child) {
        child.kill('SIGTERM')
        if (!await Promise.race([closed, sleep(3000, false, { ref: false })])) {
          child.kill('SIGKILL')
          await closed
        }
      }
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  }
}

async function withPages(cdp, audit) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext')
  const listeners = []
  const problems = []
  async function open(width) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    const send = (method, params) => cdp.send(method, params, sessionId)
    const listener = ({ method, params, sessionId: source }) => {
      if (source !== sessionId) return
      if (method === 'Network.requestWillBeSent' || method === 'Network.webSocketCreated') {
        const url = params.request?.url ?? params.url
        if (!loopback(url)) problems.push('External request: ' + url)
      } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
        problems.push(`HTTP ${params.response.status}: ${params.response.url}`)
      } else if (method === 'Network.loadingFailed' && !params.canceled) {
        problems.push('Request failed: ' + params.errorText)
      } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
        problems.push(params.args.map(arg => arg.value ?? arg.description).join(' '))
      } else if (method === 'Runtime.exceptionThrown') {
        problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
      } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
        problems.push(params.entry.text)
      }
    }
    cdp.listeners.add(listener)
    listeners.push(listener)
    await Promise.all(['Page', 'Runtime', 'Network', 'Log', 'DOM'].map(domain => send(domain + '.enable')))
    await send('CSS.enable')
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })

    const evaluate = async (fn, ...args) => {
      const expression = `(${fn.toString()})(${args.map(value => JSON.stringify(value)).join(',')})`
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      }
      return result.result.value
    }
    async function waitAt(url, referrer = null) {
      await waitFor(async () => {
        if (problems.length) throw new Error(problems.join('\n'))
        try {
          return await evaluate((expected, from) => location.href === expected && document.readyState === 'complete' &&
            (from === null || document.referrer === from), url, referrer)
        } catch (error) {
          if (!/context (?:was destroyed|with specified id)|Inspected target navigated/i.test(error.message)) throw error
          return false
        }
      }, url, cdp.signal)
    }
    async function navigate(url, expected = url) {
      const { errorText } = await send('Page.navigate', { url })
      if (errorText && !(url !== expected && errorText === 'net::ERR_ABORTED')) {
        throw new Error('Navigation failed: ' + errorText)
      }
      await waitAt(expected)
    }
    return { send, evaluate, waitAt, navigate }
  }

  try {
    await audit(open)
    if (problems.length) throw new Error(problems.join('\n'))
  } finally {
    for (const listener of listeners) cdp.listeners.delete(listener)
    if (!cdp.signal.aborted) await cdp.send('Target.disposeBrowserContext', { browserContextId })
  }
}

async function clickControl({ evaluate, send }, selector) {
  const { x, y } = await evaluate(selector => {
    const control = document.querySelector(selector)
    if (!control) throw new Error('Click target missing: ' + selector)
    control.scrollIntoView({ block: 'center' })
    const rect = control.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  }, selector)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

export function verifyPng(png, width, height) {
  if (png.length < 45 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR' ||
      png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height ||
      png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
    throw new Error('Screenshot did not capture the full page at the expected resolution')
  }
}

async function capture(page, width, file) {
  const { cssContentSize } = await page.send('Page.getLayoutMetrics')
  const height = Math.ceil(cssContentSize.height)
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
  })
  await writeFile(file, Buffer.from(data, 'base64'), { flag: 'wx' })
  return height
}

function requireState(condition, label, observed) {
  if (!condition) throw new Error(label + ': ' + JSON.stringify(observed))
}

export function readRenderedRecords(records, doc = document, styleOf = element => getComputedStyle(element)) {
  const { Node, innerWidth, innerHeight } = doc.defaultView
  const nonzero = rect => rect.width > 0 && rect.height > 0
  const normalize = text => text.replace(/\s+/g, ' ').trim()
  function visible(element) {
    if (styleOf(element).visibility !== 'visible') return false
    let opacity = 1
    for (let node = element; node; node = node.parentElement) {
      const style = styleOf(node)
      if (style.display === 'none') return false
      opacity *= Number(style.opacity)
    }
    return opacity >= 0.5
  }

  function renderedText(element) {
    if (styleOf(element).display === 'none') return ''
    const parentVisible = visible(element)
    let text = ''
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && parentVisible) {
        if (!normalize(node.textContent)) {
          text += node.textContent
          continue
        }
        const range = doc.createRange()
        range.selectNodeContents(node)
        if ([...range.getClientRects()].some(nonzero)) text += node.textContent
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'BR') {
          text += ' '
          continue
        }
        const child = renderedText(node)
        const display = styleOf(node).display
        text += child && display !== 'contents' && !display.startsWith('inline') ? ' ' + child + ' ' : child
      }
    }
    return text
  }

  return records.map(({ selector, excludeEntries }) => {
    const matches = doc.querySelectorAll(selector)
    if (matches.length !== 1) return null
    const element = matches[0]
    if (selector === 'a[href="#main"]') {
      const box = element.getBoundingClientRect()
      if (doc.activeElement !== element || !visible(element) || box.width < 20 || box.height < 20 ||
          box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) return null
    }
    const parts = excludeEntries ? [...element.children].filter(child => child.tagName !== 'UL') : [element]
    const text = parts.map(renderedText).join(' ')
    const links = parts.flatMap(part => part.matches('a[href]') ? [part] : [...part.querySelectorAll('a[href]')])
    return { text, links: links.flatMap(link => {
      if (![...link.getClientRects()].some(nonzero)) return []
      const label = normalize(renderedText(link))
      if (!label) return []
      let href = link.getAttribute('href')
      if (link.matches('[data-pk="lang-link"]')) {
        // SiteHeader adds a valid theme query to the served href in the browser matrix.
        const url = new URL(href, doc.baseURI)
        const theme = url.searchParams.get('theme')
        if (theme === 'light' || theme === 'dark') url.searchParams.delete('theme')
        href = url.pathname + url.search + url.hash
      }
      return [[href, label]]
    }) }
  })
}

export function renderedRecordProblems(expected, rendered) {
  const problems = []
  for (const [index, record] of expected.entries()) {
    const actual = rendered[index]
    if (!actual) {
      problems.push(record.selector + ': missing or hidden record')
      continue
    }
    let uncounted = [actual.text.replace(/\s+/g, ' ').trim()]
    for (const [segment, count] of Object.entries(record.segments).sort(([left], [right]) => right.length - left.length)) {
      // Count each occurrence once, including when a shorter segment repeats inside a longer one.
      const remaining = uncounted.flatMap(text => text.split(segment))
      const occurrences = remaining.length - uncounted.length
      if (occurrences !== count) {
        problems.push(`${record.selector}: text ${JSON.stringify(segment)} expected ${count}, rendered ${occurrences}`)
      }
      uncounted = remaining
    }
    const pairs = new Set(record.links.map(link => JSON.stringify(link)))
    for (const pair of pairs) {
      const [href, label] = JSON.parse(pair)
      const same = link => link[0] === href && link[1] === label
      const count = record.links.filter(same).length
      const occurrences = actual.links.filter(same).length
      if (occurrences !== count) {
        problems.push(`${record.selector}: link ${href} [${label}] expected ${count}, rendered ${occurrences}`)
      }
    }
  }
  return problems
}

async function loadExpectedSegments(signal) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cv-segments-'))
  try {
    const file = path.join(directory, 'segments.json')
    await exec('python3', ['-B', 'kit/site/checks/content_diff.py', '--segments', file], { cwd: root, signal })
    return JSON.parse(await readFile(file, 'utf8'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function matrixPage(page, url, lang, theme, width, file, records) {
  await page.navigate(url)
  const state = await page.evaluate(async () => {
    await document.fonts.ready
    return {
      lang: document.documentElement.lang, theme: document.documentElement.dataset.theme,
      scrollWidth: document.documentElement.scrollWidth, innerWidth,
    }
  })
  requireState(state.lang === lang && state.theme === theme, 'Language/theme', state)
  requireState(state.innerWidth === width && state.scrollWidth <= state.innerWidth, 'Viewport/overflow', state)
  const resting = auditContrast(await page.evaluate(visibleText))
  requireState(resting.pass, 'Resting text contrast', resting.failures.length ? resting.failures : 'No visible text')
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  }
  const problems = renderedRecordProblems(records, await page.evaluate(readRenderedRecords, records))
  requireState(problems.length === 0, 'Rendered CV records', problems)
  const contrast = auditContrast(await page.evaluate(visibleText))
  await page.evaluate(() => {
    document.activeElement.blur()
    window.scrollTo(0, 0)
  })
  requireState(contrast.pass, 'Text contrast', contrast.failures.length ? contrast.failures : 'No visible text')
  const iconStatus = await page.evaluate(async () => {
    const icon = document.querySelector('link[rel="icon"]')
    if (icon?.getAttribute('href') !== '/favicon.svg') return 0
    return (await fetch(icon.href)).status
  })
  requireState(iconStatus === 200, 'Favicon HTTP status', iconStatus)
  const layout = await page.evaluate(() => {
    const publication = getComputedStyle(document.querySelector('#publications li:last-child'))
    const software = getComputedStyle(document.querySelector('#software .pk-prose'))
    const timeline = getComputedStyle(document.querySelector('#experience li > p'))
    const nav = document.querySelector('#section-nav')
    const navStyle = getComputedStyle(nav.querySelector('ul'))
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    const links = [...nav.querySelectorAll('a')].map(link => {
      const { width, height } = link.getBoundingClientRect()
      const bounds = [{ rect: viewport, x: true, y: true }]
      for (let node = link; node; node = node.parentElement) {
        const style = getComputedStyle(node)
        const x = style.overflowX !== 'visible'
        const y = style.overflowY !== 'visible'
        if (x || y) bounds.push({ rect: node.getBoundingClientRect(), x, y })
        if (node === nav) break
      }
      const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT)
      const rects = []
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const range = document.createRange()
        range.selectNodeContents(text)
        rects.push(...[...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0))
      }
      const visibleLabel = rects.length > 0 && rects.every(rect => bounds.every(({ rect: box, x, y }) =>
        (!x || (rect.left >= box.left && rect.right <= box.right)) &&
        (!y || (rect.top >= box.top && rect.bottom <= box.bottom))))
      return { label: link.textContent, width, height, visibleLabel }
    })
    const matchingText = ['fontSize', 'color', 'lineHeight'].every(property => software[property] === timeline[property])
    const button = document.querySelector('[data-pk="theme-toggle"]')
    return { padding: publication.paddingBottom, matchingText, wrap: navStyle.flexWrap, overflow: navStyle.overflowX,
      links, pillWeight: getComputedStyle(button).fontWeight, pressed: button.getAttribute('aria-pressed') }
  })
  requireState(layout.padding === '0px' && layout.matchingText, 'Publication spacing and software typography', layout)
  requireState(layout.pillWeight === '600' && layout.pressed === String(theme === 'dark'), 'Theme state and pill weight', layout)
  if (width === 390) {
    requireState(layout.wrap === 'wrap' && layout.overflow === 'visible' && layout.links.length > 0 &&
      layout.links.every(({ width, height, visibleLabel }) => width >= 44 && height >= 44 && visibleLabel),
    'Narrow navigation labels and link targets', layout)
  }
  const fonts = await paperFonts(page)
  requireState(fonts.pass, 'Rendered fonts', fonts)
  return file ? capture(page, width, file) : undefined
}

const theme = page => page.evaluate(() => document.documentElement.dataset.theme)
const put = (page, key, value) => page.evaluate((k, v) => localStorage.setItem(k, v), key, value)
const getLanguage = page => page.evaluate(() => localStorage.getItem('ws-lang'))

async function runChecks(cdp, origin, shots, version, records, hold) {
  let checks = 0
  const files = []
  const test = async (label, audit) => {
    try {
      await withPages(cdp, audit)
    } catch (error) {
      throw new Error(label + ': ' + error.message)
    }
    checks++
    console.log('PASS ' + label)
  }

  for (const [lang, route] of [['en', '/'], ['ko', '/ko/']]) {
    for (const scheme of ['light', 'dark']) {
      for (const width of [1440, 390]) {
        const name = `${lang}-${scheme}-${width}.png`
        const file = shots && path.join(shots, name)
        await test(name, async open => {
          const height = await matrixPage(await open(width), origin + route + '?theme=' + scheme,
            lang, scheme, width, file, records[lang])
          if (file) files.push({ name, width, height })
        })
      }
    }
  }

  const visit = (label, at, expected, audit = async () => {}) => test(label, async open => {
    const page = await open(390)
    await page.navigate(origin + at, origin + expected)
    await audit(page)
  })
  await visit('Explicit Korean', '/?lang=ko', '/ko/?lang=ko')
  await visit('Explicit Korean keeps dark theme and fragment', '/?lang=ko&theme=dark#publications',
    '/ko/?lang=ko&theme=dark#publications', async page => requireState(await theme(page) === 'dark', 'Expected dark theme'))
  await visit('Explicit English on Korean route', '/ko/?lang=en', '/?lang=en')
  await test('Saved Korean, explicit English, brand and language link', async open => {
    const page = await open(390)
    await page.navigate(origin + '/ko/')
    await put(page, 'ws-lang', 'ko')
    await page.navigate(origin + '/', origin + '/ko/')
    await page.navigate(origin + '/?lang=en&theme=dark#about')
    await clickControl(page, 'header a')
    await page.waitAt(origin + '/?lang=en&theme=dark')
    requireState(await getLanguage(page) === 'ko', 'Brand changed the saved language')
    await clickControl(page, '[data-pk="theme-toggle"]')
    await page.waitAt(origin + '/?lang=en')
    await clickControl(page, 'header a')
    await page.waitAt(origin + '/?lang=en')
    requireState(await theme(page) === 'light', 'Brand restored a stale theme query')

    await page.navigate(origin + '/ko/?theme=dark#about')
    const href = () => page.evaluate(selector => document.querySelector(selector).href, languageLink)
    const twin = new URL(await href())
    requireState(twin.pathname === '/' && twin.searchParams.get('lang') === 'en' &&
      twin.searchParams.get('theme') === 'dark' && twin.hash === '#about', 'English twin link', twin.href)
    const tab = await open(390)
    await tab.navigate(twin.href)
    requireState(await getLanguage(tab) === 'ko', 'Opening the English href changed the saved language')
    await page.send('Page.bringToFront')
    await page.navigate(origin + '/ko/?theme=dark#software')
    await waitFor(async () => await href() === origin + '/?lang=en&theme=dark#software', 'English twin after hashchange', cdp.signal)
    await clickControl(page, '[data-pk="theme-toggle"]')
    requireState(await href() === origin + '/?lang=en#software', 'English twin after theme change')

    await page.navigate(origin + '/ko/')
    await clickControl(page, languageLink)
    await page.waitAt(origin + '/')
    requireState(await getLanguage(page) === 'en', 'English preference missing')
    await tab.send('Page.bringToFront')
    await clickControl(tab, languageLink)
    await tab.waitAt(origin + '/ko/?theme=dark#about')
    await page.waitAt(origin + '/ko/')
  })
  await test('Legacy dark theme migration', async open => {
    const page = await open(390)
    await page.navigate(origin + '/')
    await put(page, 'ws-theme', 'dark')
    await page.navigate(origin + '/index.html')
    requireState(await theme(page) === 'dark', 'Saved dark theme did not apply')
  })
  await test('System theme follows unless the URL pins it', async open => {
    const page = await open(390)
    const emulate = value => page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    })
    const pressed = () => page.evaluate(() => document.querySelector('[data-pk="theme-toggle"]').getAttribute('aria-pressed'))
    await emulate('light')
    await page.navigate(origin + '/')
    requireState(await theme(page) === 'light' && await pressed() === 'false', 'Initial system light theme')
    await emulate('dark')
    await waitFor(async () => await theme(page) === 'dark' && await pressed() === 'true', 'followed system dark theme', cdp.signal)
    await emulate('light')
    await waitFor(async () => await theme(page) === 'light' && await pressed() === 'false', 'followed system light theme', cdp.signal)

    await page.navigate(origin + '/?theme=light')
    await emulate('dark')
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    requireState(await theme(page) === 'light' && await pressed() === 'false', 'System change overrode the theme query')
  })
  await test('Dark screen theme uses the light print background', async open => {
    const page = await open(390)
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await page.navigate(origin + '/?theme=light')
    const light = await background()
    await page.navigate(origin + '/?theme=dark')
    const dark = await background()
    requireState(light !== dark, 'Screen background palettes', { light, dark })
    await page.send('Emulation.setEmulatedMedia', { media: 'print' })
    await waitFor(async () => await background() === light, 'light print background', cdp.signal)
    await page.send('Emulation.setEmulatedMedia', { media: 'screen' })
    await waitFor(async () => await background() === dark, 'restored dark screen background', cdp.signal)
  })
  await test('Saved Korean syncs across tabs', async open => {
    const first = await open(390)
    await first.navigate(origin + '/')
    const second = await open(390)
    await second.navigate(origin + '/')
    await clickControl(second, languageLink)
    await second.waitAt(origin + '/ko/')
    await first.waitAt(origin + '/ko/')
    requireState(await getLanguage(second) === 'ko', 'Korean preference missing')
  })
  await test('Redirect race keeps the newest saved choice', async open => {
    const first = await open(390)
    const second = await open(390)
    await first.navigate(origin + '/?lang=en')
    await second.navigate(origin + '/?lang=en')
    await first.send('Network.setCacheDisabled', { cacheDisabled: true })
    await put(first, 'ws-lang', 'ko')
    const release = Promise.withResolvers()
    let requested = false
    hold.korean = () => {
      requested = true
      return release.promise
    }
    try {
      const { errorText } = await first.send('Page.navigate', { url: origin + '/' })
      if (errorText && errorText !== 'net::ERR_ABORTED') throw new Error('Navigation failed: ' + errorText)
      await waitFor(() => requested, 'the held Korean document request', cdp.signal)
      await put(second, 'ws-lang', 'en')
    } finally {
      delete hold.korean
      release.resolve()
    }
    await first.waitAt(origin + '/', origin + '/ko/')
    const lang = await first.evaluate(() => document.documentElement.lang)
    requireState(lang === 'en', 'Expected English after the redirect race', lang)
  })
  for (const route of ['/', '/ko/']) {
    await test('Visible fragments on ' + route, async open => {
      const page = await open(390)
      for (const id of ['top', 'about', 'publications', 'software', 'experience', 'education', 'main', 'section-nav']) {
        await page.navigate(origin + route + '#' + id)
        await waitFor(() => page.evaluate(anchor => {
          const rect = document.getElementById(anchor)?.getBoundingClientRect()
          return !!rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
        }, id), 'visible #' + id, cdp.signal)
      }
    })
  }

  if (shots) {
    if (files.length !== 8) throw new Error('Expected eight screenshots')
    for (const file of files) {
      const png = await readFile(path.join(shots, file.name))
      verifyPng(png, file.width, file.height)
      file.sha256 = createHash('sha256').update(png).digest('hex')
    }
    const report = { commit: await siteCommit(), chrome: version, files }
    const pending = path.join(shots, '.shots.json')
    await writeFile(pending, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    await rename(pending, path.join(shots, 'shots.json'))
  }
  return checks
}

async function main() {
  const shots = await outputArgument(process.argv.slice(2), '--shots', 'browser_check')
  const chrome = await chromePath()
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  let server
  try {
    const records = await loadExpectedSegments(abort.signal)
    if (shots) await reserveOutputDirectory(shots)
    const hold = {}
    server = await startStaticServer(root, request => {
      if (request.method === 'GET' && request.url === '/ko/') return hold.korean?.()
    })
    const origin = 'http://127.0.0.1:' + server.address().port
    const checks = await withChrome(chrome, abort.signal, (cdp, version) => runChecks(cdp, origin, shots, version, records, hold))
    console.log(`BROWSER: PASS (${checks} checks)`)
  } finally {
    if (server) await stopServer(server)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('BROWSER: FAIL (' + error.message + ')')
    process.exitCode = 1
  })
}
