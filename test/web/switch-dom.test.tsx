// The switch window on a real DOM (jsdom, #1119, hooks/useSwitch.ts with components/fork/SwitchPop.tsx):
// it opens from where it was asked with the focus in it and Escape gives the focus back, as the board's
// other windows; what it asks the route; a refusal and the outcome in it, "Move anyway" as the same move
// with allowCut; a window closed while the move runs gets its answer as a toast; Give up goes by the
// card's key and holds the card as given up until the board drops the move. The route is a fake fetch.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { Item } from '../../src/core/types.ts'
import type { Switcher } from '../../web/src/hooks/useSwitch.ts'
import type { BoardAction } from '../../web/src/state/board-ui.ts'
import { board, item, payload } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let useSwitch: typeof import('../../web/src/hooks/useSwitch.ts').useSwitch
let SwitchPop: typeof import('../../web/src/components/fork/SwitchPop.tsx').SwitchPop
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let gaveUpMoves: typeof import('../../web/src/state/switch-gave-up.ts').gaveUpMoves

const dom = new JSDOM('<!doctype html><html><body><button id="from">More</button><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const g = globalThis as Record<string, unknown>
const win = dom.window as unknown as Record<string, unknown> & typeof globalThis
const NAMES = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLFormElement',
  'Element',
  'Node',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'FormData',
  'matchMedia',
  'addEventListener',
  'removeEventListener',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'innerWidth',
  'innerHeight',
  'fetch',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const set = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true })

/** What the fake route was asked, and its answers in turn (a function: answered when the test says). */
let asked: [string, Record<string, unknown>][] = []
let answers: (Response | (() => Promise<Response>))[] = []
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

