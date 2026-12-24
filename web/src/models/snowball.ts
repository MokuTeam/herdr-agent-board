// Snowballs from the floor's snow (#1414): balls that grow from the grains they roll over, fly, burst
// and stand on one another. All in board content px over the grid of models/snow.ts. No DOM here:
// what a ball looks like is told grain by grain (YardEvents.grain), so the page can turn the very
// snow that went into it. Everything starts from where the ball is now, with the speed it has, and a
// ball can be taken in hand at any moment.
import { CELL, floorHeight, puffSnow, type SnowWorld, scatterGrains, takeFloorTop } from './snow.ts'

/** Three of the largest are as high as the empty floor under the last cards (.board's padding, styles/app.css). */
export const MAX_BALL_R = 34
export const MAX_BALLS = 7
/** Fewer grains than this under the hand make no ball. */
export const MIN_GRAINS = 12
/** How far from the hand a new ball gathers its first grains, px, and how many of them at most. */
const PINCH_PX = 13
const PINCH_GRAINS = 58
/** A ball stands this deep in the one under it: 1 would be a single point of contact. */
export const STACK = 0.84
export const PILE = 3
export const GRAVITY = 1500
/** A throw is no faster than this, px/s, however quick the hand. */
export const MAX_THROW = 2300
/** The speed at which a ball of no size would burst, and what each px of its radius adds. */
const BURST_SPEED = 330
const BURST_PER_R = 24
/** Slower than this, px/s, it touches and does not hit. */
const SOFT = 260
/** A flying ball looks for what it hits at least this often along its way, px. */
const FLIGHT_STEP = 6

export interface Wobble {
  v: number
  vel: number
}

export function stepWobble(s: Wobble, target: number, damping: number, response: number, dt: number): void {
  const omega = (2 * Math.PI) / response
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240)
    s.vel += (omega * omega * (target - s.v) - 2 * damping * omega * s.vel) * h
    s.v += s.vel * h
  }
}

const still = (s: Wobble, target = 0): boolean => Math.abs(s.v - target) < 0.004 && Math.abs(s.vel) < 0.05

export interface Ball {
  id: number
  x: number
  y: number
  vx: number
  vy: number
  r: number
  grains: number
  /** How far it has turned, radians. */
  angle: number
  /** hold: in hand; fly: in the air; roll: on the snow; hop: on its way to its place in a pile; rest: nothing to do. */
  state: 'hold' | 'fly' | 'roll' | 'hop' | 'rest'
  /** The ball it stands on. */
  below: Ball | null
  /** Flattened (over 0) or stretched, a share of its size. */
  squash: Wobble
  /** Seconds until it bursts wherever it is: a throw that is meant for a place in the air. */
  fuse?: number
  /** The post that threw it, which it does not hit. */
  from?: string
}

/** What a ball cannot roll through: a snowman, or the frog at home. */
export interface Post {
  id: string
  x: number
  /** Half its width and its height over the floor, px. */
  half: number
  high: number
}

export interface Hold {
  ball: Ball
  /** Where the hand is, and where on the ball it took it, content px. */
  px: number
  py: number
  dx: number
  dy: number
  lifted: boolean
  /** The ball it is drawn to: let go here, it stays there. */
  over: Ball | null
}

export interface Yard {
  balls: Ball[]
  hold: Hold | null
  posts: Post[]
  nextId: number
}

export interface YardEvents {
  /** A grain went into the ball at `angle` of its own turning and `at` px from its middle. */
  grain(ball: Ball, angle: number, at: number, shade: number): void
  gone(ball: Ball): void
  /** Three stand on one another, the largest first, and have come to rest. */
  whole(balls: [Ball, Ball, Ball]): void
  /** It hit a post at this speed, px/s. */
  hit(post: Post, ball: Ball, speed: number): void
  /** Ice in the way from the first point to the second: how much of it broke. */
  ice?(x0: number, y0: number, x1: number, y1: number, dt: number): number
}

export const createYard = (): Yard => ({ balls: [], hold: null, posts: [], nextId: 1 })

/** A ball is looser than the drift it was rolled from: a grain takes this much more room in it. */
const LOOSE = 1.8
export const radiusOf = (grains: number): number => Math.sqrt((grains * CELL * CELL * LOOSE) / Math.PI)
export const grainsOf = (r: number): number => Math.round((r * r * Math.PI) / (CELL * CELL * LOOSE))

