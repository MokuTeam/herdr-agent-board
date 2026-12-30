// Sub-lanes on a real DOM (jsdom, #1251): a sub-lane's head folds its whole band and
// this browser keeps it, a click again unfolds it; the list of a lane's sub-lanes in the categories
// panel (what delete, add, rename and a swatch send; opened at them, their new field has the focus;
// each one's folders, added with the lane's "+ folder" and taken off by ×, #1315); no switch in Settings.
// With the switch off, neither the board nor the panel has any.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode, useContext, useReducer } from 'react'
import type { BoardCategory, BoardPayload, BoardSubLane, Swatch } from '../../src/core/payload.ts'
import type { Item } from '../../src/core/types.ts'
import type { board as BoardFn, item as ItemFn, payload as PayloadFn } from './support/board.tsx'
import type {
  answers as AnswersFn,
  answersWithFolders as AnswersWithFoldersFn,
  restoreFetch as RestoreFn,
  sent as SentFn,
} from './support/fetch-answers.ts'

let createRoot: typeof import('react-dom/client').createRoot
let Board: typeof import('../../web/src/components/Board.tsx').Board
let ColumnsHead: typeof import('../../web/src/components/ColumnsHead.tsx').ColumnsHead
let CategoriesPanel: typeof import('../../web/src/components/categories/CategoriesPanel.tsx').CategoriesPanel
let SettingsPanel: typeof import('../../web/src/components/settings/SettingsPanel.tsx').SettingsPanel
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let PanelProvider: typeof import('../../web/src/state/PanelProvider.tsx').PanelProvider
let board: typeof BoardFn
let item: typeof ItemFn
let payload: typeof PayloadFn
let answers: typeof AnswersFn
let answersWithFolders: typeof AnswersWithFoldersFn
let restoreFetch: typeof RestoreFn
let sent: typeof SentFn
let spring: typeof import('../../web/src/models/spring.ts')
let reducedBefore: PropertyDescriptor | undefined

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const win = dom.window as unknown as Record<string, unknown> & typeof dom.window
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'location',
  'CSS',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'FocusEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
] as const
const OWN = [
  'addEventListener',
  'removeEventListener',
  'matchMedia',
  'PointerEvent',
  'ResizeObserver',
  'devicePixelRatio',
  'IS_REACT_ACT_ENVIRONMENT',
]
const saved = new Map<string, PropertyDescriptor | undefined>()

beforeAll(async () => {
  for (const k of [...DOM_GLOBALS, ...OWN]) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  const matchMedia = (q: string) => ({
    matches: q.includes('reduce'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })
  win.matchMedia = matchMedia as never
  if (!globalThis.CSS?.escape) {
    g.CSS = { escape: (text: string) => text }
  }
  // jsdom has no top layer. Make dialog buttons focusable as in a modal.
  win.HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  win.HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  // jsdom has no layout. Record whether a notification scrolled before the sheet committed.
  ;(win.HTMLElement as typeof HTMLElement).prototype.scrollIntoView = function (this: HTMLElement) {
    this.dataset.scrolled = this.classList.contains('selected') ? 'after' : 'before'
  }
  const own: Record<string, unknown> = {
    addEventListener: win.addEventListener.bind(win),
    removeEventListener: win.removeEventListener.bind(win),
    matchMedia,
    PointerEvent: win.PointerEvent ?? win.MouseEvent,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    devicePixelRatio: 1,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(own))
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true })
  ;({ createRoot } = await import('react-dom/client'))
  ;({ Board } = await import('../../web/src/components/Board.tsx'))
  ;({ ColumnsHead } = await import('../../web/src/components/ColumnsHead.tsx'))
  ;({ CategoriesPanel } = await import('../../web/src/components/categories/CategoriesPanel.tsx'))
  ;({ SettingsPanel } = await import('../../web/src/components/settings/SettingsPanel.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ PanelProvider } = await import('../../web/src/state/PanelProvider.tsx'))
  ;({ board, item, payload } = await import('./support/board.tsx'))
  ;({ answers, answersWithFolders, restoreFetch, sent } = await import('./support/fetch-answers.ts'))
  // No motion, whatever another file's media query said when the module was first loaded.
  spring = await import('../../web/src/models/spring.ts')
  reducedBefore = Object.getOwnPropertyDescriptor(spring.reducedMotion, 'matches')
  Object.defineProperty(spring.reducedMotion, 'matches', { configurable: true, get: () => true })
})

afterAll(() => {
  if (reducedBefore) Object.defineProperty(spring.reducedMotion, 'matches', reducedBefore)
  else delete (spring.reducedMotion as { matches?: boolean }).matches
  delete (win.HTMLElement as unknown as { prototype: Record<string, unknown> }).prototype.scrollIntoView
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else delete g[k]
  }
})

afterEach(() => {
  restoreFetch()
  dom.window.localStorage.clear()
  dom.window.document.body.innerHTML = ''
})

const SWATCHES: Swatch[] = [
  { name: 'blue', hex: '#007AFF' },
  { name: 'green', hex: '#34C759' },
]
const sub = (id: string, title: string): BoardSubLane => ({
  id,
  title,
  color: '#AF52DE',
  colorName: '',
  paths: [],
  configured: true,
})
const lane = (id: string, title: string, fields: Partial<BoardCategory> = {}): BoardCategory => ({
  id,
  title,
  color: '#007AFF',
  colorName: 'blue',
  paths: [],
  configured: true,
  fallback: id === 'other',
  ...fields,
})
const ACME = lane('acme', 'Acme', { subLanes: [sub('web', 'Web'), sub('api', 'API'), sub('ops', 'Ops')] })
const OTHER = lane('other', 'Other')
const items = (): Item[] => [
  item({ key: 'own', category: 'acme', column: 'done' }),
  item({ key: 'w1', category: 'acme', subLane: 'web', column: 'done' }),
  item({ key: 'w2', category: 'acme', subLane: 'web', column: 'idle' }),
  item({ key: 'a1', category: 'acme', subLane: 'api', column: 'done' }),
]
const on = (): BoardPayload =>
  payload({ subLanes: true, categories: [ACME, OTHER], swatches: SWATCHES, items: items() })
