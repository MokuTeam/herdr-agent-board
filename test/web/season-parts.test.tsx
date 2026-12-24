// The scenes of the seasons as parts of the page (#1460, components/SeasonLayer.tsx): asked for only
// where one is on and once the board is there, drawn when they come, and asked for again when they do
// not. What of the page they are made of: test/server/page-parts.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { STRINGS } from '../../src/core/i18n/strings.ts'
import { SeasonLayer } from '../../web/src/components/SeasonLayer.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { defaults, SEASONS_KEY } from '../../web/src/models/seasons.ts'
import { SNOW_KEY } from '../../web/src/models/winter-choice.ts'
import { type Part, type PartMissing, seasonsPart, winterPart } from '../../web/src/parts.ts'
import { type Board, BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { SeasonProvider } from '../../web/src/state/SeasonProvider.tsx'
import { setSnowEnabled } from '../../web/src/state/snow.ts'
import { frogHere } from '../../web/src/state/tree.ts'
import { board, item, payload } from './support/board.tsx'
import { answers, restoreFetch } from './support/fetch-answers.ts'

const dom = new JSDOM('<!doctype html><body><div id="board"></div></body>', { url: 'http://localhost/' })
const win = dom.window
const saved = new Map<string, PropertyDescriptor | undefined>()
const undo: (() => void)[] = []
let root: Root | undefined

/** The scenes themselves, here before a test asks for them. */
let scenes: [typeof import('../../web/src/parts/winter.ts'), typeof import('../../web/src/parts/seasons.ts')]

beforeAll(async () => {
  scenes = await Promise.all([import('../../web/src/parts/winter.ts'), import('../../web/src/parts/seasons.ts')])
  win.HTMLCanvasElement.prototype.getContext = () => null
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: Reflect.get(win, key) })
  }
  saved.set('IS_REACT_ACT_ENVIRONMENT', Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT'))
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})
afterAll(() => {
  for (const [key, was] of saved)
    if (was) Object.defineProperty(globalThis, key, was)
    else Reflect.deleteProperty(globalThis, key)
  win.close()
})

/** A part as on a page just opened: how often it was asked for, and what becomes of it. */
function onTheWay<M>(part: Part<M>, scene: M) {
  const was = part.module.get()
  part.module.set(null)
  const way = { asked: 0, missing: null as PartMissing | null, held: Promise.resolve() }
  const load = spyOn(part, 'load').mockImplementation(async () => {
    way.asked++
    const { missing } = way
    await way.held
    if (!missing) part.module.set(scene)
    return missing
  })
  undo.push(() => {
    load.mockRestore()
    part.module.set(was)
  })
  return way
}
let winter: ReturnType<typeof onTheWay>
let seasons: ReturnType<typeof onTheWay>
/** The long waits, for the test to end: `run` ends those of `ms`. */
const waits = new Map<number, { ms: number; run: () => void }>()
const run = (ms: number) =>
  act(async () => {
    const due = [...waits].filter(([, wait]) => wait.ms === ms)
    expect(due.length).toBeGreaterThan(0)
    for (const [id, wait] of due) {
      waits.delete(id)
      wait.run()
    }
  })

beforeEach(() => {
  answers()
  winter = onTheWay(winterPart, scenes[0])
  seasons = onTheWay(seasonsPart, scenes[1])
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
  let last = -1
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 500) return Reflect.apply(real.set, globalThis, [fn, ms, ...rest])
    waits.set(--last, { ms, run: fn })
    return last
  }) as unknown as typeof setTimeout)
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: number) => {
    if (!waits.delete(id)) real.clear(id)
  }) as unknown as typeof clearTimeout)
  undo.push(() => {
    set.mockRestore()
    clear.mockRestore()
  })
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  for (const back of undo.splice(0).reverse()) back()
  waits.clear()
  toasts.length = 0
  restoreFetch()
  win.localStorage.clear()
})

