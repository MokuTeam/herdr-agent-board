// The small New Year tree on the floor (#1415): whose page has it, its switch in Settings, the box when
// there is something new, and the window it opens. What is in the window: tree-viewer.test.ts.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { applyWinter, emptyWinter, type Winter, type WinterOp } from '../../src/core/winter.ts'
import { loadViewer } from '../../web/src/components/files/viewers.ts'
import { MIDNIGHT_KEY, toMidnight } from '../../web/src/components/midnight.ts'
import { SeasonSettings } from '../../web/src/components/settings/SeasonSettings.tsx'
import { TreeCorner } from '../../web/src/components/TreeCorner.tsx'
import { TreeWindow } from '../../web/src/components/TreeWindow.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { SEASONS_KEY } from '../../web/src/models/seasons.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { STAR_TOYS, TOYS, TREE_KEY, tasksOpen } from '../../web/src/models/tree.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { SeasonProvider } from '../../web/src/state/SeasonProvider.tsx'
import {
  closeTree,
  openTree,
  slowSnow,
  snowPace,
  treeBack,
  treeGone,
  treeOpen,
  treeShine,
  treeWindow,
} from '../../web/src/state/tree.ts'
import { changeWinter, resetWinter } from '../../web/src/state/winter.ts'
import { mount as midnight } from '../../web/src/viewers/midnight.ts'
import { board, payload } from './support/board.tsx'

const dom = new JSDOM('<!doctype html><body><div id="page"></div></body>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const win = dom.window
const page = win.document.getElementById('page') as HTMLElement
const NAMES = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'KeyboardEvent',
  'MutationObserver',
  'localStorage',
  'getComputedStyle',
  'addEventListener',
  'removeEventListener',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const put = (name: string, value: unknown) => {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}
const DEC = new Date(2026, 11, 20, 12)

let winter: Winter
let status: number
/** Whether the board says that it keeps a tree; one of the version before says nothing. */
let knows: true | undefined = true
let sent: WinterOp[]
let frames: number
let root: Root | undefined

beforeAll(() => {
  for (const name of NAMES) {
    const value: unknown = Reflect.get(win, name)
    put(name, name.endsWith('EventListener') ? (value as () => void).bind(win) : value)
  }
  put('IS_REACT_ACT_ENVIRONMENT', true)
  put('requestAnimationFrame', (run: FrameRequestCallback) => {
    frames++
    return win.requestAnimationFrame(run)
  })
  put('cancelAnimationFrame', win.cancelAnimationFrame.bind(win))
  win.HTMLCanvasElement.prototype.getContext = () => null
  put('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.body) {
      const op = JSON.parse(String(init.body)) as WinterOp
      sent.push(op)
      winter = applyWinter(winter, op, Date.now())
    }
    return Response.json({ ok: status === 200, tree: knows, winter }, { status })
  })
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  stopAllSprings()
  treeWindow.set(null)
  resetWinter()
  win.localStorage.clear()
  setSystemTime()
})
afterAll(() => {
  for (const [name, was] of saved)
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  win.close()
})