const widthOf = (w: SnowWorld): number => w.cols * CELL
const floorPx = (w: SnowWorld): number => (w.floor ? w.floor.row * CELL : 0)
const sinkOf = (r: number): number => 2 + r * 0.09
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
/** How much of the way to its target a value goes in `dt` at this rate, whatever the frame's length. */
const ease = (rate: number, dt: number): number => 1 - Math.exp(-rate * dt)

/** Where the middle of a ball of `r` is when it lies on the floor's snow at `x`. */
export function groundAt(w: SnowWorld, x: number, r: number): number {
  const floorY = floorPx(w)
  let y = floorY - r
  const reach = r * 0.8
  for (let c = Math.floor((x - reach) / CELL); c <= (x + reach) / CELL; c++) {
    const high = floorHeight(w, c) * CELL
    if (!high) continue
    const away = (c + 0.5) * CELL - x
    y = Math.min(y, floorY - high + sinkOf(r) - Math.sqrt(Math.max(0, r * r - away * away)))
  }
  return Math.min(y, floorY - r)
}

export const pileOf = (yard: Yard, ball: Ball): Ball[] => {
  let base = ball
  while (base.below) base = base.below
  const pile = [base]
  for (let next = yard.balls.find(b => b.below === base); next; next = yard.balls.find(b => b.below === pile.at(-1)))
    pile.push(next)
  return pile
}

const topOf = (yard: Yard, ball: Ball): Ball => pileOf(yard, ball).at(-1) as Ball
const alone = (yard: Yard, ball: Ball): boolean => pileOf(yard, ball).length === 1

/** A grain into a ball: where the ball touches the snow, or anywhere around it for one just made. */
function feed(ball: Ball, shade: number, on: YardEvents, rand: () => number, around = false): void {
  ball.grains++
  ball.r = radiusOf(ball.grains)
  const at = around ? rand() * Math.PI * 2 : Math.PI / 2 + (rand() - 0.5) * 1.3
  on.grain(ball, at - ball.angle, Math.max(0, ball.r - rand() * 1.6), shade)
}

/** The snow a hand at (`px`, `py`) would take: how high it stands there, 0 when the hand is over it or there is too little. */
export function snowUnder(w: SnowWorld, px: number, py: number): number {
  const c = Math.floor(px / CELL)
  let high = 0
  let grains = 0
  const reach = Math.ceil(PINCH_PX / CELL)
  for (let x = c - reach; x <= c + reach; x++) {
    const h = floorHeight(w, x)
    grains += Math.min(h, 6)
    high = Math.max(high, h)
  }
  // The mouse ploughs a hole where it passes (brushSnow): the snow beside it is what the hand means.
  return grains >= MIN_GRAINS && py >= floorPx(w) - high * CELL - 5 && py <= floorPx(w) + 4 ? high : 0
}

/** The ball under a hand, the upper one of a pile first. */
export function ballAt(yard: Yard, px: number, py: number, pad = 5): Ball | null {
  let best: Ball | null = null
  for (const b of yard.balls) {
    if (Math.hypot(px - b.x, py - b.y) > b.r + pad) continue
    if (!best || b.y < best.y) best = b
  }
  return best
}

/** Takes a ball in hand, wherever it is and whatever it does. What stood on it comes down. */
export function grab(yard: Yard, ball: Ball, px: number, py: number): Hold {
  for (const b of yard.balls) {
    if (b.below !== ball) continue
    b.below = null
    b.state = 'fly'
    b.vx = 0
    b.vy = 0
  }
  ball.below = null
  ball.state = 'hold'
  yard.hold = { ball, px, py, dx: px - ball.x, dy: py - ball.y, lifted: false, over: null }
  return yard.hold
}

