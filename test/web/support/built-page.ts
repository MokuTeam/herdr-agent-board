// The page as a browser gets it (test/web/parts.test.ts runs this in a process of its own): the board's
// own bundle written to files, app.js imported by its address into jsdom, the board handed to it over
// a stand-in for its event stream. Says on stdout, as JSON, what the page showed.
//   bun built-page.ts <dir> <en|ru> [gone|back|picked|dropped|bare|snow]
// `gone`: the board has another build by now, so nothing but app.js is there. `back`: another language
// before the parts are here, then the first one again. `picked`: the first one picked again in Settings
// while the other is on its way. `dropped`: no connection for a moment. `bare`: the seasons are off.
// `snow`: the snow is on, and its part does not come before the connection was lost and is back.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { STRINGS } from '../../../src/core/i18n/strings.ts'
import type { BoardPayload } from '../../../src/core/payload.ts'
import type { Lang } from '../../../src/core/types.ts'
import { createWebBundle } from '../../../src/server/web-bundle.ts'
import { item, payload } from './board.tsx'

const [, , dir = '', lang = 'en', mode] = process.argv
const gone = mode === 'gone'
const ROOT = join(import.meta.dir, '..', '..', '..')
const bundle = await createWebBundle({
  root: ROOT,
  entry: join(ROOT, 'web', 'src', 'main.tsx'),
  texts: {
    all: join(ROOT, 'src', 'core', 'i18n', 'strings.ts'),
    page: join(ROOT, 'web', 'src', 'i18n', 'texts.ts'),
    lang: () => lang as Lang,
  },
  log: text => console.error(text),
})
const other = lang === 'en' ? 'ru' : 'en'
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'app.js'), bundle.js())
const { parts } = JSON.parse(/function BOARD_PAGE\(\)\{return (.*)\}\n/.exec(bundle.js())?.[1] ?? '{}')
const later = [
  ...new Set([...bundle.later(), ...Object.values(parts as Record<string, string[]>).flat()]),
  `texts-first-${other}.json?v=${bundle.build()}`,
  `texts-rest-${other}.json?v=${bundle.build()}`,
]
if (!gone)
  for (const address of later) writeFileSync(join(dir, address.replace(/\?.*$/, '')), String(bundle.file(address)))

const NOW = Date.now()
const data = (in_: string): BoardPayload =>
  payload({
    lang: in_ as Lang,
    items: [
      item({ key: 's1', name: 'Alpha session', category: 'work', column: 'work', status: 'working' }),
      item({
        key: 's2',
        name: 'Beta session',
        category: 'work',
        column: 'me',
        attention: 'question',
        question: 'Ship?',
      }),
    ],
    categories: [
      { id: 'work', title: 'Work', color: '#5856D6', paths: [], auto: false },
    ] as unknown as BoardPayload['categories'],
    todos: { agents: true },
    threads: { rev: 1, needsOwner: 0 },
    calendar: { rev: '1', busy: false, failing: 0, next: null },
    time: { seq: 1, date: '2026-11-23', today: {} },
    backup: { last: NOW - 60_000, problem: null },
    teamRev: 1,
    housekeeping: { memory: true, tabs: false },
  })

const dom = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:12422/',
  pretendToBeVisual: true,
})
const { window } = dom
const g = globalThis as Record<string, unknown>
for (const name of Object.getOwnPropertyNames(window))
  if (!(name in g) || ['navigator', 'Event', 'CustomEvent', 'location', 'fetch'].includes(name))
    Object.defineProperty(g, name, {
      value: (window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    })
const define = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true })
define('window', g)
for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent', 'getComputedStyle'] as const)
  define(name, (window[name] as (...a: unknown[]) => unknown).bind(window))
