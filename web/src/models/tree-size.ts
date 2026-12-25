// How the New Year tree grows (#1634): with so many toys on it one more ring of branches comes out under
// its lowest one, and all above goes up with what hangs there. The first tree is the top of every bigger
// one, so places are counted in shares of its picture at any size: a toy keeps its branch.
import type { HungToy, Tree } from '../../../src/core/winter-tree.ts'

/** So many toys for each ring. */
export const GROWS = [8, 16, 26, 36] as const
export const LARGEST = GROWS.length

/** The width of the first tree's picture to its height. */
export const TREE_ASPECT = 0.6989
/** The lowest branch of the first tree, a share of its height, and the tips of its widest ones. */
export const LOWEST = 0.82
const TIPS = 0.766
/** What a ring adds: down, to either side (a share of the width), and to the whole height, as the trunk gets longer too. */
const DOWN = 0.135
const OUT = 0.057
const TALLER = 0.165

export const lowestOf = (size: number): number => LOWEST + size * DOWN
export const tipsOf = (size: number): number => TIPS + size * DOWN
/** From the trunk to the widest tip. */
export const halfOf = (size: number): number => 0.5 + size * OUT
export const heightOf = (size: number): number => 1 + size * TALLER
/** The trunk and its stand get thicker. */
export const stoutOf = (size: number): number => 1 + size * 0.07

/** The star's height at a size, a share of the first tree's, and how much of it goes over the tip. */
export const starOf = (size: number): number => 0.15 * heightOf(size) ** 0.5
export const STAR_OVER = 0.27
/** The room it needs above the tree. */
export const starRoom = (size: number): number => starOf(size) * (1 - STAR_OVER)

/**
 * Ring `n` as it is drawn, in heights of the first tree from its left top corner: from tip to tip, with those
 * tips so low in it (CELL is what the pictures of all four have in common).
 */
const CELL = { aspect: 0.44, tips: 0.611 } as const
export function ringBox(n: number): { x: number; y: number; w: number; h: number } {
  const w = 2 * halfOf(n) * TREE_ASPECT
  const h = w * CELL.aspect
  return { x: (TREE_ASPECT - w) / 2, y: tipsOf(n) - CELL.tips * h, w, h }
}

/**
 * All of it with its star, in heights of the first tree, and where in that the first tree's picture begins.
 * The tips of a ring go right up to its edge, so it has a little air beside them.
 */
export function frameOf(size: number): { x: number; y: number; w: number; h: number } {
  const half = halfOf(size) + (size && 0.012)
  return {
    x: (half - 0.5) * TREE_ASPECT,
    y: starRoom(size),
    w: 2 * half * TREE_ASPECT,
    h: starRoom(size) + heightOf(size),
  }
}

interface Place {
  x: number
  y: number
}

/**
 * The board keeps a place as two shares from 0 to 1 (core/winter-tree.ts), and no hook of the first tree is
 * lower than LOWEST. What is under it stands for the rings: folded into the rest, so that a board or a page
 * of a version that knows no rings keeps such a toy too, and shows it by the stand.
 */
const FOLD = { x: 1.6, y: 3 } as const
export const placeOf = ({ x, y }: Place): Place =>
  y > LOWEST ? { x: 0.5 + (x - 0.5) * FOLD.x, y: LOWEST + (y - LOWEST) * FOLD.y } : { x, y }
export function keptPlace({ x, y }: Place): Place {
  const kept = y > LOWEST ? { x: 0.5 + (x - 0.5) / FOLD.x, y: LOWEST + (y - LOWEST) / FOLD.y } : { x, y }
  const round = (v: number) => Math.min(1, Math.max(0, Math.round(v * 1e4) / 1e4))
  // Rounded it is still under the lowest branch of the first tree.
  return { x: round(kept.x), y: y > LOWEST ? Math.max(LOWEST + 1e-4, round(kept.y)) : round(kept.y) }
}

/** How a ring is called among what is done: that it has grown is kept, whatever is taken off later. */
export const GREW = 'grown-'
export const grownId = (size: number): string => `${GREW}${size}`

/** The size the tree has: every ring that was marked, and any that something hangs on. */
export function sizeOf({ done, hung }: { done: Tree['done']; hung: readonly Pick<HungToy, 'x' | 'y'>[] }): number {
  const low = Math.max(0, ...hung.map(h => placeOf(h).y))
  for (let size = LARGEST; size > 0; size--)
    if (low > lowestOf(size - 1) + 1e-3 || done.some(d => d.id === grownId(size))) return size
  return 0
}

/** The size that what hangs there has earned. More than sizeOf: it has not grown yet. */
export const growsTo = (tree: Pick<Tree, 'done' | 'hung'>): number =>
  Math.max(sizeOf(tree), GROWS.filter(n => tree.hung.length >= n).length)