const off = (): BoardPayload =>
  payload({
    categories: [lane('acme', 'Acme'), OTHER],
    swatches: SWATCHES,
    items: items().map(({ subLane: _, ...it }) => it),
  })

/** `node` drawn into the page inside the board's providers; the host and a way to act on it. */
async function mount(node: ReactNode, data: BoardPayload, toasts: string[] = []) {
  const host = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board({ data, toast: text => void toasts.push(text) })}>
          <PanelProvider viewport={() => ({ w: 1440, h: 900 })}>{node}</PanelProvider>
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
  const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)]
  const one = (selector: string) => {
    const el = host.querySelector<HTMLElement>(selector)
    if (!el) throw new Error(`no ${selector}`)
    return el
  }
  const click = (selector: string) =>
    act(async () => {
      one(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
  return { host, root, all, one, click }
}

/** Types `text` into `field` as React hears it. */
async function type(field: HTMLElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    field.focus()
    setter?.call(field, text)
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}
const key = (field: HTMLElement, k: string) =>
  act(async () => {
    field.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true }))
  })

describe('the board', () => {
  test("a sub-lane's head folds the whole band, kept in this browser; a click again unfolds it", async () => {
    const page = await mount(<Board />, on())
    const { placeAt } = await import('../../web/src/hooks/useCardDrag.ts')
    const web = '.lane[data-cat="acme"] .sub-group[data-sub="web"]'
    expect(page.all(web)).toHaveLength(1)
    expect(placeAt(page.one(`${web} .col[data-col="me"]`))).toEqual({ lane: 'acme', column: 'me', sub: 'web' })
    expect(page.all('.card[data-key]').map(el => el.dataset.key)).toEqual(['own', 'w1', 'w2', 'a1'])
    await page.click(`${web} .sub-head`)
    expect(page.one(web).classList.contains('folded')).toBe(true)
    expect(page.one(`${web} .sub-head`).getAttribute('aria-expanded')).toBe('false')
    expect(page.all(`${web} .lane-grid`)).toHaveLength(0)
    expect(placeAt(page.one(`${web} .sub-head`))).toEqual({ lane: 'acme', column: null, sub: 'web' })
    expect(page.all('.card[data-key]').map(el => el.dataset.key)).toEqual(['own', 'a1'])
    expect(dom.window.localStorage.getItem('board.subFolds')).toBe('["acme/web"]')
    expect(page.one(`${web} .sub-count`).textContent).toBe('2')
    await page.click(`${web} .sub-head`)
    expect(page.all('.card[data-key]').map(el => el.dataset.key)).toEqual(['own', 'w1', 'w2', 'a1'])
    expect(dom.window.localStorage.getItem('board.subFolds')).toBe('[]')
    await act(async () => page.root.unmount())
  })

  test('the drop lights only the target column in the named band or the lane itself', async () => {
    const { Lane } = await import('../../web/src/components/Lane.tsx')
    const { lanesOf, NO_MOVES, dropLit, dropTarget } = await import('../../web/src/models/board-view.ts')
    const data = on()
    const [lane] = lanesOf(data, data.items, [], NO_MOVES)
    if (!lane) throw new Error('missing lane')
    for (const sub of ['', 'ops']) {
      const place = { lane: 'acme', column: 'me', sub }
      const lit = dropLit(dropTarget(data.items[1], NO_MOVES, place), place)
      const page = await mount(
        <Lane
          lane={lane}
          lit={lit}
          idle={{ collapsed: false, onToggle() {} }}
          canMutate
          onNewSession={() => {}}
          renderCard={() => null}
        />,
        data,
      )
      expect(page.all('.drop')).toHaveLength(1)
      const cell = page.one('.col.drop')
      expect(cell.dataset.col).toBe('me')
      expect(cell.closest<HTMLElement>('.sub-group')?.dataset.sub ?? '').toBe(sub)
      await act(async () => page.root.unmount())
    }
  })

  test('Terminal arrows stay in the band horizontally and step across bands vertically', async () => {
    const { useTerminalKeys } = await import('../../web/src/hooks/useTerminalKeys.ts')
    let press!: ReturnType<typeof useTerminalKeys>
    function Grid() {
      press = useTerminalKeys({} as Parameters<typeof useTerminalKeys>[0])
      return (
        <>
          <div id="columns-head" />
          <Board />
        </>
      )
    }
    const page = await mount(<Grid />, on())
    const root = document.documentElement
    root.dataset.look = 'terminal'
    try {
      // jsdom has no top layer. Make dialog buttons focusable as in a modal.
      win.HTMLDialogElement.prototype.showModal = function () {
        this.open = true
      }
      win.HTMLDialogElement.prototype.close = function () {
        this.open = false
      }
      // jsdom has no layout. Give the visible rows and cards an offset parent.
      for (const el of page.all('.lane-grid, .card')) Object.defineProperty(el, 'offsetParent', { value: page.host })
      await act(async () => page.one('[data-key="w1"]').focus())
      for (const [arrow, target] of [
        ['ArrowRight', 'w2'],
        ['ArrowDown', 'a1'],
        ['ArrowUp', 'w1'],
      ] as const) {
        await act(async () => {
          press(new KeyboardEvent('keydown', { key: arrow }), { typing: false, quickLook: false })
        })
        expect(document.activeElement?.getAttribute('data-key')).toBe(target)
      }
    } finally {
      delete root.dataset.look
      await act(async () => page.root.unmount())
    }
  })

  test('40 cards fade in on load and after filtering, but skip the fade when expanding Idle', async () => {
    const { boardUi } = await import('../../web/src/state/board-ui.ts')
    const { useBoardContext } = await import('../../web/src/state/BoardProvider.tsx')
    function Page() {
      const parent = useBoardContext()
      const [ui, dispatch] = useReducer(boardUi, parent.ui)
      return (
        <BoardContext.Provider value={{ ...parent, ui, dispatch }}>
          <button
            type="button"
            id="filter"
            onClick={() => dispatch({ type: 'query', text: ui.query ? '' : 'missing' })}
          >
            Filter
          </button>
          <Board />
        </BoardContext.Provider>
      )
    }
    const data = off()
    data.items = Array.from({ length: 40 }, (_, i) => item({ key: `idle-${i}`, column: 'idle' }))
    const raf = g.requestAnimationFrame
    const frames: FrameRequestCallback[] = []
    g.requestAnimationFrame = (cb: FrameRequestCallback) => frames.push(cb)
    Object.defineProperty(spring.reducedMotion, 'matches', { configurable: true, value: false })
    try {
      const page = await mount(<Page />, data)
      let clock = 100
      const fading = () => {
        for (let i = 0; i < 2; i++) {
          clock += 16
          for (const frame of frames.splice(0)) frame(clock)
        }
        const cards = page.all('.card')
        expect(cards).toHaveLength(40)
        return cards.filter(el => Number(el.style.opacity) > 0 && Number(el.style.opacity) < 1).length
      }
      expect(fading()).toBe(40)
      await page.click('[data-cat="other"] .col-label .idle-toggle')
      expect(page.all('.card')).toHaveLength(0)
      await page.click('.idle-count')
      expect(fading()).toBe(0)
      await page.click('#filter')
      expect(page.all('.card')).toHaveLength(0)
      await page.click('#filter')
      expect(fading()).toBe(40)
      await act(async () => page.root.unmount())
    } finally {
      spring.stopAllSprings()
      g.requestAnimationFrame = raf
      Object.defineProperty(spring.reducedMotion, 'matches', { configurable: true, get: () => true })
    }
  })

  test('toggle Idle from its head, a phone label and a band count, then reveal a hidden card', async () => {
    const { initialUi, boardUi } = await import('../../web/src/state/board-ui.ts')
    const { storage } = await import('../../web/src/state/storage.ts')
    const { useReveal } = await import('../../web/src/hooks/useReveal.ts')
    const notification = { key: 'w2', n: 1 }
    function Contents() {
      useReveal()
      return <Board />
    }
    function Page({ notify = false }: { notify?: boolean }) {
      const parent = useContext(BoardContext)
      const [ui, dispatch] = useReducer(boardUi, storage.get, initialUi)
      if (!parent) throw new Error('no board')
      const reveal = notify ? notification : null
      return (
        <BoardContext.Provider value={{ ...parent, ui, dispatch, reveal }}>
          <ColumnsHead
            heads={[{ id: 'idle', title: 'Idle', color: '#888', n: 1, vacant: false }]}
            collapsed={ui.idleCollapsed}
            onToggle={() => dispatch({ type: 'toggleIdle' })}
          />
          <button type="button" id="search" onClick={() => dispatch({ type: 'query', text: ui.query ? '' : 'w2' })}>
            Search
          </button>
          <Contents />
        </BoardContext.Provider>
      )
    }
    const head = '.col-head[data-col="idle"] button'
    const card = '.card[data-key="w2"]'
    const page = await mount(<Page />, on())
    expect(page.one(head).getAttribute('aria-expanded')).toBe('true')
    expect(page.all(card)).toHaveLength(1)
    await page.click(head)
    expect(page.one(head).getAttribute('aria-expanded')).toBe('false')
    expect(page.all(card)).toHaveLength(0)
    expect(page.one('.idle-count').textContent).toBe('1')
    await page.click('.idle-count')
    expect(page.all(card)).toHaveLength(1)
    await page.click('[data-sub="web"] .col-label .idle-toggle')
    expect(page.all(card)).toHaveLength(0)
    await page.click('[data-sub="web"] .sub-head')
    await page.click('#search')
    expect(page.all(card)).toHaveLength(1)
    expect(page.one('[data-sub="web"] .sub-head').title).toContain('Clear the search')
    await page.click('#search')
    expect(page.all(card)).toHaveLength(0)
    expect(dom.window.localStorage.getItem('board.idleCollapsed')).toBe('1')
    await act(async () => page.root.unmount())

    const notified = await mount(<Page notify />, on())
    expect(notified.one(head).getAttribute('aria-expanded')).toBe('false')
    expect(notified.one(card).classList.contains('selected')).toBe(true)
    expect(notified.one(card).dataset.scrolled).toBe('after')
    expect(notified.one('[data-sub="web"] .sub-head').title).toContain('Close the session panel')
    expect(dom.window.localStorage.getItem('board.subFolds')).toBe('["acme/web"]')
    await act(async () => notified.root.unmount())

    const plain = await mount(<Page />, off())
    expect(plain.all(card)).toHaveLength(0)
    await plain.click(head)
    expect(plain.all(card)).toHaveLength(1)
    await act(async () => plain.root.unmount())
    const visible = await mount(<Page notify />, off())
    expect(visible.one(card).dataset.scrolled).toBe('before')
    await act(async () => visible.root.unmount())
  })

  test('off: no groups, the cards in their columns as before', async () => {
    const page = await mount(<Board />, off())
    expect(page.all('.sub-group')).toEqual([])
    expect(page.one('.lane[data-cat="acme"]').hasAttribute('data-subs')).toBe(false)
    expect(page.all('.lane[data-cat="acme"] .col[data-col="done"] > .card').map(el => el.dataset.key)).toEqual([
      'own',
      'w1',
      'a1',
    ])
    await act(async () => page.root.unmount())
  })
})

