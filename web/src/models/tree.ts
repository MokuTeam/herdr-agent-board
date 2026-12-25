// The New Year tree as the page knows it (#1415): the decorations and where they are in the sprite
// sheet, the tasks and the day each one opens, and the garland. The state itself is
// src/core/winter-tree.ts; what it all says is src/core/i18n/tree-strings.ts.
import { winterOf } from '../../../src/core/winter.ts'
import type { HungToy, Tree } from '../../../src/core/winter-tree.ts'
import { growsTo, LOWEST, lowestOf, ringBox, sizeOf, TREE_ASPECT } from './tree-size.ts'

export const TREE_KEY = 'board.tree'

const DAY = 86_400_000

/** The day of the tree by the local date: 1 on 15 December, 31 on 14 January. */
export function treeDay(now: number): number {
  const day = new Date(now)
  const today = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()
  return Math.round((today - new Date(Number(winterOf(now)), 11, 15).getTime()) / DAY) + 1
}

/** Its last day in green, 14 January; the last day the frog waits to hear what to do with it, 31 January. */
export const LAST_GREEN = 31
const LAST_ASKED = 48

/**
 * Whether the tree stands: from 15 December to 14 January, unless the switch in Settings says
 * otherwise. The switch counts for its own winter ("2026:0"): put away in one year, the tree is back
 * the next December. A tree that something hangs on stays when its time is over, dry, until the
 * owner says what to do with it (`later`), or to the end of January; one that may stand a bit longer
 * stands to the end of February. An "on" from before the end of its time ("2026:1") changes nothing of
 * that; one from after it ("2026:2") keeps the tree up until it is put away.
 */
export function treeStands(raw: string | null, now: number, tree?: Tree): boolean {
  const winter = winterOf(now)
  if (raw === `${winter}:0`) return false
  const day = treeDay(now)
  if (day <= LAST_GREEN) return day >= 1 || raw === `${winter}:1`
  if (tree?.later === 'away') return false
  if (raw === `${winter}:2`) return true
  if (!tree?.hung.length) return false
  return tree.later === 'stay' ? new Date(now).getMonth() < 2 : day <= LAST_ASKED
}

/** What the switch leaves behind for `treeStands`. */
export const treeSwitch = (on: boolean, now: number): string =>
  `${winterOf(now)}:${on ? (treeDay(now) > LAST_GREEN ? 2 : 1) : 0}`

/** Whether it takes the shared state to say so: in the weeks after its time, and for one switched on later. */
export const treeAsks = (raw: string | null, now: number): boolean =>
  treeDay(now) > LAST_GREEN &&
  (raw === `${winterOf(now)}:2` || (new Date(now).getMonth() < 2 && raw !== `${winterOf(now)}:0`))

/** How dry it is, 0 to 1: it starts on 15 January and takes two weeks. */
export const dryness = (now: number): number => {
  const days = treeDay(now) - LAST_GREEN
  return days <= 0 ? 0 : Math.min(1, 0.3 + (days / 14) * 0.7)
}

export interface Toy {
  /** Its cell in the sprite sheet. */
  cell: number
  /** In the second sheet (#1495), which is asked for only by a tree that has something of it. */
  more?: true
  /** In no sheet: it is drawn from how it was made (Tree.made). */
  drawn?: true
  /** Where its ring is, a share of the cell's width; the ring is at the top. */
  hook: number
  /** Its height, a share of the tree's. */
  size: number
  /** How far it presses its branch down, a share of the tree's height, and how lazily it swings. */
  heavy?: number
  weight?: number
  /** The angle it hangs at, degrees. */
  rest?: number
}

/** Either sprite sheet: square cells in rows of six. */
export const SHEET = { cols: 6, rows: 5, cell: 160 } as const

