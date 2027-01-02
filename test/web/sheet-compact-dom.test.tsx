// The compact session sheet (#345) on a real DOM (jsdom): the head's chevron folds and opens its
// fold on the spring, and a second tap midway turns it back from where it is; the choice is kept
// per width class and comes back; a phone starts compact; the helpers' strip folds into their count,
// which opens their list; the open question is cut to two lines and opens on a tap; the action row
// opens from the footer line; a flow outside the sheet that needs the fold has it opened without
// the choice changing; reduced motion draws no movement, and a cross-fade instead. Layout is not
// here (jsdom has none): the sizes the stylesheet would give each state are stood in by a fake
// getComputedStyle, and the frames are stepped by hand. What the stylesheet does with the folded
// states is read from its text in sheet-compact.test.tsx.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, StrictMode, useState } from 'react'
import type { PublicHelper } from '../../src/core/helpers.ts'
import type { BoardDevice } from '../../src/core/payload.ts'
import type { Item } from '../../src/core/types.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import type { SessionDetail } from '../../web/src/api/client.ts'
import type { DetailSnapshot } from '../../web/src/hooks/useSessionDetail.ts'
import type { DeskDeps, QuestionDesk } from '../../web/src/models/question-desk.ts'

let createRoot: typeof import('react-dom/client').createRoot
let SheetHead: typeof import('../../web/src/components/sheet/SheetHead.tsx').SheetHead
let SheetView: typeof import('../../web/src/components/sheet/Sheet.tsx').SheetView
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let useSheetDensity: typeof import('../../web/src/hooks/useSheetDensity.ts').useSheetDensity
let emptyDetail: typeof import('../../web/src/hooks/useSessionDetail.ts').emptyDetail
let support: typeof import('./support/board.tsx')
let sheetScene: typeof import('./support/sheet-scene.tsx')
let DENSITY_KEYS: typeof import('../../web/src/models/sheet-density.ts').DENSITY_KEYS
let revealSheetDetails: typeof import('../../web/src/models/sheet-reveal.ts').revealSheetDetails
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
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()

// What the page's media queries say now.
const media = { phone: false, reduce: false }
// What a ResizeObserver watches: its callbacks are run by hand too (the browser also reports an element
// that left the page, at 0 by 0).
const watching: { notify: () => void; el: Element }[] = []
// The frames the springs ask for, run by hand.
let queue: ((now: number) => void)[] = []
let clock = 1000

/** The sizes the stylesheet gives each state of a part that folds: [folded, open]. */
const SIZES: Record<string, [number, number]> = {
  'sheet-details': [0, 120],
  'sheet-helpers': [0, 60],
  'sheet-actions': [0, 36],
  'asked-clip': [36, 90],
}
function fakeStyle(el: Element): Record<string, string> {
  const key = Object.keys(SIZES).find(k => el.id === k || el.classList.contains(k))
  const [folded, open] = key ? (SIZES[key] as [number, number]) : [0, 0]
  const px = (n: number) => `${n}px`
  return {
    height: px(el.hasAttribute('data-folded') ? folded : open),
    paddingTop: '0px',
    paddingBottom: '0px',
    marginTop: '0px',
    marginBottom: '0px',
    width: '300px',
    columnGap: '6px',
  }
}

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of [...DOM_GLOBALS, ...OWN_GLOBALS, 'IS_REACT_ACT_ENVIRONMENT'])
    saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  g.IS_REACT_ACT_ENVIRONMENT = true
  const own: Record<(typeof OWN_GLOBALS)[number], unknown> = {
    matchMedia: (query: string) => ({
      get matches() {
        if (query.includes('prefers-reduced-motion')) return media.reduce
        return query.includes('max-width: 760px') ? media.phone : false
      },
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame: (cb: (now: number) => void) => queue.push(cb),
    cancelAnimationFrame: () => {},
    getComputedStyle: fakeStyle,
    ResizeObserver: class {
      constructor(private notify: () => void) {}
      observe(el: Element) {
        watching.push({ notify: this.notify, el })
      }
      disconnect() {
        for (let i = watching.length - 1; i >= 0; i--) if (watching[i]?.notify === this.notify) watching.splice(i, 1)
      }
    },
  }
  for (const k of OWN_GLOBALS)
    Object.defineProperty(g, k, { value: own[k], configurable: true, writable: true })
    // models/spring.ts took the reduced-motion query when it loaded, maybe for another test file: the page's
    // answer here is this file's.
  ;({ reducedMotion, stopAllSprings } = await import('../../web/src/models/spring.ts'))
  reducedBefore = Object.getOwnPropertyDescriptor(reducedMotion, 'matches')
  Object.defineProperty(reducedMotion, 'matches', { configurable: true, get: () => media.reduce })
  ;({ createRoot } = await import('react-dom/client'))
  ;({ SheetHead } = await import('../../web/src/components/sheet/SheetHead.tsx'))
  ;({ SheetView } = await import('../../web/src/components/sheet/Sheet.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ useSheetDensity } = await import('../../web/src/hooks/useSheetDensity.ts'))
  ;({ emptyDetail } = await import('../../web/src/hooks/useSessionDetail.ts'))
  ;({ DENSITY_KEYS } = await import('../../web/src/models/sheet-density.ts'))
  ;({ revealSheetDetails } = await import('../../web/src/models/sheet-reveal.ts'))
  support = await import('./support/board.tsx')
  sheetScene = await import('./support/sheet-scene.tsx')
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
  // The springs' frame loop is shared by every test file of the run: one left running by another
  // would hold it, and none of these would move.
  stopAllSprings()
  media.phone = false
  media.reduce = false
  queue = []
  watching.length = 0
  dom.window.localStorage.clear()
  dom.window.document.body.innerHTML = '<div id="root"></div>'
})

// A spring left running here would hold the loop for the tests after it, and a sheet left mounted keeps
// listening for the asks of other files' tests.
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
const clickOn = (el: Element | null, detail = 1) => {
  expect(el).toBeTruthy()
  return act(async () => void el?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail })))
}
/** Frames of the springs, 16 ms apart, until none is asked for or `max` ran. */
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
const height = (el: HTMLElement) => Number.parseFloat(el.style.height)
const bare = (el: HTMLElement) => el.getAttribute('style') ?? ''

