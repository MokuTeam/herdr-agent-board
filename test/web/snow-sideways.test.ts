// The snow of a board that scrolls sideways (web/src/components/snow-sideways.ts): a staircase with
// Idle past its edge (stairs.css), columns that do not fit beside a docked panel (beside.css). The
// heaps and the ice go along with the cards and show inside the board only; the flakes, the floor's
// drift and the frog stay by the window; what the pointer and a flake meet is what is drawn there.
// Any other board: nothing of it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { createIcicleSpriteCache, drawDynamicIcicles } from '../../web/src/components/IcicleRenderer.ts'
import { type SidewaysSnow, sidewaysSnow } from '../../web/src/components/snow-sideways.ts'
import { createIcicleWorld } from '../../web/src/models/icicles.ts'
import {
  alongX,
  brushSnow,
  type CardRect,
  CELL,
  createSnowWorld,
  drainDirty,
  FLOOR_CAP_MAX,
  type Flake,
  floorTileRow,
  heapHeight,
  resizeGrid,
  SCALE,
  type SnowWorld,
  stepSnow,
  syncCards,
  TILE,
} from '../../web/src/models/snow.ts'

/** The page 1100 wide and 900 high; the board beside a panel docked at its left, 600 wide. */
const PAGE = { w: 1100, h: 900 }
const BOARD = { left: 500, width: 600, scroll: 960 }
/** Two cards as they lie on the board, from its left edge: the first in sight, Idle's past the edge. */
const DONE: CardRect = { id: 'done', left: 100, top: 200, width: 320, height: 90, col: 'done' }
const IDLE: CardRect = { id: 'idle', left: 620, top: 320, width: 320, height: 30, col: 'idle' }

/** A canvas's context that keeps its calls. */
interface Pen {
  calls: [string, ...unknown[]][]
  ctx: CanvasRenderingContext2D
}
function pen(): Pen {
  const calls: Pen['calls'] = []
  const ctx = new Proxy({} as Record<string, unknown>, {
    get:
      (_t, key) =>
      (...args: unknown[]) =>
        void calls.push([String(key), ...args]),
    set: () => true,
  }) as unknown as CanvasRenderingContext2D
  return { calls, ctx }
}

let dom: JSDOM
let hadDocument: PropertyDescriptor | undefined
let board: HTMLElement
let heaps: HTMLElement
let icicles: HTMLElement
let heapCanvas: HTMLCanvasElement
let icicleCanvas: HTMLCanvasElement
let floorCanvas: HTMLCanvasElement
const pens = new Map<HTMLCanvasElement, Pen>()
let world: SnowWorld
let snow: SidewaysSnow

const html = () => dom.window.document.documentElement
const scrollTo = (x: number) => {
  board.scrollLeft = x
  board.dispatchEvent(new dom.window.Event('scroll'))
}

/** Whether the board's left edge was asked for at the last measure. */
let askedLeft = false

/**
 * What SnowCanvas.tsx does at a measure: whether the board scrolls sideways, read first; the layers
 * sized for the page, then for the board's box; then the cards into the grid.
 */
function measure(seed = false): boolean {
  askedLeft = false
  const off = snow.fit(() => {
    askedLeft = true
    return BOARD.left
  })
  resizeGrid(world, PAGE.w, PAGE.h)
  heapCanvas.width = world.cols * SCALE
  heapCanvas.height = world.capRows * SCALE
  // As main's measure: the page's width written only when it changed (here, once).
  if (!heaps.style.width) heaps.style.width = `${PAGE.w}px`
  if (!icicles.style.width) icicles.style.width = `${PAGE.w}px`
  snow.place(PAGE.w)
  // The page has the cards right of the panel; the grid, from the board's edge.
  const rects = [DONE, IDLE].map(r => ({ ...r, left: r.left + BOARD.left - off }))
  syncCards(world, rects, { seed })
  return snow.floor()
}