export const TOYS: Record<string, Toy> = {
  semicolon: { cell: 8, hook: 0.5, size: 0.088 },
  duck: { cell: 5, hook: 0.569, size: 0.098 },
  'node-modules': { cell: 0, hook: 0.499, size: 0.125, heavy: 0.05, weight: 2.6 },
  'works-here': { cell: 9, hook: 0.504, size: 0.102 },
  coffee: { cell: 10, hook: 0.449, size: 0.1 },
  limit: { cell: 3, hook: 0.5, size: 0.108, weight: 1.4 },
  lgtm: { cell: 6, hook: 0.5, size: 0.096, rest: 17 },
  flaky: { cell: 1, hook: 0.5, size: 0.092 },
  temporary: { cell: 19, hook: 0.499, size: 0.098 },
  undefined: { cell: 4, hook: 0.498, size: 0.1 },
  floppy: { cell: 11, hook: 0.5, size: 0.092 },
  cron: { cell: 20, hook: 0.5, size: 0.118 },
  micro: { cell: 18, hook: 0.5, size: 0.118 },
  alert: { cell: 23, hook: 0.624, size: 0.1 },
  update: { cell: 21, hook: 0.499, size: 0.094 },
  friday: { cell: 24, hook: 0.534, size: 0.108 },
  release: { cell: 25, hook: 0.499, size: 0.1 },
  both: { cell: 15, hook: 0.47, size: 0.102 },
  away: { cell: 16, hook: 0.499, size: 0.108 },
  carrot: { cell: 14, hook: 0.499, size: 0.102 },
  context: { cell: 7, hook: 0.5, size: 0.1 },
  bulb: { cell: 17, hook: 0.5, size: 0.1 },
  final: { cell: 29, hook: 0.5, size: 0.098 },
  feature: { cell: 13, hook: 0.5, size: 0.108 },
  cactus: { cell: 22, hook: 0.499, size: 0.1 },
  mandarin: { cell: 0, more: true, hook: 0.498, size: 0.112 },
  cat: { cell: 3, more: true, hook: 0.419, size: 0.112 },
  candy: { cell: 5, more: true, hook: 0.504, size: 0.108 },
  globe: { cell: 6, more: true, hook: 0.501, size: 0.142, weight: 1.5 },
  receipt: { cell: 7, more: true, hook: 0.5, size: 0.1 },
  mitten: { cell: 8, more: true, hook: 0.488, size: 0.104 },
  house: { cell: 9, more: true, hook: 0.498, size: 0.118, weight: 1.3 },
  walnut: { cell: 12, more: true, hook: 0.501, size: 0.088 },
  sparkler: { cell: 14, more: true, hook: 0.505, size: 0.13 },
  nutcracker: { cell: 15, more: true, hook: 0.502, size: 0.13, weight: 1.3 },
  radio: { cell: 17, more: true, hook: 0.505, size: 0.106, weight: 1.4 },
  icicle: { cell: 18, more: true, hook: 0.502, size: 0.128 },
  astronaut: { cell: 19, more: true, hook: 0.494, size: 0.122, weight: 3 },
  'mitten-2': { cell: 25, more: true, hook: 0.512, size: 0.104 },
  button: { cell: 20, more: true, hook: 0.506, size: 0.09 },
  hedgehog: { cell: 21, more: true, hook: 0.509, size: 0.1 },
  mustard: { cell: 23, more: true, hook: 0.492, size: 0.1 },
  sledge: { cell: 24, more: true, hook: 0.501, size: 0.108 },
  flake: { cell: 0, drawn: true, hook: 0.5, size: 0.112 },
  'flake-2': { cell: 0, drawn: true, hook: 0.5, size: 0.112 },
  'flake-3': { cell: 0, drawn: true, hook: 0.5, size: 0.112 },
  // shortcut: room for two that were cut on two devices at once (applyTree gives them their names); a third
  // such one would be kept and not shown, add it here if that is ever seen.
  'flake-4': { cell: 0, drawn: true, hook: 0.5, size: 0.112 },
  'flake-5': { cell: 0, drawn: true, hook: 0.5, size: 0.112 },
}
/** So many paper snowflakes are cut before it asks which one goes. */
export const FLAKES = ['flake', 'flake-2', 'flake-3'] as const

/** Other pictures in the first sheet. */
export const CELLS = { flakyRed: 2, bug: 12, bugHat: 13, star: 26, box: 27, bulb: 28 } as const
/** And in the second. */
export const MORE_CELLS = {
  peeled: 1,
  peel: 2,
  paw: 4,
  sunny: 10,
  rainy: 11,
  nutOpen: 13,
  cracks: 16,
  curled: 22,
} as const

export interface Quest {
  id: string
  /** What it puts into the box. */
  won: readonly string[]
  /** The day of the tree it opens on (treeDay). */
  day: number
}

/** Three are open from the first day, the others on 17, 20, 23, 25, 26 and 28 December and on 3 January. */
export const QUESTS: readonly Quest[] = [
  { id: 'permits', won: ['carrot', 'context'], day: 1 },
  { id: 'merge', won: ['both'], day: 1 },
  { id: 'thinking', won: ['away'], day: 1 },
  { id: 'bisect', won: ['bulb'], day: 3 },
  { id: 'history', won: ['final'], day: 6 },
  { id: 'hunt', won: ['feature'], day: 9 },
  { id: 'flake', won: ['flake'], day: 11 },
  // Played on the tree itself (viewers/tree/chime.ts).
  { id: 'chime', won: [], day: 12 },
  { id: 'fridge', won: ['mustard'], day: 14 },
  { id: 'hill', won: ['sledge'], day: 20 },
]

