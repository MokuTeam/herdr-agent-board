// The staircase: a board too narrow for its columns (styles/stairs.css, hooks/useStairs.ts). Where
// the board cannot give each column with cards a card's readable width beside the empty ones' heads,
// its cards go in one list instead, lane by lane, top to bottom, every one a card's width, its left
// edge at its column's step, the steps in the columns' order; a card's coloured dot is its column's,
// as its head's is. The columns share what the board shows: a card as wide as it can be, the steps
// small, the last one's cards ending at the board's right edge. A board too narrow even for that
// (beside a wide docked panel) gives its room to the four columns but Idle, and Idle starts past its
// right edge, where it scrolls sideways. Idle folded to its counts (#1308) takes no step at all: the
// four share the room, and Idle's counts sit at its right end. The heads are a legend in one row
// above, Idle's at its right end. Only where the page lays its board out in columns (wider than 960px): a phone and a
// narrow window keep their stacked column, a board with room its columns. Here: when it applies,
// where each column's cards go, where a dragged card lands, and the keys.
import { type Dir, type GridLane, gridStep, listStep } from '../../../src/core/grid-nav.ts'
import type { DropPlace } from './board-view.ts'

export const STAIRS = {
  /**
   * px a column with cards needs: what a card has on an iPad with no panel, the least width such a
   * column keeps beside a side panel (styles/beside.css --col-card). A board with less is a staircase.
   */
  column: 210,
  /** The page stacks its columns up to this width (app.css @container page (max-width: 960px)): no staircase there. */
  stacked: 960,
  /** px from the board's left or right edge where a dragged card scrolls it sideways. */
  edge: 56,
  /** px it scrolls per pointer move there, as the page does at its top and bottom (board-view.ts DRAG). */
  step: 14,
  /** A card's width in the staircase: at least, and at most (wider only spreads its lines out). */
  card: { min: 320, max: 420 },
  /** px from one column's step to the next's, at least: enough to tell them apart, little enough to leave the card its room. */
  indent: 52,
  /** The column out of the way, past the board's right edge, where the board has no room for all the steps. */
  aside: 'idle',
} as const

/** What the board has for its columns. */
export interface BoardRoom {
  /** The page's width (its container): up to STAIRS.stacked its columns stack. */
  page: number
  /** The board's width for its columns: its content box. */
  room: number
  /** The least width of a column with no card on show: its head's (--col-min). */
  colMin: number
  /** The gap between two columns (--gap). */
  gap: number
  /** The board's padding at each side (--gutter). */
  gutter: number
  /** What the page's own scrollbar takes of the window now; 0: none, or one that lies over the page. */
  bar: number
}

/**
 * The staircase, or the columns: a page that lays its board out in columns, some card on show,
 * and less room than every column with cards at STAIRS.column and every empty one at its head's.
 */
export function stairsWanted(heads: readonly { vacant: boolean }[], r: BoardRoom): boolean {
  if (r.page <= STAIRS.stacked || !heads.some(h => !h.vacant)) return false
  const need = heads.reduce((w, h) => w + (h.vacant ? r.colMin : STAIRS.column), 0) + r.gap * (heads.length - 1)
  return r.room < need
}

/** A column head's left edge, in the window. */
export interface HeadEdge {
  id: string
  left: number
}

/** Where the staircase puts the cards (--stair-* on <html>), in px from the left edge of the board's cards. */
export interface StairsLayout {
  /** Every card's width. */
  card: number
  /** Each column's step: where its cards' left edges are. */
  steps: Record<string, number>
  /** No room for all the steps: Idle's is past the board's right edge, and the board scrolls sideways to it. */
  aside: boolean
  /**
   * The column folded to its counts (Idle, #1308): no step of its own, its counts (and a card of it
   * that is open) at the right end of the cards (--stair-idle: auto). Absent while it is not folded.
   */
  counts?: string
}

/** To a hundredth of a px, never up: the last step and its card end within the room. */
const down = (px: number): number => Math.floor(px * 100 + 1e-6) / 100

/**
 * The staircase's sizes for a board `room` wide (its gutter past it), the columns `columns` in their
 * order. They fill the room: a card's width and a step for each but the first, the card as wide as
 * STAIRS.card allows beside steps of STAIRS.indent, the steps wider where the card has all it may.
 * With less room than the least card and those steps take, the columns but Idle share it so, and
 * Idle's step is past the room and the gutter, out of sight until the board scrolls there. `spare`:
 * how much more it takes to fit them all (hooks/useStairs.ts). `folded`: Idle is folded to its
 * counts (models/board-view.ts narrowIdle) and takes no step; the board then scrolls sideways only
 * where even the other four do not fit.
 */