beforeEach(() => {
  dom = new JSDOM(
    `<!doctype html><html><body><div class="snow-heaps"><canvas></canvas></div><canvas class="snow-floor" hidden></canvas>
      <div class="snow-icicles"><canvas></canvas></div><main id="board"></main></body></html>`,
  )
  hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
  const find = <T extends Element>(selector: string) => dom.window.document.querySelector(selector) as unknown as T
  board = find('#board')
  heaps = find('.snow-heaps')
  icicles = find('.snow-icicles')
  heapCanvas = find('.snow-heaps > canvas')
  icicleCanvas = find('.snow-icicles > canvas')
  floorCanvas = find('.snow-floor')
  Object.defineProperties(board, {
    scrollWidth: { value: BOARD.scroll, configurable: true },
    clientWidth: { value: BOARD.width, configurable: true },
    scrollLeft: { value: 0, writable: true, configurable: true },
  })
  pens.clear()
  for (const canvas of [heapCanvas, icicleCanvas, floorCanvas]) {
    const p = pen()
    pens.set(canvas, p)
    canvas.getContext = (() => p.ctx) as unknown as typeof canvas.getContext
  }
  world = createSnowWorld(PAGE.w, PAGE.h, { prefill: false })
  snow = sidewaysSnow(world, {
    board,
    heaps,
    heapCanvas,
    heapCtx: heapCanvas.getContext('2d') as CanvasRenderingContext2D,
    heapSurface: heapCanvas,
    icicles,
    icicleCanvas,
    floorCanvas,
  })
  board.addEventListener('scroll', snow.along)
})
afterEach(() => {
  if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument)
  else delete (globalThis as Record<string, unknown>).document
  dom.window.close()
})

/** Draws what changed, as SnowCanvas.tsx does; how many tiles went to the floor's canvas and to the heaps'. */
function draw(): { floor: number[]; heaps: number[] } {
  const drawn = { floor: [] as number[], heaps: [] as number[] }
  const tile = {} as ImageData
  drainDirty(world, t => void (snow.put(tile, t) ? drawn.floor : drawn.heaps).push((t / world.tilesX) | 0))
  return drawn
}

