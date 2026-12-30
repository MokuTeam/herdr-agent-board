// Hybrid B+C header DOM interactions in jsdom (#651):
// - Scrolling down folds Row 2 (#toolbar-filters) on the board's spring and reveals #toolbar-peek
//   with the active lane label (and color square) or filter count; clicking #toolbar-peek or
//   scrolling up brings Row 2 back.
// - Focused search input keeps #toolbar-filters open while scrolling.
// - Reduced motion collapses/expands cleanly without leaving data-moving set.
// - Desktop flat lane tabs overflow cleanly into "+N more" (#lanes-more), mark #lanes-more active
//   when a hidden lane is picked, and expand back without oscillating when width grows.
// - Phone drawer button (#rail-toggle) invokes onOpenDrawer and reflects railAlert.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, useRef } from 'react'
import type { BoardDevice, BoardPayload } from '../../src/core/payload.ts'
import type { SegmentPicks } from '../../web/src/hooks/useSegmentPicks.ts'

let createRoot: typeof import('react-dom/client').createRoot
let Toolbar: typeof import('../../web/src/components/Toolbar.tsx').Toolbar
let Lanes: typeof import('../../web/src/components/Lanes.tsx').Lanes
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let support: typeof import('./support/board.tsx')
let reducedMotion: typeof import('../../web/src/models/spring.ts').reducedMotion
let stopAllSprings: typeof import('../../web/src/models/spring.ts').stopAllSprings
let reducedBefore: PropertyDescriptor | undefined

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'localStorage',
] as const
const OWN_GLOBALS = [
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'getComputedStyle',
  'ResizeObserver',
  'addEventListener',
  'removeEventListener',
  'scrollY',
  'innerHeight',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()

const world = {
  reduce: false,
  phone: false,
  lanesWidth: 600,
  tabWidth: 90,
  scroll: 0,
  page: 100_000,
  view: 844,
}
const watching: { notify: () => void; el: Element }[] = []
let queue: ((now: number) => void)[] = []
let clock = 1000

function fakeStyle(el: Element): Record<string, string> {
  if (el.id === 'toolbar-filters') {
    const folded = el.hasAttribute('data-folded')
    return {
      height: folded ? '0px' : '36px',
      marginTop: '0px',
      paddingTop: '0px',
      paddingBottom: '0px',
      marginBottom: '0px',
    }
  }
  return {
    height: '30px',
    marginTop: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    marginBottom: '0px',
  }
}

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of [...DOM_GLOBALS, ...OWN_GLOBALS, 'IS_REACT_ACT_ENVIRONMENT'])
    saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  g.IS_REACT_ACT_ENVIRONMENT = true
  const own: Record<(typeof OWN_GLOBALS)[number], PropertyDescriptor> = {
    matchMedia: {
      value: (query: string) => ({
        get matches() {
          if (query.includes('prefers-reduced-motion')) return world.reduce
          if (query.includes('max-width: 760px')) return world.phone
          return false
        },
        addEventListener() {},
        removeEventListener() {},
      }),
    },
    requestAnimationFrame: { value: (cb: (now: number) => void) => queue.push(cb) },
    cancelAnimationFrame: { value: () => {} },
    getComputedStyle: { value: fakeStyle },
    ResizeObserver: {
      value: class {
        constructor(private notify: () => void) {}
        observe(el: Element) {
          watching.push({ notify: this.notify, el })
        }
        disconnect() {
          for (let i = watching.length - 1; i >= 0; i--) if (watching[i]?.notify === this.notify) watching.splice(i, 1)
        }
      },
    },
    addEventListener: { value: dom.window.addEventListener.bind(dom.window) },
    removeEventListener: { value: dom.window.removeEventListener.bind(dom.window) },
    scrollY: { get: () => world.scroll },
    innerHeight: { get: () => world.view },
  }
  for (const k of OWN_GLOBALS) Object.defineProperty(g, k, { configurable: true, ...own[k] })
  Object.defineProperty(dom.window.document.documentElement, 'scrollHeight', {
    configurable: true,
    get: () => world.page,
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.id === 'lanes' || this.classList.contains('lane-level') ? world.lanesWidth : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hidden) return 0
      if (this.classList.contains('lane-frame'))
        return 6 + [...this.querySelectorAll<HTMLElement>('button')].reduce((w, b) => w + b.offsetWidth, 0)
      if (this.matches('.lane-parent, .lane-group-all')) return 50
      if (this.classList.contains('lane-projects')) return 70
      if (this.classList.contains('lane-others')) return 38
      return this.hasAttribute('data-id') ? world.tabWidth : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'animate', {
    configurable: true,
    value() {
      return { finished: Promise.resolve(), cancel() {} }
    },
  })
  ;({ reducedMotion, stopAllSprings } = await import('../../web/src/models/spring.ts'))
  reducedBefore = Object.getOwnPropertyDescriptor(reducedMotion, 'matches')
  Object.defineProperty(reducedMotion, 'matches', { configurable: true, get: () => world.reduce })
  ;({ createRoot } = await import('react-dom/client'))
  ;({ Toolbar } = await import('../../web/src/components/Toolbar.tsx'))
  ;({ Lanes } = await import('../../web/src/components/Lanes.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  support = await import('./support/board.tsx')
})