define('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
define(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
define('scrollBy', () => {})
define('innerWidth', 1600)
define('innerHeight', 900)
window.HTMLCanvasElement.prototype.getContext = () => null
window.Element.prototype.scrollIntoView = () => {}

/** The stream the page opened last: the board goes to the page through it. */
let stream: {
  onopen?: (e: unknown) => void
  onerror?: (e: unknown) => void
  onmessage?: (e: { data: string }) => void
} = {}
define(
  'EventSource',
  class {
    static CLOSED = 2
    readyState = 1
    constructor() {
      const opened = this as typeof stream
      stream = opened
      setTimeout(() => opened.onopen?.({}), 0)
    }
    addEventListener() {}
    close() {}
  },
)
let shown = lang
let line = mode !== 'dropped'
/** The files of the page asked for wait for it. */
let files: Promise<void> = Promise.resolve()
/** The files the scenes of the seasons are made of, by name. */
const scenes = new Set([...(parts.winter ?? []), ...(parts.seasons ?? [])].map(address => address.replace(/\?.*$/, '')))
/** The files of the page asked for, by name; `lost`: the head of the names that do not come. */
const asked: string[] = []
/** The scenes of the seasons among them that it asked for with no card on show yet. */
const early: string[] = []
let lost = mode === 'snow' ? 'part-winter' : ''
/** The languages the page told the board to keep. */
const posted: string[] = []
define('fetch', async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input)
  if (url.startsWith('file:')) {
    const path = fileURLToPath(url.replace(/\?.*$/, ''))
    const name = basename(path)
    asked.push(name)
    if (scenes.has(name) && !document.querySelector('.card')) early.push(name)
    await files
    if (!line || (lost && name.startsWith(lost))) throw new TypeError('Failed to fetch')
    return existsSync(path) ? new Response(readFileSync(path)) : new Response('', { status: 404 })
  }
  if (url.includes('/api/settings') && init?.body) posted.push(JSON.parse(String(init.body)).language)
  return Response.json(url.includes('/api/board') ? data(shown) : { ok: true })
})
const send = () => {
  stream.onmessage?.({ data: JSON.stringify(data(shown)) })
}

const until = async (what: string, done: () => unknown) => {
  for (let i = 0; i < 400; i++) {
    if (done()) return
    await Bun.sleep(10)
  }
  throw new Error(`the page never showed ${what}: ${document.body.textContent?.slice(0, 500)}`)
}

const known = new Set(Object.keys(STRINGS.en).filter(k => k.includes('.')))
const raw = new Set<string>()
/** Keys on show instead of their texts, in the words and in the names of controls. */
function look(): void {
  for (const el of document.querySelectorAll('*')) {
    for (const a of ['title', 'aria-label', 'placeholder', 'alt'])
      if (known.has(el.getAttribute(a) ?? '')) raw.add(el.getAttribute(a) ?? '')
    for (const n of el.childNodes)
      if (n.nodeType === 3 && known.has((n.textContent ?? '').trim())) raw.add((n.textContent ?? '').trim())
  }
}
const isOpen = (id: string) => document.getElementById(id)?.classList.contains('open')
const click = (el: Element | null | undefined) => el?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
const rail = (id: string) => click(document.querySelector(`#nav-rail #${id}`))
const settle = () => Bun.sleep(60)

if (mode === 'bare' || mode === 'snow' || gone)
  localStorage.setItem('board.seasons', JSON.stringify({ choice: mode === 'bare' ? 'off' : 'winter' }))
// By its path: of a file's URL Bun drops the `?v=`, and the parts would import a second app.js.
await import(`${join(dir, 'app.js')}?v=${bundle.build()}`)
send()
await until('its cards', () => document.body.textContent?.includes('Alpha session'))
look()
const first = { panels: !!document.getElementById('cats-sheet'), settings: !!document.getElementById('settings-panel') }

