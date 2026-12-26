// What the winter of the board keeps between visits (#1414): the snowmen built from its floor snow.
// One file for the whole mesh, by winter, so the next one starts clean and an old one can still be
// read. No I/O: adapters/winter-store.ts has the file, the page and the route share the rest. The New
// Year tree of the same winter (#1415) is winter-tree.ts.
//
// Every change is an op that names what it touches by its id, never a whole state: two devices that
// change different things at the same moment keep both. An op that came twice changes nothing.
import { applyTree, emptyTree, type Tree, type TreeOp, treeFrom, treeOpOf } from './winter-tree.ts'

/** A snowman as he was built. He looks the same on every device: the page draws him from this alone. */
export interface Snowman {
  id: string
  /** Where he stands, a share of the floor's width. */
  x: number
  /** The radii of his balls from the ground up, px. */
  r: [number, number, number]
  /** What he wears and has for a face (web/src/models/snowman.ts); one a page does not know is drawn plain. */
  look: string
  /** Which one he is this winter, from 1. */
  n: number
  /** When he was built, ms. */
  at: number
  /** 0 whole, 1 a puddle. */
  melt: number
}

export interface Winter {
  /** Built this winter, the melted and the swept ones too. */
  built: number
  snowmen: Snowman[]
  /** The last word of the weather, which the next one melts from. */
  thaw?: { at: number; t: number }
  /** Since the first thing that happened to it. */
  tree?: Tree
}

export type WinterOp =
  | TreeOp
  | { op: 'snowman'; id: string; x: number; r: [number, number, number]; look: string }
  | { op: 'snowman-off'; id: string }
  | { op: 'thaw'; t: number }

export const MAX_SNOWMEN = 5
/** The radii a ball of his may have, px. */
export const MIN_BALL = 5
export const MAX_BALL = 60

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{4,40}$/.test(v)
const isLook = (v: unknown): v is string => typeof v === 'string' && /^[\w.-]{1,60}$/.test(v)
const within = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && v >= lo && v <= hi
const isStack = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every(r => within(r, MIN_BALL, MAX_BALL))

export const emptyWinter = (): Winter => ({ built: 0, snowmen: [] })

/**
 * The winter a day belongs to, by the year it began in: January is still the winter of the year before.
 * South of the equator that cuts one winter in two on 1 July.
 */
export function winterOf(now: number): string {
  const day = new Date(now)
  return String(day.getMonth() < 6 ? day.getFullYear() - 1 : day.getFullYear())
}

function snowmanOf(raw: unknown): Snowman | null {
  if (!isObject(raw)) return null
  const { id, x, r, look, n, at, melt } = raw
  if (!isId(id) || !within(x, 0, 1) || !isStack(r)) return null
  return {
    id,
    x,
    r: [r[0], r[1], r[2]],
    look: isLook(look) ? look : '',
    n: within(n, 1, 1e6) ? Math.round(n) : 1,
    at: within(at, 0, Number.MAX_SAFE_INTEGER) ? at : 0,
    melt: within(melt, 0, 1) ? melt : 0,
  }
}

/** A winter read field by field: what cannot be read is left out, the rest stays. */
export function winterFrom(raw: unknown): Winter {
  if (!isObject(raw)) return emptyWinter()
  const snowmen: Snowman[] = []
  for (const one of Array.isArray(raw.snowmen) ? raw.snowmen : []) {
    const man = snowmanOf(one)
    if (man && !snowmen.some(s => s.id === man.id)) snowmen.push(man)
  }
  const thaw = isObject(raw.thaw) && within(raw.thaw.at, 0, Number.MAX_SAFE_INTEGER) && within(raw.thaw.t, -90, 60)
  return {
    built: Math.max(within(raw.built, 0, 1e6) ? Math.round(raw.built) : 0, ...snowmen.map(s => s.n)),
    snowmen: snowmen.slice(-MAX_SNOWMEN),
    ...(thaw && { thaw: raw.thaw as { at: number; t: number } }),
    ...(isObject(raw.tree) && { tree: treeFrom(raw.tree) }),
  }
}

/** An op as it came, or null. */
export function winterOpOf(raw: unknown): WinterOp | null {
  if (!isObject(raw)) return null
  if (raw.op === 'thaw') return within(raw.t, -90, 60) ? { op: 'thaw', t: raw.t } : null
  if (typeof raw.op === 'string' && raw.op.startsWith('tree-')) return treeOpOf(raw)
  if (!isId(raw.id)) return null
  if (raw.op === 'snowman-off') return { op: 'snowman-off', id: raw.id }
  if (raw.op !== 'snowman' || !within(raw.x, 0, 1) || !isStack(raw.r) || !isLook(raw.look)) return null
  return { op: 'snowman', id: raw.id, x: raw.x, r: [raw.r[0], raw.r[1], raw.r[2]], look: raw.look }
}

const HOUR = 3_600_000
/** A page tells the weather every 20 minutes (WEATHER_MS); its word is good for this long, and says nothing of the hours after. */
const THAW_GAP = HOUR

/** How much of a snowman an hour at `t` °C takes: about nine hours at +1, three at +8 and warmer. */
export function meltPerHour(t: number): number {
  if (t <= 0) return 0
  return 1 / (9.8 - 0.85 * Math.min(8, t))
}

/** The winter after an op; the very same object when it changes nothing. */
export function applyWinter(winter: Winter, op: WinterOp, now: number): Winter {
  if (op.op === 'snowman') {
    if (winter.snowmen.some(s => s.id === op.id)) return winter
    const built = winter.built + 1
    const man: Snowman = { id: op.id, x: op.x, r: op.r, look: op.look, n: built, at: now, melt: 0 }
    // No room for another: a puddle makes way first, then the oldest.
    const snowmen = [...winter.snowmen]
    while (snowmen.length >= MAX_SNOWMEN) {
      const puddle = snowmen.findIndex(s => s.melt >= 1)
      snowmen.splice(Math.max(0, puddle), 1)
    }
    return { ...winter, built, snowmen: [...snowmen, man] }
  }
  if (op.op === 'snowman-off') {
    const snowmen = winter.snowmen.filter(s => s.id !== op.id)
    return snowmen.length === winter.snowmen.length ? winter : { ...winter, snowmen }
  }
  if (op.op !== 'thaw') {
    const before = winter.tree ?? emptyTree()
    const tree = applyTree(before, op, now)
    return tree === before ? winter : { ...winter, tree }
  }
  // Nobody to melt: the weather is not worth a write.
  if (!winter.snowmen.some(s => s.melt < 1)) return winter
  const last = winter.thaw
  // Frost after frost says nothing new either.
  if (op.t <= 0 && (!last || last.t <= 0)) return winter
  // Several devices tell the same hour: each word melts only the time since the last one, and of that
  // only what he has stood through himself.
  const melted = (s: Snowman): Snowman => {
    if (!last || last.t <= 0) return s
    const hours = (Math.min(now, last.at + THAW_GAP) - Math.max(last.at, s.at)) / HOUR
    if (hours <= 0) return s
    return { ...s, melt: Math.min(1, s.melt + meltPerHour((last.t + Math.max(0, op.t)) / 2) * hours) }
  }
  return { ...winter, snowmen: winter.snowmen.map(melted), thaw: { at: now, t: op.t } }
}