async function show(at = DEC, from: WinterOp[] = []): Promise<void> {
  setSystemTime(at)
  resetWinter()
  winter = from.reduce((w, op) => applyWinter(w, op, 1), emptyWinter())
  sent = []
  frames = 0
  await draw(at)
}
async function draw(at: Date): Promise<void> {
  const { createRoot } = await import('react-dom/client')
  root ??= createRoot(page)
  await act(async () => {
    root?.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board({ data: payload(), now: at.getTime() })}>
          <SeasonProvider>
            <TreeCorner />
            <SeasonSettings />
            <TreeWindow />
          </SeasonProvider>
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
  await act(async () => void (await new Promise(r => setTimeout(r, 20))))
}
const small = () => page.querySelector<HTMLButtonElement>('.tree-small')
const toggle = () => {
  const el = [...page.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'New Year tree')
  if (!el) throw new Error('No switch')
  return el
}

test("the owner's page has the tree in its days, a guest's page and an older board have none", async () => {
  status = 200
  await show()
  expect(small()?.getAttribute('aria-label')).toBeTruthy()
  await act(async () => root?.unmount())
  root = undefined
  for (const no of [403, 404]) {
    status = no
    await show()
    expect([no, small()]).toEqual([no, null])
    await act(async () => root?.unmount())
    root = undefined
  }
  status = 200
  // It keeps the snowmen, and would refuse what is hung on a tree.
  knows = undefined
  await show()
  expect(small()).toBeNull()
  knows = true
  await act(async () => root?.unmount())
  root = undefined
  await show(new Date(2026, 9, 5))
  expect(small()).toBeNull()
  expect(toggle().getAttribute('aria-checked')).toBe('false')
})

test('it stands still: no frame is asked for and nothing is sent while nobody plays', async () => {
  status = 200
  await show()
  frames = 0
  await act(async () => void (await new Promise(r => setTimeout(r, 120))))
  expect(small()).not.toBeNull()
  expect([frames, sent]).toEqual([0, []])
})

test('lit, it still asks for no frame, and has no endless animation to keep the page drawing', async () => {
  status = 200
  await show()
  await act(async () => {
    changeWinter({ op: 'tree-done', id: 'merge', won: ['both'] })
    changeWinter({ op: 'tree-hang', id: 'semicolon', x: 0.5, y: 0.3, from: 'desktop' })
    await new Promise(r => setTimeout(r, 20))
  })
  expect(page.querySelectorAll('.tree-small i')).toHaveLength(3)
  frames = 0
  await act(async () => void (await new Promise(r => setTimeout(r, 120))))
  expect(frames).toBe(0)
  const css = await Bun.file(new URL('../../web/styles/snow.css', import.meta.url)).text()
  const own = css.split('\n').filter(line => /^\s*(@keyframes tree|\.tree-|:root.*tree)/.test(line))
  expect(own.length).toBeGreaterThan(5)
  expect(own.filter(line => /infinite/.test(line))).toEqual([])
  // The only motion is the one after its star went up, once.
  expect(own.filter(line => /animation:/.test(line) && !line.includes('.tree-small.rise'))).toEqual([])
})

test('the switch puts it away and back without touching what hangs on it', async () => {
  status = 200
  await show()
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  await act(async () => toggle().click())
  expect([small(), toggle().getAttribute('aria-checked')]).toEqual([null, 'false'])
  expect(sent).toEqual([])
  await act(async () => toggle().click())
  expect(small()).not.toBeNull()
  expect(sent).toEqual([])
})

test('with seasonal effects off there is no tree, and its switch waits for them', async () => {
  status = 200
  win.localStorage.setItem(SEASONS_KEY, JSON.stringify({ choice: 'off' }))
  await show()
  expect(small()).toBeNull()
  expect(toggle().disabled || toggle().getAttribute('aria-disabled') === 'true').toBe(true)
})

test('the box is there until somebody has looked, on any device', async () => {
  status = 200
  await show()
  expect(win.document.documentElement.dataset.treeNews).toBe('1')
  // Looked at on another device; this page hears of it when somebody comes back to it.
  winter = applyWinter(winter, { op: 'tree-seen', n: tasksOpen(DEC.getTime()).length }, 1)
  await act(async () => {
    resetWinter()
    win.dispatchEvent(new win.Event('focus'))
    await new Promise(r => setTimeout(r, 20))
  })
  expect(win.document.documentElement.dataset.treeNews).toBeUndefined()
})

test("a click opens the window; Esc and the phone's Back close it", async () => {
  status = 200
  await show()
  for (const close of [
    () => void win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
    treeBack,
    closeTree,
  ]) {
    await act(async () => small()?.click())
    expect(treeOpen()).toBe(true)
    const dialog = win.document.querySelector('.tree-win')
    expect([dialog?.getAttribute('role'), dialog?.getAttribute('aria-modal')]).toEqual(['dialog', 'true'])
    // Here there is no script to load: it says so, and can be asked again.
    await act(async () => void (await new Promise(r => setTimeout(r, 30))))
    expect(win.document.querySelector('.tree-wait[role=alert] button')).not.toBeNull()
    await act(async () => close())
    expect(treeOpen()).toBe(false)
  }
})

const hang = (id: string): WinterOp => ({ op: 'tree-hang', id, x: 0.5, y: 0.5, from: 'desktop' })
const SHINES: WinterOp[] = [
  { op: 'tree-done', id: 'merge', won: ['both'] },
  hang('semicolon'),
  ...Object.keys(TOYS)
    .filter(id => id !== 'semicolon')
    .slice(0, STAR_TOYS - 1)
    .map(hang),
]
const wait = (ms: number) => act(async () => void (await new Promise(r => setTimeout(r, ms))))

test('the star that went up in the window: the small tree is dark meanwhile and comes on once it is closed', async () => {
  status = 200
  await show(DEC, SHINES)
  expect([page.querySelectorAll('.tree-small em').length, small()?.className]).toEqual([0, 'tree-small'])
  await act(async () => {
    openTree(small())
    changeWinter({ op: 'tree-star' })
    treeShine.set('dark')
  })
  expect([page.querySelectorAll('.tree-small em').length, small()?.className]).toEqual([1, 'tree-small dark'])
  await act(async () => {
    closeTree()
    treeGone()
  })
  expect(small()?.className).toBe('tree-small rise')
  await act(async () => treeShine.set(''))
})

test('the snow is slowed softly for a moment and then falls as it did', () => {
  const now = performance.now()
  expect(snowPace(now)).toBe(1)
  slowSnow()
  const at = (s: number) => snowPace(performance.now() + s * 1000)
  expect(at(5)).toBeLessThan(0.3)
  expect(at(5)).toBeGreaterThan(0.1)
  // No jump on the way: a quarter of a second changes it by a little.
  for (let s = 0; s < 16; s += 0.25) expect(Math.abs(at(s) - at(s + 0.25))).toBeLessThan(0.3)
  expect([at(15.5), at(100)]).toEqual([1, 1])
})

test('past its time the frog asks about a tree with something on it, on every device, until somebody answered', async () => {
  status = 200
  const jan = new Date(2027, 0, 20, 12)
  await show(jan)
  expect(small()).toBeNull()
  await act(async () => root?.unmount())
  root = undefined
  await show(jan, [hang('duck')])
  expect(small()).not.toBeNull()
  expect(win.document.documentElement.dataset.treeAsks).toBe('1')
  await act(async () => changeWinter({ op: 'tree-later', to: 'stay' }))
  expect([!!small(), win.document.documentElement.dataset.treeAsks]).toEqual([true, undefined])
  await act(async () => changeWinter({ op: 'tree-later', to: 'away' }))
  expect(small()).toBeNull()
  // Put away for everybody. That somebody had it on in December changes nothing of that.
  win.localStorage.setItem(TREE_KEY, '2026:1')
  await act(async () => void win.dispatchEvent(new win.StorageEvent('storage', { key: TREE_KEY })))
  expect([small(), toggle().getAttribute('aria-checked')]).toEqual([null, 'false'])
  // The switch can still have it back, with everything on it and the question open again.
  await act(async () => toggle().click())
  await act(async () => void (await new Promise(r => setTimeout(r, 20))))
  expect([!!small(), win.document.documentElement.dataset.treeAsks]).toEqual([true, '1'])
  expect(winter.tree).toMatchObject({ later: '', hung: [{ id: 'duck' }] })
  // And put away once more it is gone, whatever the switch says.
  await act(async () => changeWinter({ op: 'tree-later', to: 'away' }))
  expect([small(), toggle().getAttribute('aria-checked')]).toEqual([null, 'false'])
})

test("New Year's midnight is once in this browser, also for who looks a little later, and not in January's days", async () => {
  expect(toMidnight(new Date(2026, 11, 31, 23, 59, 0).getTime())).toBe(60_000)
  expect(toMidnight(new Date(2027, 0, 1, 0, 20).getTime())).toBe(0)
  expect(toMidnight(new Date(2027, 0, 1, 9).getTime())).toBeGreaterThan(300 * 86_400_000)
  status = 200
  const seen = () => win.localStorage.getItem(MIDNIGHT_KEY)
  await show(DEC)
  expect(seen()).toBeNull()
  await act(async () => root?.unmount())
  root = undefined
  await show(new Date(2027, 0, 1, 9))
  expect(seen()).toBeNull()
  await act(async () => root?.unmount())
  root = undefined
  await show(new Date(2027, 0, 1, 0, 20))
  expect(seen()).toBe('2027')
})

test('it waits while somebody types, while the tab is out of view and while a window is open over the floor', async () => {
  status = 200
  const strikes = new Date(2027, 0, 1, 0, 0, 1)
  const seen = () => win.localStorage.getItem(MIDNIGHT_KEY)
  const over = async () => {
    await act(async () => root?.unmount())
    root = undefined
    win.localStorage.clear()
  }
  await show(new Date(2026, 11, 31, 23, 59, 59, 900))
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'a' }))
  setSystemTime(strikes)
  await wait(200)
  expect(seen()).toBeNull()
  await over()

  Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => true })
  await show(strikes)
  expect(seen()).toBeNull()
  Reflect.deleteProperty(win.document, 'hidden')
  await over()

  const layer = win.document.createElement('div')
  layer.innerHTML = '<section role="dialog" aria-modal="true"></section>'
  win.document.body.append(layer)
  await show(strikes)
  expect(seen()).toBeNull()
  await over()
  // The board's windows are always in the page; a closed one is in a hidden layer.
  layer.hidden = true
  await show(strikes)
  expect(seen()).toBe('2027')
  layer.remove()
})