describe('a board that scrolls sideways', () => {
  for (const [how, on] of [
    ['the staircase with Idle out of sight', () => html().setAttribute('data-stairs', 'aside')],
    ['columns beside a docked panel', () => html().setAttribute('data-panel-side', 'left')],
  ] as const) {
    test(`${how}: the heaps and the ice show the board's box and go along with its scroll`, () => {
      on()
      measure(true)
      for (const layer of [heaps, icicles]) expect([layer.style.left, layer.style.width]).toEqual(['500px', '600px'])
      expect([heapCanvas.style.transform, icicleCanvas.style.transform]).toEqual(['', ''])
      scrollTo(360)
      expect([heapCanvas.style.transform, icicleCanvas.style.transform]).toEqual([
        'translateX(-360px)',
        'translateX(-360px)',
      ])
      // The window's 620 is the board's 120, and its cards' 480 once it scrolled 360.
      world.viewX = 0
      expect(620 + world.viewX + world.cardX).toBe(480)
      // Scrolled or not, the cards are the same places of the grid: a measure moves no heap.
      draw()
      const before = [...world.ledges.values()].map(l => [l.id, l.x0, l.row])
      measure()
      expect([...world.ledges.values()].map(l => [l.id, l.x0, l.row])).toEqual(before)
      expect(world.dirtyLen).toBe(0)
      scrollTo(0)
      expect(heapCanvas.style.transform).toBe('')
    })
  }

  test('the floor’s drift is on a canvas of its own, which does not move, and each tile on one of the two', () => {
    html().setAttribute('data-stairs', 'aside')
    expect(measure(true)).toBe(true)
    const row = floorTileRow(world)
    const floorRow = world.floor?.row ?? Number.NaN
    // All of the drift at its highest is on it; no card's heap is.
    expect(row * TILE).toBeLessThanOrEqual(floorRow - FLOOR_CAP_MAX)
    for (const l of world.ledges.values()) expect(l.row).toBeLessThan(row * TILE)
    expect(floorCanvas.hidden).toBe(false)
    expect(floorCanvas.style.top).toBe(`${row * TILE * CELL}px`)
    // As long as the layer, no longer: the page gets no scrollbar for it.
    expect([floorCanvas.width, floorCanvas.height]).toEqual([world.cols * SCALE, (world.rows - row * TILE) * SCALE])
    const drawn = draw()
    expect(drawn.floor.length).toBeGreaterThan(0)
    expect(Math.min(...drawn.floor)).toBeGreaterThanOrEqual(row)
    expect(drawn.heaps.length).toBeGreaterThan(0)
    expect(Math.max(...drawn.heaps)).toBeLessThan(row)
    scrollTo(360)
    expect(floorCanvas.style.transform).toBe('')
    // Measured again, nothing changed: nothing to draw.
    expect(measure()).toBe(false)
    expect(draw()).toEqual({ floor: [], heaps: [] })
  })

  test('once all of it fits again the layers are the page’s, the floor back on the heaps’ canvas, drawn at once', () => {
    html().setAttribute('data-stairs', 'aside')
    measure(true)
    draw()
    scrollTo(360)
    html().setAttribute('data-stairs', '')
    expect(measure()).toBe(true)
    for (const layer of [heaps, icicles]) expect([layer.style.left, layer.style.width]).toEqual(['', '1100px'])
    expect([heapCanvas.style.transform, icicleCanvas.style.transform, world.cardX]).toEqual(['', '', 0])
    expect([floorCanvas.hidden, floorCanvas.width]).toEqual([true, 0])
    // The floor's tiles do not wait for a frame's share.
    const drawn: number[] = []
    drainDirty(world, t => void drawn.push(snow.put({} as ImageData, t) ? -1 : (t / world.tilesX) | 0), 0)
    expect(drawn.length).toBeGreaterThan(0)
    expect(drawn).not.toContain(-1)
    expect(Math.max(...drawn)).toBeGreaterThanOrEqual(floorTileRow(world))
  })

  test('the band of a long page and the board’s scroll move the canvases together', () => {
    html().setAttribute('data-stairs', 'aside')
    measure(true)
    snow.band(256)
    expect([heapCanvas.style.transform, icicleCanvas.style.transform]).toEqual([
      'translateY(256px)',
      'translateY(256px)',
    ])
    scrollTo(360)
    expect([heapCanvas.style.transform, icicleCanvas.style.transform]).toEqual([
      'translate(-360px, 256px)',
      'translate(-360px, 256px)',
    ])
    // The floor's tiles come off the heaps' canvas where the band has them.
    const heapPen = pens.get(heapCanvas)
    if (!heapPen) throw new Error('no pen')
    heapPen.calls.length = 0
    html().setAttribute('data-stairs', '')
    expect(measure()).toBe(true)
    expect(heapCanvas.style.transform).toBe('translateY(256px)')
    const row = floorTileRow({ ...world, cardX: 0 })
    expect(heapPen.calls[0]?.[0]).toBe('clearRect')
    expect(heapPen.calls[0]?.[2]).toBe(Math.max(0, row * TILE * SCALE - Math.round((256 * SCALE) / CELL)))
  })

  test('what falls from the cards is drawn where they are, inside the board alone', () => {
    html().setAttribute('data-stairs', 'aside')
    measure(true)
    scrollTo(360)
    world.viewX = -52
    world.viewY = 10
    const over = pen()
    expect(snow.clip(over.ctx)).toBe(true)
    expect(over.calls).toEqual([['save'], ['beginPath'], ['rect', 552, 0, 600, PAGE.h], ['clip']])
    drawDynamicIcicles(over.ctx, createIcicleWorld(), world, createIcicleSpriteCache(), true, 1, 1)
    expect(over.calls).toContainEqual(['translate', 52 - (360 - 500), -10])
  })
})

