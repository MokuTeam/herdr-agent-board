// What the page loads at once and what later (#1451, src/server/page-parts.ts): the size of the first
// load, what stands in it, its texts, and the addresses that tie a part to the app.js it was built with.
import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { type Dictionary, STRINGS } from '../../src/core/i18n/strings.ts'
import type { Lang } from '../../src/core/types.ts'
import type { RouteContext } from '../../src/server/http.ts'
import { keysIn } from '../../src/server/page-parts.ts'
import { staticRoute } from '../../src/server/routes/static.ts'
import { createWebBundle, type WebBundle } from '../../src/server/web-bundle.ts'

/**
 * The most app.js may weigh as a browser gets it (gzip), in either language: 532 KB when this was
 * written, 843 KB before the split. Over it? Something opened rarely belongs in a part
 * (web/src/parts/), or its texts are asked for from app.js; raise the limit only for what every page
 * needs at once.
 */
const FIRST_LOAD = 560_000

const ROOT = join(import.meta.dir, '..', '..')
const WEB = join(ROOT, 'web')
const LANGS = ['en', 'ru'] as const

let lang: Lang = 'en'
let page: WebBundle
beforeAll(async () => {
  page = await createWebBundle({
    root: ROOT,
    entry: join(WEB, 'src', 'main.tsx'),
    texts: {
      all: join(ROOT, 'src', 'core', 'i18n', 'strings.ts'),
      page: join(WEB, 'src', 'i18n', 'texts.ts'),
      lang: () => lang,
    },
    log: text => {
      throw new Error(text)
    },
  })
})

const named = (name: string) => page.later().find(address => address.startsWith(`${name}.js?`)) ?? ''
const sourcesOf = (map: string) =>
  (JSON.parse(map) as { sources: string[] }).sources.map(s =>
    s.replaceAll('\\', '/').replace(/^.*?(?=(web|src)\/)/, ''),
  )
/** What a file of texts carries. */
const textsIn = (address: string) =>
  JSON.parse(String(page.file(address)).replace(/^export default /, '')) as Partial<Record<Lang, Dictionary>>

describe('the board’s own page', () => {
  test('the first load keeps to its size, in either language', () => {
    for (lang of LANGS) expect([lang, gzipSync(page.js()).length < FIRST_LOAD]).toEqual([lang, true])
  })

  test('the board, its cards, a card’s chat and the threads come at once; Settings and the other panels later', () => {
    const now = sourcesOf(page.map())
    for (const name of ['Board', 'Card', 'sheet/Sheet', 'sheet/Thread', 'sheet/Composer', 'threads/ThreadsPanel'])
      expect(now).toContain(`web/src/components/${name}.tsx`)
    const settings = sourcesOf(String(page.file('part-settings.js.map')))
    const panels = sourcesOf(String(page.file('part-panels.js.map')))
    for (const name of [
      'settings/SettingsPanel',
      'devices/DevicesPanel',
      'mokupilot/MokupilotPanel',
      'access/AccessPanel',
    ])
      expect(
        [name, now, settings].map(x => (typeof x === 'string' ? x : x.includes(`web/src/components/${name}.tsx`))),
      ).toEqual([name, false, true])
    for (const name of ['team/TeamPanel', 'calendar/CalendarPanel', 'spend/SpendPanel', 'time/TimePanel'])
      expect(
        [name, now, panels].map(x => (typeof x === 'string' ? x : x.includes(`web/src/components/${name}.tsx`))),
      ).toEqual([name, false, true])
    expect(now).not.toContain('src/core/i18n/strings.ts')
  })

  test('app.js has the texts it asks for in the board’s language, the rest of them come with the first part', () => {
    for (lang of LANGS) {
      const [now, rest] = [textsIn(`texts-first-${lang}.js?v=${page.build()}`), textsIn(named(`texts-rest-${lang}`))]
      expect(page.js()).toContain(JSON.stringify(now))
      expect(Object.keys(now[lang] ?? {})).toContain('error.reload')
      expect(Object.keys(rest[lang] ?? {})).toContain('hk.about')
      // Together every text there is, each once.
      const all = [...Object.entries(now[lang] ?? {}), ...Object.entries(rest[lang] ?? {})]
      expect(all.length).toBe(Object.keys(STRINGS[lang]).length)
      expect(Object.fromEntries(all)).toEqual(STRINGS[lang])
    }
    lang = 'ru'
    expect(page.js()).not.toContain(STRINGS.en['error.partUpdated'] ?? '')
    lang = 'en'
  })

  test('a part imports app.js by the very address the page asks for it by: under another it would run twice', () => {
    for (const name of ['part-settings', 'part-panels']) {
      const from = Array.from(String(page.file(named(name))).matchAll(/from"\.\/([^"]+)"/g), m => m[1])
      expect(from).toContain(`app.js?v=${page.build()}`)
      for (const address of from) expect([`app.js?v=${page.build()}`, ...page.later()]).toContain(address ?? '')
    }
  })

  test('served by its whole address, or not at all: a page of another build gets no part of this one', async () => {
    const { handle } = staticRoute(WEB, page)
    const get = async (path: string) =>
      (
        (await handle(new Request(`http://board/${path}`), {
          path: `/${path.replace(/\?.*/, '')}`,
        } as RouteContext)) as Response
      ).status
    for (const address of [...page.later(), `texts-first-ru.js?v=${page.build()}`]) {
      const name = address.replace(/\?.*/, '')
      expect([name, await get(address), await get(`${name}?v=before`), await get(name)]).toEqual([name, 200, 404, 404])
    }
    // The devtools ask for a map by the name the part gives it; app.js is there whatever build is named.
    expect([await get('part-settings.js.map'), await get('app.js?v=before'), await get('app.js')]).toEqual([
      200, 200, 200,
    ])
  })
})

