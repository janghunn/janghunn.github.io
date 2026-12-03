import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { z } from 'astro/zod'

import uiEn from '../../content/ui.en.json' with { type: 'json' }
import uiKo from '../../content/ui.ko.json' with { type: 'json' }
import projectEn from '../../content/project.en.json' with { type: 'json' }
import projectKo from '../../content/project.ko.json' with { type: 'json' }
import cvEn from '../../content/cv.en.json' with { type: 'json' }
import cvKo from '../../content/cv.ko.json' with { type: 'json' }

export type Lang = 'en' | 'ko'

const text = z.string().trim().min(1).max(1500)
const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const bibtex = z.string().min(1).max(16_000).refine(value => !/[\r\0]/.test(value), 'Use LF line endings and omit NUL')
// Vite supplies the source directory when this module is bundled for prerendering.
declare const __PAPER_KIT_PUBLIC_DIR__: string
const publicDir = realpathSync(typeof __PAPER_KIT_PUBLIC_DIR__ === 'undefined'
  ? new URL('../../public/', import.meta.url)
  : __PAPER_KIT_PUBLIC_DIR__)

const asset = (extension: string) => z.string().refine(
  value => /^\/media\/[a-z0-9-]+(?:\.[a-z][a-z0-9]*)*$/.test(value) && value.endsWith('.' + extension),
  { message: 'Expected a local media path', abort: true },
).superRefine((value, context) => {
  try {
    const actual = realpathSync(publicDir + value)
    const localPath = relative(publicDir, actual)
    if (localPath !== '..' && !localPath.startsWith('..' + sep) &&
        !isAbsolute(localPath) && statSync(actual).isFile()) return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error
  }
  context.addIssue({ code: 'custom', message: 'Expected an existing file under paper-kit/public: ' + value })
})

function validHref(value: string) {
  if (/[\s\\\u0000-\u001f\u007f]/u.test(value)) return false
  if (value.startsWith('#')) return value.length > 1
  if (value.startsWith('/')) return !value.startsWith('//')

  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@')) return false
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password
}