const session = (key: string, question: string): Item =>
  ({
    key,
    session: key,
    name: `Session ${key}`,
    pane: `p-${key}`,
    workspace: 'web',
    cwd: '/work',
    status: 'idle',
    column: 'me',
    attention: 'ask',
    question,
    autoName: key,
    category: 'other',
    categorySet: true,
    sleeping: false,
  }) as Item
const asking = session('a', 'Keep the name in the report? Bill the fix, and in which code?')

const HELPER = {
  id: 'h1',
  kind: 'agent',
  type: 'general',
  name: 'h1',
  description: 'check the ledger',
  color: '',
  model: '',
  background: false,
  parent: null,
  toolUseId: null,
  workflow: null,
  phase: '',
  status: 'running',
  startedAt: 1,
  endedAt: null,
  activity: 1,
  prompt: '',
  from: '',
  now: null,
  after: '',
  waiting: 0,
  tokens: null,
  result: '',
} as PublicHelper

/** A detail read for the session, with its helpers. */
const withHelpers = (it: Item): DetailSnapshot => ({
  key: it.key,
  status: 'ready',
  error: '',
  at: 1,
  data: {
    item: it,
    conversation: [],
    screen: '',
    dialog: null,
    checkout: false,
    helpers: [HELPER],
    workflows: [],
  } as unknown as SessionDetail,
})

interface Calls {
  helpers: number
  dismissed: number
}

/** The sheet's head and what is under it, wired as Sheet.tsx wires them to the density. */
function Sheet({ it, detail, calls }: { it: Item; detail: DetailSnapshot; calls: Calls }) {
  const density = useSheetDensity(it.key)
  const [actionsOpen, setActionsOpen] = useState(false)
  return (
    <>
      <SheetHead
        item={it}
        missing={false}
        card={{ disabled: false, open: false }}
        fold={{
          compact: density.compact,
          onToggle: density.toggle,
          helpers: { count: 2, running: true, label: 'Helpers: 2 at work', onOpen: () => void calls.helpers++ },
        }}
      />
      <SheetView
        open={it.key}
        item={it}
        detail={detail}
        composer={sheetScene.composerOf({ open: it.key })}
        compact={density.compact}
        actionsOpen={actionsOpen}
        onActionsToggle={() => setActionsOpen(was => !was)}
        onDismiss={() => void calls.dismissed++}
      />
    </>
  )
}

async function mount(
  options: { it?: Item; detail?: (it: Item) => DetailSnapshot; strict?: boolean; calls?: Calls } = {},
) {
  const calls = options.calls ?? { helpers: 0, dismissed: 0 }
  const root = createRoot(need('#root'))
  const value = support.board({ data: support.payload({ items: [asking] }), ui: { open: 'a' } })
  const draw = (it: Item) => {
    const page = (
      <I18nProvider lang="en">
        <BoardContext.Provider value={value}>
          <Sheet it={it} detail={options.detail?.(it) ?? emptyDetail(it.key)} calls={calls} />
        </BoardContext.Provider>
      </I18nProvider>
    )
    return act(async () => root.render(options.strict ? <StrictMode>{page}</StrictMode> : page))
  }
  await draw(options.it ?? asking)
  let gone = false
  const unmount = async () => {
    if (gone) return
    gone = true
    await act(async () => root.unmount())
  }
  mounted.push(unmount)
  return { calls, redraw: draw, unmount }
}

const kept = (key: string) => dom.window.localStorage.getItem(key)