const out: Record<string, unknown> = { first, early }
const comma = () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: ',', bubbles: true }))
const pages = () => [...document.querySelectorAll('#settings-panel .set-tab')]
/** The board in another language, as another computer set it. */
const boardIn = async (to: string) => {
  shown = to
  send()
  await until(`the page in ${to}`, () => document.documentElement.lang === to)
  await settle()
  look()
}
/** Every page of Settings, then every other panel on the rail: which came. */
const everyPanel = async () => {
  comma()
  await until('Settings', () => isOpen('settings-panel'))
  const seen: string[] = ['settings-panel']
  for (let i = 0; i < pages().length; i++) {
    click(pages()[i])
    await settle()
    look()
  }
  for (const id of [...document.querySelectorAll('#nav-rail button[id$="-open"]')].map(b => b.id)) {
    rail(id)
    await settle()
    look()
    // The one before may still be on its way out.
    for (const el of document.querySelectorAll('aside.sheet.open')) if (!seen.includes(el.id)) seen.push(el.id)
  }
  return seen
}
const notes = () => Array.from(document.querySelectorAll('.toast'), el => el.textContent)
if (mode === 'back') {
  await boardIn(other)
  comma()
  await until('Settings', () => isOpen('settings-panel'))
  comma()
  await settle()
  await boardIn(lang)
  out.seen = await everyPanel()
} else if (mode === 'picked') {
  comma()
  await until('Settings', () => isOpen('settings-panel'))
  const select = () =>
    document.querySelector<HTMLSelectElement>(`select[aria-label="${STRINGS[lang as Lang]['set.lang']}"]`)
  for (const page of pages()) {
    if (select()) break
    click(page)
    await settle()
  }
  let go = () => {}
  files = new Promise(resolve => {
    go = resolve
  })
  const shows: unknown[] = []
  for (const to of [other, lang]) {
    const el = select()
    if (!el) throw new Error('no language to pick')
    el.value = to
    el.dispatchEvent(new window.Event('change', { bubbles: true }))
    await settle()
    shows.push(select()?.value)
  }
  go()
  await Bun.sleep(300)
  out.picked = { shows, posted, notes: notes() }
} else if (mode === 'dropped') {
  comma()
  await until('the note', () => notes().length)
  // The language of the board, set on another computer: said once, however many boards come in it.
  shown = other
  for (let i = 0; i < 3; i++) {
    send()
    await settle()
  }
  out.dropped = { notes: notes(), lang: document.documentElement.lang, settings: !!isOpen('settings-panel') }
  line = true
  comma()
  await until('Settings', () => isOpen('settings-panel'))
  await boardIn(other)
} else if (mode === 'bare') {
  out.seen = await everyPanel()
} else if (mode === 'snow') {
  const scene = () => asked.filter(name => scenes.has(name))
  const card = document.querySelector('.card')
  await until('that it asks for the winter', () => scene().length > 1)
  await settle()
  const before = { cards: !!card, asked: scene().length, snow: !!document.querySelector('.snow-layer'), notes: notes() }
  lost = ''
  stream.onerror?.({})
  await settle()
  stream.onopen?.({})
  await until('the snow', () => document.querySelector('.snow-frog'))
  out.snow = { before, same: card === document.querySelector('.card'), on: document.documentElement.dataset.snow }
} else if (gone) {
  localStorage.setItem('board.draft.s1', JSON.stringify({ text: 'half a message', id: 'd1' }))
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: ',', bubbles: true }))
  await until('the note', () => document.querySelector('.toast'))
  await settle()
  await until('that it asks for the winter', () => asked.includes('part-winter.js'))
  await settle()
  out.notes = notes()
  out.draft = JSON.parse(localStorage.getItem('board.draft.s1') ?? '{}').text
  out.settingsPressed = document.querySelector('#nav-rail .on, #nav-rail [aria-current]')?.id
} else {
  // Settings, and Categories right after it, both still on their way: only the one asked for last comes.
  comma()
  await Bun.sleep(0)
  rail('cats-open')
  await until('Categories', () => isOpen('cats-sheet'))
  await until('Settings to be here', () => document.getElementById('settings-panel'))
  await Bun.sleep(700)
  out.hurried = Array.from(document.querySelectorAll('aside.sheet.open'), el => el.id)
  // Every panel of both parts, then the other language with one open.
  out.seen = await everyPanel()
  await boardIn(other)
}
out.asked = asked
out.scenes = asked.filter(name => scenes.has(name))
out.parts = Object.keys(parts)
out.lang = document.documentElement.lang
out.raw = [...raw]
out.boards = document.querySelectorAll('.page').length
console.log(JSON.stringify(out))
process.exit(0)
