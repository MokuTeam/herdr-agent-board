// What the page loads at once and what later (#1451, src/server/page-parts.ts): the size of the first
// load, what stands in it, its texts, and the addresses that tie a part to the app.js it was built with.
import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { type Dictionary, STRINGS } from '../../src/core/i18n/strings.ts'
import type { Lang, Translator, Vars } from '../../src/core/types.ts'
import type { RouteContext } from '../../src/server/http.ts'
import { buildPage, keysIn } from '../../src/server/page-parts.ts'
import { staticRoute } from '../../src/server/routes/static.ts'
import { createWebBundle, type WebBundle } from '../../src/server/web-bundle.ts'
import { archiveNotes } from '../../web/src/models/archive-view.ts'

/**
 * The most app.js may weigh as a browser gets it (gzip), in either language: 444 KB when this was
 * written, 536 KB before the scenes of the seasons left it (#1460), 843 KB before the split. Over it?
 * Something opened rarely belongs in a part (web/src/parts/), or its texts are asked for from app.js;
 * raise the limit only for what every page needs at once.
 */
const FIRST_LOAD = 465_000

const ROOT = join(import.meta.dir, '..', '..')
const WEB = join(ROOT, 'web')
const LANGS = ['en', 'ru'] as const
/** What tells a browser that a file never changes under its address. */
const KEPT = 'private, max-age=31536000, immutable'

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

/** The files of each part, as app.js has them. */
const partsOf = () =>
  (
    JSON.parse(/function BOARD_PAGE\(\)\{return (.*)\}\n/.exec(page.js())?.[1] ?? '{}') as {
      parts: Record<string, string[]>
    }
  ).parts
/** Everything the page may ask for after app.js, a season's parts too. */
const everyFile = () => [...new Set([...page.later(), ...Object.values(partsOf()).flat()])]
const named = (name: string) => everyFile().find(address => address.startsWith(`${name}.js`)) ?? ''
const sourcesOf = (map: string) =>
  (JSON.parse(map) as { sources: string[] }).sources.map(s =>
    s.replaceAll('\\', '/').replace(/^.*?(?=(web|src)\/)/, ''),
  )
/** What a file of texts carries. */
const textsIn = (address: string) => JSON.parse(String(page.file(address))) as Partial<Record<Lang, Dictionary>>
const firstTexts = (of: Lang) => textsIn(`texts-first-${of}.json?v=${page.build()}`)[of] ?? {}