afterAll(() => {
  if (reducedBefore) Object.defineProperty(reducedMotion, 'matches', reducedBefore)
  else Reflect.deleteProperty(reducedMotion, 'matches')
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else delete g[k]
  }
})

beforeEach(() => {
  stopAllSprings()
  world.reduce = false
  world.phone = false
  world.lanesWidth = 600
  world.tabWidth = 90
  world.scroll = 0
  world.page = 100_000
  world.view = 844
  queue = []
  watching.length = 0
  dom.window.document.body.innerHTML = '<div id="root"></div>'
})

const mounted: (() => Promise<void>)[] = []
afterEach(async () => {
  await frames()
  for (const unmount of mounted.splice(0)) await unmount()
  stopAllSprings()
})

const q = (sel: string) => dom.window.document.querySelector(sel) as HTMLElement | null
const need = (sel: string) => {
  const el = q(sel)
  expect(el).toBeTruthy()
  return el as HTMLElement
}

async function frames(max = 200) {
  for (let i = 0; i < max && queue.length; i++) {
    const run = queue
    queue = []
    clock += 16
    await act(async () => {
      for (const cb of run) cb(clock)
    })
  }
}

async function scrollTo(y: number) {
  world.scroll = y
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.Event('scroll'))
  })
  await frames()
}

async function resizeLanes(width: number) {
  world.lanesWidth = width
  await act(async () => {
    for (const w of [...watching]) if (w.el.id === 'lanes' || w.el.classList.contains('lane-level')) w.notify()
  })
  await frames()
}

function sampleData(): BoardPayload {
  return support.payload({
    categories: [
      { id: 'core', title: 'Core', color: '#2563EB', colorName: 'blue', paths: [], configured: true, fallback: false },
      { id: 'web', title: 'Web', color: '#16A34A', colorName: 'green', paths: [], configured: true, fallback: false },
      { id: 'ops', title: 'Ops', color: '#D97706', colorName: 'orange', paths: [], configured: true, fallback: false },
      {
        id: 'docs',
        title: 'Docs',
        color: '#7C3AED',
        colorName: 'purple',
        paths: [],
        configured: true,
        fallback: false,
      },
      { id: 'other', title: 'Other', color: '#71717A', colorName: 'gray', paths: [], configured: true, fallback: true },
    ],
    items: [
      support.item({ key: 'a', name: 'atlas-core', column: 'work', category: 'core' }),
      support.item({ key: 'b', name: 'atlas-web', column: 'me', category: 'web' }),
      support.item({ key: 'c', name: 'atlas-ops', column: 'ext', category: 'ops' }),
      support.item({ key: 'd', name: 'atlas-docs', column: 'done', category: 'docs' }),
      support.item({ key: 'e', name: 'atlas-other', column: 'idle', category: 'other' }),
    ],
  })
}

