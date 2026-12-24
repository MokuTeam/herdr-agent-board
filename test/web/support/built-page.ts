// The page as a browser gets it (test/web/parts.test.ts runs this in a process of its own): the board's
// own bundle written to files, app.js imported by its address into jsdom, the board handed to it over
// a stand-in for its event stream. Says on stdout, as JSON, what the page showed.
//   bun built-page.ts <dir> <en|ru> [gone]
// `gone`: the board has another build by now, so nothing but app.js is there.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { STRINGS } from '../../../src/core/i18n/strings.ts'
import type { BoardPayload } from '../../../src/core/payload.ts'
import type { Lang } from '../../../src/core/types.ts'
import { createWebBundle } from '../../../src/server/web-bundle.ts'
import { item, payload } from './board.tsx'

const [, , dir = '', lang = 'en', gone] = process.argv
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
const later = [
  ...bundle.later(),
  `texts-first-${other}.js?v=${bundle.build()}`,
  `texts-rest-${other}.js?v=${bundle.build()}`,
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
let stream: { onopen?: (e: unknown) => void; onmessage?: (e: { data: string }) => void } = {}
define(
  'EventSource',
  class {
    static CLOSED = 2
    readyState = 1
    constructor() {
      stream = this as typeof stream
    }
    addEventListener() {}
    close() {}
  },
)
let shown = lang
define('fetch', async (input: unknown) => {
  const url = String(input)
  if (url.startsWith('file:')) return new Response('', { status: gone ? 404 : 200 })
  return Response.json(url.includes('/api/board') ? data(shown) : { ok: true })
})
const send = () => {
  stream.onopen?.({})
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

// By its path: of a file's URL Bun drops the `?v=`, and the parts would import a second app.js.
await import(`${join(dir, 'app.js')}?v=${bundle.build()}`)
send()
await until('its cards', () => document.body.textContent?.includes('Alpha session'))
look()
const first = { panels: !!document.getElementById('cats-sheet'), settings: !!document.getElementById('settings-panel') }

const out: Record<string, unknown> = { first }
if (gone) {
  localStorage.setItem('board.draft.s1', JSON.stringify({ text: 'half a message', id: 'd1' }))
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: ',', bubbles: true }))
  await until('the note', () => document.querySelector('.toast'))
  await settle()
  out.note = document.querySelector('.toast')?.textContent
  out.draft = JSON.parse(localStorage.getItem('board.draft.s1') ?? '{}').text
  out.settingsPressed = document.querySelector('#nav-rail .on, #nav-rail [aria-current]')?.id
} else {
  // Settings, and Categories right after it, both still on their way: only the one asked for last comes.
  const comma = () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: ',', bubbles: true }))
  comma()
  await Bun.sleep(0)
  rail('cats-open')
  await until('Categories', () => isOpen('cats-sheet'))
  await until('Settings to be here', () => document.getElementById('settings-panel'))
  await Bun.sleep(700)
  out.hurried = Array.from(document.querySelectorAll('aside.sheet.open'), el => el.id)
  // Every panel of both parts, then the other language with them open.
  comma()
  await until('Settings', () => isOpen('settings-panel'))
  const seen: string[] = ['settings-panel']
  const pages = () => [...document.querySelectorAll('#settings-panel .set-tab')]
  const visit = async () => {
    for (let i = 0; i < pages().length; i++) {
      click(pages()[i])
      await settle()
      look()
    }
  }
  await visit()
  for (const id of [...document.querySelectorAll('#nav-rail button[id$="-open"]')].map(b => b.id)) {
    rail(id)
    await settle()
    look()
    // The one before may still be on its way out.
    for (const el of document.querySelectorAll('aside.sheet.open')) if (!seen.includes(el.id)) seen.push(el.id)
  }
  out.seen = seen
  shown = other
  send()
  await until('the other language', () => document.documentElement.lang === other)
  await settle()
  look()
  out.lang = document.documentElement.lang
}
out.raw = [...raw]
out.boards = document.querySelectorAll('.page').length
console.log(JSON.stringify(out))
process.exit(0)
