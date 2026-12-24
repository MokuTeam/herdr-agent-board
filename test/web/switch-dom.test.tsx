// The switch window on a real DOM (jsdom, #1119, hooks/useSwitch.ts with components/fork/SwitchPop.tsx):
// it opens from where it was asked with the focus in it and Escape gives the focus back, as the board's
// other windows; what it asks the route; a refusal and the outcome in it, "Move anyway" as the same move
// with allowCut; a window closed while the move runs gets its answer as a toast; Give up goes by the
// card's key and holds the card as given up until the board drops the move. The route is a fake fetch.
// What the follow-up review asked (points 4, 5, 8, 9, 10, 12): a move on its way holds its own card's
// window only; no answer of the board's is said so and offers no second try; the focus after an answer
// is where the next step is; Give up asks once; a kept answer grays Switch; the card's Give up on the
// board goes by its key.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory, BoardDevice } from '../../src/core/payload.ts'
import type { Item } from '../../src/core/types.ts'
import type { Switcher } from '../../web/src/hooks/useSwitch.ts'
import { knowDevices } from '../../web/src/models/devices.ts'
import { SETTLE_MS } from '../../web/src/models/stop-guard.ts'
import type { BoardAction } from '../../web/src/state/board-ui.ts'
import { board, item, payload } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let useSwitch: typeof import('../../web/src/hooks/useSwitch.ts').useSwitch
let SwitchPop: typeof import('../../web/src/components/fork/SwitchPop.tsx').SwitchPop
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let gaveUpMoves: typeof import('../../web/src/state/switch-gave-up.ts').gaveUpMoves
let giveUpArmed: typeof import('../../web/src/state/switch-gave-up.ts').giveUpArmed
let Board: typeof import('../../web/src/components/Board.tsx').Board
let stopAllSprings: typeof import('../../web/src/models/spring.ts').stopAllSprings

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
  'getSelection',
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
  set('getSelection', dom.window.getSelection.bind(dom.window))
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
  ;({ gaveUpMoves, giveUpArmed } = await import('../../web/src/state/switch-gave-up.ts'))
  ;({ Board } = await import('../../web/src/components/Board.tsx'))
  ;({ stopAllSprings } = await import('../../web/src/models/spring.ts'))
  // A loop another file left running holds the shared one: the springs here would never rest.
  stopAllSprings()
})

// The springs share one frame loop in a module the files after this one import too: a frame asked of
// this window, which closes, would hold that loop for them (as phone-card-window and sheet-compact-dom).
afterAll(() => {
  stopAllSprings()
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
  stopAllSprings()
  asked = []
  answers = []
  gaveUpMoves.set(new Map())
  giveUpArmed.set(new Map())
})

const t = translator('en')
const NAME = 'Счёт 50% x'
const CLAUDE = item({ key: 'k1', name: NAME, agent: 'claude', session: 'k1', pane: 'w1:p1', cwd: '/w' })
const OTHER = item({ key: 'k2', name: 'Другая 50%', agent: 'claude', session: 'k2', pane: 'w1:p2', cwd: '/w' })
const KEPT = item({
  key: 'k1',
  name: NAME,
  agent: 'claude',
  session: 'k1',
  pane: null,
  switching: { to: 'agy', phase: 'committing', at: 1, kept: { why: 'kept' } },
})
const tick = () => new Promise(r => setTimeout(r, 0))
const PROFILES = [
  { id: 'default', title: 'Personal', color: '#007AFF', hidden: false },
  { id: 'work', title: 'Work', color: '#FF9500', hidden: false },
]

const CATEGORIES: BoardCategory[] = [
  { id: 'other', title: 'Other', color: '#8E8E93', colorName: 'gray', paths: [], configured: true, fallback: true },
]
const wait = (ms: number) => act(async () => void (await new Promise(r => setTimeout(r, ms))))

