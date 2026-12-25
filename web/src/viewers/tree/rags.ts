// How a sheet of paper tears (#1495): into pieces that fit together again, each as a `clip-path`.
type Point = readonly [number, number]

/** The same for the same place, -0.5 to 0.5: both sides of a tear have the same edge. */
function rough(x: number, y: number, salt: number): number {
  const n = Math.sin(Math.round(x * 500) * 12.9898 + Math.round(y * 500) * 78.233 + salt * 37.7) * 43758.5453
  return n - Math.floor(n) - 0.5
}

/** The part of `shape` that is nearer to `a` than to `b`. */
function nearer(shape: readonly Point[], a: Point, b: Point): Point[] {
  const [nx, ny] = [b[0] - a[0], b[1] - a[1]]
  const at = (nx * (a[0] + b[0]) + ny * (a[1] + b[1])) / 2
  const side = ([x, y]: Point) => nx * x + ny * y - at
  return shape.flatMap((p, i) => {
    const q = shape[(i + 1) % shape.length] ?? p
    const [sp, sq] = [side(p), side(q)]
    const kept: Point[] = sp <= 0 ? [p] : []
    if (sp < 0 !== sq < 0) {
      const k = sp / (sp - sq)
      kept.push([p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k])
    }
    return kept
  })
}

const STEPS = 7
const TEETH = 0.026

/** A square sheet in `many` pieces, around the middle; the rims reach over the sheet, where nothing is. */
export function rags(many: number, random = Math.random): string[] {
  const seeds = Array.from({ length: many }, (_, i): Point => {
    if (!i) return [0.5 + (random() - 0.5) * 0.12, 0.5 + (random() - 0.5) * 0.12]
    const a = ((i - 1) / (many - 1)) * Math.PI * 2 + random() * 0.4
    const far = 0.3 + random() * 0.08
    return [0.5 + Math.cos(a) * far, 0.5 + Math.sin(a) * far]
  })
  const sheet: Point[] = [
    [-0.05, -0.05],
    [1.05, -0.05],
    [1.05, 1.05],
    [-0.05, 1.05],
  ]
  return seeds.map((seed, i) => {
    const cell = seeds.reduce<Point[]>((shape, other, j) => (i === j ? shape : nearer(shape, seed, other)), sheet)
    const edge = cell.flatMap((p, k) => {
      const q = cell[(k + 1) % cell.length] ?? p
      return Array.from({ length: STEPS }, (_, s) => {
        const [x, y] = [p[0] + ((q[0] - p[0]) * s) / STEPS, p[1] + ((q[1] - p[1]) * s) / STEPS]
        const pct = (v: number, salt: number) => `${((v + rough(x, y, salt) * TEETH) * 100).toFixed(1)}%`
        return `${pct(x, 1)} ${pct(y, 2)}`
      })
    })
    return `clip-path: polygon(${edge.join(', ')})`
  })
}
