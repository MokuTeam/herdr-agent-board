import { describe, expect, test } from 'bun:test'
import {
  brushSnow,
  CELL,
  createSnowWorld,
  FLOOR_CAP_MAX,
  floorSnowCount,
  grainsBusy,
  heapHeight,
  type Ledge,
  placeGrain,
  removeGrain,
  resizeGrid,
  type SnowWorld,
  syncCards,
  tickGrid,
} from '../../web/src/models/snow.ts'
import {
  type Ball,
  ballAt,
  burstsAt,
  createYard,
  crumble,
  grab,
  grainsOf,
  groundAt,
  MAX_BALL_R,
  MAX_BALLS,
  openStretches,
  type Post,
  pileOf,
  pinch,
  release,
  snowUnder,
  stack,
  stepYard,
  type Yard,
  type YardEvents,
  yardBusy,
} from '../../web/src/models/snowball.ts'

const FRAME = 1 / 60
const WIDTH = 800
const HEIGHT = 400

function lcg(seed = 7): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

/** A floor `deep` cells deep in snow, and what the yard told. */
function winter(deep = 8, cards: Parameters<typeof syncCards>[1] = []) {
  const rand = lcg()
  const w = createSnowWorld(0, 0, { rand, prefill: false })
  resizeGrid(w, WIDTH, HEIGHT)
  // The first sync lays the floor and a heap on it, which makes way for one of a known depth.
  syncCards(w, cards, { seed: true })
  const floor = w.floor as Ledge
  for (let x = floor.x0; x < floor.x1; x++)
    while (heapHeight(w, floor, x)) removeGrain(w, x, floor.row - heapHeight(w, floor, x))
  // No wear in here: what a heap may grow to is another test's, and every grain must be found again.
  floor.cap.fill(FLOOR_CAP_MAX)
  floor.capMax = FLOOR_CAP_MAX
  for (let y = 1; y <= deep; y++)
    for (let x = floor.x0; x < floor.x1; x++) placeGrain(w, x, floor.row - y, (x * y) & 255)
  settle(w, rand)
  const yard = createYard()
  const seen = { grains: 0, gone: [] as number[], whole: [] as Ball[][], hits: [] as [string, number][] }
  const on: YardEvents = {
    grain: () => seen.grains++,
    gone: ball => seen.gone.push(ball.id),
    whole: balls => seen.whole.push([...balls]),
    hit: (post, _ball, speed) => seen.hits.push([post.id, speed]),
  }
  const floorY = floor.row * CELL
  const run = (frames: number, each?: (n: number) => void) => {
    for (let n = 0; n < frames; n++) {
      each?.(n)
      stepYard(yard, w, FRAME, on, rand)
    }
  }
  /** Until nothing of the yard moves. */
  const calm = (max = 1200) => {
    let n = 0
    for (; n < max && yardBusy(yard); n++) stepYard(yard, w, FRAME, on, rand)
    return n
  }
  const take = (x: number) => {
    const hold = pinch(yard, w, x, floorY - 6, on, rand)
    if (!hold) throw new Error('no snow in the hand')
    return hold.ball
  }
  /** A ball of about `r` px lying at `x`, as if rolled there. */
  const ball = (x: number, r: number): Ball => {
    const b: Ball = {
      id: yard.nextId++,
      x,
      y: 0,
      vx: 0,
      vy: 0,
      r,
      grains: grainsOf(r),
      angle: 0,
      state: 'rest',
      below: null,
      squash: { v: 0, vel: 0 },
    }
    b.y = groundAt(w, x, r)
    yard.balls.push(b)
    return b
  }
  return { w, rand, yard, on, seen, floorY, run, calm, take, ball }
}

function settle(w: SnowWorld, rand: () => number): void {
  for (let n = 0; n < 6000 && grainsBusy(w); n++) tickGrid(w, rand)
}

const heightAt = (w: SnowWorld, px: number) => heapHeight(w, w.floor as Ledge, Math.floor(px / CELL))
const count = (yard: Yard) => yard.balls.reduce((sum, b) => sum + b.grains, 0)