export function stairsLayout(
  columns: readonly string[],
  room: Pick<BoardRoom, 'room' | 'gutter'>,
  spare = 0,
  folded = false,
): StairsLayout {
  const counts = folded && columns.includes(STAIRS.aside)
  const stepped = counts ? columns.filter(id => id !== STAIRS.aside) : columns
  const aside = room.room < STAIRS.card.min + (stepped.length - 1) * STAIRS.indent + spare
  const shown = aside ? stepped.filter(id => id !== STAIRS.aside) : stepped
  const n = shown.length - 1
  const card = Math.min(STAIRS.card.max, Math.max(STAIRS.card.min, room.room - Math.max(0, n) * STAIRS.indent))
  const step = n > 0 ? Math.max(STAIRS.indent, (room.room - card) / n) : 0
  const steps: Record<string, number> = {}
  shown.forEach((id, k) => {
    steps[id] = down(k * step)
  })
  if (aside && !counts && columns.includes(STAIRS.aside))
    steps[STAIRS.aside] = down(Math.max(room.room, Math.max(0, n) * step + card) + room.gutter)
  return { card: down(card), steps, aside, ...(counts && { counts: STAIRS.aside }) }
}

/** The column whose head's left edge is nearest `x` (the left one of two as near); none without heads. */
export function nearestHead(heads: readonly HeadEdge[], x: number): string | null {
  let best: HeadEdge | null = null
  for (const h of heads) if (!best || Math.abs(h.left - x) < Math.abs(best.left - x)) best = h
  return best?.id ?? null
}

/** Where the pointer is while a card is dragged in the staircase. */
export interface StairsPointer {
  /** The lane under it (data-cat), if any. */
  lane: string | null
  /** Over the lane's cards (its grid), not its title's row. */
  inCards: boolean
  /** The column head under it (its data-col), if any. */
  head: string | null
  /** The lane the dragged card is in on screen. */
  own: string | null
  /** The dragged card's left edge (its ghost's), in the window. */
  left: number
  /** The column heads' left edges, in the window: the steps in sight. */
  heads: readonly HeadEdge[]
  /** The column under the pointer when it has no step of its own (Idle folded to its counts), if any. */
  over?: string | null
  /**
   * In a lane drawn with sub-lanes (#1251): the sub-lane group under the pointer (data-sub), '' for
   * the lane itself; absent in any other lane (useCardDrag.ts placeAt).
   */
  sub?: string
}

/**
 * The lane and column a card dragged in the staircase is over. The lane is the one under the
 * pointer; its column is the one whose step the card's left edge is nearest, as its cards' left
 * edges line up under their heads, so a card goes on in its own column until it is moved toward
 * another step. Over a lane's title, the lane alone (as a lane's head in the columns). Over a
 * column's head at the top, that column, in the card's own lane, its sub-lane as it is. In a lane
 * with sub-lanes, the group under the pointer as in the columns. Then board-view.ts dropTarget.
 */
export function stairsPlace(p: StairsPointer): DropPlace {
  if (p.head) return { lane: p.own, column: p.head }
  if (p.lane === null) return { lane: null, column: null }
  // A column with no step (Idle folded to its counts) is the one under the pointer, as in the columns.
  const column = !p.inCards ? null : (p.over ?? nearestHead(p.heads, p.left))
  return { lane: p.lane, column, ...(p.sub !== undefined && { sub: p.sub }) }
}

/**
 * px to scroll a board that scrolls sideways by, for a dragged card's pointer at `x`: left near its
 * left edge, right near its right edge (or past them, over a panel), while it can go that way.
 */
export function sidewaysStep(
  x: number,
  board: { left: number; right: number },
  scroll: { at: number; max: number },
): number {
  if (x < board.left + STAIRS.edge && scroll.at > 0) return -STAIRS.step
  if (x > board.right - STAIRS.edge && scroll.at < scroll.max) return STAIRS.step
  return 0
}

/** How the board lays its cards out: in columns, stacked (a narrow page), or as a staircase. */
export type BoardLayout = 'columns' | 'stacked' | 'stairs'

/**
 * The card one step from `from` by keys (the Terminal style's, src/core/grid-nav.ts). Columns are a
 * grid; a stacked board is a list. A staircase is a list going up and down, its cards one under the
 * other, and a grid going left and right: the lane's next column with cards that way.
 */
export function boardStep(
  grid: readonly GridLane[],
  from: string | null,
  dir: Dir,
  layout: BoardLayout,
): string | null {
  const list = grid.flatMap(lane => lane.cols.flat())
  const at = from && list.some(c => c.key === from) ? from : null
  if (!at) return listStep(list, null, dir === 'last' ? 'last' : 'home')
  if (dir === 'home' || dir === 'last') return listStep(list, at, dir)
  const across = dir === 'left' || dir === 'right'
  return layout === 'columns' || (layout === 'stairs' && across) ? gridStep(grid, at, dir) : listStep(list, at, dir)
}