/** The window's hook on a board of `items` (with the board's cards: `cards`); what it dispatched and toasted. */
async function mount(items: Item[] = [CLAUDE], extra: Record<string, unknown> = {}, cards = false) {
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
            {cards && <Board onGiveUp={key => void sw.now?.giveUp(key)} />}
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
  const submit = () => pop()?.querySelector('button[type="submit"]') as HTMLButtonElement | null
  const focused = () => (document.activeElement as HTMLElement | null)?.textContent?.trim()
  return {
    sw,
    actions,
    toasts,
    draw,
    from,
    show,
    pop,
    field,
    buttons,
    press,
    pressEscape,
    lines,
    closed,
    submit,
    focused,
  }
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
  expect(asked).toEqual([['/api/session/k1/switch', { to: 'agy', model: 'gemini-3-pro', trust: true }]])
  expect(s.lines('alert')).toEqual(['Refused: too big for agy'])
  expect(s.buttons()).toEqual(['Cancel', 'Move anyway', 'Switch to agy'])
  // The focus is not lost with the button that waited: on what comes next.
  expect(s.focused()).toBe('Move anyway')
  await s.press('Move anyway')
  expect(asked[1]).toEqual([
    '/api/session/k1/switch',
    { to: 'agy', model: 'gemini-3-pro', trust: true, allowCut: true },
  ])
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

test('to Claude Code from an agy card: the profile picked goes as claude:<id>, trust unless unticked; none picked, the service picks', async () => {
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
  expect(trust?.checked).toBe(true)
  trust?.click()
  await s.press('Switch to Claude Code')
  expect(asked[0]).toEqual(['/api/session/a1/switch', { to: 'claude:work' }])
  await s.pressEscape()
  await s.show('a1')
  await s.press('Switch to Claude Code')
  expect(asked[1]).toEqual(['/api/session/a1/switch', { to: 'claude', trust: true }])
})

test('a card of another device (#1171): no profile of this computer’s to pick, its own service picks; a card that was in Claude Code before goes back to its model there, where that device can', async () => {
  const key = '@server-1:a1'
  const chain = [
    { provider: 'claude', session: 's0', to: 5 },
    { provider: 'agy', session: 'a1', from: 5 },
  ]
  const agy = { name: NAME, agent: 'agy', pane: 'w1:p2', cwd: '/w' }
  const s = await mount(
    [
      item({ ...agy, key, session: 'a1', device: 'server-1', chain }),
      item({ ...agy, key: '@server-2:a1', session: 'a1', device: 'server-2', chain }),
      item({ ...agy, key: 'a2', session: 'a2' }),
      item({ ...agy, key: 'a3', session: 'a3', chain }),
    ],
    {
      profiles: PROFILES,
      switchTo: { claude: true, back: true },
      devices: [
        { id: 'server-1', switchTo: { claude: true, back: true } },
        { id: 'server-2', switchTo: { claude: true } },
      ],
    },
  )
  const empty = () => s.field('model')?.getAttribute('placeholder')
  const [back, byDefault] = [
    t('switch.modelBack', { target: 'Claude Code' }),
    t('switch.modelDefault', { target: 'Claude Code' }),
  ]
  answers = [reply(200, { ok: true, text: 'Moved' })]
  await s.show(key)
  expect([s.field('profile'), document.activeElement === s.field('model')]).toEqual([null, true])
  expect(empty()).toBe(back)
  await s.press('Switch to Claude Code')
  expect(asked).toEqual([[`/api/session/${encodeURIComponent(key)}/switch`, { to: 'claude', trust: true }]])
  await s.pressEscape()
  // A node older than that starts its profile's default, so the window does not promise the model.
  await s.show('@server-2:a1')
  expect(empty()).toBe(byDefault)
  await s.pressEscape()
  // This computer's card: its profiles as before, and never in Claude Code, the default's.
  await s.show('a2')
  expect([...(s.field('profile')?.querySelectorAll('option') ?? [])].map(o => o.getAttribute('value'))).toEqual([
    '',
    'default',
    'work',
  ])
  expect(empty()).toBe(byDefault)
  await s.pressEscape()
  await s.show('a3')
  expect(empty()).toBe(back)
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

test('a move on its way holds its own card’s window, not another card’s; a plain refusal gives the focus back to Switch', async () => {
  const s = await mount([CLAUDE, OTHER])
  let answer: (r: Response) => void = () => {}
  answers = [() => new Promise<Response>(r => (answer = r)), reply(409, { ok: false, error: 'Refused: it works' })]
  await s.show('k1')
  await s.press('Switch to agy')
  await s.pressEscape()
  // Another card's window meanwhile: free, and it says nothing of the move of the first.
  await s.show('k2')
  expect([s.sw.now?.busy, s.submit()?.disabled, s.pop()?.textContent?.includes(t('switch.going'))]).toEqual([
    false,
    false,
    false,
  ])
  await s.press('Switch to agy')
  expect(asked.map(([path]) => path)).toEqual(['/api/session/k1/switch', '/api/session/k2/switch'])
  expect(s.lines('alert')).toEqual(['Refused: it works'])
  expect([s.submit()?.disabled, document.activeElement]).toEqual([false, s.submit()])
  // The first card's window again while its move runs: it waits, saying so.
  await s.pressEscape()
  await s.show('k1')
  expect([s.sw.now?.busy, s.submit()?.disabled]).toEqual([true, true])
  await act(async () => {
    answer(reply(200, { ok: true, text: 'Moved to agy' }))
    await tick()
  })
  // Answered for the window that asked, which is gone: a toast; this one is free again.
  expect([s.toasts, s.sw.now?.busy, s.lines('status')]).toEqual([[['Moved to agy', false]], false, []])
})

test('no answer of the board’s (a dropped connection, a proxy’s page): said so, the move may still run, no second try', async () => {
  const s = await mount()
  const lost = t('switch.lost')
  answers = [
    () => Promise.reject(new TypeError('Failed to fetch')),
    new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    reply(504, { ok: false, error: 'board switch did not end in time: stopped' }),
  ]
  for (const _ of [1, 2]) {
    await s.show()
    await s.press('Switch to agy')
    const alert = s.pop()?.querySelector('[role="alert"]')
    expect(alert?.textContent?.startsWith(lost)).toBe(true)
    expect([s.buttons(), s.submit()?.disabled, s.focused()]).toEqual([['Close', 'Switch to agy'], true, 'Close'])
    await s.pressEscape()
  }
  // The board's own answer that the move was stopped is an answer: its words, and Switch again.
  await s.show()
  await s.press('Switch to agy')
  expect([s.lines('alert'), s.buttons(), s.submit()?.disabled]).toEqual([
    ['board switch did not end in time: stopped'],
    ['Cancel', 'Switch to agy'],
    false,
  ])
  expect(s.pop()?.textContent?.includes(lost)).toBe(false)
  // Closed while it runs: the toast says it.
  let fail: (err: unknown) => void = () => {}
  answers = [() => new Promise<Response>((_, no) => (fail = no))]
  await s.pressEscape()
  await s.show()
  await s.press('Switch to agy')
  await s.pressEscape()
  await act(async () => {
    fail(new TypeError('Failed to fetch'))
    await tick()
  })
  const [said, error] = s.toasts.at(-1) ?? []
  expect([said?.split('\n')[0], error]).toEqual([lost, true])
})

test('a node’s link dropping once the move was asked (node-proxy deliveryUnknown): a lost answer, not “not reachable”; a node down before it was sent: not reachable, as before', async () => {
  // The answer names server-1 as the page's last devices did (models/devices.ts knowDevices), which a
  // file before this one may have filled (nodes-page: "Hetzner box"): here a server-1 with no title of
  // its own, named by its id.
  const server1: BoardDevice = {
    id: 'server-1',
    title: '',
    kind: 'ssh',
    link: null,
    status: null,
    sameCommit: null,
    payloadAt: null,
    paused: false,
    drain: false,
    maxSessions: null,
    minFreeMemMb: null,
    maxLoad: null,
  }
  knowDevices([server1])
  const s = await mount()
  answers = [
    reply(503, { error: 'node-offline', device: 'server-1', deliveryUnknown: true }),
    reply(503, { error: 'node-offline', device: 'server-1' }),
  ]
  await s.show()
  await s.press('Switch to agy')
  expect([
    s.pop()?.querySelector('[role="alert"]')?.textContent,
    s.lines('alert'),
    s.buttons(),
    s.submit()?.disabled,
  ]).toEqual([t('switch.lost'), [], ['Close', 'Switch to agy'], true])
  await s.pressEscape()
  await s.show()
  await s.press('Switch to agy')
  expect([s.lines('alert'), s.buttons(), s.submit()?.disabled]).toEqual([
    [t('node.offline', { name: 'server-1' })],
    ['Cancel', 'Switch to agy'],
    false,
  ])
  expect(s.pop()?.textContent?.includes(t('switch.lost'))).toBe(false)
})

test('kept as it is: Switch gray (the card offers Give up), Close in place of Cancel and in focus', async () => {
  const s = await mount()
  answers = [reply(202, { ok: false, kept: true, error: 'Kept as it is\nboard switch k1 --give-up' })]
  await s.show()
  await s.press('Switch to agy')
  expect(s.lines('alert')).toEqual(['Kept as it is', 'board switch k1 --give-up'])
  expect([s.buttons(), s.submit()?.disabled, s.focused()]).toEqual([['Close', 'Switch to agy'], true, 'Close'])
})

test('Give up pressed again while the first is on its way: asked once; once answered, it can be asked again', async () => {
  const s = await mount([KEPT])
  let answer: (r: Response) => void = () => {}
  answers = [() => new Promise<Response>(r => (answer = r)), reply(409, { ok: false, error: 'nothing kept' })]
  await act(async () => {
    void s.sw.now?.giveUp('k1')
    void s.sw.now?.giveUp('k1')
    await tick()
  })
  expect(asked.length).toBe(1)
  await act(async () => {
    answer(reply(200, { ok: true, gaveUp: true, text: 'Gave up' }))
    await tick()
  })
  await act(async () => s.sw.now?.giveUp('k1'))
  expect([asked.length, s.toasts]).toEqual([
    2,
    [
      ['Gave up', false],
      ['nothing kept', true],
    ],
  ])
})

test('the card’s Give up: the first press arms it and says what giving up does; the second gives up by the card’s key (Board.tsx data-act="giveUp")', async () => {
  const s = await mount([KEPT], { categories: CATEGORIES }, true)
  answers = [reply(200, { ok: true, gaveUp: true, text: 'Gave up' })]
  const button = () => document.querySelector('[data-act="giveUp"]') as HTMLButtonElement | null
  const status = () => button()?.parentElement?.querySelector('[role="status"]')?.textContent
  const hint = t('switch.card.giveUpArmed')
  const why = status()
  expect([button()?.textContent, why === hint]).toEqual(['Give up', false])
  await act(async () => button()?.click())
  expect([asked.length, button()?.textContent, button()?.classList.contains('armed'), status()]).toEqual([
    0,
    'Give up?',
    true,
    hint,
  ])
  // Escape takes it back; so does the focus leaving it.
  await act(
    async () => void button()?.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  )
  expect([button()?.textContent, status()]).toEqual(['Give up', why])
  await act(async () => button()?.click())
  await act(async () => {
    button()?.focus()
    s.from.focus()
  })
  expect([button()?.textContent, asked.length]).toEqual(['Give up', 0])
  // Armed, a second press as soon as the first is the same gesture (a double click): nothing yet.
  await act(async () => button()?.click())
  await act(async () => button()?.click())
  expect(asked.length).toBe(0)
  await wait(SETTLE_MS + 20)
  await act(async () => {
    button()?.click()
    await tick()
  })
  expect([asked.map(([path, body]) => [path.endsWith('/k1/switch'), body]), s.toasts]).toEqual([
    [[true, { giveUp: true }]],
    [['Gave up', false]],
  ])
  // Given up here: the card says so and offers it no more.
  expect(button()).toBeNull()
})

test('the menu’s Give up arms the card’s button with the focus on it and gives up nothing; its next press does', async () => {
  const s = await mount([KEPT], { categories: CATEGORIES }, true)
  answers = [reply(200, { ok: true, gaveUp: true, text: 'Gave up' })]
  const button = () => document.querySelector('[data-act="giveUp"]') as HTMLButtonElement | null
  // The menu gave the focus back to where it was opened from, then ran the pick.
  s.from.focus()
  await act(async () => s.sw.now?.armGiveUp('k1'))
  expect([asked.length, document.activeElement === button(), button()?.textContent]).toEqual([0, true, 'Give up?'])
  expect(button()?.parentElement?.querySelector('[role="status"]')?.textContent).toBe(t('switch.card.giveUpArmed'))
  await wait(SETTLE_MS + 20)
  await act(async () => {
    button()?.click()
    await tick()
  })
  expect(asked.map(([, body]) => body)).toEqual([{ giveUp: true }])
})