/** The riddles' decorations in the order the riddles come (models/riddles.ts), one a day from 15 to 31 December. */
export const RIDDLE_TOYS = [
  'semicolon',
  'duck',
  'node-modules',
  'works-here',
  'coffee',
  'limit',
  'lgtm',
  'flaky',
  'temporary',
  'undefined',
  'floppy',
  'cron',
  'micro',
  'alert',
  'update',
  'friday',
  'release',
] as const

/** A riddle's name among the tasks. */
export const riddleId = (toy: string): string => `r-${toy}`

/** How many riddles are open: one more each day, and all of the missed ones for who comes late. */
export const riddlesOpen = (now: number): number => Math.max(1, Math.min(RIDDLE_TOYS.length, treeDay(now)))

/**
 * The suitcase from the top of the cupboard (#1495): a parcel for each day from 22 December to
 * 14 January, so that who opens it on the first day has three. A parcel's name among the tasks is its day's.
 */
export const PARCELS = 24
export const PARCEL_DAY = 8
export const parcelId = (n: number): string => `day-${PARCEL_DAY + n}`
/** How many have been found by now, those of the missed days too. */
export const parcelsOpen = (now: number): number => Math.max(0, Math.min(PARCELS, treeDay(now) - PARCEL_DAY + 1))

/** The quests open by now; before the tree's first day (switched on early) those of that day. */
export const questsOpen = (now: number): Quest[] => QUESTS.filter(q => q.day <= Math.max(1, treeDay(now)))

export const isDone = (tree: Tree, id: string): boolean => tree.done.some(d => d.id === id)

/** The tasks open today, in order: the quests, the riddles, then the parcels. */
export function tasksOpen(now: number): string[] {
  return [
    ...questsOpen(now).map(q => q.id),
    ...RIDDLE_TOYS.slice(0, riddlesOpen(now)).map(riddleId),
    ...Array.from({ length: parcelsOpen(now) }, (_, n) => parcelId(n)),
  ]
}

/** How much there is to see by now: the open tasks, and the star once it is open. */
export const openCount = (tree: Tree, now: number): number =>
  tasksOpen(now).length + (tree.star || starReady(tree) ? 1 : 0)

/** Something opened since the tree was last looked at, or it has earned a ring of branches nobody saw grow yet. */
export const hasNews = (tree: Tree, now: number): boolean =>
  (openCount(tree, now) > tree.seen && (starReady(tree) || tasksOpen(now).some(id => !isDone(tree, id)))) ||
  growsTo(tree) > sizeOf(tree)

/** The night of the old New Year: from eleven on 13 January to one o'clock. */
export const oldNewYear = (day: Date): boolean =>
  day.getMonth() === 0 &&
  ((day.getDate() === 13 && day.getHours() === 23) || (day.getDate() === 14 && day.getHours() === 0))

/** The garland is there once it is untangled, and lights only with its semicolon in place. */
export const garlandHangs = (tree: Tree): boolean => isDone(tree, 'merge')
export const garlandLit = (tree: Tree): boolean => garlandHangs(tree) && tree.hung.some(h => h.id === 'semicolon')

/** The star is for a tree that shines and has this much on it: about half of all there is. */
export const STAR_TOYS = 12
export const starReady = (tree: Tree): boolean => !tree.star && garlandLit(tree) && tree.hung.length >= STAR_TOYS

/** What was hung after the context balloon makes it grow; at this many it compacts itself. */
export const CONTEXT_FULL = 7
export function contextOf(hung: readonly HungToy[]): { size: number; compact: boolean } {
  const balloon = hung.find(h => h.id === 'context')
  const after = balloon ? hung.filter(h => h.at > balloon.at).length : 0
  return after >= CONTEXT_FULL ? { size: 0.7, compact: true } : { size: 0.85 + after * 0.11, compact: false }
}

/** The first tree's left and right edge from the top down: shares of its picture. */
const EDGE: readonly (readonly [number, number])[] = [
  [0.46, 0.54],
  [0.4, 0.6],
  [0.38, 0.62],
  [0.35, 0.65],
  [0.31, 0.69],
  [0.3, 0.69],
  [0.26, 0.72],
  [0.29, 0.71],
  [0.25, 0.74],
  [0.24, 0.76],
  [0.2, 0.82],
  [0.17, 0.85],
  [0.17, 0.83],
  [0.12, 0.87],
  [0.13, 0.87],
  [0.05, 0.93],
  [0, 0.98],
  [0.03, 0.96],
  [0.05, 0.96],
  [0.06, 0.95],
  [0.11, 0.89],
  [0.439, 0.561],
  [0.326, 0.672],
  [0.278, 0.719],
  [0.5, 0.5],
]
const HIGHEST = 0.03
/** Half a ring from its top down: shares of its width. */
const RING = [0, 0.045, 0.115, 0.18, 0.237, 0.29, 0.339, 0.385, 0.422, 0.47, 0.496, 0.445, 0.4, 0.34, 0.215, 0.09, 0]

