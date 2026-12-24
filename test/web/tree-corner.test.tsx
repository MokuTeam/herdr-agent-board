// The small New Year tree on the floor (#1415): whose page has it, its switch in Settings, the box when
// there is something new, and the window it opens. What is in the window: tree-viewer.test.ts.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { applyWinter, emptyWinter, type Winter, type WinterOp } from '../../src/core/winter.ts'
import { SeasonSettings } from '../../web/src/components/settings/SeasonSettings.tsx'
import { TreeCorner } from '../../web/src/components/TreeCorner.tsx'
import { TreeWindow } from '../../web/src/components/TreeWindow.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { SEASONS_KEY } from '../../web/src/models/seasons.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { QUESTS } from '../../web/src/models/tree.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { SeasonProvider } from '../../web/src/state/SeasonProvider.tsx'
import { closeTree, treeBack, treeOpen, treeWindow } from '../../web/src/state/tree.ts'
import { changeWinter, resetWinter } from '../../web/src/state/winter.ts'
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
  win.localStorage.clear()
  setSystemTime()
})
afterAll(() => {
  for (const [name, was] of saved)
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  win.close()
})

async function show(at = DEC): Promise<void> {
  setSystemTime(at)
  resetWinter()
  winter = emptyWinter()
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
  expect(own.filter(line => /infinite|@keyframes/.test(line))).toEqual([])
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
  winter = applyWinter(winter, { op: 'tree-seen', n: QUESTS.length + 6 }, 1)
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