test('the dusk of midnight is behind the cards in either theme, and what stands on the bare page keeps its ground (#1495)', async () => {
  const css = await Bun.file(new URL('../../web/styles/snow.css', import.meta.url)).text()
  const rule = css.match(/^\.midnight-dusk \{([^}]*)\}/m)?.[1] ?? ''
  expect(Number(rule.match(/z-index: (-?\d+)/)?.[1])).toBeLessThan(0)
  expect(css).toMatch(/:root\[data-dusk\][^{]*\.lane-head[^{]*\{ background: var\(--bg\); \}/)
  const root_ = win.document.documentElement
  const show = midnight({ by: null, line: 'New year', still: false })
  expect([win.document.querySelectorAll('.midnight-dusk').length, root_.dataset.dusk]).toEqual([1, '1'])
  show.destroy()
  expect([win.document.querySelectorAll('.midnight-dusk').length, root_.dataset.dusk]).toEqual([0, undefined])
  // With reduced motion there is only the line.
  const calm = midnight({ by: null, line: 'New year', still: true })
  expect([win.document.querySelectorAll('.midnight-dusk').length, root_.dataset.dusk]).toEqual([0, undefined])
  calm.destroy()
})

/** The sizes it was painted at. */
const painted: number[] = []
const paints = () =>
  loadViewer('small-tree', async () => ({
    paint: async (_el: unknown, _tree: unknown, size: number) => void painted.push(size),
  }))

test('grown in the window: out here it is taller once that is closed, and the cards keep clear of it (#1634)', async () => {
  status = 200
  await paints()
  const root_ = win.document.documentElement
  const look = () => [small()?.style.getPropertyValue('--tall'), Number(root_.style.getPropertyValue('--tree-tall'))]
  await show(DEC, [...Object.keys(TOYS).slice(0, 8).map(hang), { op: 'tree-seen', n: tasksOpen(DEC.getTime()).length }])
  const [tall, room] = look()
  expect([tall, painted.at(-1), root_.dataset.treeNews]).toEqual(['1', 0, '1'])
  await act(async () => {
    openTree(small())
    changeWinter({ op: 'tree-done', id: 'grown-1', won: [] })
  })
  expect(look()).toEqual([tall, room])
  await act(async () => {
    closeTree()
    treeGone()
  })
  await wait(20)
  expect(Number(look()[0])).toBeGreaterThan(1)
  expect(Number(look()[1])).toBeGreaterThan(Number(room))
  expect([painted.at(-1), root_.dataset.treeNews]).toEqual([1, undefined])
  // Another device takes some off: it stays as tall.
  await act(async () => changeWinter({ op: 'tree-off', id: Object.keys(TOYS)[0] ?? '' }))
  expect(Number(look()[0])).toBeGreaterThan(1)
  // Put away it takes no room.
  await act(async () => toggle().click())
  expect(root_.style.getPropertyValue('--tree-tall')).toBe('')
})

test('the small tree is painted anew when what hangs there was made anew, and not for a letter (#1495)', async () => {
  status = 200
  await paints()
  await show(DEC, [
    { op: 'tree-made', id: 'flake', how: 'first' },
    { op: 'tree-hang', id: 'flake', x: 0.5, y: 0.5, from: 'desktop' },
  ])
  const after = async (op: WinterOp) => {
    painted.length = 0
    await act(async () => {
      changeWinter(op)
      await new Promise(r => setTimeout(r, 20))
    })
    return painted.length
  }
  expect(await after({ op: 'tree-made', id: 'flake', how: 'second', over: 'first' })).toBe(1)
  expect(await after({ op: 'tree-made', id: 'letter', how: 'Hello', over: '' })).toBe(0)
})