describe('what a flake and the pointer meet after a scroll', () => {
  const flake = (x: number, y: number): Flake => ({
    x,
    y,
    radius: 3,
    depth: 0.9,
    layer: 2,
    vy: 30,
    vx: 0,
    driftAmp: 0,
    driftFreq: 0,
    phase: 0,
    opacity: 1,
    seed: 1,
    variant: 0,
    angle: 0,
    spin: 0,
  })
  /** Whether any flake lands that is right over the heap of `id` as the window has it, from `x0` to `x1`. */
  const lands = (x0: number, x1: number, id: string): boolean => {
    const l = world.ledges.get(id)
    if (!l) throw new Error(`no ledge ${id}`)
    for (let x = x0; x < x1; x += 10) {
      const cell = Math.floor((x + world.cardX) / CELL)
      const h = cell >= l.x0 && cell < l.x1 ? heapHeight(world, l, cell) : 0
      for (let seed = 1; seed < 20; seed++) {
        const f = { ...flake(x, (l.row - h) * CELL + 1), seed }
        world.flakes = [f]
        stepSnow(world, 1 / 60, () => 0.5)
        if (!world.flakes.includes(f)) return true
      }
    }
    return false
  }

  test('a flake lands on the card it is seen to fall on', () => {
    html().setAttribute('data-stairs', 'aside')
    measure(true)
    // Not scrolled: Done's card is 600 to 920 in the window, Idle's past the board's edge.
    expect(lands(610, 910, 'done')).toBe(true)
    expect(lands(930, 1080, 'idle')).toBe(false)
    // Scrolled: Idle's is 760 to 1080, Done's went off to the left.
    scrollTo(360)
    expect(lands(930, 1080, 'idle')).toBe(true)
    expect(lands(610, 910, 'done')).toBe(false)
  })

  test('the heaps are brushed where they are drawn, the floor where it lies', () => {
    html().setAttribute('data-stairs', 'aside')
    measure(true)
    scrollTo(360)
    const l = world.ledges.get('idle')
    const floor = world.floor
    if (!l || !floor) throw new Error('no ledge')
    const y = (l.row - 1) * CELL
    expect(alongX(world, y)).toBe(360 - 500)
    const bare = (x: number) => brushSnow(world, x + alongX(world, y), y, 9, 1)
    const onCard = Array.from({ length: 30 }, (_, i) => 770 + i * 10)
    expect(onCard.reduce((n, x) => n + bare(x), 0)).toBeGreaterThan(0)
    // The floor goes by the window, whatever the board scrolled.
    expect(alongX(world, (floor.row - 1) * CELL)).toBe(0)
    expect(alongX(world, (floor.row - FLOOR_CAP_MAX) * CELL)).toBe(0)
  })
})

describe('any other board', () => {
  for (const [how, set] of [
    ['with room for its columns', () => {}],
    ['a staircase with Idle on screen', () => html().setAttribute('data-stairs', '')],
    [
      'beside a docked panel, its columns fitting',
      () => {
        html().setAttribute('data-panel-side', 'right')
        Object.defineProperty(board, 'scrollWidth', { value: BOARD.width })
      },
    ],
  ] as const) {
    test(`${how}: the layers are the page’s, the floor on the heaps’ canvas, a scroll does nothing`, () => {
      set()
      expect(measure(true)).toBe(false)
      // Nothing of the board's place is read for it.
      expect(askedLeft).toBe(false)
      scrollTo(120)
      expect([heaps.style.left, heaps.style.width, icicles.style.left]).toEqual(['', '1100px', ''])
      expect([heapCanvas.style.transform, icicleCanvas.style.transform, world.cardX]).toEqual(['', '', 0])
      expect([floorCanvas.hidden, pens.get(floorCanvas)?.calls, pens.get(heapCanvas)?.calls]).toEqual([true, [], []])
      expect(draw().floor).toEqual([])
      expect(snow.clip(pen().ctx)).toBe(false)
      expect(alongX(world, 400)).toBe(0)
    })
  }
})

describe('the stylesheet', () => {
  test('the floor’s canvas fades and rests with the heaps', () => {
    const css = readFileSync(join(import.meta.dir, '..', '..', 'web', 'styles', 'snow.css'), 'utf8')
    expect(css).toMatch(/\.snow-floor \{ position: absolute; left: 0; opacity: 1; transition: opacity 500ms ease; \}/)
    expect(css).toMatch(/\.snow-heaps\.away \+ \.snow-floor \{ opacity: 0;/)
    expect(css).toMatch(/:root\[data-snow-rest\] \.snow-floor \{ opacity: 0; \}/)
    // It stands right after the heaps, where that rule looks for it.
    const tsx = readFileSync(join(import.meta.dir, '..', '..', 'web', 'src', 'components', 'SnowCanvas.tsx'), 'utf8')
    expect(tsx).toMatch(
      /<canvas ref=\{heapCanvasRef\} \/>\s*<\/div>\s*<canvas ref=\{floorCanvasRef\} className="snow-floor"/,
    )
  })
})
