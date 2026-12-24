// The tangled garland (#1415): bulbs joined by wires, to be dragged apart until no two wires cross.
// Always solvable: the wires are drawn over a layout without a crossing first, and only then are the
// bulbs thrown together.

export interface Point {
  x: number
  y: number
}

export type Wire = readonly [number, number]

export interface Tangle {
  /** Where the bulbs lie, shares of the field. */
  bulbs: Point[]
  wires: Wire[]
}

/** Bulbs, and wires added to the ring they are on. */
export const LEVELS = [
  { bulbs: 7, extra: 3 },
  { bulbs: 9, extra: 5 },
  { bulbs: 12, extra: 8 },
] as const

const side = (a: Point, b: Point, c: Point): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)

/** Two wires cross; a bulb they share is no crossing. */
export function crosses(bulbs: readonly Point[], one: Wire, two: Wire): boolean {
  if (one[0] === two[0] || one[0] === two[1] || one[1] === two[0] || one[1] === two[1]) return false
  const [a, b, c, d] = [bulbs[one[0]], bulbs[one[1]], bulbs[two[0]], bulbs[two[1]]]
  if (!a || !b || !c || !d) return false
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0
}

/** How many pairs of wires cross, and which wires take part. */
export function crossings({ bulbs, wires }: Tangle): { count: number; bad: Set<number> } {
  let count = 0
  const bad = new Set<number>()
  for (let i = 0; i < wires.length; i++)
    for (let j = i + 1; j < wires.length; j++)
      if (crosses(bulbs, wires[i] as Wire, wires[j] as Wire)) {
        count++
        bad.add(i).add(j)
      }
  return { count, bad }
}

/** How near a bulb may come to another, and to a wire that is not its own, px. */
const NEAR_BULB = 26
const NEAR_WIRE = 7

/**
 * The bulbs heaped on one another or lying on a wire: nothing crosses there, and nothing is untangled
 * either. `w` and `h`: the field's size, px.
 */
export function squashed({ bulbs, wires }: Tangle, w: number, h: number): number[] {
  const at = bulbs.map(b => ({ x: b.x * w, y: b.y * h }))
  const near = (p: Point, a: Point, b: Point, most: number): boolean => {
    const [dx, dy] = [b.x - a.x, b.y - a.y]
    const along = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)
    const on = Math.max(0, Math.min(1, along))
    return Math.hypot(p.x - a.x - on * dx, p.y - a.y - on * dy) < most
  }
  return [...at.keys()].filter(i => {
    const p = at[i] as Point
    return (
      at.some((q, j) => j !== i && near(p, q, q, NEAR_BULB)) ||
      wires.some(([a, b]) => a !== i && b !== i && near(p, at[a] as Point, at[b] as Point, NEAR_WIRE))
    )
  })
}

/** The layout without a crossing: a ring, and chords that do not meet, inside and outside of it. */
function untangled(level: { bulbs: number; extra: number }, rand: () => number): Wire[] {
  const n = level.bulbs
  const wires: Wire[] = Array.from({ length: n }, (_, i) => [i, (i + 1) % n] as const)
  const meets = (a: Wire, b: Wire): boolean => {
    const inside = (x: number) => x > Math.min(...a) && x < Math.max(...a)
    const shared = b.some(x => a.includes(x))
    return !shared && inside(b[0]) !== inside(b[1])
  }
  // Chords on either side of the ring only have to keep clear of those on their own side.
  const sides: Wire[][] = [[], []]
  const all: Wire[] = []
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) if (i || j < n - 1) all.push([i, j])
  for (let k = all.length - 1; k > 0; k--) {
    const at = Math.floor(rand() * (k + 1))
    ;[all[k], all[at]] = [all[at] as Wire, all[k] as Wire]
  }
  const ends = new Array<number>(n).fill(2)
  let left = level.extra
  for (const chord of all) {
    if (!left) break
    // No bulb with a bush of wires: those are tedious, not hard.
    if ((ends[chord[0]] ?? 0) > 3 || (ends[chord[1]] ?? 0) > 3) continue
    const free = sides.find(s => !s.some(c => meets(c, chord)))
    if (!free) continue
    free.push(chord)
    wires.push(chord)
    ends[chord[0]] = (ends[chord[0]] ?? 0) + 1
    ends[chord[1]] = (ends[chord[1]] ?? 0) + 1
    left--
  }
  return wires
}

/** A garland of `level` (0 to 2), thrown together so that there is something to untangle. */
export function tangle(level: number, rand: () => number = Math.random): Tangle {
  const size = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, level))] as (typeof LEVELS)[number]
  const wires = untangled(size, rand)
  let best: Tangle | null = null
  let most = -1
  for (let tries = 0; tries < 24; tries++) {
    // The bulbs back on a ring in another order: every one is in sight, and its wires with it.
    const order = Array.from({ length: size.bulbs }, (_, i) => i)
    for (let k = order.length - 1; k > 0; k--) {
      const at = Math.floor(rand() * (k + 1))
      ;[order[k], order[at]] = [order[at] as number, order[k] as number]
    }
    const bulbs: Point[] = []
    for (const [at, bulb] of order.entries()) {
      const turn = (at / size.bulbs) * Math.PI * 2 - Math.PI / 2
      bulbs[bulb] = { x: 0.5 + Math.cos(turn) * 0.38, y: 0.5 + Math.sin(turn) * 0.36 }
    }
    const { count } = crossings({ bulbs, wires })
    if (count > most) {
      most = count
      best = { bulbs, wires }
    }
  }
  return best as Tangle
}