test('a wide panel starts with the head whole; the chevron folds it on the spring, and its choice is kept', async () => {
  const { unmount } = await mount()
  const toggle = need('#sheet-compact-toggle')
  const details = need('#sheet-details')
  expect([toggle.getAttribute('aria-expanded'), details.hasAttribute('data-folded')]).toEqual(['true', false])
  expect(q('.sheet-headline > #sheet-name')).toBeTruthy()

  await clickOn(toggle)
  // Folding: the fold goes from its open size, a frame at a time, to nothing; the chevron already says so.
  expect([toggle.getAttribute('aria-expanded'), details.hasAttribute('data-folded')]).toEqual(['false', true])
  expect(details.hasAttribute('data-moving')).toBe(true)
  expect(height(details)).toBe(120)
  await frames(6)
  expect(height(details)).toBeGreaterThan(0)
  expect(height(details)).toBeLessThan(120)
  await frames()
  expect(details.hasAttribute('data-moving')).toBe(false)
  expect(bare(details)).toBe('')
  expect(details.hasAttribute('data-folded')).toBe(true)

  // Kept for this width, and only for it.
  expect(kept(DENSITY_KEYS.wide)).toBe('compact')
  expect(kept(DENSITY_KEYS.phone)).toBeNull()
  await unmount()
  dom.window.document.body.innerHTML = '<div id="root"></div>'
  await mount()
  expect(need('#sheet-details').hasAttribute('data-folded')).toBe(true)
  expect(need('#sheet-compact-toggle').getAttribute('aria-expanded')).toBe('false')
})

test('a second tap midway turns it back from where it is, with no jump, and it opens whole', async () => {
  await mount()
  const details = need('#sheet-details')
  await clickOn(need('#sheet-compact-toggle'))
  await frames(8)
  const midway = height(details)
  expect(midway).toBeGreaterThan(0)
  expect(midway).toBeLessThan(120)
  await clickOn(need('#sheet-compact-toggle'))
  // Drawn at once from the height it was at: not from folded, not from whole.
  expect(details.hasAttribute('data-folded')).toBe(false)
  expect(Math.abs(height(details) - midway)).toBeLessThan(0.5)
  await frames()
  expect(details.hasAttribute('data-moving')).toBe(false)
  expect(bare(details)).toBe('')
  expect(kept(DENSITY_KEYS.wide)).toBe('full')
})

test('under React’s StrictMode, which runs every effect twice, the fold folds and opens once', async () => {
  await mount({ strict: true })
  const details = need('#sheet-details')
  await clickOn(need('#sheet-compact-toggle'))
  expect(height(details)).toBe(120)
  await frames()
  expect([details.hasAttribute('data-folded'), details.hasAttribute('data-moving'), bare(details)]).toEqual([
    true,
    false,
    '',
  ])
  await clickOn(need('#sheet-compact-toggle'))
  await frames()
  expect([details.hasAttribute('data-folded'), details.hasAttribute('data-moving'), bare(details)]).toEqual([
    false,
    false,
    '',
  ])
})

test('a phone starts compact; its choice does not touch the wide one', async () => {
  media.phone = true
  dom.window.localStorage.setItem(DENSITY_KEYS.wide, 'full')
  await mount()
  expect(need('#sheet-details').hasAttribute('data-folded')).toBe(true)
  await clickOn(need('#sheet-compact-toggle'))
  await frames()
  expect(need('#sheet-details').hasAttribute('data-folded')).toBe(false)
  expect([kept(DENSITY_KEYS.phone), kept(DENSITY_KEYS.wide)]).toEqual(['full', 'full'])
})

test('with reduced motion nothing moves: no frame is asked for, no size is set', async () => {
  media.reduce = true
  await mount()
  const details = need('#sheet-details')
  await clickOn(need('#sheet-compact-toggle'))
  expect(queue.length).toBe(0)
  expect(details.hasAttribute('data-folded')).toBe(true)
  expect(details.hasAttribute('data-moving')).toBe(false)
  expect(bare(details)).toBe('')
})

test('with reduced motion what folds fades out before it is gone, and what opens fades in', async () => {
  media.reduce = true
  // jsdom has no Web Animations: each fade is a call, finished by hand. Several parts fold with the
  // head (its fold, the helpers' strip, the action row): the fade of the head's fold is the one read.
  const fades: { on: Element; frames: unknown; cancelled: boolean; end: () => void }[] = []
  const proto = dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
  proto.animate = function (this: Element, frames: unknown) {
    let end = () => {}
    const finished = new Promise<void>(resolve => {
      end = resolve
    })
    const fade = {
      on: this,
      frames,
      cancelled: false,
      end,
      finished,
      cancel: () => {
        fade.cancelled = true
      },
    }
    fades.push(fade)
    return fade
  }
  try {
    await mount()
    const details = need('#sheet-details')
    const own = () => fades.filter(f => f.on === details)
    await clickOn(need('#sheet-compact-toggle'))
    // It stays drawn as it was while it fades: the folded state comes when the fade is over.
    expect(own().map(f => f.frames)).toEqual([{ opacity: [1, 0] }])
    expect([details.hasAttribute('data-folded'), details.hasAttribute('data-moving')]).toEqual([true, true])
    await act(async () => {
      own()[0]?.end()
      await Promise.resolve()
    })
    expect(details.hasAttribute('data-moving')).toBe(false)
    expect(own()[0]?.cancelled).toBe(true)
    // Opening: it is there at once and fades in.
    await clickOn(need('#sheet-compact-toggle'))
    expect(own().map(f => f.frames)).toEqual([{ opacity: [1, 0] }, { opacity: [0, 1] }])
    expect([details.hasAttribute('data-folded'), details.hasAttribute('data-moving')]).toEqual([false, false])
    // A tap in the middle of a fade-out cancels it and the part is drawn for the state it was turned to.
    await clickOn(need('#sheet-compact-toggle'))
    await clickOn(need('#sheet-compact-toggle'))
    expect(own()[2]?.cancelled).toBe(true)
    expect([details.hasAttribute('data-folded'), details.hasAttribute('data-moving')]).toEqual([false, false])
    expect(queue.length).toBe(0)
  } finally {
    Reflect.deleteProperty(proto, 'animate')
  }
})

