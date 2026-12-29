// What the board shows of the payload: the items on show, the lane and column each card is in
// (with the user's drops the server has not confirmed yet), the lanes in category order, and the
// pure parts of dragging a card and of cards appearing. While sub-lanes are on (#1251), a lane that
// has them has one row of columns for its own cards and one per sub-lane.
import type { BoardCategory, BoardDevice } from '../../../src/core/payload.ts'
import type { ColumnId, Item } from '../../../src/core/types.ts'
import { type LanePicks, laneShown, pickedSubs, pinnedLanes } from './lane-picks.ts'
import { profileShown } from './profiles.ts'
import { labelsFor, matchesLabel } from './thread-label.ts'

export type CategoryLook = { id: string; title: string; color: string }

/** A lane's title and color; one the payload does not list shows its id in gray. */
export function categoryInfo(categories: BoardCategory[], id: string): CategoryLook {
  return categories.find(c => c.id === id) ?? { id, title: id, color: 'var(--gray)' }
}

/**
 * The lanes the board draws (#923): with the device switch on one device (`device`, not 'all') whose
 * row names its lanes, that device's, in its order with its titles and colours, then the payload's
 * lane of each card on show it does not have, so no card is left without one. Else the payload's.
 */
export function deviceLanes(
  categories: BoardCategory[],
  devices: readonly Pick<BoardDevice, 'id' | 'lanes'>[] | undefined,
  device: string,
  visible: readonly Item[],
  categoryOf: (item: Item) => string,
): BoardCategory[] {
  const lanes = device === 'all' ? undefined : devices?.find(d => d.id === device)?.lanes
  if (!lanes?.length) return categories
  const ids = new Set(lanes.map(l => l.id))
  const own = lanes.map(({ id, title, color }): BoardCategory => {
    const c = categories.find(x => x.id === id)
    return c
      ? { ...c, title, color }
      : { id, title, color, colorName: '', paths: [], configured: false, fallback: id === 'other' }
  })
  const used = new Set(visible.map(categoryOf))
  return [...own, ...categories.filter(c => !ids.has(c.id) && used.has(c.id))]
}

export interface ViewOptions {
  alias?: boolean
  matchingThreads?: ReadonlySet<string>
  query: string
  /** Show sessions asleep in the idle column. */
  sleepers: boolean
  categories: BoardCategory[]
  categoryOf: (item: Item) => string
  /** The profile switch's pick ('all' when not given), as it reads (models/profiles.ts pickedProfile). */
  profile?: string
  /** Sessions on their way to the archive: off the board at once (hooks/useArchive.ts). */
  archiving?: ReadonlyMap<string, number>
  /** A card's sub-lane (#1251), as subOf has it: the search finds its title too. */
  subOf?: (item: Item) => string
}

/**
 * The items on the board: none on its way to the archive, sleeping idle ones only when asked for
 * (favorites always), those of the profile the switch shows, and those the search matches.
 */
export function visibleItems(
  items: Item[],
  {
    alias: confirmed,
    matchingThreads,
    query,
    sleepers,
    categories,
    categoryOf,
    profile = 'all',
    archiving,
    subOf: subOfItem,
  }: ViewOptions,
): Item[] {
  const alias = confirmed ?? labelsFor(categories).alias
  const q = query.trim().toLowerCase()
  return items.filter(it => {
    if (archiving?.has(it.key)) return false
    if (!sleepers && it.sleeping && it.column === 'idle' && !it.favorite) return false
    if (!profileShown(profile, it)) return false
    if (!q || matchingThreads?.has(it.key)) return true
    const title = categoryInfo(categories, categoryOf(it)).title
    // Its sub-lane's title (#1251), only while sub-lanes are on and it has one.
    const sub = subOfItem?.(it)
    const subTitle = sub ? categories.find(c => c.id === categoryOf(it))?.subLanes?.find(s => s.id === sub)?.title : ''
    // What its helpers at work do counts too.
    const helping = (it.helpers?.live ?? []).map(h => h.label)
    return [
      it.name,
      it.autoName,
      it.code,
      it.doing,
      it.wait,
      it.title,
      it.lastText,
      it.prompt,
      it.workspace,
      title,
      subTitle,
      ...helping,
    ].some(v => v && matchesLabel(String(v).toLowerCase(), q, alias))
  })
}

// ---------------------------------------------------------------- moves the server has not confirmed

export type MovedColumn = { col: ColumnId; at: number }

