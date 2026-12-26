// A paper snowflake (#1495): a sheet folded twelve times over, and the pieces cut out of it. A cut is a
// shape on the folded wedge; what is kept of the snowflake is its cuts, a few hundred characters.
import { MAX_HOW } from '../../../src/core/winter-tree.ts'

/** On the folded wedge: x across it, y from the middle of the sheet outwards; both 0 to 99, the middle at x 50. */
export type Point = readonly [number, number]
export type Cut = readonly Point[]

/** Half of a twelfth. */
export const HALF = Math.PI / 12
export const FOLDS = 12
/** With less of the paper left it is no snowflake. */
const LEAST = 0.22

export const inWedge = (x: number, y: number): boolean =>
  y >= 0 && y <= 99 && Math.abs(x - 50) <= Math.tan(HALF) * y + 0.01

function within(shape: Cut, x: number, y: number): boolean {
  return shape.reduce((odd, [ax, ay], i) => {
    const [bx, by] = shape[(i + 1) % shape.length] ?? [0, 0]
    return ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !odd : odd
  }, false)
}

/** What the scissors take off along `path`: what they went round, or all beyond a cut from side to side. */
export function cutOf(path: readonly Point[]): Cut {
  const [a, b] = [path[0], path.at(-1)]
  if (!a || !b) return []
  const across = !inWedge(...a) && !inWedge(...b) && Math.sign(a[0] - 50) !== Math.sign(b[0] - 50)
  return across ? [...path, [b[0] < 50 ? 0 : 99, 99], [a[0] < 50 ? 0 : 99, 99]] : path
}

/** How much of the wedge is left, 0 to 1. */
export function left(cuts: readonly Cut[]): number {
  let all = 0
  let kept = 0
  for (let y = 1; y < 99; y += 3)
    for (let x = 20; x < 80; x += 2) {
      if (!inWedge(x, y)) continue
      all++
      if (!cuts.some(c => within(c, x, y))) kept++
    }
  return kept / all
}
export const holds = (cuts: readonly Cut[]): boolean => left(cuts) >= LEAST

const two = (v: number) => String(Math.max(0, Math.min(99, Math.round(v)))).padStart(2, '0')

/** As it is kept; '' when it is more than a file takes. */
export function flakeText(cuts: readonly Cut[]): string {
  const text = cuts.map(cut => cut.map(([x, y]) => two(x) + two(y)).join('')).join('.')
  return text.length <= MAX_HOW ? text : ''
}

/** Its cuts, or those of a plain one when the text is none. */
export function flakeFrom(text: string | undefined): Cut[] {
  const cuts = (text ?? '')
    .split('.')
    .filter(part => /^(\d{4}){3,}$/.test(part))
    .map(part => (part.match(/\d{4}/g) ?? []).map((p): Point => [Number(p.slice(0, 2)), Number(p.slice(2))]))
  return cuts.length ? cuts : PLAIN
}

/** What a snip without a hand takes out, one after the other: along either side, and the outer edge. */
export const SNIPS: readonly Cut[] = [
  [
    [30, 99],
    [50, 78],
    [70, 99],
  ],
  [
    [66, 52],
    [52, 60],
    [70, 68],
  ],
  [
    [36, 40],
    [50, 45],
    [38, 52],
  ],
  [
    [24, 78],
    [44, 70],
    [32, 62],
  ],
  [
    [74, 88],
    [58, 82],
    [72, 74],
  ],
  [
    [58, 24],
    [50, 30],
    [62, 36],
  ],
  [
    [30, 70],
    [40, 86],
    [24, 92],
  ],
]
const PLAIN: Cut[] = SNIPS.slice(0, 5).map(c => [...c])

/** What it is called: one of so many names, the same for the same cuts. */
export const FLAKE_NAMES = 12
export const nameOf = (text: string): number =>
  [...text].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 9973, 7) % FLAKE_NAMES