async function mountToolbar(
  opts: {
    filter?: string[]
    idleCollapsed?: boolean
    open?: string
    query?: string
    device?: string
    devices?: BoardDevice[]
    onOpenDrawer?: () => void
    railAlert?: boolean
  } = {},
) {
  const host = need('#root')
  const root = createRoot(host)
  const val = support.board({
    data: { ...sampleData(), ...(opts.devices && { devices: opts.devices }) },
    ui: {
      filter: opts.filter ?? [],
      query: opts.query ?? '',
      idleCollapsed: !!opts.idleCollapsed,
      open: opts.open ?? null,
      ...(opts.device && { device: opts.device }),
    },
  })
  await act(async () => {
    root.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={val}>
          <Toolbar
            limitsAnchor={{ current: null }}
            {...(opts.onOpenDrawer && { onOpenDrawer: opts.onOpenDrawer })}
            {...(opts.railAlert !== undefined && { railAlert: opts.railAlert })}
          />
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
  mounted.push(() => act(async () => root.unmount()))
  await frames()
}

test('Idle stays narrow when its session opens with sub-lanes off', async () => {
  await mountToolbar({ idleCollapsed: true, open: 'e' })
  expect(need('.col-head[data-col="idle"] button').getAttribute('aria-expanded')).toBe('false')
  expect(document.documentElement.style.getPropertyValue('--cols')).toEndWith(' 0.000fr)')
})

test('search makes room for Idle results without changing the saved choice', async () => {
  await mountToolbar({ idleCollapsed: true, query: 'atlas' })
  expect(need('.col-head[data-col="idle"] button').getAttribute('aria-expanded')).toBe('false')
  expect(document.documentElement.style.getPropertyValue('--cols')).toEndWith(' 1.000fr)')
})

test('scrolling down folds the lane strip and reveals #toolbar-peek with active lane; clicking peek or scrolling up restores it', async () => {
  await mountToolbar({ filter: ['core', 'web'] })
  const filters = need('#toolbar-filters')
  const peek = need('#toolbar-peek')

  expect(filters.hasAttribute('data-folded')).toBe(false)
  expect(peek.hidden).toBe(true)

  // Scroll down past the fold threshold
  await scrollTo(120)
  expect(filters.hasAttribute('data-folded')).toBe(true)
  expect(peek.hidden).toBe(false)
  expect(peek.classList.contains('on')).toBe(true)
  expect(peek.textContent).toContain('Core +1')
  expect(peek.querySelector('.lane-dot')).toBeTruthy()

  // Clicking #toolbar-peek brings the lane strip back
  await act(async () => {
    peek.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  await frames()
  expect(filters.hasAttribute('data-folded')).toBe(false)
  expect(peek.hidden).toBe(true)

  // Fold again, then scroll back up to reopen
  await scrollTo(360)
  expect(filters.hasAttribute('data-folded')).toBe(true)
  await scrollTo(200)
  expect(filters.hasAttribute('data-folded')).toBe(false)
})

test('focus inside the lane strip keeps it open while scrolling', async () => {
  await mountToolbar()
  const filters = need('#toolbar-filters')
  const firstTab = need('#lanes button[data-id="all"]')
  firstTab.focus()
  await scrollTo(200)
  expect(filters.hasAttribute('data-folded')).toBe(false)
})

test('reduced motion folds and unfolds cleanly without leaving data-moving set', async () => {
  world.reduce = true
  await mountToolbar()
  const filters = need('#toolbar-filters')
  await scrollTo(180)
  expect(filters.hasAttribute('data-folded')).toBe(true)
  expect(filters.hasAttribute('data-moving')).toBe(false)
  await scrollTo(0)
  expect(filters.hasAttribute('data-folded')).toBe(false)
  expect(filters.hasAttribute('data-moving')).toBe(false)
})

test('desktop lane tabs overflow into "+N more" when narrow, highlight when hidden lane is active, and expand back cleanly on resize', async () => {
  const options = [
    { id: 'all', title: 'All', n: 5 },
    { id: 'core', title: 'Core', n: 1, color: '#2563EB' },
    { id: 'web', title: 'Web', n: 1, color: '#16A34A' },
    { id: 'ops', title: 'Ops', n: 1, color: '#D97706' },
    { id: 'docs', title: 'Docs', n: 1, color: '#7C3AED' },
    { id: 'other', title: 'Other', n: 1, color: '#71717A' },
  ]
  const opened: string[] = []
  const picks: SegmentPicks = {
    expanded: null,
    open(of) {
      opened.push(of)
    },
  }
  world.lanesWidth = 340 // fits ~2 tabs + "+4 more" (90*2 + 2 + 86 = 268 <= 340; 3 tabs = 360 > 340)
  const host = need('#root')
  const root = createRoot(host)
  await act(async () => {
    root.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={support.board()}>
          <Lanes options={options} picked={['docs']} onPick={() => {}} picks={picks} />
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
  mounted.push(() => act(async () => root.unmount()))
  await frames()

  const more = need('#lanes-more')
  expect(more.textContent).toContain('+4 more')
  // Active hidden lane ('docs') marks "+4 more" active
  expect(more.classList.contains('on')).toBe(true)

  // Clicking "+4 more" opens the lanes picker menu
  await act(async () => {
    more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(opened).toEqual(['lanes'])

  // Resizing wider shows all 6 tabs again and removes "+N more" without oscillation
  await resizeLanes(700)
  expect(q('#lanes-more')).toBeNull()
  const hidden = [...dom.window.document.querySelectorAll('#lanes button[data-id]')].filter(
    b => (b as HTMLElement).hidden,
  )
  expect(hidden).toHaveLength(0)

  // Shrinking back down re-applies overflow accurately (offsetWidth measured unhidden)
  await resizeLanes(340)
  expect(need('#lanes-more').textContent).toContain('+4 more')
})

test('phone drawer button (#rail-toggle) fires onOpenDrawer and shows alert dot when railAlert is true', async () => {
  let opens = 0
  await mountToolbar({ onOpenDrawer: () => opens++, railAlert: true })
  const toggle = need('#rail-toggle')
  expect(toggle.querySelector('.tb-menu-dot')).toBeTruthy()
  await act(async () => {
    toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  })
  expect(opens).toBe(1)
})

test('toolbar filter peek normalises "local" device title to the device id (#758)', async () => {
  const dev = (id: string, title: string, extra: Partial<BoardDevice> = {}): BoardDevice => ({
    id,
    title,
    kind: id === 'local' ? null : 'ssh',
    link: null,
    status: null,
    sameCommit: true,
    payloadAt: 1000,
    paused: false,
    drain: false,
    maxSessions: null,
    minFreeMemMb: null,
    maxLoad: null,
    ...extra,
  })
  await mountToolbar({
    device: 'local',
    devices: [dev('local', 'Local', { selfId: 'server-2' }), dev('laptop', 'LOCAL')],
  })
  await scrollTo(120)
  const peek = need('#toolbar-peek')
  expect(peek.getAttribute('title')).toContain('server-2')
  expect(peek.getAttribute('title')).not.toMatch(/Local/i)
})

// Measuring both ends of the spring briefly gives the filters their folded height. Chromium can
// clamp to that shorter page before the spring has moved, then report the scroll in frame two.
test('jumping to the last card keeps the floor and the seasonal frog in view during a fold (#1215, #1223)', async () => {
  await mountToolbar()
  const filters = need('#toolbar-filters')
  Object.defineProperty(filters, 'offsetHeight', {
    get: () => (filters.hasAttribute('data-moving') ? 36 : filters.hasAttribute('data-folded') ? 0 : 36),
  })
  world.scroll = world.page - world.view
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.Event('scroll'))
  })
  await frames(1)
  expect(filters.hasAttribute('data-folded')).toBe(true)
  world.scroll -= 36
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.Event('scroll'))
  })
  await frames()
  expect(filters.hasAttribute('data-folded')).toBe(true)
  // A real upward scroll after the spring still opens it.
  await scrollTo(world.scroll - 80)
  expect(filters.hasAttribute('data-folded')).toBe(false)
})

test('a frame keeps the last picked lane, measures its edges and offers separate overflow menus', async () => {
  const group = 'group:Bay'
  const options = [
    { id: 'all', title: 'All', n: 4 },
    { id: 'group:Hill', title: 'Hill', group: true as const, n: 1, waiting: 0 },
    { id: group, title: 'Bay', group: true as const, n: 3, waiting: 1 },
    ...['Pier', 'Reef', 'Bay'].map(id => ({ id, title: id, memberOf: group, n: 1 })),
  ]
  const menus: string[][] = []
  const picks: SegmentPicks = {
    expanded: null,
    open(_id, _button, _keyboard, choices) {
      menus.push(choices.options.map(o => o.id))
    },
  }
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const draw = async (picked: string[]) =>
    act(async () => {
      root.render(
        <I18nProvider lang="en">
          <Lanes options={options} picked={picked} onPick={() => {}} picks={picks} />
        </I18nProvider>,
      )
    })
  const visible = () =>
    [...need('#lanes').querySelectorAll<HTMLElement>('[data-id]')]
      .filter(el => !el.closest('[hidden]'))
      .map(el => el.dataset.id)
  await draw(['Bay'])
  expect(visible()).toEqual(options.map(o => o.id))
  const tabs = need('.lane-frame').querySelectorAll('[data-id]')
  expect(tabs[0]?.getAttribute('aria-label')).toContain('Parent lane')
  expect(tabs[3]?.getAttribute('aria-label')).toContain('Category')
  // Three top-level controls, 6 x 90px of tabs, two gaps and 6px of frame.
  await resizeLanes(550)
  expect(visible()).toEqual(options.map(o => o.id))
  await resizeLanes(549)
  expect(visible()).not.toContain('group:Hill')
  await resizeLanes(400)
  expect(visible()).toEqual(['all', group, 'Bay'])
  need('.lane-others').click()
  need('.lane-projects').click()
  expect(menus).toEqual([['group:Hill'], ['Pier', 'Reef']])
  await draw(['Reef'])
  expect(visible()).toEqual(['all', group, 'Reef'])
  world.phone = true
  await resizeLanes(330)
  expect(visible()).toEqual(['all', group, 'Reef'])
  world.phone = false
  await resizeLanes(600)
  expect(visible()).toEqual(options.map(o => o.id))
})

test('without groups the phone still scrolls every original tab, even with the last one picked', async () => {
  world.phone = true
  world.lanesWidth = 180
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const options = ['all', 'Bay', 'Pier', 'Reef'].map(id => ({ id, title: id, n: 1 }))
  await act(async () =>
    root.render(
      <I18nProvider lang="en">
        <Lanes options={options} picked={['Reef']} onPick={() => {}} />
      </I18nProvider>,
    ),
  )
  expect([...need('#lanes').children].map(el => [el.getAttribute('data-id'), el.hasAttribute('hidden')])).toEqual(
    options.map(o => [o.id, false]),
  )
  expect(q('#lanes-more, .lane-frame')).toBeNull()
})

for (const phone of [false, true]) {
  test(`hidden picks are marked on the ${phone ? 'phone' : 'narrow desktop'} menus`, async () => {
    world.phone = phone
    world.lanesWidth = 390
    const { laneOptions } = await import('../../web/src/models/toolbar.ts')
    const { translator } = await import('../../src/core/i18n/translator.ts')
    const categories = ['Fir', 'Elm', 'Ash', 'Fog', 'Bay'].map((id, i) => ({
      id,
      title: id,
      color: '#008080',
      colorName: 'teal',
      configured: true,
      fallback: false,
      paths: [],
      ...(i < 3 ? { group: 'Forest' } : id === 'Bay' ? { group: 'Coast' } : {}),
    }))
    const items = categories.map(({ id }) => support.item({ key: id, category: id }))
    const root = createRoot(need('#root'))
    mounted.push(() => act(async () => root.unmount()))
    const draw = async (picked: string[]) => {
      const options = laneOptions(categories, items, picked, it => it.category, translator('en'))
      await act(async () =>
        root.render(
          <I18nProvider lang="en">
            <Lanes options={options} picked={picked} onPick={() => {}} />
          </I18nProvider>,
        ),
      )
    }
    const outside = phone ? '.lane-frame:not([hidden]) .lane-switch' : '.lane-others'
    const inside = '.lane-frame:not([hidden]) .lane-projects'
    const marked = (selector: string, on: boolean) => {
      const button = need(selector)
      expect(button.hidden).toBe(false)
      expect(button.classList.contains('on')).toBe(on)
      expect(button.getAttribute('aria-label')?.includes('1 selected')).toBe(on)
    }
    await draw(['Fir', 'Fog'])
    marked(outside, true)
    marked(inside, false)
    await draw(['Bay', 'Fir'])
    marked(outside, true)
    await draw(['Fir', 'Ash'])
    marked(outside, false)
    marked(inside, true)
    await draw(['Ash'])
    marked(inside, false)
  })
}

test('digit targets in one and two rows, with two independent All buttons', async () => {
  const { laneOptions } = await import('../../web/src/models/toolbar.ts')
  const { translator } = await import('../../src/core/i18n/translator.ts')
  const { groupPicks } = await import('../../web/src/models/lane-picks.ts')
  const cats = ['fir', 'mist', 'ash', 'rose', 'oak', 'fern', 'bay'].map((id, i) => ({
    id,
    title: id,
    color: '#008080',
    colorName: 'teal',
    configured: true,
    fallback: false,
    paths: [],
    ...(i === 1 ? {} : i === 3 ? { group: 'Flowers' } : { group: 'Trees' }),
  }))
  const items = cats.map(c => support.item({ key: c.id, category: c.id }))
  const calls: string[] = []
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const draw = async (twoRows: boolean, picked: readonly string[], groups = true) => {
    const options = laneOptions(
      groups ? cats : cats.map(({ group, ...c }) => c),
      items,
      picked,
      i => i.category,
      translator('en'),
    )
    await act(async () =>
      root.render(
        <I18nProvider lang="en">
          <Lanes options={options} picked={picked} twoRows={twoRows} onPick={id => calls.push(id)} />
        </I18nProvider>,
      ),
    )
  }
  const digits = () => [...document.querySelectorAll<HTMLElement>('#lanes button[data-id]')].map(b => b.dataset.id)
  const upper = ['all', 'group:Trees', 'mist', 'group:Flowers']
  const lower = ['fir', 'ash', 'oak', 'fern', 'bay']
  await draw(false, ['bay'])
  expect(digits()).toEqual(['all', 'group:Trees', ...lower, 'mist', 'group:Flowers'])
  await draw(true, [])
  expect(digits()).toEqual(upper)
  expect(q('.lane-group-all')).toBeNull()
  await draw(true, ['bay'])
  expect(digits()).toEqual([...upper, ...lower])
  need('.lane-group-all').click()
  need('#lanes [data-id="all"]').click()
  expect(calls).toEqual(['group:Trees', 'all'])
  expect(need('.lane-group-all').getAttribute('aria-pressed')).toBe('false')
  await draw(true, groupPicks('Trees', cats))
  expect(need('.lane-group-all').getAttribute('aria-pressed')).toBe('true')
  await draw(true, ['rose'])
  expect(digits()).toEqual([...upper, 'rose'])
  await draw(true, ['mist', 'fir', 'bay'])
  await resizeLanes(265)
  expect(need('[data-id="group:Trees"]').hidden).toBe(false)
  expect(need('[data-id="bay"]').hidden).toBe(false)
  expect(need('.lane-upper .lane-more').classList.contains('on')).toBe(true)
  expect(need('.lane-lower .lane-more').classList.contains('on')).toBe(true)
  await resizeLanes(1000)
  expect(need('.lane-upper .lane-more').hidden).toBe(true)
  expect(need('.lane-lower .lane-more').hidden).toBe(true)
  await draw(true, [], false)
  expect(q('.lane-rows')).toBeNull()
  expect(digits()).toEqual(['all', ...cats.map(c => c.id)])
})

test('phone edge fades follow the replacement strip after returning from two rows', async () => {
  world.phone = true
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const options = [
    { id: 'all', title: 'All', n: 2 },
    { id: 'group:Bay', title: 'Bay', n: 2, group: true as const },
  ]
  for (const twoRows of [true, false]) {
    await act(async () =>
      root.render(
        <I18nProvider lang="en">
          <Lanes options={options} picked={[]} twoRows={twoRows} onPick={() => {}} />
        </I18nProvider>,
      ),
    )
  }
  const strip = need('#lanes')
  Object.defineProperty(strip, 'scrollWidth', { value: strip.clientWidth + 120 })
  strip.scrollLeft = 120
  strip.dispatchEvent(new dom.window.Event('scroll'))
  expect(strip.classList.contains('fade-start')).toBe(true)
  strip.scrollLeft = 0
  strip.dispatchEvent(new dom.window.Event('scroll'))
  expect(strip.classList.contains('fade-end')).toBe(true)
  expect(strip.classList.contains('fade-start')).toBe(false)
})

test('the pinned tab stays after All in a compact frame and in the upper row', async () => {
  world.phone = true
  world.lanesWidth = 340
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const options = [
    { id: 'all', title: 'All', n: 4 },
    { id: 'fog', title: 'Fog', n: 1, alwaysShow: true },
    { id: 'group:Bay', title: 'Bay', n: 2, group: true as const },
    { id: 'pier', title: 'Pier', n: 1, memberOf: 'group:Bay' },
    { id: 'sea', title: 'Sea', n: 1, memberOf: 'group:Bay' },
    { id: 'hill', title: 'Hill', n: 1 },
  ]
  for (const twoRows of [false, true]) {
    await act(async () =>
      root.render(
        <I18nProvider lang="en">
          <Lanes options={options} picked={['sea']} twoRows={twoRows} onPick={() => {}} />
        </I18nProvider>,
      ),
    )
    const visible = [...document.querySelectorAll<HTMLElement>('#lanes [data-id]:not([hidden])')].map(b => b.dataset.id)
    expect(visible.slice(0, 3)).toEqual(['all', 'fog', 'group:Bay'])
    expect(visible).toContain('sea')
    expect(need('[data-id=fog]').getAttribute('aria-label')).toContain('Pinned')
  }
})

test('scroll listeners move when the same ref points at a new strip', async () => {
  const { useLaneFades } = await import('../../web/src/hooks/useLaneFades.ts')
  function Strip({ rows }: { rows: number }) {
    const ref = useRef<HTMLDivElement>(null)
    useLaneFades(ref)
    return <div id="lanes" key={rows} ref={ref} />
  }
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  await act(async () => root.render(<Strip rows={2} />))
  const old = need('#lanes')
  await act(async () => root.render(<Strip rows={1} />))
  for (const el of [old, need('#lanes')]) {
    Object.defineProperty(el, 'scrollWidth', { value: el.clientWidth + 120 })
    el.scrollLeft = 120
    el.dispatchEvent(new dom.window.Event('scroll'))
    expect(el.classList.contains('fade-start')).toBe(el !== old)
  }
})

test('Next opens a waiting card beside a manual pick, clicking its pin keeps the pick', async () => {
  const { boardUi } = await import('../../web/src/state/board-ui.ts')
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const data = sampleData()
  data.categories = data.categories.map(c => ({ ...c, alwaysShow: c.id === 'web' }))
  const context = support.board({
    data,
    ui: { filter: ['core'] },
    dispatch: action => {
      context.ui = boardUi(context.ui, action)
    },
  })
  const draw = async () =>
    act(async () =>
      root.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={{ ...context }}>
            <Toolbar limitsAnchor={{ current: null }} />
          </BoardContext.Provider>
        </I18nProvider>,
      ),
    )
  await draw()
  need('#next-attention').click()
  expect(context.ui.open).toBe('b')
  const manual = context.ui.filter
  need('#lanes [data-id="web"]').click()
  expect(context.ui.filter).toBe(manual)
  need('#lanes [data-id="all"]').click()
  await draw()
  need('#lanes [data-id="web"]').click()
  expect(context.ui.filter).toEqual(['web'])
  await draw()
  need('#lanes [data-id="web"]').click()
  expect(context.ui.filter).toEqual([])
})

test('on a narrow desktop a pin stays on the strip and out of the overflow list', async () => {
  world.lanesWidth = 175
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const options = ['all', 'fog', 'fern', 'moss'].map(id => ({ id, title: id, n: 1, alwaysShow: id === 'fog' }))
  const menu: string[] = []
  const picks: SegmentPicks = {
    expanded: null,
    open: (_id, _el, _kb, choices) => {
      menu.push(...choices.options.map(o => o.id))
    },
  }
  await act(async () =>
    root.render(
      <I18nProvider lang="en">
        <Lanes options={options} picked={['moss']} onPick={() => {}} picks={picks} />
      </I18nProvider>,
    ),
  )
  expect(need('[data-id="fog"]').hidden).toBe(false)
  need('#lanes-more').click()
  expect(menu).toContain('moss')
  expect(menu).not.toContain('fog')
})

for (const twoLaneRows of [false, true]) {
  test(`pin click and digit preserve the group, scroll and highlight in ${twoLaneRows ? 'two rows' : 'one row'}`, async () => {
    const { boardUi } = await import('../../web/src/state/board-ui.ts')
    const { groupPicks } = await import('../../web/src/models/lane-picks.ts')
    const { useTerminalKeys } = await import('../../web/src/hooks/useTerminalKeys.ts')
    const { MenuEngine } = await import('../../web/src/components/menu/menu-engine.ts')
    const data = sampleData()
    data.categories = data.categories.map(c =>
      c.id === 'web' || c.id === 'ops' ? { ...c, alwaysShow: true } : { ...c, group: 'Garden' },
    )
    const group = groupPicks('Garden', data.categories)
    const notices: string[] = []
    const context = support.board({
      data,
      ui: { filter: group, twoLaneRows },
      toast: text => notices.push(text),
      dispatch: action => {
        context.ui = boardUi(context.ui, action)
      },
    })
    let key: ReturnType<typeof useTerminalKeys> = () => false
    function Keys() {
      key = useTerminalKeys({ menu: new MenuEngine(), cardMenu: () => null })
      return null
    }
    const root = createRoot(need('#root'))
    mounted.push(() => act(async () => root.unmount()))
    world.phone = true
    world.reduce = twoLaneRows
    world.lanesWidth = 390
    const draw = async () =>
      act(async () =>
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={{ ...context }}>
              <Keys />
              <Toolbar limitsAnchor={{ current: null }} />
              <main id="board">
                <section className="lane" data-cat="web">
                  <div className="card" />
                </section>
              </main>
            </BoardContext.Provider>
          </I18nProvider>,
        ),
      )
    await draw()
    const lane = need('.lane')
    const pin = need('#lanes [data-id="web"]')
    const scrolls: ScrollToOptions[] = []
    const old = window.scrollBy
    window.scrollBy = ((opts: ScrollToOptions) => scrolls.push(opts)) as typeof window.scrollBy
    document.documentElement.dataset.look = 'terminal'
    try {
      lane.getBoundingClientRect = () => new dom.window.DOMRect(0, 1300, 280, 150)
      need('.toolbar').getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 390, 120)
      pin.click()
      expect(context.ui.filter).toBe(group)
      expect(lane.hasAttribute('data-pin-highlight')).toBe(true)
      expect(scrolls[0]?.behavior).toBe(world.reduce ? 'instant' : 'smooth')
      expect(scrolls[0]?.top).toBeGreaterThan(1000)
      expect(scrolls[0]?.top).toBeLessThanOrEqual(1180)
      key(new KeyboardEvent('keydown', { key: '1' }), { typing: false, quickLook: false })
      expect(context.ui.filter).toBe(group)
      expect(scrolls).toHaveLength(2)
      // A solo pin hides the other pin. Both a click and its digit must open it.
      for (const byDigit of [false, true]) {
        need('#lanes [data-id="all"]').click()
        await draw()
        need('#lanes [data-id="web"]').click()
        await draw()
        expect(context.ui.filter).toEqual(['web'])
        if (byDigit) key(new KeyboardEvent('keydown', { key: '2' }), { typing: false, quickLook: false })
        else need('#lanes [data-id="ops"]').click()
        expect(context.ui.filter).toEqual(['ops'])
        expect(notices).toEqual([])
        await draw()
      }

      const manual = ['core', 'docs']
      context.ui = { ...context.ui, filter: manual }
      await draw()
      lane.classList.add('empty-lane')
      pin.click()
      expect(context.ui.filter).toBe(manual)
      expect(notices.at(-1)).toContain('Web')
      expect(scrolls).toHaveLength(2)
    } finally {
      world.reduce = false
      window.scrollBy = old
      delete document.documentElement.dataset.look
    }
  })
}