describe('the categories panel', () => {
  const list = (focus: { id: string; part?: 'subs' } | null = { id: 'acme' }) => (
    <CategoriesPanel open={false} focus={focus} onClose={() => {}} onOpen={() => {}} />
  )

  test('a project offers the first part unless explicitly disabled, parts move only within the project', async () => {
    for (const disabled of [false, true]) {
      const page = await mount(list(null), { ...off(), ...(disabled && { subLanes: false }) })
      await page.click('.cat-project .cat-more')
      expect(page.all('.cat-add-part')).toHaveLength(disabled ? 0 : 1)
      if (!disabled) {
        const calls = answers()
        await page.click('.cat-add-part')
        await type(page.one('.draft-title'), 'New part')
        await key(page.one('.draft-title'), 'Enter')
        expect(sent(calls)[0]?.[3]).toEqual({ op: 'sub-create', id: 'acme', sub: 'new-part', title: 'New part' })
      }
      await act(async () => page.root.unmount())
    }
    const page = await mount(list(null), on())
    const calls = answers()
    await page.click('[data-sub="api"] .cat-more')
    expect(page.all('.cat-add-part,.cat-move-hint,.cat-earlier,.cat-actions [aria-pressed]')).toHaveLength(0)
    await page.click('.cat-up')
    expect(sent(calls)[0]?.[3]).toEqual({ op: 'sub-move', id: 'acme', sub: 'api', before: 'web' })
    await act(async () => page.root.unmount())
  })

  test('category delivery hint needs a role, including a backup alone on a sub-lane', async () => {
    const data = on()
    const cleared = { by: 'owner', at: 50 }
    data.categories = [{ ...ACME, laneMaster: cleared }]
    const empty = await mount(list(null), data)
    expect(empty.all('.cat-role-hint')).toHaveLength(0)
    await act(async () => empty.root.unmount())
    data.categories = [{ ...ACME, subLanes: [{ ...sub('web', 'Web'), laneMaster: { ...cleared, backup: 'w1' } }] }]
    const assigned = await mount(list(null), data)
    expect(assigned.one('.cat-role-hint').textContent).toBe(
      'If the master is unavailable, the backup gets the message.',
    )
    await act(async () => assigned.root.unmount())
  })

  test('category directory shows addresses, the picker saves once and undo uses the saved revision', async () => {
    const data = on()
    data.categories = [{ ...ACME, laneMaster: { master: 'own', by: 'owner', at: 42 } }, OTHER]
    data.items = [
      item({ key: 'own', name: 'Sun', category: 'acme', status: 'working' }),
      item({ key: 'second', name: 'Rain', category: 'acme', sleeping: true }),
      item({ key: 'third', name: 'Storm', category: 'other', closed: true }),
    ]
    const page = await mount(list(null), data)
    const calls = answers([200, { ok: true, at: 43 }], [409, { ok: false, error: 'stale' }])
    expect(page.one('.cat-role-hint').textContent).toBe('If the master is unavailable, the backup gets the message.')
    const row = '[data-id="acme"] .cat-line'
    expect(page.one(`${row} .cat-address`).textContent).toBe('acme')
    expect(page.one(`${row} .cat-role`).textContent).toContain('Sun')
    expect(page.one(row).textContent).not.toContain('Changed by')
    await page.click(`${row} .cat-more`)
    expect(page.one('.cat-role-actions').textContent).toContain('Changed by owner')
    await page.click('.cat-pick-backup')
    expect(page.one('.cat-picker').textContent).not.toContain('Storm')
    expect(page.one('.cat-options button:disabled').textContent).toContain('Already master')
    await type(page.one('.cat-picker input'), 'rai')
    expect(page.all('.cat-options button')).toHaveLength(1)
    await page.click('.cat-options button')
    expect(sent(calls)).toEqual([
      ['/api/categories', 'POST', '1', { op: 'lane-master', id: 'acme', role: 'backup', key: 'second', expected: 42 }],
    ])
    await page.click('.cat-role-undo button')
    expect(sent(calls)[1]?.[3]).toEqual({ op: 'lane-master', id: 'acme', role: 'backup', key: '', expected: 43 })
    expect(page.one('.cat-error').textContent).toContain('assignment changed')
    await act(async () => page.root.unmount())
  })
  test('category directory resolves local node keys and inherited sub-lane roles', async () => {
    const data = on()
    data.relayedDevices = { master: 'main' }
    data.devices = [{ id: 'local', selfId: 'desk' }] as BoardPayload['devices'] & {}
    data.categories = [
      {
        ...ACME,
        subLanes: [{ ...sub('web', 'Web'), laneMaster: { backup: '@desk:reserve', by: 'owner', at: 44 } }],
        laneMaster: { master: '@desk:own', by: 'owner', at: 42 },
      },
      OTHER,
    ]
    data.items = [
      item({ key: 'own', name: 'Sun', category: 'acme' }),
      item({ key: 'outside', name: 'Wind', category: 'other' }),
      item({ key: 'reserve', name: 'Snow', category: 'acme', subLane: 'api' }),
      item({ key: '@main:second', name: 'Rain', category: 'acme', subLane: 'web', device: 'main' }),
    ]
    const page = await mount(list(), data)
    const calls = answers([200, { ok: true, at: 50 }])
    expect(page.all('.cat-part .cat-recipient').map(e => e.textContent)).toEqual(['Sun', 'Snow'])
    await page.click('.cat-part .cat-more')
    await page.click('.cat-pick-master')
    const groups = () =>
      page
        .all('.cat-options > div')
        .map(el => [
          el.querySelector('p')?.textContent,
          ...Array.from(el.querySelectorAll('.cat-recipient'), n => n.textContent),
        ])
    expect(groups()).toEqual([
      ['Sessions in Web', 'Rain'],
      ['Other sessions in Acme', 'Sun', 'Snow'],
      ['Other sessions', 'Wind'],
    ])
    await type(page.one('.cat-picker input'), 'Rain')
    expect(groups()).toEqual([['Sessions in Web', 'Rain']])
    await page.click('.cat-options button')
    expect(sent(calls)[0]?.[3]).toEqual({
      op: 'lane-master',
      id: 'acme/web',
      role: 'master',
      key: 'second',
      expected: 44,
    })
    await act(async () => page.root.unmount())
  })
  test('top row menu uses the saved order including ungrouped categories and disables the ends', async () => {
    const data = on()
    data.categories = [{ ...ACME, group: 'Studio' }, OTHER, lane('rose', 'Rose', { group: 'Garden' })]
    const page = await mount(list(null), data)
    const calls = answers()
    expect(page.one('#cat-new').textContent).toBe('Category')
    expect(page.one('.cat-tools span').textContent).toBe('3 categories')
    const check = (edge: string, disabled: boolean) =>
      expect((page.one(`.cat-${edge}`) as HTMLButtonElement).disabled).toBe(disabled)
    await page.click('[data-group="Studio"] .cat-section-title button')
    check('earlier', true)
    check('later', false)
    await key(page.one('.cat-later'), 'Escape')
    await page.click('[data-group="Garden"] .cat-section-title button')
    check('earlier', false)
    check('later', true)
    await key(page.one('.cat-earlier'), 'Escape')
    await page.click('[data-id="other"] .cat-more')
    check('earlier', false)
    check('later', false)
    expect(page.one('.cat-earlier').textContent).toContain('top row')
    await page.click('.cat-earlier')
    expect(sent(calls)).toEqual([
      [
        '/api/categories',
        'POST',
        '1',
        { op: 'top-step', block: 'category:other', neighbor: 'group:Studio', direction: -1 },
      ],
    ])
    await act(async () => page.root.unmount())
  })

  test('a move from the menu is one edit, and failure restores focus and the original group', async () => {
    const data = on()
    data.categories = [{ ...ACME, group: 'Studio' }, OTHER]
    const page = await mount(list(null), data)
    const calls = answers([409, { ok: false, error: 'Busy' }])
    const source = '.cat-project[data-id="acme"]'
    const more = `${source} .cat-more`
    expect(page.one(`${source} .cat-settings`).hidden).toBe(true)
    await page.click(`${source} .cat-summary`)
    expect(page.one(`${source} .cat-settings`).hidden).toBe(false)
    await page.click(more)
    await key(page.one('.cat-actions button'), 'ArrowDown')
    expect(document.activeElement?.textContent).toBe('No group')
    await page.click('.cat-actions button[aria-pressed="false"]')
    expect(sent(calls)).toEqual([['/api/categories', 'POST', '1', { op: 'move', id: 'acme', group: '', before: null }]])
    expect(page.one(source).closest('.cat-section')?.getAttribute('data-group')).toBe('Studio')
    expect(page.one('.cat-error').textContent).toContain('Could not save')
    expect(document.activeElement).toBe(page.one(more))
    await act(async () => page.root.unmount())
  })

  test('a group starts locally, can be renamed and removed without creating any settings', async () => {
    const page = await mount(list(null), on())
    const calls = answers()
    await page.click('.cat-new-group')
    await type(page.one('.cat-menu input'), 'First')
    const submit = () =>
      act(async () => {
        page.one('.cat-menu form').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      })
    await submit()
    expect(page.one('.cat-section-title strong').textContent).toBe('First')
    await page.click('.cat-section-title .cat-more')
    await page.click('.cat-actions button')
    await type(page.one('.cat-menu input'), 'Second')
    await submit()
    expect(page.one('.cat-section-title strong').textContent).toBe('Second')
    await page.click('.cat-section-title .cat-more')
    await page.click('.cat-remove')
    await page.click('.cat-remove')
    expect(page.all('.cat-section-title')).toHaveLength(0)
    expect(calls).toEqual([])
    await act(async () => page.root.unmount())
  })

  test('each sub-lane with its count; delete asks first, then sends, its sessions back to the lane', async () => {
    const toasts: string[] = []
    const page = await mount(list(), on(), toasts)
    const row = '.cat-project[data-id="acme"] .cat-part[data-sub="web"]'
    await page.click(`${row} .cat-summary`)
    expect(page.all('.cat-project[data-id="acme"] .cat-part').map(el => el.dataset.sub)).toEqual(['web', 'api', 'ops'])
    expect(page.one(`${row} .cat-count`).textContent).toBe('2 sessions')
    expect(page.one('.cat-part[data-sub="ops"] .cat-count').textContent).toBe('empty')
    const calls = answers()
    await page.click(`${row} .cat-del`)
    expect(page.one(`${row} .cat-row`).dataset.confirm).toBe('1')
    expect(page.one(`${row} .cat-del`).textContent).toBe('Delete? 2 sessions go back to the lane')
    expect(calls).toEqual([])
    await page.click(`${row} .cat-del`)
    expect(sent(calls)).toEqual([['/api/categories', 'POST', '1', { op: 'sub-delete', id: 'acme', sub: 'web' }]])
    expect(toasts).toEqual(['Sub-lane “Web” deleted'])
    await act(async () => page.root.unmount())
  })

  test('add, rename and recolor send the sub-lane ops', async () => {
    const page = await mount(list(), on())
    const calls = answers()
    await page.click('.cat-project .cat-more')
    await page.click('.cat-add-part')
    const add = page.one('.draft-title')
    await type(add, 'Mobile App')
    await key(add, 'Enter')
    await page.click('.cat-part[data-sub="api"] .cat-more')
    await page.click('.cat-rename')
    await act(() => Bun.sleep(35))
    const name = page.one('.cat-part[data-sub="api"] .cat-title')
    expect(document.activeElement).toBe(name)
    await type(name, 'Backend ')
    await act(async () => name.blur())
    await page.click('.cat-part[data-sub="ops"] .cat-summary')
    await page.click('.cat-part[data-sub="ops"] .swatch')
    await page.click('.cat-part[data-sub="ops"] .palette .sw[data-color="green"]')
    expect(sent(calls)).toEqual([
      ['/api/categories', 'POST', '1', { op: 'sub-create', id: 'acme', sub: 'mobile-app', title: 'Mobile App' }],
      ['/api/categories', 'POST', '1', { op: 'sub-update', id: 'acme', sub: 'api', title: 'Backend' }],
      ['/api/categories', 'POST', '1', { op: 'sub-update', id: 'acme', sub: 'ops', color: 'green' }],
    ])
    expect(page.all('.draft-title')).toHaveLength(0)
    expect(page.one('.cat-part[data-sub="ops"] .cat-row').style.getPropertyValue('--lane')).toBe('#34C759')
    await act(async () => page.root.unmount())
  })

  /** The folder field's answers and what follows them come in. */
  const settle = () => act(() => Bun.sleep(30))
  /** Types `text` in `field` and presses Enter; what comes of it has come in. */
  async function enter(field: HTMLElement, text: string) {
    await type(field, text)
    await key(field, 'Enter')
    await settle()
  }
  const WEB = '.cat-project[data-id="acme"] .cat-part[data-sub="web"]'
  const API = '.cat-project[data-id="acme"] .cat-part[data-sub="api"]'
  /** Acme with its folder (`at`), Web with one inside it, API with none, and one only cards name. */
  const withFolders = (at = '/work/acme', web = '/work/acme/web'): BoardPayload => {
    const data = on()
    data.categories = [
      lane('acme', 'Acme', {
        paths: [at],
        subLanes: [
          { ...sub('web', 'Web'), paths: [web] },
          sub('api', 'API'),
          { ...sub('mob', 'mob'), configured: false },
        ],
      }),
      OTHER,
    ]
    return data
  }

  /**
   * The page taken down once the field that has the focus is left and has closed its list, a moment
   * later (folder-field.ts BLUR_MS): its timer would find no page after this file.
   */
  async function leave(page: Awaited<ReturnType<typeof mount>>) {
    const { BLUR_MS } = await import('../../web/src/components/launch/folder-field.ts')
    await act(async () => (dom.window.document.activeElement as HTMLElement | null)?.blur())
    await act(() => Bun.sleep(BLUR_MS + 30))
    expect(page.all('.folder-pop').every(el => el.hidden)).toBe(true)
    await act(async () => page.root.unmount())
  }

  test('a sub-lane\'s folders: the lane\'s "+ folder" on each in the settings; Enter adds the folder as the server resolved it, × takes one off', async () => {
    const calls = answersWithFolders({ '/work/acme/zevra': '/work/acme/Zevra' })
    const page = await mount(list(), withFolders())
    // As the lane's field: the path, its mark and Browse, the list under it; named for its sub-lane.
    const field = page.one(`${WEB} .cat-sub .cat-folder input[name="cwd"]`) as HTMLInputElement
    expect([field.className, field.placeholder, field.getAttribute('aria-label')]).toEqual([
      'path-add',
      '+ folder, Enter',
      'Add a folder to “Web”',
    ])
    expect(field.getAttribute('aria-controls')).toBe('cat-acme/web-pop')
    expect(
      page.all(`${WEB} .folder-state, ${WEB} .folder-browse, ${WEB} .folder-pop, ${WEB} .folder-cols`),
    ).toHaveLength(4)
    expect(page.one(`${API} input[name="cwd"]`).getAttribute('aria-label')).toBe('Add a folder to “API”')
    // One only cards name has no folders, so no field either.
    expect(page.all('.cat-part[data-sub="mob"] input[name="cwd"], .cat-part[data-sub="mob"] .cat-folder')).toEqual([])
    expect(page.all(`${WEB} .path > span`).map(el => el.textContent)).toEqual(['/work/acme/web'])

    await enter(field, '/work/acme/zevra')
    expect(sent(calls)).toEqual([
      [
        '/api/categories',
        'POST',
        '1',
        { op: 'sub-update', id: 'acme', sub: 'web', paths: ['/work/acme/web', '/work/acme/Zevra'] },
      ],
    ])
    expect(field.value).toBe('')
    await page.click(`${WEB} .path button[data-path="/work/acme/web"]`)
    expect(sent(calls.slice(1))).toEqual([
      ['/api/categories', 'POST', '1', { op: 'sub-update', id: 'acme', sub: 'web', paths: [] }],
    ])
    await leave(page)
  })

  test("focused empty, a sub-lane's field offers its lane's sessions' folders, none of the lane's or its sub-lanes'", async () => {
    const data = withFolders()
    const acme = data.categories[0]
    if (acme?.subLanes?.[1]) acme.subLanes[1].paths = ['/work/acme/api']
    data.items = [
      item({ key: 'l', category: 'acme', cwd: '/work/acme', column: 'done' }),
      item({ key: 'w', category: 'acme', subLane: 'web', cwd: '/work/acme/web', column: 'done' }),
      item({ key: 'a', category: 'acme', subLane: 'api', cwd: '/work/acme/api', column: 'done' }),
      item({ key: 'z', category: 'acme', cwd: '/work/acme/zevra', column: 'done' }),
    ]
    const calls = answersWithFolders({})
    const page = await mount(list(), data)
    const offered = (row: string) => {
      const pop = page.one(`${row} .folder-pop`)
      return pop.hidden ? null : [...pop.querySelectorAll('.pop-name')].map(el => el.textContent)
    }
    await page.click(`${WEB} .cat-more`)
    await page.click('.cat-folders')
    await act(() => Bun.sleep(35))
    expect(document.activeElement).toBe(page.one(`${WEB} input[name="cwd"]`))
    expect(offered(WEB)).toEqual(['zevra'])
    // The lane's own field leaves out its own folder alone, as before.
    await page.click('.cat-project .cat-summary')
    await act(async () => page.one('.cat-row[data-id="acme"] > .cat-sub input[name="cwd"]').focus())
    expect(offered('.cat-row[data-id="acme"] > .cat-sub')?.sort()).toEqual(['api', 'web', 'zevra'])
    expect(calls).toEqual([])
    await leave(page)
  })

  test("not added: a folder not there, one the sub-lane has, the lane's own (the note says why); the lane's field adds to the lane", async () => {
    const calls = answersWithFolders({
      '/work/acme': '/work/acme',
      '/work/acme/web': '/work/acme/web',
      '/work/beta': '/work/beta',
    })
    const page = await mount(list(), withFolders())
    const field = page.one(`${WEB} input[name="cwd"]`) as HTMLInputElement
    const note = () => page.one(`${WEB} .field-note`)
    const shown = () => [
      note().hidden ? null : `${note().classList.contains('error') ? 'error: ' : ''}${note().textContent}`,
      field.value,
    ]
    expect(shown()).toEqual([null, ''])
    await enter(field, '/work/nope')
    expect(shown()).toEqual(['error: No such folder: /work/nope', '/work/nope'])
    // The one it has, however it is written: nothing to add, as a lane's.
    await enter(field, '/work/acme/web/')
    expect(shown()).toEqual([null, ''])
    // The lane's own: a session there stays in the lane, so the note says so and the field keeps it.
    await enter(field, '/work/acme/')
    expect(shown()).toEqual(["error: Already the lane's folder", '/work/acme/'])
    expect(calls).toEqual([])
    // The lane's own field is the lane's, as before.
    const own = page.one('.cat-row[data-id="acme"] > .cat-sub input[name="cwd"]') as HTMLInputElement
    expect(own.getAttribute('aria-controls')).toBe('cat-acme-pop')
    expect(own.getAttribute('aria-label')).toBe('Add a folder')
    await enter(own, '/work/beta')
    expect(sent(calls)).toEqual([
      ['/api/categories', 'POST', '1', { op: 'update', id: 'acme', paths: ['/work/acme', '/work/beta'] }],
    ])
    await leave(page)
  })

  test("Windows folders in any case and with any separator: the lane's or another sub-lane's is refused, saying whose; one inside the lane is added", async () => {
    const calls = answersWithFolders({
      'C:\\Work\\acme': 'C:\\Work\\acme',
      'C:\\Work\\Zevra': 'C:\\Work\\Zevra',
      'C:\\Work\\acme\\Portal': 'C:\\Work\\acme\\Portal',
    })
    const page = await mount(list(), withFolders('C:\\Work\\acme', 'c:/work/zevra'))
    const web = page.one(`${WEB} input[name="cwd"]`) as HTMLInputElement
    const api = page.one(`${API} input[name="cwd"]`) as HTMLInputElement
    const note = () => {
      const el = page.one(`${API} .field-note`)
      return el.hidden ? null : el.textContent
    }
    // Its own, written otherwise: nothing to add.
    await enter(web, 'C:\\Work\\Zevra\\')
    expect(web.value).toBe('')
    await enter(api, 'c:/work/ACME/')
    expect([note(), api.value]).toEqual(["Already the lane's folder", 'c:/work/ACME/'])
    await enter(api, 'C:\\WORK\\zevra')
    expect([note(), api.value]).toEqual(['Already the folder of sub-lane “Web”', 'C:\\WORK\\zevra'])
    expect(calls).toEqual([])
    // A folder inside the lane's: the sub-lane's, as the server resolved it.
    await enter(api, 'c:\\work\\acme\\portal')
    expect([note(), api.value]).toEqual([null, ''])
    expect(sent(calls)).toEqual([
      ['/api/categories', 'POST', '1', { op: 'sub-update', id: 'acme', sub: 'api', paths: ['C:\\Work\\acme\\Portal'] }],
    ])
    await leave(page)
  })

  test('Add a sub-lane opens the draft with focus. No draft on a plain opening', async () => {
    const page = await mount(list({ id: 'acme', part: 'subs' }), on())
    await act(async () => {
      await Bun.sleep(45)
    })
    expect(dom.window.document.activeElement).toBe(page.one('.draft-title'))
    await act(async () => page.root.unmount())
    const plain = await mount(list({ id: 'acme' }), off())
    expect(plain.all('.cat-parts, .cat-part, .draft-title')).toEqual([])
    // The lane's own "+ folder" alone, as before sub-lanes.
    expect(plain.all('.cat-row[data-id="acme"] input[name="cwd"]')).toHaveLength(1)
    expect(plain.all('.cat-row').map(el => el.dataset.id)).toEqual(['acme', 'other'])
    await act(async () => plain.root.unmount())
  })
})

