// How things hang (#1415): a decoration swings from its hook as a pendulum and takes the speed of the
// hand that let it go; a heavy one bends its branch, and what hangs near by goes along.

export interface Swing {
  /** Degrees from hanging straight, clockwise. */
  angle: number
  /** Degrees per second. */
  speed: number
  /** The angle it comes to rest at. */
  rest: number
}

export const swing = (rest = 0): Swing => ({ angle: rest, speed: 0, rest })

/** (2π / 1.15 s)²: the time of one swing to and fro. */
const PULL = 29.8
/** How fast a swing dies down. */
const DRAG = 1.7
/** The hand leaves it behind by this many degrees for each px/s, up to a limit. */
const LEAN = 0.045
const MOST = 62
/** No hand throws it over the branch it hangs from. */
const TOP = 84

/** One step of `dt` seconds with the hook moving sideways at `vx` px/s; `weight` over 1 swings lazily. */
export function stepSwing(s: Swing, dt: number, vx = 0, weight = 1): void {
  const goal = s.rest + Math.max(-MOST, Math.min(MOST, vx * LEAN))
  // One that floats above its branch has been over it, and comes back the same way.
  const top = Math.max(TOP, Math.abs(s.rest) + 40, Math.abs(s.angle))
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240)
    s.speed += ((-PULL * (s.angle - goal)) / weight - DRAG * s.speed) * h
    s.angle += s.speed * h
    if (Math.abs(s.angle) > top) {
      s.angle = Math.sign(s.angle) * top
      s.speed *= -0.25
    }
  }
}

export const atRest = (s: Swing): boolean => Math.abs(s.speed) < 0.6 && Math.abs(s.angle - s.rest) < 0.12

/** A branch pressed down at a point: shares of the tree's picture. */
export interface Sag {
  x: number
  y: number
  by: number
}

/** How far the tree gives way at (x, y): down, and a little towards what is heavy. */
export function sagAt(sags: readonly Sag[], x: number, y: number): { x: number; y: number } {
  let dx = 0
  let dy = 0
  for (const s of sags) {
    const across = (x - s.x) / 0.2
    // Less above the hook than under it: the branch goes down, the tree does not.
    const along = (y - s.y) / (y < s.y ? 0.055 : 0.12)
    const share = Math.exp(-across * across - along * along)
    dy += s.by * share
    dx += (s.x - x) * share * Math.min(0.3, s.by * 5)
  }
  return { x: dx, y: dy }
}