/** A new ball from the snow around the hand, in the hand. Null when there is too little of it. */
export function pinch(
  yard: Yard,
  w: SnowWorld,
  px: number,
  py: number,
  on: YardEvents,
  rand: () => number = Math.random,
): Hold | null {
  if (!snowUnder(w, px, py)) return null
  const ball: Ball = {
    id: yard.nextId++,
    x: px,
    y: py,
    vx: 0,
    vy: 0,
    r: 1,
    grains: 0,
    angle: 0,
    state: 'hold',
    below: null,
    squash: { v: -0.5, vel: 0 },
  }
  const c = Math.floor(px / CELL)
  const reach = Math.ceil(PINCH_PX / CELL)
  for (let layer = 0; layer < 6 && ball.grains < PINCH_GRAINS; layer++) {
    for (let n = 0; n <= reach * 2 && ball.grains < PINCH_GRAINS; n++) {
      // From the middle out, one off each column in turn.
      const x = c + (n & 1 ? -((n + 1) >> 1) : n >> 1)
      takeFloorTop(w, x, 1, shade => feed(ball, shade, on, rand, true))
    }
  }
  if (!ball.grains) return null
  // No room for another: the oldest that lies alone goes back to snow.
  if (yard.balls.length >= MAX_BALLS) {
    const old = yard.balls.find(b => b.state === 'rest' && alone(yard, b)) ?? yard.balls.find(b => alone(yard, b))
    if (old) crumble(yard, w, old, on, rand)
  }
  yard.balls.push(ball)
  return grab(yard, ball, px, py)
}

function remove(yard: Yard, ball: Ball, on: YardEvents): void {
  for (const b of yard.balls) {
    if (b.below !== ball) continue
    b.below = null
    b.state = 'fly'
  }
  yard.balls = yard.balls.filter(b => b !== ball)
  if (yard.hold?.ball === ball) yard.hold = null
  on.gone(ball)
}

/** A ball falls apart where it is: every grain of it is on the board again. */
export function crumble(
  yard: Yard,
  w: SnowWorld,
  ball: Ball,
  on: YardEvents,
  rand: () => number = Math.random,
  burst = 0,
): void {
  remove(yard, ball, on)
  scatterGrains(w, ball.x, ball.y, ball.grains, ball.r * 1.3 + burst * 0.012, burst > 0, rand)
  if (burst > 0) puffSnow(w, ball.x, ball.y, ball.vx * 0.18, ball.vy * -0.12, 10 + Math.min(18, ball.r), rand)
}

/** Takes a ball off the yard whole (the frog's machine has it, or it became part of a snowman). */
export const takeBall = (yard: Yard, ball: Ball, on: YardEvents): void => remove(yard, ball, on)

/** The ball rolled from `x0` to where it is: it turns by that much and takes the top of the snow it crossed. */
function roll(w: SnowWorld, ball: Ball, x0: number, on: YardEvents, rand: () => number): number {
  const way = ball.x - x0
  if (way === 0) return 0
  ball.angle += way / ball.r
  if (ball.r >= MAX_BALL_R) return 0
  const before = ball.grains
  const bite = 1 + Math.floor(ball.r / 9)
  const lo = Math.floor(Math.min(x0, ball.x) / CELL)
  const hi = Math.floor(Math.max(x0, ball.x) / CELL)
  // Half open, so a column between two frames is taken once.
  for (let x = way > 0 ? lo + 1 : lo; x <= (way > 0 ? hi : hi - 1) && ball.r < MAX_BALL_R; x++)
    takeFloorTop(w, x, bite, shade => feed(ball, shade, on, rand))
  return ball.grains - before
}

/** How far a ball at `x` may go towards `to`: a post stops it at its side. */
function past(yard: Yard, w: SnowWorld, ball: Ball, to: number): { x: number; post: Post | null } {
  const wall = clamp(to, ball.r, Math.max(ball.r, widthOf(w) - ball.r))
  let x = wall
  let post: Post | null = null
  for (const p of yard.posts) {
    const gap = p.half + ball.r * 0.85
    if (ball.y + ball.r < floorPx(w) - p.high) continue
    if (ball.x <= p.x && x > p.x - gap) {
      x = Math.max(Math.min(ball.x, p.x - gap), p.x - gap)
      post = p
    } else if (ball.x > p.x && x < p.x + gap) {
      x = Math.min(Math.max(ball.x, p.x + gap), p.x + gap)
      post = p
    }
  }
  return { x, post }
}

const spotOn = (under: Ball, r: number): number => under.y - (under.r + r) * STACK

/** Where the held ball would stand if it were let go now, or null. */
function drawnTo(yard: Yard, hold: Hold, tx: number, ty: number): Ball | null {
  const { ball, over } = hold
  for (const b of yard.balls) {
    if (b === ball || b.state === 'fly' || b.state === 'roll' || topOf(yard, b) !== b) continue
    if (pileOf(yard, b).length >= PILE) continue
    const spot = spotOn(b, ball.r)
    const near = over === b ? 1 : 0
    // Once there it takes a clear pull to leave.
    const sideways = Math.max(12, b.r * 0.75) + near * (ball.r * 0.5 + 10)
    if (Math.abs(tx - b.x) < sideways && ty > spot - ball.r - 34 - near * 26 && ty < b.y + b.r) return b
  }
  return null
}