test('the controls are real buttons a keyboard reaches, and what the chevron controls is there', async () => {
  media.phone = true
  await mount({ detail: withHelpers })
  for (const id of ['sheet-compact-toggle', 'sheet-helpers-chip']) {
    const el = need(`#${id}`)
    el.focus()
    expect([el.tagName, el.getAttribute('type'), el.tabIndex, dom.window.document.activeElement === el]).toEqual([
      'BUTTON',
      'button',
      0,
      true,
    ])
    expect(el.hasAttribute('disabled')).toBe(false)
  }
  // The head's fold, the helpers' strip and the action row: all there for it to name.
  const controls = (need('#sheet-compact-toggle').getAttribute('aria-controls') ?? '').split(' ')
  expect(controls).toEqual(['sheet-details', 'sheet-helpers', 'sheet-actions'])
  for (const id of controls) expect([id, !!q(`#${id}`)]).toEqual([id, true])
})

test('the helpers’ strip folds into their count, which opens their list; the chevron brings the strip back', async () => {
  media.phone = true
  const { calls } = await mount({ detail: withHelpers })
  const strip = need('#sheet-helpers')
  expect([strip.hasAttribute('data-folded'), strip.hasAttribute('hidden')]).toEqual([true, false])
  await clickOn(need('#sheet-helpers-chip'))
  expect(calls.helpers).toBe(1)
  await clickOn(need('#sheet-compact-toggle'))
  expect(height(strip)).toBe(0)
  await frames(6)
  expect(height(strip)).toBeGreaterThan(0)
  await frames()
  expect([strip.hasAttribute('data-folded'), strip.hasAttribute('data-moving'), bare(strip)]).toEqual([
    false,
    false,
    '',
  ])
  expect(strip.textContent).toContain('check the ledger')
})

test('the open question stays: two lines of it and its button, and a tap on the text opens it whole', async () => {
  media.phone = true
  // The browser's layout says the text is cut at two lines: its whole is taller than they are. An
  // element that left the page has no size (the browser reports it at 0 by 0).
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && this.classList.contains('asked-clip') ? 90 : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && this.classList.contains('asked-clip') ? 36 : 0
    },
  })
  try {
    const { calls } = await mount()
    // The text moved into a button once it was cut; the observer reports the element it left, drawn
    // at 0 by 0, and that is not the question fitting (it did, once: the chevron never stayed).
    await act(async () => void watching.map(w => w.notify()))
    const clip = need('.asked-clip')
    const toggle = need('.asked-toggle')
    expect([toggle.tagName, toggle.getAttribute('aria-expanded'), clip.hasAttribute('data-folded')]).toEqual([
      'BUTTON',
      'false',
      true,
    ])
    expect(toggle.textContent).toContain('Keep the name in the report?')
    // Never hidden: its button is there while it is cut.
    expect(need('.asked-dismiss').hasAttribute('disabled')).toBe(false)

    await clickOn(toggle)
    expect([toggle.getAttribute('aria-expanded'), clip.hasAttribute('data-folded')]).toEqual(['true', false])
    expect(height(clip)).toBe(36)
    await frames(5)
    expect(height(clip)).toBeGreaterThan(36)
    await frames()
    expect(bare(clip)).toBe('')
    expect(toggle.getAttribute('title')).toBe('Show less')

    await clickOn(toggle)
    await frames()
    expect([toggle.getAttribute('aria-expanded'), clip.hasAttribute('data-folded')]).toEqual(['false', true])

    await clickOn(need('.asked-dismiss'))
    expect(calls.dismissed).toBe(1)
  } finally {
    Reflect.deleteProperty(dom.window.HTMLElement.prototype, 'scrollHeight')
    Reflect.deleteProperty(dom.window.HTMLElement.prototype, 'clientHeight')
  }
})

test('a question opened whole is folded again when another one comes; one that is no longer cut loses its chevron', async () => {
  media.phone = true
  let cutAt: number | null = 90
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && this.classList.contains('asked-clip') ? (cutAt ?? 36) : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && this.classList.contains('asked-clip') ? 36 : 0
    },
  })
  try {
    const { redraw } = await mount()
    await clickOn(need('.asked-toggle'))
    await frames()
    expect(need('.asked-toggle').getAttribute('aria-expanded')).toBe('true')
    // The next question of the same session starts at its two lines.
    await redraw({ ...asking, question: 'Another question, as long as the first one, or longer than that.' })
    expect([
      need('.asked-toggle').getAttribute('aria-expanded'),
      need('.asked-clip').hasAttribute('data-folded'),
    ]).toEqual(['false', true])
    await frames()
    // The panel gets wider: the text fits its two lines, and there is nothing to open.
    cutAt = null
    await act(async () => void watching.map(w => w.notify()))
    expect(q('.asked-toggle')).toBeNull()
    expect(need('.asked-dismiss')).toBeTruthy()
  } finally {
    Reflect.deleteProperty(dom.window.HTMLElement.prototype, 'scrollHeight')
    Reflect.deleteProperty(dom.window.HTMLElement.prototype, 'clientHeight')
  }
})