const link = z.strictObject({
  label: text,
  href: z.string().refine(validHref, 'Expected an absolute HTTPS URL without credentials, an anchor, or a root-relative path'),
})
const cvLink = link.extend({
  href: z.string().refine(value => validHref(value) ||
    (/^mailto:[^\s@/?#:]+@[^\s@/?#:]+\.[^\s@/?#:]+$/.test(value) && !/[,;\\\u0000-\u001f\u007f]/u.test(value)),
  'Expected an HTTPS URL without credentials, an anchor, a root-relative path, or a mailto URL with one address'),
})
const image = z.strictObject({
  src: asset('webp'),
  large: asset('webp'),
  width: z.number().int().min(1).max(4096),
  height: z.number().int().min(1).max(4096),
  alt: text,
})
const video = z.strictObject({ label: text, poster: asset('webp'), mp4: asset('mp4'), webm: asset('webm') })
const entry = z.strictObject({
  title: text, detail: text, details: z.array(text).min(1).max(4).optional(),
  date: z.string().regex(/^\d{4}(?:–\d{4}|\.(?:0[1-9]|1[0-2]) – (?:\d{4}\.(?:0[1-9]|1[0-2])|now|현재))?$/),
})
const person = z.strictObject({ id, name: text })

const ui = z.strictObject({
  site: text, home: text, navigation: text, skip: text, theme: text, fontNotice: text,
  fontLicences: text, project: text, cv: text, projectSummary: text, cvSummary: text, copyright: text.optional(),
  sections: z.strictObject({
    method: text, results: text, videos: text, viewer: text, bibtex: text,
    news: text, publications: text, education: text, experience: text, awards: text, service: text,
    about: text.optional(), software: text.optional(),
  }),
  compare: z.strictObject({ label: text, ours: text, baseline: text }),
  video: z.strictObject({ play: text, pause: text, scrub: text, failed: text, reduced: text }),
  chart: z.strictObject({ metrics: text, methods: text, method: text, higher: text, lower: text, table: text, showTable: text }),
  copy: z.strictObject({ label: text, copied: text, failed: text }),
  viewer: z.strictObject({
    label: text, description: text.refine(value => value.split('{size}').length === 2, 'Include one {size} placeholder'),
    load: text, loading: text, loaded: text, fallback: text,
    failed: text, retry: text, reset: text, canvas: text, instructions: text,
  }),
})

function unique(items: { id: string }[]) {
  return new Set(items.map(item => item.id)).size === items.length
}

const results = z.strictObject({
  methods: z.array(z.strictObject({
    id, label: text, series: z.number().int().min(1).max(4), ours: z.boolean(),
  })).min(2).max(4).refine(unique, 'Method IDs must be unique'),
  metrics: z.array(z.strictObject({
    id, label: text, unit: text, min: z.number(), max: z.number(),
    higherIsBetter: z.boolean(), values: z.record(id, z.number()),
  })).min(1).max(8).refine(unique, 'Metric IDs must be unique'),
}).superRefine(({ methods, metrics }, context) => {
  if (methods.filter(method => method.ours).length !== 1) {
    context.addIssue({ code: 'custom', path: ['methods'], message: 'Mark exactly one method as ours' })
  }
  for (const [index, metric] of metrics.entries()) {
    if (!Number.isFinite(metric.max - metric.min) || metric.max <= metric.min) {
      context.addIssue({ code: 'custom', path: ['metrics', index, 'max'], message: 'Expected a finite, increasing axis' })
    }
    if (Object.keys(metric.values).length !== methods.length) {
      context.addIssue({ code: 'custom', path: ['metrics', index, 'values'], message: 'Supply one value per method' })
    }
    for (const method of methods) {
      const value = metric.values[method.id]
      if (!Number.isFinite(value) || value < metric.min || value > metric.max) {
        context.addIssue({
          code: 'custom', path: ['metrics', index, 'values', method.id], message: 'Expected a value within the axis',
        })
      }
    }
  }
})

const affiliationMark = z.number().int().positive()

const project = z.strictObject({
  title: text, venue: text, affiliation: z.strictObject({ mark: affiliationMark, name: text }),
  authors: z.array(person.extend({ mark: affiliationMark })).min(1),
  links: z.array(link).min(1),
  teaser: image.extend({ caption: text }),
  tldr: z.strictObject({
    description: text,
    stats: z.array(z.strictObject({ value: z.number(), unit: text, label: text })).length(3),
  }),
  method: image.extend({ caption: text, number: z.number().positive().int() }),
  compare: z.strictObject({ baseline: image, ours: image }),
  results,
  videos: z.strictObject({
    baseline: video, ours: video, duration: z.number().positive(), description: text, captions: asset('vtt'),
    captionsKo: asset('vtt'),
  }),
  viewer: z.strictObject({ preview: image, src: asset('splat') }),
  bibtex,
}).superRefine(({ affiliation, authors }, context) => {
  for (const [index, author] of authors.entries()) {
    if (author.mark !== affiliation.mark) {
      context.addIssue({ code: 'custom', path: ['authors', index, 'mark'], message: 'Expected the affiliation mark' })
    }
  }
})

export const cvSectionIds = ['about', 'news', 'publications', 'software', 'education', 'experience', 'awards', 'service'] as const
const titleLang = z.enum(['en', 'ko']).optional()

const cv = z.strictObject({
  person, headline: text.optional(), role: text.optional(), affiliation: text, bio: text, links: z.array(cvLink).min(1),
  location: text.optional(), description: text.optional(), publicationsNote: text.optional(),
  about: z.strictObject({ label: text, tags: z.array(text).min(1).max(12) }).optional(),
  news: z.array(entry).min(1).optional(),
  publications: z.array(z.strictObject({
    id, title: text, titleLang, authors: z.array(person).min(1), venue: text, venueTag: text.optional(),
    thumbnail: image.optional(), links: z.array(link).min(1), bibtex: bibtex.optional(),
  })).min(1).refine(unique, 'Publication IDs must be unique'),
  software: z.array(z.strictObject({
    title: text, titleLang, description: text, tag: text.optional(), links: z.array(link).min(1),
  })).min(1).optional(),
  education: z.array(entry).min(1), experience: z.array(entry).min(1),
  awards: z.array(entry).min(1).optional(), service: z.array(entry).min(1).optional(),
  sections: z.array(z.enum(cvSectionIds)).refine(ids => new Set(ids).size === ids.length,
    'Section IDs must be unique').optional(),
}).superRefine((data, context) => {
  if (!data.sections) return
  for (const id of cvSectionIds) {
    const listed = data.sections.includes(id)
    if (listed !== (data[id] !== undefined)) {
      context.addIssue({
        code: 'custom', path: ['sections'],
        message: listed ? `Section ${id} is listed but missing from the CV` : `Section ${id} is present but not listed`,
      })
    }
  }
})

const localized = new Set([
  'site', 'home', 'navigation', 'skip', 'theme', 'fontNotice', 'fontLicences', 'project',
  'cv', 'projectSummary', 'cvSummary', 'method', 'results', 'videos', 'viewer', 'bibtex',
  'news', 'publications', 'education', 'experience', 'awards', 'service', 'label', 'ours',
  'baseline', 'play', 'pause', 'scrub', 'failed', 'reduced', 'metrics', 'methods', 'higher',
  'lower', 'table', 'showTable', 'copied', 'description', 'load', 'loading', 'loaded', 'fallback', 'retry',
  'reset', 'canvas', 'instructions', 'title', 'venue', 'affiliation', 'name', 'caption',
  'unit', 'alt', 'detail', 'headline', 'role', 'bio', 'location', 'publicationsNote', 'tag', 'copyright',
  'about', 'software',
])

function checkParity(en: unknown, ko: unknown, path: (string | number)[] = []) {
  const mismatch = () => { throw new Error(`language parity at ${path.join('.') || '$'}`) }
  if (Array.isArray(en)) {
    if (!Array.isArray(ko) || en.length !== ko.length) return mismatch()
    en.forEach((value, index) => checkParity(value, ko[index], [...path, index]))
  } else if (en !== null && typeof en === 'object') {
    if (ko === null || typeof ko !== 'object' || Array.isArray(ko)) return mismatch()
    const expected = en as Record<string, unknown>
    const translated = ko as Record<string, unknown>
    const keys = Object.keys(expected)
    if (keys.length !== Object.keys(translated).length || keys.some(key => !Object.hasOwn(translated, key))) return mismatch()
    keys.forEach(key => checkParity(expected[key], translated[key], [...path, key]))
  } else {
    const key = path.at(-1)
    if (typeof en === 'string' && typeof ko === 'string') {
      if (key === 'date' && en.replace(/(?:now|현재)$/, 'now') === ko.replace(/(?:now|현재)$/, 'now')) return
      if (typeof key === 'string' && localized.has(key) && (key !== 'bibtex' || path[0] === 'sections')) return
      if (typeof key === 'number' && (path.at(-2) === 'details' || (path[0] === 'about' && path[1] === 'tags'))) return
    }
    if (en !== ko) mismatch()
  }
}

const schemas = { ui, project, cv }
type ContentName = keyof typeof schemas

export function parsePair<K extends ContentName>(kind: K, en: unknown, ko: unknown, name: string = kind) {
  const schema = schemas[kind]
  function parse(value: unknown, lang: Lang): z.output<(typeof schemas)[K]> {
    const result = schema.safeParse(value)
    if (!result.success) {
      const issue = result.error.issues[0]
      throw new Error(`content/${name}.${lang}.json:${issue.path.join('.') || '$'}: ${issue.message}`)
    }
    return result.data as z.output<(typeof schemas)[K]>
  }
  const english = parse(en, 'en')
  const korean = parse(ko, 'ko')
  try {
    checkParity(english, korean)
  } catch (error) {
    throw new Error(`content/${name}.ko.json: ${(error as Error).message}`, { cause: error })
  }
  return { en: english, ko: korean }
}

let cachedProject: ReturnType<typeof parsePair<'project'>> | undefined

export const content = {
  ui: parsePair('ui', uiEn, uiKo),
  get project() { return cachedProject ??= parsePair('project', projectEn, projectKo) },
  cv: parsePair('cv', cvEn, cvKo),
}

export type UI = z.infer<typeof ui>
export type Project = z.infer<typeof project>
export type CV = z.infer<typeof cv>
export type Picture = z.infer<typeof image>
