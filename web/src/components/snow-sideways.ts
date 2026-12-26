// The snow of a board that scrolls sideways: a staircase with Idle past its edge (styles/stairs.css),
// columns that do not fit beside a docked panel (styles/beside.css). Its heaps and its ice go along
// with the cards: the grid has the cards where they lie on the board (from its left edge, scrolled or
// not), the two layers show only the board's box, and a scroll moves their canvases behind it by one
// transform, together with the band a long page keeps of them (SnowCanvas.tsx alignBand). Nothing is
// measured or drawn again for it.
// The floor's drift is in the heaps' grid and on their canvas, but stays at the window's bottom: it
// gets a canvas of its own while the board scrolls sideways. No card comes as low as that (the
// board's bottom padding), so each tile of the grid belongs to one canvas or the other, by its row.
// The flakes, the floor and the frog go by the window as ever; models/snow.ts cardX is how much
// further on the cards are. On any other board all of this is off: no box, no second canvas, and the
// band's transform is the one it always was.
import { CELL, floorTileRow, markFloorDirty, SCALE, type SnowWorld, TILE } from '../models/snow.ts'

/** What draws on a canvas: its own context, or that of the offscreen canvas it handed its pixels to (season-engine.ts winterSurface). */
export interface SnowPen {
  clearRect(x: number, y: number, w: number, h: number): void
}

/** The layers as SnowCanvas.tsx draws them: each a box over the page with its canvas. */
export interface SnowLayers {
  board: HTMLElement | null
  heaps: HTMLElement
  /** The heaps' canvas in the page, which a transform moves. */
  heapCanvas: HTMLCanvasElement
  /** What draws on it, and the size of what it draws on. */
  heapCtx: SnowPen
  heapSurface: { width: number; height: number }
  icicles: HTMLElement
  /** The ice's canvas in the page, which a transform moves. */
  icicleCanvas: HTMLCanvasElement
  /** The floor's own canvas, hidden while it is on the heaps'. */
  floorCanvas: HTMLCanvasElement
}

export interface SidewaysSnow {
  /**
   * At a measure, before anything is written: whether the board scrolls sideways, its left edge
   * `left()` px from the layers' (asked only then). Returns what to take off the cards' places, px.
   */
  fit(left: () => number): number
  /**
   * After the layers are sized for the page (`width` px wide): they show the board's box only while
   * it scrolls sideways, and the page's width again once it no longer does.
   */
  place(width: number): void
  /** How far the board is scrolled sideways while it counts (0 otherwise): what a card's place on the screen has taken off. */
  scrolled(): number
  /** The band of a long page moved to `top` (css px): the two canvases there, and along with the board. */
  band(top: number): void
  /** The board scrolled: the heaps and the ice with it. */
  along(): void
  /** After the cards are in the grid: the floor on the canvas it belongs on. True when its tiles have to be drawn now. */
  floor(): boolean
  /** Whether tile `t` is on the floor's own canvas. */
  owns(t: number): boolean
  /** Puts tile `t` if it is on the floor's own canvas; false: it is the heaps'. */
  put(tile: ImageData, t: number): boolean
  /** The grid was emptied. */
  wipe(): void
  /** For what falls from the cards, drawn over the window: the board's box alone, until ctx.restore(). False: not needed. */
  clip(ctx: Pick<CanvasRenderingContext2D, 'save' | 'beginPath' | 'rect' | 'clip'>): boolean
}

/** Whether the board scrolls sideways now; only these two layouts ever let it. */
function scrollsSideways(board: HTMLElement): boolean {
  const html = document.documentElement
  if (html.getAttribute('data-stairs') !== 'aside' && !html.hasAttribute('data-panel-side')) return false
  return board.scrollWidth > board.clientWidth
}

export function sidewaysSnow(world: SnowWorld, layers: SnowLayers): SidewaysSnow {
  const { board, heaps, heapCanvas, heapCtx, heapSurface, icicles, icicleCanvas, floorCanvas } = layers
  /** The board's box in the layers, px; null while it does not scroll sideways. */
  let box: { left: number; width: number } | null = null
  /** Whether the layers show the board's box now (place). */
  let placed = false
  /** Each layer's own left before it showed the board's box. */
  const lefts = new Map<HTMLElement, string>()
  /** The first tile row on the floor's own canvas. */
  let from = Number.POSITIVE_INFINITY
  /** Where the band is (css px), and whether it ever moved: until then the canvases have no transform of it. */
  let top = 0
  let banded = false

  const along = () => {
    const x = box && board ? board.scrollLeft : 0
    world.cardX = box ? x - box.left : 0
    const move =
      x && banded ? `translate(${-x}px, ${top}px)` : x ? `translateX(${-x}px)` : banded ? `translateY(${top}px)` : ''
    heapCanvas.style.transform = icicleCanvas.style.transform = move
  }

  return {
    fit(left) {
      box = board && scrollsSideways(board) ? { left: left(), width: board.clientWidth } : null
      return box?.left ?? 0
    },
    place(width) {
      if (!box && !placed) return
      placed = !!box
      for (const layer of [heaps, icicles]) {
        if (box && !lefts.has(layer)) lefts.set(layer, layer.style.left)
        layer.style.left = box ? `${box.left}px` : (lefts.get(layer) ?? '')
        layer.style.width = `${box ? box.width : width}px`
        if (!box) lefts.delete(layer)
      }
      along()
    },
    scrolled() {
      return box && board ? board.scrollLeft : 0
    },
    band(at) {
      top = at
      banded = true
      along()
    },
    along() {
      if (box) along()
    },
    floor() {
      const row = box && world.floor ? floorTileRow(world) : Number.POSITIVE_INFINITY
      const on = Number.isFinite(row)
      const width = on ? world.cols * SCALE : 0
      const height = on ? (world.rows - row * TILE) * SCALE : 0
      if (row === from && (!on || (floorCanvas.width === width && floorCanvas.height === height))) return false
      // Off the one canvas and on the other in the same frame: the drift never blinks. The heaps'
      // canvas holds the band from `top` down.
      const y = Math.max(0, Math.min(row, from) * TILE * SCALE - Math.round((top * SCALE) / CELL))
      heapCtx.clearRect(0, y, heapSurface.width, heapSurface.height)
      from = row
      floorCanvas.hidden = !on
      floorCanvas.width = width
      floorCanvas.height = height
      floorCanvas.style.top = on ? `${row * TILE * CELL}px` : ''
      floorCanvas.style.width = on ? `${world.cols * CELL}px` : ''
      markFloorDirty(world)
      return true
    },
    owns(t) {
      return ((t / world.tilesX) | 0) >= from
    },
    put(tile, t) {
      const row = (t / world.tilesX) | 0
      if (row < from) return false
      const x = (t % world.tilesX) * TILE * SCALE
      floorCanvas.getContext('2d')?.putImageData(tile, x, (row - from) * TILE * SCALE)
      return true
    },
    wipe() {
      if (Number.isFinite(from)) floorCanvas.getContext('2d')?.clearRect(0, 0, floorCanvas.width, floorCanvas.height)
    },
    clip(ctx) {
      if (!box) return false
      ctx.save()
      ctx.beginPath()
      ctx.rect(box.left - world.viewX, 0, box.width, world.height)
      ctx.clip()
      return true
    },
  }
}