describe('Settings', () => {
  const noop = () => {}
  const settings = () => (
    <SettingsPanel
      open
      onClose={noop}
      onOpenProfiles={noop}
      onOpenWake={noop}
      onOpenPhones={noop}
      onOpenMokupilot={noop}
      onOpenAccess={noop}
      onOpenBackup={noop}
      onOpenUpdates={noop}
      onOpenHousekeeping={noop}
      onOpenTimeSettings={noop}
      onOpenCalendarSettings={noop}
      onOpenLocalPaths={noop}
      onOpenTeam={noop}
      onOpenDevices={noop}
    />
  )
  const features = async (page: Awaited<ReturnType<typeof mount>>) => {
    const tab = page.all('.set-tab').find(el => el.textContent?.includes('Features'))
    if (!tab) throw new Error('no Features tab')
    await act(async () => {
      tab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    expect(page.all('.set-switch[aria-label="Sub-lanes"]')).toHaveLength(0)
    expect(page.all('.set-switch').length).toBeGreaterThan(0)
  }

  test('Features has no parts switch with or without parts', async () => {
    for (const data of [off(), on()]) {
      const page = await mount(settings(), data)
      await features(page)
      await act(async () => page.root.unmount())
    }
  })
})

test('paired browsers cannot read the other device’s sub-lane choices or folds', async () => {
  const { laneStorageKey } = await import('../../web/src/state/storage.ts')
  const root = document.documentElement
  const keys = ['board.filter', 'board.laneChoices', 'board.parentChoices', 'board.subFolds']
  try {
    root.setAttribute('data-remote', '')
    root.setAttribute('data-device', 'one')
    for (const key of keys) dom.window.localStorage.setItem(laneStorageKey(key), 'first')
    root.setAttribute('data-device', 'two')
    for (const key of keys) expect(dom.window.localStorage.getItem(laneStorageKey(key))).toBeNull()
    root.setAttribute('data-device', 'one')
    for (const key of keys) expect(dom.window.localStorage.getItem(laneStorageKey(key))).toBe('first')
  } finally {
    root.removeAttribute('data-device')
    root.removeAttribute('data-remote')
  }
})

test('fresh grouped snapshot removes the final stale keys on disk and keeps empty and valid siblings', async () => {
  const { spyOn } = await import('bun:test')
  const live = await import('../../web/src/api/useBoard.ts')
  const { BoardProvider } = await import('../../web/src/state/BoardProvider.tsx')
  const spy = spyOn(live, 'useBoard')
  const counts = ['board.laneChoices', 'board.parentChoices']
  const stored = () => counts.map(k => JSON.parse(localStorage.getItem(k) ?? '{}'))
  const active = { ...ACME, group: 'Garden', parentId: 'parent:green' }
  const present = { ...OTHER, group: 'Lake', parentId: 'parent:blue', subLanes: [sub('api', 'API')] }
  try {
    for (const sibling of [null, [], ['api']]) {
      const root = createRoot(document.createElement('div'))
      const draw = async (categories: BoardCategory[] | null, stale = false) => {
        spy.mockReturnValue(board({ data: categories ? payload({ categories, subLanes: true, stale }) : null }))
        await act(async () =>
          root.render(
            <I18nProvider lang="en">
              <BoardProvider>
                <span />
              </BoardProvider>
            </I18nProvider>,
          ),
        )
      }
      const kept = sibling ? { [present.id]: sibling } : {}
      const groups = sibling ? { 'parent:blue': sibling.length ? [present.id] : [] } : {}
      const original = [
        { ...kept, acme: ['web'] },
        { ...groups, 'parent:green': ['acme'] },
      ]
      for (const [i, k] of counts.entries()) localStorage.setItem(k, JSON.stringify(original[i]))
      await draw(null)
      await draw([])
      await draw([present], true)
      // The first grouped snapshot starts a code split. Settle that same
      // import before checking what the stale and fresh snapshots persisted.
      await act(async () => {
        await import('../../web/src/parts/lane-choices.ts')
      })
      expect(stored()).toEqual(original)
      await draw([present])
      expect(stored()).toEqual([kept, groups])
      await draw([])
      expect(stored()).toEqual([kept, groups])
      await draw([active, present])
      expect(stored()).toEqual([kept, groups])
      await act(async () => root.unmount())
    }
  } finally {
    spy.mockRestore()
  }
})
test('the first group on a live board keeps its cards, input, terminal and intervening picks', async () => {
  const { spyOn } = await import('bun:test')
  const live = await import('../../web/src/api/useBoard.ts')
  const { BoardProvider, useBoardContext } = await import('../../web/src/state/BoardProvider.tsx')
  const { useLayoutEffect } = await import('react')
  const spy = spyOn(live, 'useBoard')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const ready: boolean[] = []
  let opened = 0,
    closed = 0,
    changed = false
  const grouped = { ...ACME, group: 'Garden', parentId: 'parent:one' }
  const cats = [grouped, { ...OTHER, group: 'Garden', parentId: 'parent:one' }]
  function Terminal() {
    useLayoutEffect(() => {
      opened++
      return () => {
        closed++
      }
    }, [])
    return <input aria-label="terminal" />
  }
  function Probe() {
    const { data, canEdit, canMutate, dispatch, ui } = useBoardContext()
    useLayoutEffect(() => {
      ready.push(!!data && canEdit && canMutate)
      if (data?.categories[0]?.group && !changed) {
        changed = true
        dispatch({ type: 'query', text: 'draft' })
        dispatch({ type: 'toggleLane', id: 'acme/web', categories: cats })
      }
    })
    return (
      <>
        {data?.items.length ? <Terminal /> : null}
        <output>
          {ui.query} {ui.filter.join()}
        </output>
      </>
    )
  }
  const draw = async (categories: BoardCategory[]) => {
    spy.mockReturnValue(board({ data: { ...on(), categories } }))
    await act(async () =>
      root.render(
        <I18nProvider lang="en">
          <BoardProvider>
            <Probe />
          </BoardProvider>
        </I18nProvider>,
      ),
    )
  }
  try {
    await draw([ACME, OTHER])
    const input = host.querySelector('input')
    if (!input) throw Error('terminal missing')
    input.value = 'draft in progress'
    input.focus()
    localStorage.setItem('board.laneChoices', JSON.stringify({ acme: ['api'] }))
    await draw(cats)
    await act(async () => {
      await import('../../web/src/parts/lane-choices.ts')
    })
    expect(ready.every(Boolean)).toBe(true)
    expect([opened, closed]).toEqual([1, 0])
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('draft in progress')
    expect(host.querySelector('output')?.textContent).toBe('draft acme/web')
    expect(JSON.parse(localStorage.getItem('board.laneChoices') ?? '{}').acme).toEqual(['web'])
  } finally {
    await act(async () => root.unmount())
    spy.mockRestore()
  }
})