/** Where the user dropped cards, until the server agrees. */
export interface PendingMoves {
  /** key -> category the user dropped it in. */
  cat: ReadonlyMap<string, string>
  /** key -> column the user dropped it in, and when (it waits 8 s at most). */
  col: ReadonlyMap<string, MovedColumn>
  /** key -> sub-lane the user dropped it in (#1251), '' for the lane itself. */
  sub: ReadonlyMap<string, string>
}

export const NO_MOVES: PendingMoves = { cat: new Map(), col: new Map(), sub: new Map() }

/** How long a dropped column holds against a server that does not show it. */
export const MOVED_COLUMN_MS = 8000

type Placed = Pick<Item, 'key' | 'category' | 'column' | 'subLane'>

export const catOf = (moves: PendingMoves, it: Pick<Item, 'key' | 'category'>): string =>
  moves.cat.get(it.key) ?? it.category

export const colOf = (moves: PendingMoves, it: Pick<Item, 'key' | 'column'>): ColumnId =>
  moves.col.get(it.key)?.col ?? it.column

/** A card's sub-lane in its lane (#1251) with the user's drop: '' for the lane itself, and always while sub-lanes are off. */
export const subOf = (moves: PendingMoves, it: Pick<Item, 'key' | 'subLane'>): string =>
  moves.sub.get(it.key) ?? it.subLane ?? ''

export interface Move {
  cat: string | null
  column: ColumnId | null
  /** Its sub-lane (#1251), '' for the lane itself; absent or null: as it is. */
  sub?: string | null | undefined
  at: number
}

/** A drop: the lane, column and/or sub-lane it names, on screen at once. */
export function withMove(moves: PendingMoves, key: string, { cat, column, sub, at }: Move): PendingMoves {
  const subbed = typeof sub === 'string'
  if (!cat && !column && !subbed) return moves
  return {
    cat: cat ? new Map(moves.cat).set(key, cat) : moves.cat,
    col: column ? new Map(moves.col).set(key, { col: column, at }) : moves.col,
    sub: subbed ? new Map(moves.sub).set(key, sub) : moves.sub,
  }
}

/** The server refused the move: the card goes back. */
export function withoutMove(moves: PendingMoves, key: string): PendingMoves {
  if (!moves.cat.has(key) && !moves.col.has(key) && !moves.sub.has(key)) return moves
  const cat = new Map(moves.cat)
  const col = new Map(moves.col)
  const sub = new Map(moves.sub)
  cat.delete(key)
  col.delete(key)
  sub.delete(key)
  return { cat, col, sub }
}

/** On every board: drops the server now shows, and columns that waited too long, are let go. */
export function settleMoves(moves: PendingMoves, items: Placed[], now: number): PendingMoves {
  const byKey = new Map(items.map(it => [it.key, it]))
  const cat = new Map([...moves.cat].filter(([key, c]) => byKey.get(key)?.category !== c))
  const col = new Map(
    [...moves.col].filter(([key, m]) => byKey.get(key)?.column !== m.col && now - m.at <= MOVED_COLUMN_MS),
  )
  const sub = new Map(
    [...moves.sub].filter(([key, s]) => {
      const it = byKey.get(key)
      return !it || (it.subLane ?? '') !== s
    }),
  )
  if (cat.size === moves.cat.size && col.size === moves.col.size && sub.size === moves.sub.size) return moves
  return { cat, col, sub }
}

// ---------------------------------------------------------------- lanes

export interface ColumnView {
  id: ColumnId
  items: Item[]
  /** Idle cards represented by a count instead of drawn (#1308). */
  hidden?: number
}

/** A sub-lane of a lane drawn with them (#1251). */
export interface SubLaneView {
  id: string
  title: string
  color: string
  /** Its cards on show, every column. */
  n: number
  columns: ColumnView[]
  /** Why this band stays open temporarily, without changing its saved fold. */
  revealed: 'sub.search' | 'sub.onlyIdle' | 'sub.open' | null
}

export interface LaneView {
  id: string
  title: string
  color: string
  /** Its cards on show, in board order. */
  items: Item[]
  /** The lanes control shows it. */
  shown: boolean
  /** The lane's own cards, above its sub-lanes. */
  columns: ColumnView[]
  /** Only while sub-lanes are on and it has any (#1251): its sub-lanes, in its order. */
  subs?: SubLaneView[]
}

export interface BoardShape {
  categories: BoardCategory[]
  columns: { id: ColumnId }[]
  /** Sub-lanes are on (#1251, the payload's `subLanes`). */
  subLanes?: boolean | undefined
}

interface IdleView {
  idleCollapsed: boolean
  alias?: boolean
  matchingThreads?: ReadonlySet<string>
  query: string
  column: ColumnId | null
  open: string | null
}