describe('any page', () => {
  /** A page of two files, one loaded later, with two languages. */
  function site() {
    const root = mkdtempSync(join(tmpdir(), 'page-parts-'))
    const put = (name: string, text: string) => writeFileSync(join(root, 'web', name), text)
    mkdirSync(join(root, 'web'))
    put(
      'strings.ts',
      "export const STRINGS = { en: { 'a.now': 'Now', 'a.later': 'Later', 'a.only': 'Only' }, ru: { 'a.now': 'N', 'a.later': 'L' } }",
    )
    put('texts.ts', 'export const STRINGS = BOARD_TEXTS().texts')
    put('t.js', "import { STRINGS } from './strings.ts'\nexport const t = k => STRINGS.en?.[k]\n")
    put('part.js', "import { t } from './t.js'\nexport const later = t('a.later')\n")
    put('app.js', "import { t } from './t.js'\nconsole.log(t('a.now'), t('a.only'), import('./part.js'))\n")
    const bundle = () =>
      createWebBundle({
        root,
        entry: join(root, 'web', 'app.js'),
        texts: { all: join(root, 'web', 'strings.ts'), page: join(root, 'web', 'texts.ts'), lang: () => lang },
        log: text => {
          throw new Error(text)
        },
      })
    return { root, put, bundle }
  }

  test('a change in the page, in a part or in a text alone gives new addresses, and the version moves', async () => {
    const { root, put, bundle } = site()
    try {
      const made = await bundle()
      const seen = [[made.version(), ...made.later()]]
      for (const [name, text] of [
        ['app.js', "import { t } from './t.js'\nconsole.log(t('a.now'), 'and', t('a.only'), import('./part.js'))\n"],
        ['strings.ts', "export const STRINGS = { en: { 'a.now': 'Now', 'a.later': 'Then' }, ru: {} }"],
      ] as const) {
        put(name, text)
        await made.rebuild()
        seen.push([made.version(), ...made.later()])
      }
      expect(seen.map(s => s.length)).toEqual([3, 3, 3])
      expect(new Set(seen.flat()).size).toBe(9)
      put('part.js', 'export const later = 2\n')
      const before = made.later()[0]
      await made.rebuild()
      expect(made.later()[0]).not.toBe(before)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a text the language does not have comes in English', async () => {
    const { root, bundle } = site()
    lang = 'ru'
    try {
      const made = await bundle()
      expect(made.js()).toContain('{"ru":{"a.now":"N"},"en":{"a.only":"Only"}}')
      expect(String(made.file(made.later()[1] ?? ''))).toBe('export default {"ru":{"a.later":"L"}}\n')
    } finally {
      lang = 'en'
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('the keys a script asks for: whole, or by the head of a template', () => {
  const keys = ['col.work', 'col.me', 'error.reload', 'time.err.map', 'spend.title']
  expect([...keysIn('t(`col.$' + "{column}`),t('error.reload')", keys)]).toEqual(['col.work', 'col.me', 'error.reload'])
  expect([...keysIn('t("time.err.map.more")', keys)]).toEqual([])
})