test('a question that fits in its two lines has nothing to open, and still has its button', async () => {
  media.phone = true
  await mount()
  expect(q('.asked-toggle')).toBeNull()
  expect(need('.asked-clip').textContent).toContain('Keep the name in the report?')
  expect(need('.asked-dismiss')).toBeTruthy()
})

test('the action row opens from the footer line; the buttons were in it all along', async () => {
  media.phone = true
  await mount()
  const row = need('#sheet-actions')
  const toggle = need('.foot-toggle')
  expect([toggle.getAttribute('aria-expanded'), row.hasAttribute('data-folded')]).toEqual(['false', true])
  // Folded, the row's buttons are still laid out (its fit reads their widths) and reachable once it opens.
  expect(row.querySelector('#sheet-more')).toBeTruthy()
  await clickOn(toggle)
  await frames()
  expect([toggle.getAttribute('aria-expanded'), row.hasAttribute('data-folded')]).toEqual(['true', false])
  expect(bare(row)).toBe('')
  await clickOn(toggle)
  await frames()
  expect([toggle.getAttribute('aria-expanded'), row.hasAttribute('data-folded')]).toEqual(['false', true])
})

test('the head turned whole, the footer is as it was: a row with no chevron on its line', async () => {
  media.phone = true
  await mount()
  expect(need('.composer-actions').hasAttribute('data-folded')).toBe(true)
  await clickOn(need('#sheet-compact-toggle'))
  await frames()
  expect(q('.foot-toggle')).toBeNull()
  expect(need('.composer-actions').hasAttribute('data-folded')).toBe(false)
  expect(need('.composer-actions').hasAttribute('id')).toBe(false)
  expect(bare(need('.composer-actions'))).toBe('')
})

test('a flow outside the sheet that needs the fold has it opened for that session, and the choice is not changed', async () => {
  media.phone = true
  dom.window.localStorage.setItem(DENSITY_KEYS.phone, 'compact')
  await mount()
  const details = need('#sheet-details')
  expect(details.hasAttribute('data-folded')).toBe(true)
  // Another session's field, or one the sheet has not shown yet: this one stays as it was, and the head
  // of that one is compact, which the flow is told (it waits for the fold to open).
  await act(async () => void revealSheetDetails('b'))
  expect(details.hasAttribute('data-folded')).toBe(true)
  expect(revealSheetDetails('c')).toBe(true)
  // This one's: its fold opens, and the page's choice stays compact.
  let asked = false
  await act(async () => {
    asked = revealSheetDetails('a')
  })
  expect(asked).toBe(true)
  expect(details.hasAttribute('data-folded')).toBe(false)
  await frames()
  expect(kept(DENSITY_KEYS.phone)).toBe('compact')
  // Nothing is asked of a fold that is open.
  expect(revealSheetDetails('a')).toBe(false)
  // The chevron then folds it, and that is kept as the choice.
  expect(need('#sheet-compact-toggle').getAttribute('aria-expanded')).toBe('true')
  await clickOn(need('#sheet-compact-toggle'))
  await frames()
  expect(details.hasAttribute('data-folded')).toBe(true)
  expect(kept(DENSITY_KEYS.phone)).toBe('compact')
})

async function startupSheet(devices: BoardDevice[] = []) {
  const { useQuestions } = await import('../../web/src/hooks/useQuestions.ts')
  const { SheetQuestion } = await import('../../web/src/components/questions/SheetQuestion.tsx')
  const { SETTLE_MS } = await import('../../web/src/models/question-desk.ts')
  const { translator } = await import('../../src/core/i18n/translator.ts')
  const warning = translator('en')('qa.unknown')
  const prompt = {
    kind: 'permission' as const,
    title: 'Codex update',
    body: ['0.178.0 → 0.179.0'],
    more: 0,
    prompt: 'Choose',
    options: [{ n: 2, label: 'Skip once' }],
    fingerprint: 'startup:fixture',
  }
  function Card({ it, detail }: { it: Item; detail: DetailSnapshot }) {
    const questions = useQuestions()
    const form = questions.mount(it, detail.data) && <SheetQuestion questions={questions} />
    return (
      <SheetView
        open={it.key}
        item={it}
        detail={detail}
        form={form}
        startupWarning={questions.startupWarning}
        composer={sheetScene.composerOf({ open: it.key })}
      />
    )
  }
  const root = createRoot(need('#root'))
  mounted.push(async () => act(async () => root.unmount()))
  const toasts: string[] = []
  const draw = (it: Item, show = false, read = it) => {
    const detail = withHelpers(read)
    if (detail.data) detail.data.dialog = show ? prompt : null
    const value = support.board({
      data: support.payload({ items: [it], devices }),
      ui: { open: it.key },
      toast: text => toasts.push(text),
    })
    return act(async () =>
      root.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={value}>
            <Card it={it} detail={detail} />
          </BoardContext.Provider>
        </I18nProvider>,
      ),
    )
  }
  return { draw, prompt, warning, toasts, SETTLE_MS }
}

