// The New Year tree of the board (#1415): which decorations the owner has earned and how, and where
// each one hangs. Part of a winter (core/winter.ts), changed the same way: an op names the one
// decoration or task it touches, so two devices that are open at once lose nothing, and an op that
// came twice changes nothing. What the names stand for is the page's (web/src/models/tree.ts):
// one that this version does not know is kept as it is.

export type TreeDevice = 'desktop' | 'phone' | 'tablet'

/** A decoration in the box, earned by the task `by`. */
export interface WonToy {
  id: string
  by: string
  at: number
}

/** A decoration on the tree, by its hook: shares of the tree's picture. */
export interface HungToy {
  id: string
  x: number
  y: number
  at: number
  from: TreeDevice
}

export interface TreeTask {
  id: string
  at: number
}

/** What somebody made here by hand (#1495): a snowflake by its cuts, a letter by its words. */
export interface MadeThing {
  id: string
  how: string
  at: number
}

export interface Tree {
  won: WonToy[]
  hung: HungToy[]
  done: TreeTask[]
  made: MadeThing[]
  /** How many tasks were open when somebody last looked. */
  seen: number
  /** When its star was pulled up; 0 while it has none. */
  star: number
  /** What the owner said once it had dried: let it stand, or put it away until the next December. '': nothing, or that it is to come back. */
  later: 'stay' | 'away' | ''
}

export type TreeOp =
  | { op: 'tree-done'; id: string; won: string[] }
  | { op: 'tree-hang'; id: string; x: number; y: number; from: TreeDevice }
  | { op: 'tree-off'; id: string }
  /** `over`: what the hand saw under that name and replaces, '' for nothing. Left out, whatever is there goes. */
  | { op: 'tree-made'; id: string; how: string; over?: string }
  | { op: 'tree-seen'; n: number }
  | { op: 'tree-star' }
  | { op: 'tree-later'; to: Tree['later'] }

/** More of either than any tree has: a file that grew past it is not read further. */
const MAX_NAMES = 100
const MAX_MADE = 20
/** A letter of a page or so. */
export const MAX_HOW = 2_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isName = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)
const within = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && v >= lo && v <= hi
const isHow = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_HOW
const timeOf = (v: unknown): number => (within(v, 0, Number.MAX_SAFE_INTEGER) ? v : 0)
const laterOf = (v: unknown): Tree['later'] => (v === 'stay' || v === 'away' ? v : '')
const deviceOf = (v: unknown): TreeDevice => (v === 'phone' || v === 'tablet' ? v : 'desktop')

export const emptyTree = (): Tree => ({ won: [], hung: [], done: [], made: [], seen: 0, star: 0, later: '' })

const baseOf = (id: string): string => id.replace(/-\d+$/, '')
/** What was made under `name`, the last one at the end: `letter`, `letter-2`. */
export const madeAs = (tree: Tree, name: string): MadeThing[] => tree.made.filter(m => baseOf(m.id) === name)

/** The entries of `raw` that can be read, the first of each name. */
function entries<T extends { id: string }>(raw: unknown, read: (one: Record<string, unknown>, id: string) => T | null) {
  const found = new Map<string, T>()
  for (const one of Array.isArray(raw) ? raw : []) {
    if (!isObject(one) || !isName(one.id) || found.has(one.id) || found.size >= MAX_NAMES) continue
    const entry = read(one, one.id)
    if (entry) found.set(one.id, entry)
  }
  return [...found.values()]
}

/** A tree read entry by entry: what cannot be read is left out, the rest stays. */
export function treeFrom(raw: unknown): Tree {
  if (!isObject(raw)) return emptyTree()
  return {
    won: entries(raw.won, (o, id) => ({ id, by: isName(o.by) ? o.by : '', at: timeOf(o.at) })),
    hung: entries(raw.hung, (o, id) =>
      within(o.x, 0, 1) && within(o.y, 0, 1) ? { id, x: o.x, y: o.y, at: timeOf(o.at), from: deviceOf(o.from) } : null,
    ),
    done: entries(raw.done, (o, id) => ({ id, at: timeOf(o.at) })),
    made: entries(raw.made, (o, id) => (isHow(o.how) ? { id, how: o.how, at: timeOf(o.at) } : null)),
    seen: within(raw.seen, 0, 1000) ? Math.round(raw.seen) : 0,
    star: timeOf(raw.star),
    later: laterOf(raw.later),
  }
}