/** Puts `ball` on the pile of `under`: the largest goes to the ground, the smallest to the top, whatever came first. */
export function stack(yard: Yard, under: Ball, ball: Ball): void {
  const pile = pileOf(yard, under)
  const { x } = pile[0] as Ball
  const all = [...pile, ball].sort((a, b) => b.r - a.r || a.id - b.id)
  for (let i = 0; i < all.length; i++) {
    const b = all[i] as Ball
    b.below = all[i - 1] ?? null
    b.state = 'hop'
    if (!b.below) b.vx = (x - b.x) * 4
  }
  under.squash.vel += 3.2
  ball.squash.vel += 2.4
}

/** The hand lets go with this speed, px/s. */
export function release(yard: Yard, vx: number, vy: number): void {
  const { hold } = yard
  if (!hold) return
  yard.hold = null
  const { ball, over, lifted } = hold
  if (over) {
    stack(yard, over, ball)
    return
  }
  const speed = Math.hypot(vx, vy)
  const k = speed > MAX_THROW ? MAX_THROW / speed : 1
  // A big ball is heavy: the same hand throws it less far.
  const heavy = lifted ? 1 / (1 + Math.max(0, ball.r - 12) * 0.035) : 1
  ball.vx = vx * k * heavy
  ball.vy = lifted ? vy * k * heavy : 0
  ball.state = lifted ? 'fly' : 'roll'
}

/** The speed at which this ball bursts on what it hits. */
export const burstsAt = (r: number): number => BURST_SPEED + BURST_PER_R * r

function stepHold(yard: Yard, w: SnowWorld, hold: Hold, dt: number, on: YardEvents, rand: () => number): void {
  const { ball } = hold
  const tx = hold.px - hold.dx
  const ty = hold.py - hold.dy
  const over = drawnTo(yard, hold, tx, ty)
  if (over && over !== hold.over) {
    over.squash.vel += 1.6
    ball.squash.vel += 1.2
  }
  hold.over = over
  if (over) {
    hold.lifted = true
    ball.x += (over.x - ball.x) * ease(22, dt)
    ball.y += (spotOn(over, ball.r) - ball.y) * ease(22, dt)
    return
  }
  const ground = groundAt(w, clamp(tx, ball.r, Math.max(ball.r, widthOf(w) - ball.r)), ball.r)
  if (!hold.lifted && ty < ground - 9 - ball.r * 0.45) hold.lifted = true
  else if (hold.lifted && ty > ground - 2) {
    hold.lifted = false
    ball.squash.vel += 1.5
  }
  if (hold.lifted) {
    // Light ones are in the fingers, heavy ones follow the arm.
    const rate = 60 / (1 + ball.r * 0.03)
    ball.x += (tx - ball.x) * ease(rate, dt)
    ball.y += (ty - ball.y) * ease(rate, dt)
    return
  }
  const from = ball.x
  ball.x += (past(yard, w, ball, tx).x - ball.x) * ease(48, dt)
  roll(w, ball, from, on, rand)
  ball.y += (groundAt(w, ball.x, ball.r) - ball.y) * ease(26, dt)
}