for (const late of [false, true]) {
  test(`Codex startup outcome stays on its sheet after detail removes the form (reply ${late ? 'after switch' : 'before refresh'})`, async () => {
    const { draw, prompt, warning, toasts, SETTLE_MS } = await startupSheet()
    const target = support.item({
      key: 'pane-w1:p1',
      pane: 'w1:p1',
      session: null,
      codexRun: '42@term-A',
      agent: 'codex',
      terminal: 'term-A',
      column: 'me',
      status: 'blocked',
    })
    const requests: unknown[] = []
    const reply = Promise.withResolvers<Response>()
    const respond = () => reply.resolve(Response.json({ ok: false, stopped: true, error: warning }, { status: 409 }))
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push([url, JSON.parse(String(init.body))])
      return reply.promise
    }) as typeof fetch
    try {
      if (!late) respond()
      await draw(target, true)
      await new Promise(resolve => setTimeout(resolve, SETTLE_MS + 20))
      await clickOn(need('[data-perm="2"]'))
      expect(requests).toEqual([
        ['/api/session/pane-w1%3Ap1/permit', { session: target.session, fingerprint: prompt.fingerprint, option: 2 }],
      ])
      if (late) {
        await draw({ ...target, session: 'other' })
        await act(async () => respond())
        expect(need('#root').textContent).not.toContain(warning)
      } else {
        expect(need('#root').textContent).toContain(warning)
        expect(need('[data-perm="2"]').hasAttribute('disabled')).toBe(true)
      }
      await draw(target)
      expect(q('[data-perm]')).toBeNull()
      expect(q('#sheet-question .qa')).toBeNull()
      expect(need('#root').textContent).toContain(warning)
      const alert = need('[role="alert"]')
      expect(alert.textContent).toContain(warning)
      expect(alert.closest('[hidden]')).toBeNull()
      await draw({ ...target, status: 'working', column: 'work' })
      expect(need('#root').textContent).toContain(warning)
      for (const change of [{ session: 'other' }, { device: 'lab' }, { terminal: 'term-B' }, { key: 'other' }]) {
        await draw({ ...target, ...change })
        expect(need('#root').textContent).not.toContain(warning)
      }
      await draw(target)
      const { codexRun, ...rest } = target
      const registered = { ...rest, key: 'registered', session: 'registered' }
      await draw(registered)
      expect(need('#root').textContent).not.toContain(warning)
      const same = { ...registered, startupRun: codexRun ?? '' }
      for (const change of [
        { startupRun: '43@term-A' },
        { device: 'lab' },
        { terminal: 'term-B' },
        { pane: 'w1:p2' },
      ]) {
        await draw({ ...same, ...change })
        expect(need('#root').textContent).not.toContain(warning)
      }
      await draw(same)
      expect(need('#root').textContent).toContain(warning)
      await clickOn(need('#sheet-question [role="alert"] button'))
      await draw(target)
      expect(need('#root').textContent).not.toContain(warning)
      expect(toasts).toEqual([])
      expect(requests).toHaveLength(1)
    } finally {
      globalThis.fetch = realFetch
    }
  })
}