test('one row reserves a group tab before the project, even when parts overflow', async () => {
  const { laneOptions } = await import('../../web/src/models/toolbar.ts')
  const { groupPicks } = await import('../../web/src/models/lane-picks.ts')
  const { translator } = await import('../../src/core/i18n/translator.ts')
  const lane = (id: string) => ({
    id,
    title: id,
    configured: true,
    fallback: false,
    color: '#008080',
    colorName: 'teal',
    paths: [],
  })
  const subLanes = Array.from({ length: 13 }, (_, i) => lane(`p${i}`))
  const root = createRoot(need('#root'))
  mounted.push(() => act(async () => root.unmount()))
  const calls: string[] = []
  const menus: string[][] = []
  const picks: SegmentPicks = {
    expanded: null,
    open(_id, _button, _keyboard, choices) {
      menus.push(choices.options.map(o => o.id))
    },
  }
  for (const alwaysShow of [false, true]) {
    const categories = [
      { ...lane('oak'), group: 'Forest' },
      { ...lane('fir'), group: 'Forest', subLanes, alwaysShow },
    ]
    for (const picked of [['fir'], ['fir/p12']]) {
      const options = laneOptions(
        categories,
        [],
        picked,
        i => i.category,
        translator('en'),
        () => '',
      )
      await act(async () =>
        root.render(
          <I18nProvider lang="en">
            <Lanes options={options} picked={picked} onPick={id => calls.push(id)} picks={picks} />
          </I18nProvider>,
        ),
      )
      for (const width of [1440, 390, 2000]) {
        world.phone = width === 390
        await resizeLanes(width)
        const group = need('[data-id="group:Forest"]')
        expect(group.closest('[hidden]')).toBeNull()
        expect(need('[data-id="fir"]').parentElement?.previousElementSibling).toBe(group)
        expect(document.querySelectorAll('[data-id="group:Forest"]')).toHaveLength(1)
        if (width === 390) {
          expect(need('[data-id="fir/p12"]').hidden).toBe(picked[0] === 'fir')
          need('.lane-switch').click()
          expect(menus.at(-1)).toEqual(['oak'])
          need('.lane-projects').click()
          expect(menus.at(-1)?.every(id => id.startsWith('fir/'))).toBe(true)
          group.click()
          need('.lane-back').click()
          expect(calls.slice(-2)).toEqual(['group:Forest', 'all'])
        }
      }
    }
  }
  const categories = [
    { ...lane('fir'), group: 'Forest', subLanes },
    { ...lane('oak'), group: 'Forest' },
  ]
  const picked = groupPicks('Forest', categories)
  const cards = subLanes.map(s => support.item({ key: s.id, category: 'fir', subLane: s.id }))
  const options = laneOptions(
    categories,
    cards,
    picked,
    i => i.category,
    translator('en'),
    i => i.subLane ?? '',
  )
  world.phone = true
  await resizeLanes(390)
  await act(async () =>
    root.render(
      <I18nProvider lang="en">
        <Lanes options={options} picked={picked} onPick={() => {}} />
      </I18nProvider>,
    ),
  )
  expect(
    [...need('.lane-frame').querySelectorAll<HTMLElement>('[data-id]:not([hidden])')].map(b => b.dataset.id),
  ).toEqual(['group:Forest', 'fir', 'oak'])
})