/** Search and Terminal's Idle-only view need the full column. Opening a sheet keeps it narrow. */
export const narrowIdle = (view: IdleView): boolean =>
  view.idleCollapsed && !view.query.trim() && view.column !== 'idle'

/**
 * One lane per category in the payload's order, its cards split into the columns; `filter`: the
 * lanes picked. Split the lane into bands before splitting each band into columns (#1308).
 * A lane shown only by some of its sub-lanes has only their cards.
 */
export function lanesOf(
  board: BoardShape,
  visible: Item[],
  filter: LanePicks,
  moves: PendingMoves,
  view?: IdleView,
): LaneView[] {
  const pins = pinnedLanes(filter, board.categories)
  const on = board.subLanes === true
  const searching = !!view?.query.trim()
  const narrow = view && narrowIdle(view)
  const columnsOf = (cards: Item[]): ColumnView[] =>
    board.columns.map(({ id }) => {
      const items = cards.filter(it => colOf(moves, it) === id)
      if (id === 'idle' && narrow) {
        const selected = items.filter(it => it.key === view?.open)
        return { id, items: selected, hidden: items.length - selected.length }
      }
      return { id, items }
    })
  return board.categories.map(({ id, title, color, subLanes }) => {
    const subs = on ? (subLanes ?? []) : []
    // A card's part of the lane: a sub-lane it lists, else the lane itself.
    const partOf = (it: Item): string => {
      const sub = subOf(moves, it)
      return subs.some(s => s.id === sub) ? sub : ''
    }
    // Only the sub-lanes picked that it has: a pick of one it no longer has shows it whole.
    const known = on ? pickedSubs(filter, id)?.filter(p => subs.some(s => s.id === p)) : undefined
    const picked = known?.length ? known : null
    const inLane = visible.filter(it => catOf(moves, it) === id)
    const items = picked ? inLane.filter(it => picked.includes(partOf(it))) : inLane
    return {
      id,
      title,
      color,
      items,
      shown: laneShown(filter, id, pins),
      columns: columnsOf(subs.length ? items.filter(it => !partOf(it)) : items),
      ...(subs.length > 0 && {
        subs: subs.map(({ id, title, color }) => {
          const cards = items.filter(it => subOf(moves, it) === id)
          return {
            id,
            title,
            color,
            n: cards.length,
            columns: columnsOf(cards),
            revealed: searching
              ? 'sub.search'
              : view?.column === 'idle'
                ? 'sub.onlyIdle'
                : cards.some(it => it.key === view?.open)
                  ? 'sub.open'
                  : null,
          }
        }),
      }),
    }
  })
}

/** The key of a sub-lane's fold (#1251): "lane/sub". */
export const foldKey = (lane: string, sub: string): string => `${lane}/${sub}`

export const bandFolded = (lane: LaneView, sub: SubLaneView, folded: ReadonlySet<string>): boolean =>
  !sub.revealed && folded.has(foldKey(lane.id, sub.id))

/** The cards actually drawn, for the springs when a band or Idle folds or unfolds. */
export function drawnItems(lane: LaneView, folded: ReadonlySet<string>): Item[] {
  if (!lane.subs && !lane.columns.some(c => c.hidden)) return lane.items
  const cards = lane.columns.flatMap(c => c.items)
  for (const sub of lane.subs ?? []) {
    if (!bandFolded(lane, sub, folded)) cards.push(...sub.columns.flatMap(c => c.items))
  }
  return cards
}

/** Some lane on show has cards (else the board says why it is empty). */
export const anyShown = (lanes: LaneView[]): boolean => lanes.some(l => l.shown && l.items.length > 0)

// ---------------------------------------------------------------- dragging a card

export const DRAG = {
  /** px the pointer travels before a press becomes a drag. */
  threshold: 6,
  /** A click this soon after a drag ended is the drag's own release. */
  clickAfterMs: 350,
  /** Pointer samples kept for the release velocity. */
  samples: 12,
  /** px from the top where the page scrolls up. */
  edgeTop: 150,
  /** px above the bottom (and a panel docked there) where it scrolls down. */
  edgeBottom: 70,
  /** px the page scrolls per pointer move at an edge. */
  scrollStep: 14,
} as const

export interface DragStart {
  canEdit: boolean
  pointerType: string
  button: number
  /** Pressed on one of the card's buttons. */
  onControl: boolean
  /** The session is on the board. */
  known: boolean
}