test('Codex startup shows an unknown outcome when a forwarded permit loses its reply, without retrying', async () => {
  const { dispatch } = await import('../../src/server/http.ts')
  const { createNodeProxy } = await import('../../src/server/routes/node-proxy.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const target = support.item({
    key: '@lab:pane-p',
    device: 'lab',
    pane: 'p',
    session: null,
    codexRun: '42@term',
    agent: 'codex',
    terminal: 'term',
    column: 'me',
    status: 'blocked',
  })
  const sent: unknown[] = []
  let door = false
  const link = {
    state: () => ({ state: 'online', since: 0, heardAt: null }),
    onState: () => () => {},
    fetch: async (path: string, init: RequestInit) => {
      if (!door) return Response.json({ error: 'node-offline' }, { status: 503 })
      sent.push([path, JSON.parse(String(init.body))])
      throw new Error('simulated link loss after forwarding')
    },
  } as unknown as Link
  const { route } = createNodeProxy({
    cfg: normalizeConfig({
      categories: [],
      wakeUrl: null,
      nodes: { devices: { lab: { link: { kind: 'direct', url: 'http://127.0.0.1:45001' } } } },
    }),
    links: { link: id => (id === 'lab' ? link : null), onChange: () => () => {} },
    find: () => undefined,
    own: () => [],
    remote: () => [],
    local: [],
  })
  const realFetch = globalThis.fetch
  const device = { id: 'lab', kind: 'direct', link: link.state() } as BoardDevice
  const { draw, prompt, warning, toasts, SETTLE_MS } = await startupSheet([device])
  const replies: unknown[] = []
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const url = new URL(path, 'http://127.0.0.1:12345')
    const response = await dispatch([route], new Request(url, init), url, decodeURIComponent(url.pathname), {
      port: 12345,
      token: 'fixture',
      stale: () => false,
    })
    replies.push(await response.clone().json())
    return response
  }) as typeof fetch
  try {
    await draw(target, true)
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS + 20))
    await clickOn(need('[data-perm="2"]'))
    expect(sent).toEqual([])
    expect(need('#root').textContent).not.toContain(warning)
    expect(need('[data-perm="2"]').hasAttribute('disabled')).toBe(false)
    door = true
    await clickOn(need('[data-perm="2"]'))
    expect(sent).toEqual([
      ['/api/session/pane-p/permit', { session: null, fingerprint: prompt.fingerprint, option: 2 }],
    ])
    expect(need('#root').textContent).toContain(warning)
    expect(need('[data-perm="2"]').hasAttribute('disabled')).toBe(true)
    await draw(target)
    expect(need('[role="alert"]').textContent).toContain(warning)
    await draw(target, true)
    await clickOn(need('[data-perm="2"]'))
    expect(sent).toHaveLength(1)
    expect(replies).toEqual([
      { error: 'node-offline', device: 'lab', notSent: true },
      { error: 'node-offline', device: 'lab', deliveryUnknown: true },
    ])
    expect(toasts).toEqual([])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Codex resume keeps the unknown outcome only on the process that received the choice', async () => {
  const { readFileSync } = await import('node:fs')
  const { startupPrompt, answerStartup } = await import('../../src/services/answer.ts')
  const { registeredStartup } = await import('../../src/services/startup-run.ts')
  const screen = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
  const session = '01a1e9a1-0037-7510-b480-5ee1c3f01e5a'
  const pane = 'w1:resume'
  const terminal = 'term-resume'
  let pid = 42
  const lookup = async () => ({ session, run: `${pid}@${terminal}` })
  const keys: string[] = []
  const io = {
    lookup,
    identity: async () => JSON.stringify([pane, terminal, 7, session]),
    read: async () => screen,
    quiet: async (choose: () => Promise<string | null>) => {
      const key = await choose()
      if (key) keys.push(key)
      return !!key
    },
  }
  // The session is known before the first detail. Nothing was registered by a pane-only choice.
  const card = async () => {
    const startupRun = await registeredStartup(pane, terminal, session, lookup)
    return support.item({
      key: session,
      session,
      pane,
      terminal,
      agent: 'codex',
      column: 'me',
      status: 'blocked',
      ...(startupRun && { startupRun }),
    })
  }
  const target = await card()
  expect(target.startupRun).toBeUndefined()
  const dialog = await startupPrompt(target, screen, io)
  if (!dialog) throw new Error('expected an actionable update on resume')
  const { draw, prompt, warning, SETTLE_MS, toasts } = await startupSheet()
  Object.assign(prompt, dialog)
  const realFetch = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push(url)
    const body = JSON.parse(String(init.body))
    const result = await answerStartup(target, body.fingerprint, body.option, () => true, io)
    return Response.json(result, { status: 409 })
  }) as typeof fetch
  try {
    await draw(target, true)
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS + 20))
    await clickOn(need('[data-perm="2"]'))
    expect(keys).toEqual(['esc'])
    expect(need('#root').textContent).toContain(warning)
    await draw(await card())
    expect(q('[data-perm]')).toBeNull()
    expect(need('[role="alert"]').textContent).toContain(warning)
    await draw({ ...(await card()), key: 'other', session: 'other' })
    expect(need('#root').textContent).not.toContain(warning)
    await draw(await card())
    expect(need('[role="alert"]').textContent).toContain(warning)
    pid = 77
    await draw(await card())
    expect(need('#root').textContent).not.toContain(warning)
    expect(requests).toEqual([`/api/session/${session}/permit`])
    expect(keys).toEqual(['esc'])
    expect(toasts).toEqual([])
  } finally {
    globalThis.fetch = realFetch
  }
})

// Deliver an already uncertain result in memory. Keep the real desk, permission form
// and sheet mounted while the list and the detail advance independently.
async function pendingStartup(resume = false) {
  const model = await import('../../web/src/models/question-desk.ts')
  const create = model.questionDesk
  let desk: QuestionDesk | undefined
  let unknown: NonNullable<DeskDeps['startupUnknown']>
  const capture = spyOn(model, 'questionDesk').mockImplementation(deps => {
    if (!deps.startupUnknown) throw new Error('missing outcome handler')
    unknown = deps.startupUnknown
    desk = create(deps)
    return desk
  })
  const sheet = await startupSheet()
  const original = support.item({
    ...(resume
      ? { key: 'named', session: 'named', startupRun: '110,111@term1' }
      : { key: 'pane-p61', session: null, codexRun: '110,111@term1' }),
    pane: 'p61',
    terminal: 'term1',
    agent: 'codex',
    column: 'me',
    status: 'blocked',
    attention: 'decision',
  })
  try {
    await sheet.draw(original, true)
  } finally {
    capture.mockRestore()
  }
  const view = desk?.view()
  if (!view) throw new Error('missing startup form')
  const { fingerprint } = sheet.prompt
  const settle = () =>
    act(async () => {
      Object.assign(view.form, { status: 'error', stopped: true, error: sheet.warning })
      unknown(original, fingerprint)
    })
  const visible = () => ({
    form: !!q('#sheet-question [data-perm]'),
    warning: !!q('#sheet-question:not([hidden]) [role="alert"]')?.textContent?.includes(sheet.warning),
  })
  return { ...sheet, original, settle, visible }
}