beforeAll(async () => {
  for (const k of NAMES) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLFormElement',
    'Element',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'FormData',
  ])
    set(k, win[k])
  set('addEventListener', dom.window.addEventListener.bind(dom.window))
  set('removeEventListener', dom.window.removeEventListener.bind(dom.window))
  set('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window))
  set('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window))
  set('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }))
  set('innerWidth', 1200)
  set('innerHeight', 800)
  set('fetch', async (path: string, init: RequestInit) => {
    asked.push([path, JSON.parse(String(init.body))])
    const next = answers.shift()
    if (!next) throw new Error(`no answer for ${path}`)
    return typeof next === 'function' ? next() : next
  })
  set('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  ;({ useSwitch } = await import('../../web/src/hooks/useSwitch.ts'))
  ;({ SwitchPop } = await import('../../web/src/components/fork/SwitchPop.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ gaveUpMoves } = await import('../../web/src/state/switch-gave-up.ts'))
})

afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  asked = []
  answers = []
  gaveUpMoves.set(new Map())
})

const NAME = 'Счёт 50% x'
const CLAUDE = item({ key: 'k1', name: NAME, agent: 'claude', session: 'k1', pane: 'w1:p1', cwd: '/w' })
const PROFILES = [
  { id: 'default', title: 'Personal', color: '#007AFF', hidden: false },
  { id: 'work', title: 'Work', color: '#FF9500', hidden: false },
]

/** The window's hook on a board of `items`; what it dispatched and toasted. */
async function mount(items: Item[] = [CLAUDE], extra: Record<string, unknown> = {}) {
  const sw: { now: Switcher | null } = { now: null }
  const actions: BoardAction[] = []
  const toasts: [string, boolean][] = []
  function Harness() {
    const s = useSwitch()
    sw.now = s
    return s.hidden ? null : <SwitchPop switcher={s} />
  }
  const draw = async (shown: Item[]) => {
    const value = board({
      data: payload({ items: shown, ...extra }),
      dispatch: a => void actions.push(a),
      toast: (text, error) => void toasts.push([String(text), error === true]),
    })
    await act(async () =>
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={value}>
            <Harness />
          </BoardContext.Provider>
        </I18nProvider>,
      ),
    )
  }
  root = createRoot(document.getElementById('root') as HTMLElement)
  await draw(items)
  const from = document.getElementById('from') as HTMLButtonElement
  const show = async (key = 'k1') => {
    from.focus()
    await act(async () => sw.now?.show(key, from))
  }
  const pop = () => document.getElementById('switch-pop')
  const field = <T extends Element>(name: string) => pop()?.querySelector(`[name="${name}"]`) as T | null
  const buttons = () => [...(pop()?.querySelectorAll('button') ?? [])].map(b => b.textContent?.trim())
  const press = async (label: string) => {
    const b = [...(pop()?.querySelectorAll('button') ?? [])].find(x => x.textContent?.trim() === label)
    if (!b) throw new Error(`no button ${label}: ${buttons().join(', ')}`)
    await act(async () => {
      b.click()
      await new Promise(r => setTimeout(r, 0))
    })
  }
  const pressEscape = async () =>
    act(
      async () => void window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    )
  /** Closed: asked to go (it fades out on its spring, then leaves the page). */
  const closed = () => sw.now?.open === false
  const lines = (role: string) => [...(pop()?.querySelectorAll(`[role="${role}"] li`) ?? [])].map(li => li.textContent)
  return { sw, actions, toasts, draw, from, show, pop, field, buttons, press, pressEscape, lines, closed }
}

test('it opens with the focus on what to type, Escape closes it and gives the focus back where it was asked', async () => {
  const s = await mount()
  await s.show()
  expect(s.pop()?.getAttribute('role')).toBe('dialog')
  expect(document.activeElement).toBe(s.field('model'))
  await s.pressEscape()
  expect(s.closed()).toBe(true)
  expect(document.activeElement).toBe(s.from)
  // Gone from the page once its spring rests.
  await act(async () => void (await new Promise(r => setTimeout(r, 1500))))
  expect(s.pop()).toBeNull()
  // Asked again from the same place while open: it closes, as the board's other windows.
  await s.show()
  expect(s.closed()).toBe(false)
  await s.show()
  expect(s.closed()).toBe(true)
})

test('a refusal for agy’s view in the window; Move anyway is the same move with allowCut; moved: its lines, focus on Close', async () => {
  const s = await mount()
  answers = [
    reply(409, { ok: false, error: 'Refused: too big for agy', allowCut: true }),
    reply(200, { ok: true, to: 'k9', text: 'Moved to agy\nNot carried: 1 image' }),
  ]
  await s.show()
  const model = s.field<HTMLInputElement>('model')
  if (model) model.value = 'gemini-3-pro'
  await s.press('Switch to agy')
  expect(asked).toEqual([['/api/session/k1/switch', { to: 'agy', model: 'gemini-3-pro' }]])
  expect(s.lines('alert')).toEqual(['Refused: too big for agy'])
  expect(s.buttons()).toEqual(['Cancel', 'Move anyway', 'Switch to agy'])
  await s.press('Move anyway')
  expect(asked[1]).toEqual(['/api/session/k1/switch', { to: 'agy', model: 'gemini-3-pro', allowCut: true }])
  expect(s.lines('status')).toEqual(['Moved to agy', 'Not carried: 1 image'])
  expect(s.buttons()).toEqual(['Close'])
  expect(document.activeElement?.textContent?.trim()).toBe('Close')
  // The card says it is switching while it is asked, and no more after.
  expect(s.actions).toEqual([
    { type: 'busy', key: 'k1', label: 'Switching…' },
    { type: 'busy', key: 'k1', label: null },
    { type: 'busy', key: 'k1', label: 'Switching…' },
    { type: 'busy', key: 'k1', label: null },
  ])
  expect(s.toasts).toEqual([])
})

test('closed while the move runs: its answer comes as a toast, refused as an error', async () => {
  const s = await mount()
  let answer: (r: Response) => void = () => {}
  answers = [() => new Promise<Response>(r => (answer = r))]
  await s.show()
  await s.press('Switch to agy')
  await s.pressEscape()
  expect(s.closed()).toBe(true)
  await act(async () => {
    answer(reply(409, { ok: false, error: 'Refused: x\nThe source is awake again' }))
    await new Promise(r => setTimeout(r, 0))
  })
  expect(s.toasts).toEqual([['Refused: x\nThe source is awake again', true]])
  answers = [() => new Promise<Response>(r => (answer = r))]
  await s.show()
  await s.press('Switch to agy')
  await s.pressEscape()
  await act(async () => {
    answer(reply(200, { ok: true, text: 'Moved to agy' }))
    await new Promise(r => setTimeout(r, 0))
  })
  expect(s.toasts.at(-1)).toEqual(['Moved to agy', false])
  expect(asked.length).toBe(2)
})

test('to Claude Code from an agy card: the profile picked goes as claude:<id>, trust when ticked; none picked, the service picks', async () => {
  const agy = item({ key: 'a1', name: NAME, agent: 'agy', session: 'a1', pane: 'w1:p2', cwd: '/w' })
  const s = await mount([agy], { profiles: PROFILES })
  answers = [reply(200, { ok: true, text: 'Moved' }), reply(200, { ok: true, text: 'Moved' })]
  await s.show('a1')
  const pick = s.field<HTMLSelectElement>('profile')
  expect(document.activeElement).toBe(pick)
  await act(async () => {
    if (pick) pick.value = 'work'
    pick?.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  const trust = s.field<HTMLInputElement>('trust')
  expect(trust?.checked).toBe(false)
  trust?.click()
  await s.press('Switch to Claude Code')
  expect(asked[0]).toEqual(['/api/session/a1/switch', { to: 'claude:work', trust: true }])
  await s.pressEscape()
  await s.show('a1')
  await s.press('Switch to Claude Code')
  expect(asked[1]).toEqual(['/api/session/a1/switch', { to: 'claude' }])
})

test('Give up by the card’s key: the card counts as given up until the board drops its move; refused, it does not', async () => {
  const kept = item({
    key: 'k1',
    name: NAME,
    agent: 'claude',
    session: 'k1',
    pane: null,
    switching: { to: 'agy', phase: 'committing', at: 1, kept: { why: 'kept' } },
  })
  const s = await mount([kept])
  answers = [reply(409, { ok: false, error: 'under way' }), reply(200, { ok: true, gaveUp: true, text: 'Gave up' })]
  await act(async () => s.sw.now?.giveUp('k1'))
  expect([s.toasts, gaveUpMoves.get().has('k1')]).toEqual([[['under way', true]], false])
  await act(async () => s.sw.now?.giveUp('k1'))
  expect(asked.map(([path, body]) => [path, body])).toEqual([
    ['/api/session/k1/switch', { giveUp: true }],
    ['/api/session/k1/switch', { giveUp: true }],
  ])
  expect([s.toasts.at(-1), s.sw.now?.gaveUp('k1')]).toEqual([['Gave up', false], true])
  // A board still showing the kept move keeps it given up; the one without it lets it go.
  await s.draw([kept])
  expect(gaveUpMoves.get().has('k1')).toBe(true)
  const { switching: _, ...settled } = kept
  await s.draw([settled])
  expect(gaveUpMoves.get().has('k1')).toBe(false)
})