/** The left and right edge of a tree of that size at `y`. */
export function edgeAt(y: number, size = 0): readonly [number, number] {
  const at = Math.max(0, Math.min(1, y)) * (EDGE.length - 1)
  const from = EDGE[Math.floor(at)] ?? [0.5, 0.5]
  const to = EDGE[Math.ceil(at)] ?? from
  const part = at % 1
  let edge: [number, number] = [from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part]
  // Under the lowest branch it is the trunk's, and with rings there that does not count.
  if (size && y > LOWEST) edge = [0.5, 0.5]
  for (let n = 1; n <= size; n++) {
    const box = ringBox(n)
    const row = ((y - box.y) / box.h) * (RING.length - 1)
    if (row < 0 || row > RING.length - 1) continue
    const [above, under] = [RING[Math.floor(row)] ?? 0, RING[Math.ceil(row)] ?? 0]
    const half = ((above + (under - above) * (row % 1)) * box.w) / TREE_ASPECT
    edge = [Math.min(edge[0], 0.5 - half), Math.max(edge[1], 0.5 + half)]
  }
  return edge
}

/** The branch a hook let go at (x, y) catches, or null: that was no branch. */
export function branchAt(x: number, y: number, size = 0): { x: number; y: number } | null {
  const lowest = lowestOf(size)
  if (y < HIGHEST - 0.05 || y > lowest + 0.04) return null
  const high = Math.max(HIGHEST, Math.min(lowest, y))
  const [left, right] = edgeAt(high, size)
  if (x < left - 0.06 || x > right + 0.06) return null
  const inset = Math.min(0.03, (right - left) / 4)
  return { x: Math.max(left + inset, Math.min(right - inset, x)), y: high }
}

/** A place for one more: the farthest from all that hangs, a little nearer to the middle. */
export function freeSpot(hung: readonly { x: number; y: number }[], size = 0): { x: number; y: number } {
  let best = { x: 0.5, y: 0.45 }
  let most = Number.NEGATIVE_INFINITY
  for (let y = 0.14; y < lowestOf(size) - 0.05; y += 0.052) {
    const [left, right] = edgeAt(y, size)
    for (let col = 0; col <= 8; col++) {
      const x = left + (right - left) * (0.12 + (col / 8) * 0.76)
      // A hook a little to the side is nearer than one above: things hang down.
      const near = Math.min(0.32, ...hung.map(h => Math.hypot((h.x - x) * TREE_ASPECT, (h.y - y) * 0.8)))
      const score = near - Math.abs(x - 0.5) * 0.04 - Math.abs(y - 0.45) * 0.03
      if (score > most) {
        most = score
        best = { x, y }
      }
    }
  }
  return best
}

export interface Bulb {
  x: number
  y: number
  /** Which of the layers it blinks with, and its color. */
  layer: number
  /** The swag it is on, from the top. */
  swag: number
}

export const BULB_LAYERS = 3
export const BULB_COLORS = ['#ffd27a', '#ff8fa3', '#8fd3ff'] as const

/** The swags of the first tree; each ring has one more. */
export const FIRST_SWAGS = 5

/** The garland: swags of wire from side to side, and its bulbs, shares of the first tree's picture. */
export function garland(size = 0): { wires: { x: number; y: number }[][]; bulbs: Bulb[] } {
  const wires: { x: number; y: number }[][] = []
  const bulbs: Bulb[] = []
  for (let row = 0; row < FIRST_SWAGS + size; row++) {
    // Every swag starts lower on one side and hangs through, the next one the other way round.
    const top = 0.15 + row * 0.135
    const fall = 0.045 + row * 0.006
    const from = row % 2 ? 1 : 0
    // Each stays where it is when the tree grows on.
    const grown = Math.max(0, row - FIRST_SWAGS + 1)
    const [l0, r0] = edgeAt(top + (from ? fall : 0), grown)
    const [, r1] = edgeAt(top + (from ? 0 : fall), grown)
    const left = l0 + 0.05
    const right = Math.min(r0, r1) - 0.05
    const wire: { x: number; y: number }[] = []
    const steps = row < FIRST_SWAGS ? 28 : 56
    for (let k = 0; k <= steps; k++) {
      const p = k / steps
      const slope = (from ? 1 - p : p) * fall
      wire.push({ x: left + (right - left) * p, y: top + slope + Math.sin(p * Math.PI) * (0.022 + row * 0.006) })
    }
    wires.push(wire)
    const count = 4 + row * 2
    for (let k = 0; k < count; k++) {
      const spot = wire[Math.round(((k + 0.5) / count) * steps)]
      if (spot) bulbs.push({ ...spot, layer: bulbs.length % BULB_LAYERS, swag: row })
    }
  }
  return { wires, bulbs }
}