describe('a ball from the snow', () => {
  test('it is made of the grains under the hand: what the ball has, the floor has not', () => {
    const { w, yard, seen, take } = winter()
    const before = floorSnowCount(w)
    const b = take(400)
    expect(b.grains).toBeGreaterThan(20)
    expect(floorSnowCount(w) + b.grains).toBe(before)
    expect(seen.grains).toBe(b.grains)
    expect(yard.hold?.ball).toBe(b)
  })

  test('nothing starts over the snow, on bare floor or on a page with no floor', () => {
    const { w, yard, on, floorY } = winter(8)
    expect(snowUnder(w, 400, floorY - 60)).toBe(0)
    expect(pinch(yard, w, 400, floorY - 60, on)).toBeNull()
    const bare = winter(0)
    expect(pinch(bare.yard, bare.w, 400, bare.floorY - 2, bare.on)).toBeNull()
    w.floor = null
    expect(snowUnder(w, 400, floorY - 6)).toBe(0)
  })

  test('the mouse that ploughs a hole on its way still takes the snow beside it', () => {
    const { w, rand, floorY } = winter(8)
    brushSnow(w, 400, floorY - 6, 9, 1)
    expect(snowUnder(w, 400, floorY - 6)).toBeGreaterThan(0)
    settle(w, rand)
  })

  test('rolling, it grows, turns with the way it goes and leaves a track; every grain is accounted for', () => {
    const { w, yard, floorY, run, take } = winter(10)
    const before = floorSnowCount(w)
    const b = take(100)
    const small = b.r
    const inTheWay = heightAt(w, 300)
    const beyond = heightAt(w, 700)
    run(90, n => {
      if (yard.hold) yard.hold.px = 100 + n * 5
    })
    if (yard.hold) yard.hold.py = floorY - 6
    expect(b.x).toBeGreaterThan(480)
    expect(b.r).toBeGreaterThan(small * 1.5)
    expect(b.angle).toBeGreaterThan(8)
    expect(heightAt(w, 300)).toBeLessThan(inTheWay)
    expect(heightAt(w, 700)).toBe(beyond)
    expect(floorSnowCount(w) + b.grains).toBe(before)
  })

  test('the same way adds less to a big ball than to a small one, and there is a largest', () => {
    const grown = (r: number) => {
      const { w, yard, run, ball, floorY } = winter(14)
      const b = ball(200, r)
      grab(yard, b, 200, floorY - 6)
      run(60, n => {
        if (yard.hold) yard.hold.px = 200 + n * 5
      })
      expect(w.floor).not.toBeNull()
      return b.r - r
    }
    expect(grown(10)).toBeGreaterThan(grown(26))
    expect(grown(MAX_BALL_R)).toBe(0)
  })

  test('let go at speed it rolls on and stops by itself', () => {
    const { yard, calm, ball } = winter()
    const b = ball(200, 16)
    grab(yard, b, b.x, b.y)
    release(yard, 420, 0)
    expect(b.state).toBe('roll')
    const frames = calm()
    expect(frames).toBeLessThan(400)
    expect(b.x).toBeGreaterThan(260)
    expect(b.state).toBe('rest')
    expect(yardBusy(yard)).toBe(false)
  })

  test('a rolling ball can be taken again where it is, without a jump', () => {
    const { yard, run, ball } = winter()
    const b = ball(200, 16)
    grab(yard, b, b.x, b.y)
    release(yard, 500, 0)
    run(12)
    const { x, y } = b
    const found = ballAt(yard, x + 6, y - 4)
    expect(found).toBe(b)
    grab(yard, b, x + 6, y - 4)
    run(1)
    expect(Math.hypot(b.x - x, b.y - y)).toBeLessThan(2)
  })
})

describe('ball on ball', () => {
  test('the small one goes up, whichever of the two was carried', () => {
    for (const carried of [12, 28]) {
      const { yard, calm, ball } = winter()
      const lying = ball(300, 40 - carried)
      const b = ball(500, carried)
      stack(yard, lying, b)
      calm()
      const pile = pileOf(yard, b)
      expect(pile.map(p => p.r)).toEqual([28, 12])
      expect(pile[1]?.y).toBeLessThan(pile[0]?.y as number)
      expect(Math.abs((pile[1]?.x as number) - (pile[0]?.x as number))).toBeLessThan(1)
    }
  })

  test('brought near, it is drawn to its place, and let go there it stays', () => {
    const { yard, run, calm, ball } = winter()
    const low = ball(300, 26)
    const b = ball(420, 16)
    grab(yard, b, b.x, b.y)
    run(40, n => {
      if (!yard.hold) return
      yard.hold.px = 420 - Math.min(1, n / 25) * 114
      yard.hold.py = low.y - Math.min(1, n / 12) * 46
    })
    expect(yard.hold?.over).toBe(low)
    release(yard, 0, 0)
    calm()
    expect(b.below).toBe(low)
  })

  test('at the third they are whole, the largest first, told once', () => {
    const { yard, seen, calm, ball } = winter()
    const a = ball(300, 18)
    stack(yard, a, ball(420, 30))
    calm()
    expect(seen.whole).toEqual([])
    stack(yard, a, ball(500, 13))
    calm()
    expect(seen.whole).toHaveLength(1)
    expect(seen.whole[0]?.map(b => b.r)).toEqual([30, 18, 13])
  })

  test('take the lower one and the upper one comes down', () => {
    const { yard, calm, ball } = winter()
    const low = ball(300, 26)
    const up = ball(400, 14)
    stack(yard, low, up)
    calm()
    grab(yard, low, low.x, low.y)
    expect(up.below).toBeNull()
    expect(up.state).toBe('fly')
  })
})