/** How long the cards have to come in (components/SeasonLayer.tsx). */
const BOARD_IN = 500
const toasts: string[] = []
const DATA = payload({ items: [item({ key: 'a' })] })
async function show(fields: Partial<Board> = {}) {
  const { createRoot } = await import('react-dom/client')
  root ??= createRoot(win.document.getElementById('board') as HTMLElement)
  await act(async () => {
    root?.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board({ data: DATA, toast: text => void toasts.push(String(text)), ...fields })}>
          <SeasonProvider>
            <SeasonLayer />
          </SeasonProvider>
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
}
const choose = (choice: string, snow?: string) => {
  win.localStorage.setItem(SEASONS_KEY, JSON.stringify({ ...defaults, choice }))
  if (snow) win.localStorage.setItem(SNOW_KEY, snow)
}
const asked = () => [winter.asked, seasons.asked]
const has = (selector: string) => !!win.document.querySelector(selector)
const html = win.document.documentElement

for (const [what, choice, snow, wants] of [
  ['no season', 'off', undefined, [0, 0]],
  ['a winter with the snow switched off', 'winter', '0', [0, 0]],
  ['the snow', 'winter', '1', [1, 0]],
  ['another season', 'autumn', undefined, [0, 1]],
] as const)
  test(`${what}: the page asks for ${wants.join(' and ')} of the winter and the other scenes`, async () => {
    choose(choice, snow)
    await show()
    await run(BOARD_IN)
    expect(asked()).toEqual([...wants])
    expect(has('.snow-canvas')).toBe(wants[0] + wants[1] > 0)
  })

test('the board first, then the snow: it fades in over the cards, and goes and comes with its switch', async () => {
  choose('winter', '1')
  await show({ data: null })
  expect(asked()).toEqual([0, 0])
  let come = () => {}
  winter.held = new Promise(resolve => {
    come = resolve
  })
  await show()
  // The cards come in first.
  expect([winter.asked, frogHere.get()]).toEqual([0, true])
  await run(BOARD_IN)
  // On its way: nothing stands in for it, and the tree beside leaves the frog her place.
  expect([winter.asked, has('.snow-layer'), html.dataset.snow, frogHere.get()]).toEqual([1, false, undefined, true])
  await act(async () => come())
  await show()
  expect([has('.snow-canvas'), has('.snow-frog'), frogHere.get()]).toEqual([true, true, true])
  expect([html.dataset.snow, html.dataset.snowComes]).toEqual(['1', '1'])
  await run(1500)
  expect([html.dataset.snow, html.dataset.snowComes]).toEqual(['1', undefined])
  // Switched off it is still there to fade out by itself; on again nothing is asked for.
  await act(async () => setSnowEnabled(false))
  expect([has('.snow-canvas'), has('.snow-frog'), html.dataset.snow, frogHere.get()]).toEqual([
    true,
    false,
    undefined,
    false,
  ])
  await act(async () => setSnowEnabled(true))
  expect([has('.snow-frog'), html.dataset.snow, winter.asked]).toEqual([true, '1', 1])
})

test('a scene that does not come says nothing and is asked for again, at once when the connection is back', async () => {
  choose('winter', '1')
  winter.missing = 'offline'
  await show()
  await run(BOARD_IN)
  expect([winter.asked, has('.snow-layer'), frogHere.get()]).toEqual([1, false, false])
  await run(30_000)
  expect([winter.asked, has('.snow-layer')]).toEqual([2, false])
  // Not asked for while there is no board to ask.
  winter.missing = null
  await show({ connected: false })
  await act(async () => Bun.sleep(5))
  expect(winter.asked).toBe(2)
  await show()
  expect([winter.asked, has('.snow-canvas'), has('.snow-frog')]).toEqual([3, true, true])
  expect(toasts).toEqual([])
})

test('a page of another build than the board says once that it has to be reloaded, and asks for no scene again', async () => {
  // Both scenes at once.
  dom.reconfigure({ url: 'http://localhost/?perf=1' })
  undo.push(() => dom.reconfigure({ url: 'http://localhost/' }))
  choose('winter', '1')
  winter.missing = 'updated'
  seasons.missing = 'updated'
  await show()
  await run(BOARD_IN)
  expect(asked()).toEqual([1, 1])
  expect(toasts).toEqual([String(STRINGS.en['error.partUpdated'])])
  // Nothing is on its way: the tree has her place back, and no wait is left to ask again.
  expect([has('.snow-layer'), frogHere.get()]).toEqual([false, false])
  expect([...waits.values()].filter(wait => wait.ms === 30_000)).toEqual([])
  await show({ connected: false })
  await show()
  await act(async () => setSnowEnabled(false))
  await act(async () => setSnowEnabled(true))
  expect([asked(), toasts.length]).toEqual([[1, 1], 1])
})