/** An op of the tree as it came, or null. */
export function treeOpOf(raw: Record<string, unknown>): TreeOp | null {
  if (raw.op === 'tree-seen') return within(raw.n, 0, 1000) ? { op: 'tree-seen', n: Math.round(raw.n) } : null
  if (raw.op === 'tree-star') return { op: 'tree-star' }
  if (raw.op === 'tree-later') {
    const to = laterOf(raw.to)
    return to === raw.to ? { op: 'tree-later', to } : null
  }
  const { id } = raw
  if (!isName(id)) return null
  if (raw.op === 'tree-off') return { op: 'tree-off', id }
  if (raw.op === 'tree-made')
    return isHow(raw.how) ? { op: 'tree-made', id, how: raw.how, ...(isHow(raw.over) && { over: raw.over }) } : null
  if (raw.op === 'tree-hang')
    return within(raw.x, 0, 1) && within(raw.y, 0, 1)
      ? { op: 'tree-hang', id, x: raw.x, y: raw.y, from: deviceOf(raw.from) }
      : null
  if (raw.op !== 'tree-done') return null
  return Array.isArray(raw.won) && raw.won.length <= 8 && raw.won.every(isName)
    ? { op: 'tree-done', id, won: [...raw.won] }
    : null
}

/** The tree after an op; the very same object when it changes nothing. */
export function applyTree(tree: Tree, op: TreeOp, now: number): Tree {
  if (op.op === 'tree-seen') return op.n > tree.seen ? { ...tree, seen: op.n } : tree
  if (op.op === 'tree-star') return tree.star ? tree : { ...tree, star: now }
  if (op.op === 'tree-later') return tree.later === op.to ? tree : { ...tree, later: op.to }
  if (op.op === 'tree-off') {
    const hung = tree.hung.filter(h => h.id !== op.id)
    return hung.length === tree.hung.length ? tree : { ...tree, hung }
  }
  if (op.op === 'tree-made') {
    const before = tree.made.find(m => m.id === op.id)
    if (before && before.how !== op.how && op.over !== undefined && op.over !== before.how) {
      // Another device was here first with something this hand has not seen: both stay.
      const name = baseOf(op.id)
      if (madeAs(tree, name).some(m => m.how === op.how)) return tree
      let n = 2
      while (tree.made.some(m => m.id === `${name}-${n}`)) n++
      return applyTree(tree, { op: 'tree-made', id: `${name}-${n}`, how: op.how }, now)
    }
    if (before?.how === op.how || (!before && tree.made.length >= MAX_MADE)) return tree
    return { ...tree, made: [...tree.made.filter(m => m !== before), { id: op.id, how: op.how, at: now }] }
  }
  if (op.op === 'tree-hang') {
    // Not asked whether it was earned: the op that says so may be on its way from another device.
    const before = tree.hung.find(h => h.id === op.id)
    if (before && before.x === op.x && before.y === op.y) return tree
    // Moved to another branch, it still hangs since the day it was hung.
    const toy: HungToy = before
      ? { ...before, x: op.x, y: op.y }
      : { id: op.id, x: op.x, y: op.y, at: now, from: op.from }
    if (!before && tree.hung.length >= MAX_NAMES) return tree
    return { ...tree, hung: [...tree.hung.filter(h => h.id !== op.id), toy] }
  }
  const won = op.won.filter(id => !tree.won.some(w => w.id === id))
  const first = !tree.done.some(d => d.id === op.id)
  if ((!first && !won.length) || tree.done.length >= MAX_NAMES || tree.won.length >= MAX_NAMES) return tree
  return {
    ...tree,
    done: first ? [...tree.done, { id: op.id, at: now }] : tree.done,
    won: [...tree.won, ...won.map(id => ({ id, by: op.id, at: now }))],
  }
}