describe('a throw', () => {
  test('a small ball bursts where it lands, and its grains lie on the board again', () => {
    const { w, rand, yard, seen, calm, ball } = winter(4)
    const b = ball(200, 12)
    const had = floorSnowCount(w) + b.grains
    grab(yard, b, b.x, b.y).lifted = true
    release(yard, 900, -500)
    calm()
    expect(seen.gone).toEqual([b.id])
    expect(yard.balls).toHaveLength(0)
    settle(w, rand)
    expect(floorSnowCount(w)).toBeGreaterThan(had * 0.95)
  })

  test('on a card it leaves snow on the card', () => {
    const { w, rand, yard, seen, calm, ball } = winter(4, [
      { id: 'a', left: 400, top: 250, width: 240, height: 60, col: 'done' },
    ])
    const ledge = w.ledges.get('a') as Ledge
    const lying = () => {
      let sum = 0
      for (let x = ledge.x0; x < ledge.x1; x++) sum += heapHeight(w, ledge, x)
      return sum
    }
    const before = lying()
    const b = ball(520, 12)
    b.y = 120
    grab(yard, b, b.x, b.y).lifted = true
    release(yard, 0, 300)
    calm()
    expect(seen.gone).toEqual([b.id])
    settle(w, rand)
    expect(lying()).toBeGreaterThan(before + 15)
  })

  test('set down gently it stays whole', () => {
    const { yard, seen, calm, ball, floorY } = winter()
    const b = ball(200, 14)
    b.y = floorY - 60
    grab(yard, b, b.x, b.y).lifted = true
    release(yard, 0, 0)
    calm()
    expect(seen.gone).toEqual([])
    expect(b.state).toBe('rest')
    expect(burstsAt(30)).toBeGreaterThan(burstsAt(10))
  })

  test('what it hits is told with the speed, and the ball is gone', () => {
    const { yard, seen, calm, ball, floorY } = winter()
    yard.posts = [{ id: 'frog', x: 600, half: 30, high: 48 }]
    const b = ball(300, 12)
    b.y = floorY - 60
    grab(yard, b, b.x, b.y).lifted = true
    release(yard, 1100, -120)
    calm()
    expect(seen.hits).toHaveLength(1)
    expect(seen.hits[0]?.[0]).toBe('frog')
    expect(seen.hits[0]?.[1]).toBeGreaterThan(900)
    expect(seen.gone).toEqual([b.id])
  })

  test('ice in the way is asked along the whole flight', () => {
    const { yard, on, seen, calm, ball } = winter()
    const asked: number[] = []
    on.ice = (x0, _y0, x1) => {
      asked.push(x0, x1)
      return x1 > 420 ? 1 : 0
    }
    const b = ball(300, 12)
    b.y = 100
    grab(yard, b, b.x, b.y).lifted = true
    release(yard, 900, -200)
    calm()
    expect(seen.gone).toEqual([b.id])
    for (let i = 3; i < asked.length; i += 2) expect(asked[i - 1]).toBeCloseTo(asked[i - 2] as number, 6)
  })
})

test('a rolling ball never goes through a snowman', () => {
  const { yard, run, ball } = winter()
  yard.posts = [{ id: 'man', x: 500, half: 28, high: 90 }]
  const b = ball(300, 20)
  grab(yard, b, b.x, b.y)
  run(80, n => {
    if (yard.hold) yard.hold.px = 300 + n * 6
  })
  expect(b.x).toBeLessThan(500 - 28)
  release(yard, 2000, 0)
  run(120)
  expect(b.x).toBeLessThan(500 - 28)
})

test('the yard has room for a few: the oldest that lies alone is snow again', () => {
  const { w, rand, yard, seen, ball, take } = winter()
  const total = () => floorSnowCount(w) + count(yard)
  for (let i = 0; i < MAX_BALLS; i++) ball(60 + i * 90, 9)
  const before = total()
  take(740)
  expect(yard.balls).toHaveLength(MAX_BALLS)
  expect(seen.gone).toEqual([1])
  settle(w, rand)
  expect(total()).toBeGreaterThan(before * 0.97)
})

test('a ball that falls apart gives every grain back', () => {
  const { w, rand, yard, on, ball } = winter(4)
  const before = floorSnowCount(w)
  const b = ball(400, 22)
  crumble(yard, w, b, on, rand)
  settle(w, rand)
  expect(floorSnowCount(w) - before).toBeGreaterThan(b.grains * 0.95)
})

test('what the frog may clear leaves out where somebody stands', () => {
  const posts: Pick<Post, 'x' | 'half'>[] = [
    { x: 300, half: 20 },
    { x: 100, half: 20 },
  ]
  expect(openStretches(0, 400, posts, 5)).toEqual([
    [0, 75],
    [125, 275],
    [325, 400],
  ])
  expect(openStretches(400, 0, [], 5)).toEqual([[0, 400]])
  expect(openStretches(290, 310, posts, 5)).toEqual([])
})
