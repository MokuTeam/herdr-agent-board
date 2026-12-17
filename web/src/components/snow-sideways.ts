// The snow of a board that scrolls sideways: a staircase with Idle past its edge (styles/stairs.css),
// columns that do not fit beside a docked panel (styles/beside.css). Its heaps and its ice go along
// with the cards: the grid has the cards where they lie on the board (from its left edge, scrolled or
// not), the two layers show only the board's box, and a scroll moves their canvases behind it by one
// transform. Nothing is measured or drawn again for it.
// The floor's drift is in the heaps' grid and on their canvas, but stays at the window's bottom: it
// gets a canvas of its own while the board scrolls sideways. No card comes as low as that (the
// board's bottom padding), so each tile of the grid belongs to one canvas or the other, by its row.
// The flakes, the floor and the frog go by the window as ever; models/snow.ts cardX is how much
// further on the cards are. On any other board all of this is off: no box, no second canvas.
import { CELL, floorTileRow, markFloorDirty, SCALE, type SnowWorld, TILE } from '../models/snow.ts'

/** The layers as SnowCanvas.tsx draws them: each a box over the page with its canvas. */
export interface SnowLayers {
  board: HTMLElement | null
  heaps: HTMLElement
  heapCanvas: HTMLCanvasElement
  icicles: HTMLElement
  icicleCanvas: HTMLCanvasElement
  /** The floor's own canvas, hidden while it is on the heaps'. */
  floorCanvas: HTMLCanvasElement
}

export interface SidewaysSnow {
  /**
   * At a measure, the layers sized for the page: whether the board scrolls sideways, its left edge
   * `left` px from the layers'. Then they show its box only. Returns what to take off the cards'
   * places, px.
   */
  fit(left: number): number
  /** The board scrolled: the heaps and the ice with it. */
  along(): void
  /** After the cards are in the grid: the floor on the canvas it belongs on. True when its tiles have to be drawn now. */
  floor(): boolean
  /** Puts tile `t` if it is on the floor's own canvas; false: it is the heaps'. */
  put(tile: ImageData, t: number): boolean
  /** The grid was emptied. */
  wipe(): void
  /** For what falls from the cards, drawn over the window: the board's box alone, until ctx.restore(). False: not needed. */
  clip(ctx: CanvasRenderingContext2D): boolean
}

/** Whether the board scrolls sideways now; only these two layouts ever let it. */
function scrollsSideways(board: HTMLElement): boolean {
  const html = document.documentElement
  if (html.getAttribute('data-stairs') !== 'aside' && !html.hasAttribute('data-panel-side')) return false
  return board.scrollWidth > board.clientWidth
}

export function sidewaysSnow(world: SnowWorld, layers: SnowLayers): SidewaysSnow {
  const { board, heaps, heapCanvas, icicles, icicleCanvas, floorCanvas } = layers
  /** The board's box in the layers, px; null while it does not scroll sideways. */
  let box: { left: number; width: number } | null = null
  /** The first tile row on the floor's own canvas. */
  let from = Number.POSITIVE_INFINITY

  const along = () => {
    const x = box && board ? board.scrollLeft : 0
    world.cardX = box ? x - box.left : 0
    const move = x ? `translateX(${-x}px)` : ''
    heapCanvas.style.transform = move
    icicleCanvas.style.transform = move
  }

  return {
    fit(left) {
      const was = box
      box = board && scrollsSideways(board) ? { left, width: board.clientWidth } : null
      if (!box && !was) return 0
      for (const layer of [heaps, icicles]) {
        layer.style.left = box ? `${box.left}px` : ''
        if (box) layer.style.width = `${box.width}px`
      }
      along()
      return box?.left ?? 0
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
      // Off the one canvas and on the other in the same frame: the drift never blinks.
      const top = Math.min(row, from) * TILE * SCALE
      heapCanvas.getContext('2d')?.clearRect(0, top, heapCanvas.width, heapCanvas.height)
      from = row
      floorCanvas.hidden = !on
      floorCanvas.width = width
      floorCanvas.height = height
      floorCanvas.style.top = on ? `${row * TILE * CELL}px` : ''
      floorCanvas.style.width = on ? `${world.cols * CELL}px` : ''
      markFloorDirty(world)
      return true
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