describe('the board’s own page', () => {
  test('the first load keeps to its size, in either language', () => {
    for (lang of LANGS) expect([lang, gzipSync(page.js()).length < FIRST_LOAD]).toEqual([lang, true])
  })

  test('the board, its cards, a card’s chat and the threads come at once; Settings and the other panels later', () => {
    const now = sourcesOf(page.map())
    for (const name of ['Board', 'Card', 'sheet/Sheet', 'sheet/Thread', 'sheet/Composer', 'threads/ThreadsPanel'])
      expect(now).toContain(`web/src/components/${name}.tsx`)
    const picks = 'web/src/parts/lane-choices.ts'
    expect(now).not.toContain(picks)
    expect(sourcesOf(String(page.file('part-lane-choices.js.map')))).toContain(picks)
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
      const [now, rest] = [textsIn(`texts-first-${lang}.json?v=${page.build()}`), textsIn(named(`texts-rest-${lang}`))]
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

  test('a reason the board names by its key has its text at once: the archive’s log goes to app.js as it is', () => {
    // Every key of the archive's that the board's own code keeps without putting it into words.
    const kept = new Set<string>()
    for (const name of ['src/core/archive.ts', 'src/services/archive.ts'])
      for (const m of readFileSync(join(ROOT, name), 'utf8').matchAll(/(?<!\bt(?:r)?\()'(archive\.(?:why|err)\.\w+)'/g))
        kept.add(m[1] ?? '')
    expect([...kept]).toEqual(expect.arrayContaining(['archive.why.draft', 'archive.err.noTranscript']))
    for (const of of LANGS) {
      const now = firstTexts(of)
      const every = [...kept, ...Object.keys(STRINGS[of]).filter(k => k.startsWith('archive.why.'))]
      expect([of, every.filter(k => !(k in now))]).toEqual([of, []])
      // As a toast says it (models/archive-view.ts), with nothing but the first texts.
      const say = (key: string, vars: Vars = {}) =>
        String(now[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''))
      const t: Translator = Object.assign(say, { lang: of })
      const log = every.map((why, i) => ({ key: `s${i}`, name: 'Alpha', at: 2, result: 'kept', why }))
      const { toasts } = archiveNotes(log, new Set(), () => undefined, t)
      expect([toasts.length, toasts.filter(x => x.includes('archive.'))]).toEqual([every.length, []])
    }
  })

  test('the scenes of the seasons are parts, and no page names them ahead; what decides on them comes at once (#1460)', () => {
    const now = sourcesOf(page.map())
    const shared = /^part-(\w+)/.exec(partsOf().winter?.[1] ?? '')?.[1] ?? ''
    const has = (part: string, file: string) => sourcesOf(String(page.file(`part-${part}.js.map`))).includes(file)
    for (const [part, file] of [
      ['winter', 'components/SnowCanvas.tsx'],
      ['winter', 'components/IcicleRenderer.ts'],
      ['winter', 'components/SnowYard.ts'],
      ['winter', 'models/snow.ts'],
      ['winter', 'models/icicles.ts'],
      ['seasons', 'components/OutdoorCanvas.tsx'],
      ['seasons', 'components/SkyPainter.ts'],
      ['seasons', 'models/season-particles.ts'],
      [shared, 'components/season-engine.ts'],
      [shared, 'components/SnowFrog.tsx'],
    ] as const)
      expect([file, now.includes(`web/src/${file}`), has(part, `web/src/${file}`)]).toEqual([file, false, true])
    for (const file of ['SeasonLayer', 'TreeCorner', 'TreeWindow', 'FrogFigure'])
      expect(now).toContain(`web/src/components/${file}.tsx`)
    // A phone's page has its service worker keep what it names (core/pwa.ts).
    for (const own of [partsOf().winter, partsOf().seasons]) {
      expect(own?.length).toBe(2)
      for (const address of own ?? []) expect([address, page.later().includes(address)]).toEqual([address, false])
    }
  })

  test('the source map of a part finds its code, whatever the files it imports are called (#1460)', () => {
    const code = String(page.file(partsOf().winter?.[0] ?? ''))
    const map = new SourceMap(JSON.parse(String(page.file('part-winter.js.map'))))
    const words = 'snow-heaps away'
    const at = code.indexOf(words) - 1
    const line = code.slice(0, at).split('\n').length - 1
    const from = map.findEntry(line, at - (code.lastIndexOf('\n', at) + 1)) as {
      originalLine: number
      originalColumn: number
    }
    const source = readFileSync(join(WEB, 'src', 'components', 'SnowCanvas.tsx'), 'utf8').split('\n')
    expect(source[from.originalLine]?.slice(from.originalColumn)).toStartWith(`"${words}"`)
  })

  test('no page prefetches the grouped lane preferences, in either language', () => {
    for (lang of LANGS) {
      const address = named('part-lane-choices')
      expect(address).toBeTruthy()
      expect(page.later()).not.toContain(address)
    }
  })

  test('the phone attachment picker loads only on demand (#1774)', () => {
    const file = named('part-paste-picture')
    expect(file).toBeTruthy()
    expect(page.later()).not.toContain(file)
    expect(sourcesOf(page.map())).not.toContain('web/src/models/clipboard-image.ts')
    expect(sourcesOf(String(page.file('part-paste-picture.js.map')))).toContain('web/src/models/clipboard-image.ts')
  })

  test('app.js knows the files of each part, the one two parts share too', () => {
    const parts = partsOf()
    expect(Object.keys(parts).sort()).toEqual([
      'lane-choices',
      'panels',
      'paste-picture',
      'seasons',
      'settings',
      'winter',
    ])
    // Bun has app.js preload what a part imports, by a list of its own: no name there may be another one.
    const code = [page.js(), ...Object.values(parts).flatMap(own => own.map(address => String(page.file(address))))]
    for (const [address] of code.join('\n').matchAll(/part-[\w-]+\.js\?v=[\w-]+/g))
      expect(everyFile()).toContain(address)
    for (const name of Object.keys(parts)) {
      const own = named(`part-${name}`)
      const from = Array.from(String(page.file(own)).matchAll(/from"\.\/(part-[^"]+)"/g), m => m[1] ?? '')
      expect([name, parts[name]]).toEqual([name, [own, ...from]])
    }
  })

  test('a part imports app.js by the very address the page asks for it by: under another it would run twice', () => {
    for (const name of Object.keys(partsOf()).map(part => `part-${part}`)) {
      const from = Array.from(String(page.file(named(name))).matchAll(/from"\.\/([^"]+)"/g), m => m[1])
      expect(from).toContain(`app.js?v=${page.build()}`)
      for (const address of from) expect([`app.js?v=${page.build()}`, ...everyFile()]).toContain(address ?? '')
    }
  })

  test('served by its whole address, or not at all: a page of another build gets no part of this one', async () => {
    const { handle } = staticRoute(WEB, page)
    const ask = async (path: string) =>
      (await handle(new Request(`http://board/${path}`), {
        path: `/${path.replace(/\?.*/, '')}`,
      } as RouteContext)) as Response
    const get = async (path: string) => (await ask(path)).status
    // It never changes under that address, so a part that came is there for its import() without the board.
    const kept = async (path: string) => (await ask(path)).headers.get('cache-control')
    for (const address of everyFile()) expect([address, await kept(address)]).toEqual([address, KEPT])
    expect([await kept(`app.js?v=${page.build()}`), await kept('app.js')]).toEqual(['no-cache', 'no-cache'])
    for (const address of [...everyFile(), `texts-first-ru.json?v=${page.build()}`]) {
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
    put('texts.ts', 'export const STRINGS = BOARD_PAGE().texts')
    put('t.js', "import { STRINGS } from './strings.ts'\nexport const t = k => STRINGS.en?.[k]\n")
    put('part.js', "import { t } from './t.js'\nexport const later = t('a.later')\n")
    put('app.js', "import { t } from './t.js'\nconsole.log(t('a.now'), t('a.only'), import('./part.js'))\n")
    const entry = join(root, 'web', 'app.js')
    const texts = { all: join(root, 'web', 'strings.ts'), page: join(root, 'web', 'texts.ts') }
    const log = (text: string) => {
      throw new Error(text)
    }
    const bundle = () => createWebBundle({ root, entry, texts: { ...texts, lang: () => lang }, log })
    /** The build and every address that names it; `rule`: as another page-parts.ts would make them. */
    const addresses = async (rule?: number) => {
      const made = await buildPage(entry, root, texts, log, rule)
      return [`app.js?v=${made?.build}`, ...[...(made?.files.keys() ?? [])].filter(name => name.includes('?v='))]
    }
    return { root, put, bundle, addresses }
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

  test('the same sources by another rule have other addresses, all of them (#1460)', async () => {
    const { root, addresses } = site()
    try {
      const now = await addresses()
      expect(now.map(address => address.replace(/\?.*/, '')).sort()).toEqual([
        'app.js',
        'part-part.js',
        'texts-first-en.json',
        'texts-first-ru.json',
        'texts-rest-en.json',
        'texts-rest-ru.json',
      ])
      expect(await addresses()).toEqual(now)
      const other = await addresses(-1)
      expect([other.length, other.filter(address => now.includes(address))]).toEqual([now.length, []])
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
      expect(String(made.file(made.later()[1] ?? ''))).toBe('{"ru":{"a.later":"L"}}')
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