/** Mouse and pen drag cards; touch scrolls the page. */
export const mayDrag = ({ canEdit, pointerType, button, onControl, known }: DragStart): boolean =>
  canEdit && pointerType !== 'touch' && button === 0 && !onControl && known

type Point = { x: number; y: number }

export const dragStarted = (from: Point, to: Point): boolean =>
  Math.hypot(to.x - from.x, to.y - from.y) >= DRAG.threshold

/** Where the pointer is: the lane (data-cat) and column (data-col) under it, if any. */
export interface DropPlace {
  lane: string | null
  column: string | null
  /**
   * In a lane drawn with sub-lanes (#1251): the sub-lane group (data-sub) under it, '' for the lane
   * itself (outside its groups); absent or null in any other lane.
   */
  sub?: string | null
}

/** What a drop changes: another lane, another column, or both; and its sub-lane (#1251). */
export interface DropTarget {
  cat: string | null
  column: ColumnId | null
  /** Its sub-lane changes (#1251): to this one, '' for the lane itself; absent: as it is. */
  sub?: string
}

const COLUMN_IDS: ReadonlySet<string> = new Set<ColumnId>(['work', 'me', 'ext', 'done', 'idle'])
const isColumnId = (id: string | null): id is ColumnId => id !== null && COLUMN_IDS.has(id)

/**
 * What dropping the card at `place` changes, null when nothing. A lane head or the gap between
 * columns changes only the lane; "Working" takes no cards.
 */
export function dropTarget(it: Placed | undefined, moves: PendingMoves, place: DropPlace): DropTarget | null {
  if (!it || place.lane === null) return null
  const cat = place.lane !== catOf(moves, it) ? place.lane : null
  const column =
    isColumnId(place.column) && place.column !== 'work' && place.column !== colOf(moves, it) ? place.column : null
  // A lane drawn with sub-lanes (#1251): the group under the pointer; into another lane, its lane
  // itself goes without saying.
  const to = place.sub
  const sub = to == null ? undefined : cat ? to || undefined : to !== subOf(moves, it) ? to : undefined
  return cat || column || sub !== undefined ? { cat, column, ...(sub !== undefined && { sub }) } : null
}

/** The lane or column lit up as the drop place: the column when the column changes there, else the lane. */
export interface DropLit {
  lane: string
  column: ColumnId | null
  /** A sub-lane's group lit instead (#1251): in column `col`, or in each column (null). */
  group?: { col: ColumnId | null; sub: string }
}

export function dropLit(target: DropTarget | null, place: DropPlace): DropLit | null {
  if (!target || place.lane === null) return null
  // Into a sub-lane (#1251): its group in the column the card goes to, else in each column.
  if (place.sub) {
    if (target.column) return { lane: place.lane, column: target.column, group: { col: target.column, sub: place.sub } }
    if (target.sub) return { lane: place.lane, column: null, group: { col: null, sub: target.sub } }
  }
  if (target.column) return { lane: place.lane, column: target.column }
  return target.cat || target.sub !== undefined ? { lane: place.lane, column: null } : null
}

export interface DragAfterDraw {
  /** The session is still on the board. */
  known: boolean
  /** The dragged card's element is still in the page. */
  connected: boolean
  /** The page has a card for it again (React drew it anew, in another column). */
  redrawn: boolean
}

/**
 * What becomes of a drag when the board is drawn while it goes on: the session left the board →
 * it ends, ghost and all; its card was drawn anew elsewhere → it goes on with that element.
 */
export function dragAfterDraw({ known, connected, redrawn }: DragAfterDraw): 'keep' | 'follow' | 'cancel' {
  if (!known) return 'cancel'
  if (connected) return 'keep'
  return redrawn ? 'follow' : 'cancel'
}

/** px to scroll the page by for a pointer at `y`: up near the top, down above the bottom (and a panel there). */
export function edgeScroll(y: number, viewportHeight: number, roomBelow: number): number {
  if (y < DRAG.edgeTop) return -DRAG.scrollStep
  if (y > viewportHeight - roomBelow - DRAG.edgeBottom) return DRAG.scrollStep
  return 0
}

// ---------------------------------------------------------------- cards appearing

/**
 * The cards that materialize: all on the first board, later the new ones. A card that takes over
 * one on screen (`aliases`: its key -> the key it takes over) is not new.
 */
export function appearing(
  keys: string[],
  previous: ReadonlySet<string> | null,
  aliases: ReadonlyMap<string, string> = new Map(),
): string[] {
  if (!previous) return keys
  return keys.filter(key => {
    const was = aliases.get(key)
    return !previous.has(key) && !(was !== undefined && previous.has(was))
  })
}