/** One flying step. False when the ball is gone. */
function fly(yard: Yard, w: SnowWorld, ball: Ball, dt: number, on: YardEvents, rand: () => number): boolean {
  const x0 = ball.x
  const y0 = ball.y
  ball.vy += GRAVITY * dt
  ball.x += ball.vx * dt
  ball.y += ball.vy * dt
  ball.angle += (ball.vx * dt) / (ball.r * 2.2)
  const speed = Math.hypot(ball.vx, ball.vy)
  const fast = speed > burstsAt(ball.r)
  const small = ball.r <= 15

  if (ball.fuse !== undefined) {
    ball.fuse -= dt
    if (ball.fuse <= 0) {
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
  }

  if (on.ice && on.ice(x0, y0, ball.x, ball.y, dt) > 0) {
    if (small) {
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
    ball.vx *= 0.7
    ball.vy *= 0.7
  }
  for (const p of yard.posts) {
    if (p.id === ball.from) continue
    if (Math.abs(ball.x - p.x) > p.half + ball.r * 0.6 || ball.y + ball.r * 0.6 < floorPx(w) - p.high) continue
    if (speed < SOFT) {
      // Let go beside somebody, not thrown at them: it comes down at their side.
      const side = ball.x < p.x ? -1 : 1
      ball.x = p.x + side * (p.half + ball.r * 0.62)
      ball.vx = side * 40
      continue
    }
    on.hit(p, ball, speed)
    crumble(yard, w, ball, on, rand, speed)
    return false
  }
  for (const b of yard.balls) {
    if (b === ball || b.state === 'fly' || b.state === 'hold' || topOf(yard, b) !== b) continue
    if (Math.hypot(b.x - ball.x, b.y - ball.y) > (b.r + ball.r) * 0.95) continue
    b.squash.vel += Math.min(4, speed / 260)
    if (!fast && ball.vy > 0 && ball.y < b.y && pileOf(yard, b).length < PILE) {
      stack(yard, b, ball)
      return true
    }
    if (small || fast) {
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
    // Too fast to stay, too big to burst: off its side.
    ball.vx = (ball.x < b.x ? -1 : 1) * Math.max(60, Math.abs(ball.vx) * 0.3)
    ball.x = b.x + (ball.x < b.x ? -1 : 1) * (b.r + ball.r)
  }
  const width = widthOf(w)
  if (ball.x < ball.r || ball.x > width - ball.r) {
    if (small && fast) {
      ball.x = clamp(ball.x, 2, width - 2)
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
    ball.x = clamp(ball.x, ball.r, width - ball.r)
    ball.vx *= -0.3
  }
  // A small one coming down on a card's edge lies there in pieces; a big one goes by in front.
  if (small && ball.vy > 0) {
    const c = Math.floor(ball.x / CELL)
    for (let row = Math.floor((y0 + ball.r) / CELL); row <= (ball.y + ball.r) / CELL; row++) {
      if (row < 0 || row >= w.rows - 1 || w.kind[row * w.cols + c] !== 1) continue
      ball.y = row * CELL - ball.r
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
  }
  const ground = groundAt(w, ball.x, ball.r)
  if (ball.y >= ground && ball.vy > 0) {
    ball.y = ground
    if (fast) {
      crumble(yard, w, ball, on, rand, speed)
      return false
    }
    puffSnow(w, ball.x, ground + ball.r, ball.vx * 0.2, -60, Math.min(14, 3 + speed / 70), rand)
    ball.squash.vel += Math.min(5, ball.vy / 130)
    ball.vy = 0
    ball.vx *= 0.75
    ball.state = 'roll'
  }
  return true
}

function stepRoll(yard: Yard, w: SnowWorld, ball: Ball, dt: number, on: YardEvents, rand: () => number): void {
  const from = ball.x
  const drag = (70 + Math.abs(ball.vx) * 0.85) * dt
  ball.vx = Math.abs(ball.vx) <= drag ? 0 : ball.vx - Math.sign(ball.vx) * drag
  const want = ball.x + ball.vx * dt
  const { x, post } = past(yard, w, ball, want)
  if (post && Math.abs(x - want) > 0.01) {
    on.hit(post, ball, Math.abs(ball.vx))
    ball.vx *= -0.25
  } else if (x !== want) ball.vx *= -0.3
  ball.x = x
  for (const b of yard.balls) {
    if (b === ball || b.state === 'fly' || b.state === 'hold' || b.below) continue
    const gap = (b.r + ball.r) * 0.96
    const side = b.x - ball.x
    if (Math.abs(side) >= gap || Math.abs(b.y - ball.y) > gap) continue
    ball.x = b.x - (side < 0 ? -1 : 1) * gap
    const speed = ball.vx
    // Snow on snow: a dull knock, and a lone ball goes on with part of the speed. A pile stands.
    if (speed && Math.sign(speed) === Math.sign(side || 1)) {
      const share = ball.grains / (ball.grains + b.grains)
      if (alone(yard, b)) {
        b.vx += speed * share * 1.1
        b.state = 'roll'
      }
      b.squash.vel += Math.min(2, Math.abs(speed) / 200)
      ball.vx = speed * (share - 0.5) * 0.4
    }
  }
  const mass = ball.grains
  roll(w, ball, from, on, rand)
  // It has more snow to carry with the same push.
  ball.vx *= mass / ball.grains
  const ground = groundAt(w, ball.x, ball.r)
  if (ball.y < ground - 1.5) {
    ball.vy += GRAVITY * dt
    ball.y = Math.min(ground, ball.y + ball.vy * dt)
    if (ball.y === ground) {
      ball.squash.vel += Math.min(3, ball.vy / 160)
      ball.vy = 0
    }
  } else {
    ball.vy = 0
    ball.y += (ground - ball.y) * ease(20, dt)
  }
  if (Math.abs(ball.vx) < 4 && Math.abs(ball.y - ground) < 0.4) {
    ball.vx = 0
    ball.state = 'rest'
  }
}

const HOP = { damping: 0.68, omega: (2 * Math.PI) / 0.3 }

function stepHop(w: SnowWorld, ball: Ball, home: number, dt: number): void {
  const ty = ball.below ? spotOn(ball.below, ball.r) : groundAt(w, home, ball.r)
  const tx = ball.below ? ball.below.x : home
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240)
    const { damping, omega } = HOP
    ball.vx += (omega * omega * (tx - ball.x) - 2 * damping * omega * ball.vx) * h
    ball.vy += (omega * omega * (ty - ball.y) - 2 * damping * omega * ball.vy) * h
    ball.x += ball.vx * h
    ball.y += ball.vy * h
  }
  if (Math.abs(tx - ball.x) + Math.abs(ty - ball.y) < 0.4 && Math.abs(ball.vx) + Math.abs(ball.vy) < 12) {
    ball.x = tx
    ball.y = ty
    ball.vx = 0
    ball.vy = 0
    ball.state = 'rest'
    ball.squash.vel += 0.8
  }
}

/** The snow under the balls changed (the frog drove by, the page is another size): they find their ground again. */
export function wakeYard(yard: Yard): void {
  for (const b of yard.balls) if (b.state === 'rest') b.state = b.below || !alone(yard, b) ? 'hop' : 'roll'
}

export const yardBusy = (yard: Yard): boolean =>
  yard.hold !== null || yard.balls.some(b => b.state !== 'rest' || !still(b.squash))

export function stepYard(yard: Yard, w: SnowWorld, dt: number, on: YardEvents, rand: () => number = Math.random): void {
  if (!w.floor?.solid || dt <= 0) return
  if (yard.hold) stepHold(yard, w, yard.hold, dt, on, rand)
  for (const ball of [...yard.balls]) {
    stepWobble(ball.squash, 0, 0.42, 0.26, dt)
    if (still(ball.squash)) ball.squash.v = ball.squash.vel = 0
    if (ball.state === 'fly') {
      const steps = Math.max(1, Math.ceil((Math.hypot(ball.vx, ball.vy) * dt) / FLIGHT_STEP))
      for (let n = 0; n < steps && ball.state === 'fly'; n++) if (!fly(yard, w, ball, dt / steps, on, rand)) break
    } else if (ball.state === 'roll') stepRoll(yard, w, ball, dt, on, rand)
  }
  // From the ground up, so each one stands on where the one under it is now.
  for (const base of [...yard.balls]) {
    if (base.below || (base.state !== 'hop' && base.state !== 'rest')) continue
    const pile = pileOf(yard, base)
    if (pile.length < 2 || pile.every(b => b.state === 'rest')) continue
    for (const b of pile) {
      if (b.state === 'rest' && b.below && b.below.state !== 'rest') b.state = 'hop'
      if (b.state === 'hop') stepHop(w, b, base.x, dt)
    }
    if (pile.length === PILE && pile.every(b => b.state === 'rest')) on.whole(pile as [Ball, Ball, Ball])
  }
  for (const b of yard.balls) if (b.state === 'hop' && !b.below && alone(yard, b)) b.state = 'roll'
}

/** The parts of a stretch of the floor left of, between and right of what stands on it (`keep` px around each). */
export function openStretches(from: number, to: number, posts: readonly Pick<Post, 'x' | 'half'>[], keep = 5) {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const open: [number, number][] = []
  let at = lo
  for (const p of [...posts].sort((a, b) => a.x - b.x)) {
    const left = p.x - p.half - keep
    const right = p.x + p.half + keep
    if (right <= at || left >= hi) continue
    if (left > at) open.push([at, left])
    at = Math.max(at, right)
  }
  if (at < hi) open.push([at, hi])
  return open
}
