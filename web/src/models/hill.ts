// The snow hill (#1495): a slope whose snow is moved up and down, a stream, and a sledge that goes where
// the snow sends it. One ride is reckoned at once from the heights, so it is the same each time.

/** The hill is this wide and high. */
export const HILL = { w: 100, h: 60 } as const
/** The stream: nothing to slide on from here to there. */
export const STREAM = { from: 48, to: 58, y: 9 } as const
/** Where the tea is, and how far from it a sledge may stop. */
export const TEA = { x: 88, near: 6 } as const

/** The snow one can move: where, and how high it is at first. */
export const HEAPS: readonly { x: number; y: number }[] = [
  { x: 15, y: 40 },
  { x: 26, y: 33 },
  { x: 37, y: 26 },
  { x: STREAM.from, y: 14 },
  { x: STREAM.to, y: 18 },
  { x: 72, y: 13 },
]
export const HEAP = { min: 4, max: 48 } as const
/** The top, where she starts, and the flat around the tea. */
const TOP = { x: 5, y: 50 }
const FLAT = { x: 81, y: 10 }

/** Between two points the snow goes over softly, with no step in its slope. */
const soft = (k: number) => k * k * (3 - 2 * k)

/** How high the snow is at x, null over the stream. */
export function snowAt(heaps: readonly number[], x: number): number | null {
  if (x > STREAM.from && x < STREAM.to) return null
  const points = [
    { x: 0, y: TOP.y },
    TOP,
    ...HEAPS.map((h, i) => ({ x: h.x, y: heaps[i] ?? h.y })),
    FLAT,
    { x: HILL.w, y: FLAT.y },
  ]
  const n = points.findIndex(p => p.x >= x)
  const [a, b] = [points[Math.max(0, n - 1)] ?? TOP, points[Math.max(0, n)] ?? FLAT]
  // The lip of the stream keeps the slope that leads to it: that is what one jumps from.
  const lip = b.x === STREAM.from
  const k = b.x === a.x ? 0 : (x - a.x) / (b.x - a.x)
  return a.y + (b.y - a.y) * (lip ? k ** 1.5 : soft(k))
}

/** How it ended: at the tea; stuck on the slope; in the stream; nose first in the snow; past the tea, in the tree. */
export type End = 'tea' | 'stuck' | 'stream' | 'bump' | 'tree'

export interface Ride {
  /** Where the sledge is, 60 a second: x, y, the angle in degrees, and whether it flies. */
  path: { x: number; y: number; angle: number; air: boolean }[]
  end: End
}

const G = 30
const RUB = 1.9
/** The flat by the tea is trodden snow. */
const TRODDEN = 90
/** Faster into the ground than this, she is out of the sledge. */
const HARD = 38
const FPS = 60
const SUB = 8

export function ride(heaps: readonly number[]): Ride {
  const path: Ride['path'] = []
  const dt = 1 / FPS / SUB
  let x: number = TOP.x
  let y = snowAt(heaps, x) ?? 0
  let [vx, vy] = [9, 0]
  let air = false
  let angle = 0
  const slope = (at: number) => {
    const [a, b] = [snowAt(heaps, at - 0.4), snowAt(heaps, at + 0.4)]
    const [here, step] = [snowAt(heaps, at) ?? 0, a === null || b === null ? 0.4 : 0.8]
    return ((b ?? here) - (a ?? here)) / step
  }
  const over = (end: End): Ride => ({ path, end })
  for (let n = 0; n < FPS * 14; n++) {
    for (let i = 0; i < SUB; i++) {
      const ground = snowAt(heaps, x)
      if (!air) {
        const s = slope(x)
        const long = Math.hypot(1, s)
        let v = vx * long
        v += ((-G * s) / long - Math.sign(v) * (x > FLAT.x - 2 ? TRODDEN : RUB)) * dt
        // Up the slope and back it does not go: it lies there.
        if (v < 0.6) return over(Math.abs(x - TEA.x) <= TEA.near ? 'tea' : 'stuck')
        vx = v / long
        const to = x + vx * dt
        const next = snowAt(heaps, to)
        const falls = y + vx * s * dt - G * dt * dt
        x = to
        // The snow goes away under it faster than it falls.
        if (next === null || next < falls - 0.004) {
          air = true
          vy = vx * s
          y += vy * dt
        } else y = next
        angle = Math.atan(s)
      } else {
        vy -= G * dt
        x += vx * dt
        y += vy * dt
        angle += (Math.atan2(vy, vx) * 0.8 - angle) * dt * 7
        if (ground === null) {
          if (y < STREAM.y - 2) return over('stream')
        } else if (y <= ground) {
          const s = slope(x)
          const long = Math.hypot(1, s)
          const into = (vx * s - vy) / long
          // The far bank from below, or straight down on the flat.
          if (ground - y > 2.5 || into > HARD) return over(x < STREAM.to + 1.5 ? 'stream' : 'bump')
          air = false
          y = ground
          vx = Math.max(0, (vx + vy * s) / (long * long))
        }
      }
      if (x > HILL.w - 3) return over('tree')
    }
    path.push({ x, y, angle: (angle * 180) / Math.PI, air })
  }
  return over('stuck')
}