test('Codex list refresh retires the old form but keeps the warning when only a helper exits', async () => {
  const { draw, original, settle, visible } = await pendingStartup()
  const current = { ...original, codexRun: '110@term1' }
  await settle()
  expect(need('[data-perm="2"]').hasAttribute('disabled')).toBe(true)
  await draw(current, true, original)
  const list = visible()
  await draw(current)
  const fresh = visible()
  await draw(current, true, original)
  expect([list, fresh, visible()]).toEqual(Array(3).fill({ form: false, warning: true }))
})

test('Codex list refresh never shows a previous process or target’s form or late warning', async () => {
  const { draw, original, settle, visible } = await pendingStartup()
  const replacement = { ...original, codexRun: '220@term1' }
  await draw(replacement, true, original)
  const before = visible()
  await settle()
  const after = visible()
  await draw(replacement)
  expect([before, after, visible()]).toEqual(Array(3).fill({ form: false, warning: false }))
  for (const change of [{ device: 'lab' }, { pane: 'p62' }, { terminal: 'term2' }, { session: 'other' }]) {
    await draw({ ...original, ...change }, true, original)
    expect(visible()).toEqual({ form: false, warning: false })
  }
})

test('Codex list refresh retains a late warning through registration only with node proof', async () => {
  const { draw, original, settle, visible } = await pendingStartup()
  const remaining = { ...original, codexRun: '110@term1' }
  await draw(remaining)
  await settle()
  expect(visible()).toEqual({ form: false, warning: true })
  const { codexRun, ...base } = original
  const named = { ...base, key: 'named', session: 'named' }
  await draw(named)
  expect(visible()).toEqual({ form: false, warning: false })
  await draw({ ...named, startupRun: codexRun ?? '' })
  expect(visible()).toEqual({ form: false, warning: true })
  await draw({ ...named, startupRun: '220@term1' })
  expect(visible()).toEqual({ form: false, warning: false })
})

test('Codex list refresh never reuses a startup form across PID sets, even with its old fingerprint', async () => {
  const { draw, original, settle, visible, prompt } = await pendingStartup()
  const helperGone = { ...original, codexRun: '110@term1' }
  await draw(helperGone, true)
  const pending = visible()
  await settle()
  await draw(helperGone, true)
  const stopped = visible()
  const replacement = { ...original, codexRun: '220@term1' }
  await draw(replacement, true)
  expect([pending, stopped, visible()]).toEqual([
    { form: false, warning: false },
    { form: false, warning: true },
    { form: false, warning: false },
  ])
  prompt.fingerprint = 'startup:new-dialog'
  await draw(replacement, true)
  expect(visible()).toEqual({ form: true, warning: false })
  expect(need('[data-perm="2"]').hasAttribute('disabled')).toBe(false)
})

test('Codex list refresh ignores a late detail from an earlier process', async () => {
  const { api } = await import('../../web/src/api/client.ts')
  const { useSessionDetail } = await import('../../web/src/hooks/useSessionDetail.ts')
  const stale = Promise.withResolvers<SessionDetail>()
  const original = support.item({
    key: 'pane-p61',
    session: null,
    pane: 'p61',
    terminal: 'term1',
    codexRun: '110,111@term1',
    agent: 'codex',
    status: 'blocked',
    column: 'me',
  })
  const current = { ...original, codexRun: '110@term1' }
  const oldDetail = withHelpers(original).data
  const freshDetail = withHelpers(current).data
  if (!oldDetail || !freshDetail) throw new Error('missing fixture detail')
  const lookup = spyOn(api, 'session')
    .mockImplementationOnce(() => stale.promise)
    .mockResolvedValue(freshDetail)
  function Detail() {
    const { value } = useSessionDetail(original.key)
    return <span>{value.data?.item.codexRun}</span>
  }
  const root = createRoot(need('#root'))
  mounted.push(async () => act(async () => root.unmount()))
  const draw = (it: Item) =>
    act(async () =>
      root.render(
        <I18nProvider lang="en">
          <BoardContext.Provider
            value={support.board({ data: support.payload({ items: [it] }), ui: { open: it.key } })}
          >
            <Detail />
          </BoardContext.Provider>
        </I18nProvider>,
      ),
    )
  try {
    await draw(original)
    await draw(current)
    await act(async () => stale.resolve(oldDetail))
    expect(need('#root').textContent).toBe(current.codexRun)
    expect(lookup).toHaveBeenCalledTimes(2)
  } finally {
    lookup.mockRestore()
  }
})

test('Codex list refresh on resume needs the exact registered run even for a late result', async () => {
  const { draw, original, settle, visible } = await pendingStartup(true)
  const next = { ...original, startupRun: '220@term1' }
  await draw(next, true, original)
  await settle()
  expect(visible()).toEqual({ form: false, warning: false })
  await draw({ ...original, startupRun: '110@term1' })
  expect(visible()).toEqual({ form: false, warning: false })
  await draw(original)
  expect(visible()).toEqual({ form: false, warning: true })
  await draw({ ...original, key: 'other', session: 'other' })
  expect(visible()).toEqual({ form: false, warning: false })
})
