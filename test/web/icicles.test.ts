import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  createIcicleSpriteCache,
  disposeIcicleSprites,
  drawDynamicIcicles,
  drawStaticIcicles,
  forgetStaticIcicles,
} from '../../web/src/components/IcicleRenderer.ts'
import {
  ageIcicles,
  COLUMN_MAX_PX,
  coldLevel,
  createIcicleWorld,
  FAST_GROWTH_SCALE,
  FRESH_CARD_MS,
  FRINGE_CLICK_RADIUS,
  FRINGE_MIN_PX,
  type FrostFringe,
  GROWTH_TICK_SEC,
  HIT_MIN_WIDTH_PX,
  HIT_PAD_PX,
  hitTestFringe,
  hitTestIcicle,
  ICE_REVIEW_AGES_SEC,
  type Icicle,
  type IcicleWorld,
  iceLevel,
  iceReviewAges,
  icicleLength,
  iciclesHasDynamic,
  isFastIcicles,
  JOLT_SNAP_PX,
  LENGTH_SLACK_PX,
  LIP_TOOTH_MAX_PX,
  LONG_ICICLE_RATIO,
  MARK_SIDE_LEFT,
  MAX_FALLING,
  MAX_FRINGES,
  MAX_FULL_LEN,
  MAX_ICICLES,
  MAX_SHARDS,
  MAX_SPECS,
  MAX_STAR_WIDTH,
  MELT_SHORT_SEC,
  MIN_FULL_LEN,
  MIN_HIT_LEN,
  MIN_STAR_WIDTH,
  PENDULUM_DAMPING,
  PUSH_SNAP_ANGLE,
  PUSH_WOBBLE_DAMPING,
  SEAM_LEVEL,
  SEAM_REFREEZE_SEC,
  SHARD_MAX,
  STAR_MIN_SPACE_PX,
  STICK_MIN_LEN,
  SWIPE_MAX_HANDOFF_SPEED,
  SWIPE_SNAP_SPEED,
  seedSpecsForCard,
  stepIcicles,
  surfaceBelow,
  swipeIcicles,
  syncIcicles,
  tapSnapIcicle,
} from '../../web/src/models/icicles.ts'
import {
  CARD_EDGE_INSET,
  type CardCol,
  type CardRect,
  CELL,
  createSnowWorld,
  placeGrain,
  resizeGrid,
  type SnowWorld,
  syncCards,
} from '../../web/src/models/snow.ts'
import { ICICLES_KEY, resolveIciclesEnabled } from '../../web/src/models/winter-choice.ts'

function lcg(seed = 17): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function makeBoard(width = 1000, height = 800): { snow: SnowWorld; world: IcicleWorld; rand: () => number } {
  const rand = lcg(42)
  const snow = createSnowWorld(width, height, { rand, prefill: false })
  resizeGrid(snow, width, height)
  syncCards(snow, [], { seed: true })
  const world = createIcicleWorld()
  return { snow, world, rand }
}

function card(
  id: string,
  left: number,
  top: number,
  col: CardCol = 'done',
  width = 240,
  height = 100,
  extra?: Partial<CardRect>,
): CardRect {
  // Six hours cold unless a test says otherwise (#1203: ice follows the card's age).
  return { id, left, top, width, height, col, cold: Date.now() - 6 * 3_600_000, ...extra }
}

function activeIciclesFor(world: IcicleWorld, cardId: string): Icicle[] {
  return world.icicles.filter(ic => ic.active && ic.cardId === cardId)
}

function activeFringeFor(world: IcicleWorld, cardId: string): FrostFringe | undefined {
  return world.fringes.find(fr => fr.active && fr.cardId === cardId)
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`)
  return value
}

function firstIcicle(world: IcicleWorld, cardId: string): Icicle {
  return must(activeIciclesFor(world, cardId)[0], `icicle for ${cardId}`)
}

/** A fixed clock for the ice's age (#1203): cards go cold this long before it. */
const NOW = Date.UTC(2026, 11, 9, 12)
const DAY_MS = 86_400_000

/** A card's rect, cold for `ageSec` at NOW. */
function coldCard(
  id: string,
  left: number,
  top: number,
  ageSec: number,
  col: CardCol = 'idle',
  width = 240,
  height = 60,
): CardRect {
  return card(id, left, top, col, width, height, { cold: NOW - ageSec * 1000 })
}

/** A board seeded at NOW with `rects`. */
function frozen(
  rects: CardRect[],
  width = 1000,
  height = 800,
): { snow: SnowWorld; world: IcicleWorld; rand: () => number } {
  const board = makeBoard(width, height)
  syncCards(board.snow, rects, { seed: true })
  syncIcicles(board.world, board.snow, rects, { seed: true, rand: board.rand, now: NOW })
  return board
}

/** A card's ice as numbers a reload must reproduce: each icicle's length, the lip's level and seam. */
function iceOf(world: IcicleWorld, cardId: string): number[] {
  const fr = activeFringeFor(world, cardId)
  return [
    ...activeIciclesFor(world, cardId)
      .map(ic => Math.round(ic.length * 100) / 100)
      .sort((a, b) => a - b),
    Math.round((fr?.progress ?? 0) * 1000) / 1000,
    Math.round((fr?.seam ?? 0) * 1000) / 1000,
  ]
}

function advance(world: IcicleWorld, snow: SnowWorld, seconds: number, rand: () => number, step = 1 / 60): number {
  let shatters = 0
  const steps = Math.ceil(seconds / step)
  for (let i = 0; i < steps; i++) {
    shatters += stepIcicles(world, snow, Math.min(step, seconds - i * step), { rand })
  }
  return shatters
}

/** Steps until the first shatter (or `seconds` pass), so what it threw is still in the air. */
function advanceToShatter(world: IcicleWorld, snow: SnowWorld, seconds: number, rand: () => number): number {
  for (let t = 0; t < seconds; t += 1 / 60) {
    const shatters = stepIcicles(world, snow, 1 / 60, { rand })
    if (shatters > 0) return shatters
  }
  return 0
}

/** Chips every lip off for the rest of a test, so a test of the icicles' own hits counts only them. */
function bareOfLips(world: IcicleWorld): void {
  for (const fr of world.fringes) {
    if (!fr.active) continue
    fr.chipMask = 0xffffffff
    fr.chipRegrowAcc = Number.NEGATIVE_INFINITY
  }
}

/** Takes an icicle down to nothing for the rest of a test: it stays in its slot and never regrows. */
function keepBare(ic: Icicle): void {
  ic.length = 0
  ic.regrowCooldown = Number.POSITIVE_INFINITY
}

/** Leaves `ic` the only icicle of its card: its twins and neighbours (#1203 hangs some within a few px) bare. */
function alone(world: IcicleWorld, ic: Icicle): Icicle {
  for (const other of activeIciclesFor(world, ic.cardId)) if (other !== ic) keepBare(other)
  return ic
}

/** `n` of `list` at least 12 px apart, left to right, so a sweep across them meets no others between. */
function spreadOut(list: Icicle[], n: number): Icicle[] {
  const picked: Icicle[] = []
  for (const ic of [...list].sort((a, b) => a.rootX - b.rootX)) {
    const last = picked[picked.length - 1]
    if (!last || ic.rootX - last.rootX >= 12) picked.push(ic)
    if (picked.length === n) break
  }
  return picked
}

/** Cracks an icicle off its card: it shivers a moment, then falls. */
function crack(ic: Icicle): void {
  ic.phase = 'cracking'
  ic.crackTimer = 0.05
}

describe('icicles preferences and URL flags (#1197)', () => {
  test('resolveIciclesEnabled defaults to true and respects explicit 0/1', () => {
    expect(ICICLES_KEY).toBe('board.icicles')
    expect(resolveIciclesEnabled(null)).toBe(true)
    expect(resolveIciclesEnabled('1')).toBe(true)
    expect(resolveIciclesEnabled('0')).toBe(false)
  })

  test('isFastIcicles detects ?icicles=fast cleanly', () => {
    expect(isFastIcicles('')).toBe(false)
    expect(isFastIcicles('?foo=1')).toBe(false)
    expect(isFastIcicles('?icicles=slow')).toBe(false)
    expect(isFastIcicles('?icicles=fast')).toBe(true)
    expect(isFastIcicles('?foo=1&icicles=fast&bar=2')).toBe(true)
  })
})

describe('ice that grows with idle time, organic clusters, fusing cards (#1203)', () => {
  test('the ice follows how long the card has been cold, and a reload draws the same ice', () => {
    expect(iceLevel(0)).toBe(0)
    expect(iceLevel(30)).toBe(0)
    const levels = ICE_REVIEW_AGES_SEC.map(sec => iceLevel(sec))
    for (let i = 1; i < levels.length; i++) expect(levels[i] as number).toBeGreaterThan(levels[i - 1] as number)
    expect(levels[0] as number).toBeGreaterThan(0.05)
    expect(levels[0] as number).toBeLessThan(0.25)
    expect(levels[4] as number).toBeGreaterThan(0.9)
    // A time not known gives none by itself, nor does a working card.
    expect(coldLevel('idle', Number.NaN, NOW)).toBe(0)
    expect(coldLevel('idle', 0, NOW)).toBe(0)
    expect(coldLevel('work', NOW - 3 * DAY_MS, NOW)).toBe(0)
    expect(coldLevel('me', NOW - DAY_MS, NOW)).toBeLessThan(coldLevel('done', NOW - DAY_MS, NOW))

    let lastTotal = -1
    let lastLip = -1
    for (const sec of ICE_REVIEW_AGES_SEC) {
      const rects = [coldCard('aging', 40, 40, sec, 'done', 320, 60)]
      const first = frozen(rects)
      const ice = iceOf(first.world, 'aging')
      // A reload: a new world, the same timestamps, the same ice.
      const again = frozen(rects)
      expect(iceOf(again.world, 'aging')).toEqual(ice)
      // A card the page lays out only after its first look (data arriving after a reload) too.
      const late = makeBoard()
      syncCards(late.snow, [], { seed: true })
      syncIcicles(late.world, late.snow, [], { seed: true, rand: late.rand, now: NOW })
      syncCards(late.snow, rects)
      syncIcicles(late.world, late.snow, rects, { rand: late.rand, now: NOW })
      expect(iceOf(late.world, 'aging')).toEqual(iceOf(frozen(rects).world, 'aging'))

      const total = activeIciclesFor(first.world, 'aging').reduce((sum, ic) => sum + ic.length, 0)
      const lip = must(activeFringeFor(first.world, 'aging'), 'lip').progress
      expect(total).toBeGreaterThanOrEqual(lastTotal)
      expect(lip).toBeGreaterThan(lastLip)
      lastTotal = total
      lastLip = lip
      if (sec === 300) expect(total).toBe(0) // minutes: a rime line and beads, no icicles yet
      if (sec === 3600) expect(total).toBeGreaterThan(0) // an hour: the first real icicles
    }
    // Days: many icicles, the longest near their full length.
    const days = frozen([coldCard('days', 40, 40, 3 * 86_400, 'done', 320, 60)])
    const hung = activeIciclesFor(days.world, 'days')
    expect(hung.length).toBeGreaterThanOrEqual(8)
    expect(Math.max(...hung.map(ic => ic.length / ic.fullLength))).toBeGreaterThan(0.9)
  })

  test('ice keeps growing with the clock, also when frames rest (reduced motion, a quiet board)', () => {
    const rects = [coldCard('rested', 40, 40, 3600, 'idle', 320, 60)]
    const { snow, world } = frozen(rects)
    world.still = true
    const before = activeIciclesFor(world, 'rested').reduce((sum, ic) => sum + ic.length, 0)
    const lipBefore = must(activeFringeFor(world, 'rested'), 'lip').progress
    world.staticDirty = false
    expect(ageIcicles(world, snow, NOW + DAY_MS)).toBe(true)
    const after = activeIciclesFor(world, 'rested').reduce((sum, ic) => sum + ic.length, 0)
    expect(after).toBeGreaterThan(before)
    expect(must(activeFringeFor(world, 'rested'), 'lip').progress).toBeGreaterThan(lipBefore)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    // Nothing to change: nothing to redraw.
    world.staticDirty = false
    expect(ageIcicles(world, snow, NOW + DAY_MS)).toBe(false)
  })

  test('icicles hang in seeded clusters, not in evenly spaced rows', () => {
    let unevenCards = 0
    for (let i = 0; i < 40; i++) {
      const id = `cluster-card-${i}`
      const specs = seedSpecsForCard(id, 320)
      expect(seedSpecsForCard(id, 320)).toEqual(specs)
      expect(specs.length).toBeGreaterThanOrEqual(4)
      expect(specs.length).toBeLessThanOrEqual(MAX_SPECS)
      for (const spec of specs) {
        expect(spec.offsetX).toBeGreaterThanOrEqual(CARD_EDGE_INSET + 6)
        expect(spec.offsetX).toBeLessThanOrEqual(320 - CARD_EDGE_INSET - 6)
        expect(spec.fullLength).toBeGreaterThanOrEqual(MIN_FULL_LEN)
        expect(spec.fullLength).toBeLessThanOrEqual(MAX_FULL_LEN)
        expect(spec.baseWidth).toBeGreaterThanOrEqual(MIN_STAR_WIDTH)
        expect(spec.baseWidth).toBeLessThanOrEqual(MAX_STAR_WIDTH)
      }
      // The icicles of an hour (the clusters) sit unevenly: their gaps vary far more than a row's.
      const hour = specs
        .filter(spec => icicleLength(spec, iceLevel(6 * 3600)) > 0)
        .map(spec => spec.offsetX)
        .sort((a, b) => a - b)
      const gaps = hour.slice(1).map((x, k) => x - (hour[k] as number))
      if (gaps.length >= 2) {
        const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
        const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length)
        if (sd / mean > 0.6) unevenCards++
      }
      // Each cluster's main icicle shows first and is its longest.
      const main = specs[0] as (typeof specs)[number]
      for (const spec of specs)
        if (spec.rank > 0 && Math.abs(spec.offsetX - main.offsetX) < 20)
          expect(spec.threshold).toBeGreaterThan(main.threshold)
    }
    expect(unevenCards).toBeGreaterThanOrEqual(34)
    expect(seedSpecsForCard('tight-card', 240, STAR_MIN_SPACE_PX - 1)).toEqual([])
  })

  test('every cold card gets a lip, tight gaps get no icicles, and a working card stays clear', () => {
    const rects = [
      coldCard('stack-top', 40, 40, 3600, 'idle', 240, 60), // bottom = 100
      coldCard('stack-below', 40, 108, 3600, 'idle', 240, 60), // 8 px gap
      coldCard('working', 320, 40, 3 * 86_400, 'work', 240, 60),
    ]
    const { world } = frozen(rects)
    expect(activeIciclesFor(world, 'stack-top')).toHaveLength(0)
    const lip = must(activeFringeFor(world, 'stack-top'), 'tight-gap lip')
    expect(lip.width).toBe(240)
    expect(lip.maxToothPx).toBeGreaterThanOrEqual(FRINGE_MIN_PX)
    expect(lip.maxToothPx).toBeLessThanOrEqual(LIP_TOOTH_MAX_PX + 2)
    expect(lip.progress).toBeCloseTo(iceLevel(3600), 2)
    expect(lip.seam).toBe(0) // an hour is not long enough to fuse
    expect(activeIciclesFor(world, 'stack-below').length).toBeGreaterThan(0)
    expect(activeIciclesFor(world, 'working')).toHaveLength(0)
    expect(activeFringeFor(world, 'working')).toBeUndefined()
  })

  test('long-cold stacked cards fuse with a seam that cracks into shards when one moves, then refreezes', () => {
    const rects = [
      coldCard('fused-top', 40, 40, 3 * 86_400, 'idle', 240, 60),
      coldCard('fused-below', 40, 108, 2 * 86_400, 'idle', 240, 60),
    ]
    const { snow, world, rand } = frozen(rects)
    const lip = must(activeFringeFor(world, 'fused-top'), 'lip')
    expect(coldLevel('idle', NOW - 2 * DAY_MS, NOW)).toBeGreaterThan(SEAM_LEVEL)
    expect(lip.seamBelow).toBe('fused-below')
    expect(lip.seamGap).toBe(8)
    expect(lip.seam).toBeGreaterThan(0.5)

    // While the page still lays them out, a shift of a few px cracks nothing.
    const settling = [rects[0] as CardRect, { ...(rects[1] as CardRect), top: 111 }]
    syncCards(snow, settling)
    syncIcicles(world, snow, settling, { rand, now: NOW + 500 })
    expect(lip.seam).toBeGreaterThan(0.5)
    expect(world.shardCount).toBe(0)
    syncCards(snow, rects)
    syncIcicles(world, snow, rects, { rand, now: NOW + 1000 })

    // Later the card below is dragged to another column: the seam cracks and throws shards.
    const later = NOW + FRESH_CARD_MS + 1000
    const moved = [rects[0] as CardRect, { ...(rects[1] as CardRect), left: 320, slide: -280 }]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand, now: later })
    expect(lip.seam).toBe(0)
    expect(world.shardCount).toBeGreaterThan(0)

    // Back under it, the seam stays open while the crack is fresh and freezes again after.
    syncCards(snow, rects)
    syncIcicles(world, snow, rects, { rand, now: later })
    world.nowMs = later
    advance(world, snow, 2, rand)
    expect(lip.seam).toBe(0)
    advance(world, snow, SEAM_REFREEZE_SEC + 2, rand)
    expect(lip.seam).toBeGreaterThan(0)
  })

  test('an icicle meets the rime of a long-cold card below and forms a column, which breaks when one moves', () => {
    const rects = [
      coldCard('col-top', 40, 40, 3 * 86_400, 'idle', 240, 60), // bottom = 100
      coldCard('col-below', 40, 140, 3 * 86_400, 'idle', 240, 60), // 40 px of room
    ]
    const { snow, world, rand } = frozen(rects)
    const columns = activeIciclesFor(world, 'col-top').filter(ic => ic.column)
    expect(columns.length).toBeGreaterThan(0)
    for (const ic of columns) {
      expect(ic.columnBelow).toBe('col-below')
      expect(ic.length).toBeLessThanOrEqual(Math.min(COLUMN_MAX_PX, 40) + 0.01)
      expect(ic.length).toBeGreaterThan(30)
    }
    // Other icicles stop short of the card below.
    for (const ic of activeIciclesFor(world, 'col-top')) if (!ic.column) expect(ic.length).toBeLessThan(40)

    const moved = [rects[0] as CardRect, { ...(rects[1] as CardRect), left: 320, slide: -280 }]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand, now: NOW })
    for (const ic of columns) expect(ic.column).toBe(false)
    expect(world.fallingCount + world.shardCount).toBeGreaterThan(0)
  })

  test('a card of unknown age freezes from when the page first saw it', () => {
    const rects = [card('ageless', 40, 40, 'idle', 320, 60, { cold: undefined })]
    const { snow, world } = frozen(rects)
    expect(activeFringeFor(world, 'ageless')).toBeUndefined()
    // Six hours later on the same page: as cold as six hours.
    world.still = true
    ageIcicles(world, snow, NOW + 6 * 3_600_000)
    expect(must(activeFringeFor(world, 'ageless'), 'lip').progress).toBeCloseTo(iceLevel(6 * 3600), 2)
    // A new page does not know it either: it starts clear.
    const again = makeBoard()
    syncCards(again.snow, rects, { seed: true })
    syncIcicles(again.world, again.snow, rects, { seed: true, rand: again.rand, now: NOW + 6 * 3_600_000 })
    expect(activeFringeFor(again.world, 'ageless')).toBeUndefined()
  })

  test('an icicle growing live down to a long-cold card below fuses into a column without breaking on it', () => {
    // An hour cold at first: no columns. Then the clock moves on three days while the page is open.
    const rects = [
      coldCard('live-top', 40, 40, 3600, 'idle', 240, 60), // bottom = 100
      coldCard('live-below', 40, 140, 3600, 'idle', 240, 60), // 40 px of room
    ]
    const { snow, world, rand } = frozen(rects)
    expect(activeIciclesFor(world, 'live-top').some(ic => ic.column)).toBe(false)
    world.nowMs = NOW + 3 * DAY_MS
    let shatters = 0
    for (let i = 0; i < 240 * 30; i++) shatters += stepIcicles(world, snow, 1 / 30, { rand })
    expect(shatters).toBe(0)
    const columns = activeIciclesFor(world, 'live-top').filter(ic => ic.column)
    expect(columns.length).toBeGreaterThan(0)
    for (const ic of columns) expect(ic.columnBelow).toBe('live-below')
    // A sync while a column grows (the board's data changed) leaves it be.
    syncCards(snow, rects)
    syncIcicles(world, snow, rects, { rand, now: NOW + 3 * DAY_MS })
    expect(activeIciclesFor(world, 'live-top').filter(ic => ic.column).length).toBe(columns.length)
    expect(world.shardCount).toBe(0)
  })

  test('a seam chips under a click and a swipe, and cracks quietly when a filter hides the card below', () => {
    const rects = [
      coldCard('seam-top', 40, 40, 3 * 86_400, 'idle', 240, 60),
      coldCard('seam-below', 40, 108, 3 * 86_400, 'idle', 240, 60),
    ]
    const { snow, world, rand } = frozen(rects)
    const lip = must(activeFringeFor(world, 'seam-top'), 'lip')
    expect(lip.seam).toBeGreaterThan(0.5)
    expect(tapSnapIcicle(world, snow, 40 + 60, 104, rand)).toBe(true)
    expect(lip.chipMask).not.toBe(0)
    expect(world.shardCount).toBeGreaterThan(0)
    const chipped = lip.chipMask
    expect(swipeIcicles(world, snow, 40 + 150, 104, 40 + 210, 104, 0.08, rand)).toBeGreaterThan(0)
    expect(lip.chipMask).not.toBe(chipped)

    const quiet = frozen(rects)
    const quietLip = must(activeFringeFor(quiet.world, 'seam-top'), 'lip')
    const hidden = [rects[0] as CardRect]
    syncCards(quiet.snow, hidden)
    syncIcicles(quiet.world, quiet.snow, hidden, { instantRemove: true, rand: quiet.rand, now: NOW })
    expect(quietLip.seam).toBe(0)
    expect(quiet.world.shardCount).toBe(0)
  })

  test('frost keeps off a side with a status line, and a new mark or width redraws the lip', () => {
    const rects = [coldCard('marked', 40, 40, 3 * 86_400, 'me', 240, 60)]
    const { snow, world, rand } = frozen(rects)
    world.staticDirty = false
    const marked = [{ ...(rects[0] as CardRect), mark: MARK_SIDE_LEFT }]
    syncCards(snow, marked)
    syncIcicles(world, snow, marked, { rand, now: NOW })
    expect(must(activeFringeFor(world, 'marked'), 'lip').mark).toBe(MARK_SIDE_LEFT)
    expect(world.staticDirty).toBe(true)
    world.staticDirty = false
    const wider = [{ ...(marked[0] as CardRect), width: 252 }]
    syncCards(snow, wider)
    syncIcicles(world, snow, wider, { rand, now: NOW })
    expect(world.staticDirty).toBe(true)
  })

  test('a card days cold with room below hangs a heavy curtain: many lengths, the longest past 100 px, fat fused roots', () => {
    const lengthsAt = (ageSec: number): number[] => {
      const rects = [coldCard('curtain', 40, 40, ageSec, 'idle', 330, 60)]
      const { world } = frozen(rects, 1000, 800)
      return activeIciclesFor(world, 'curtain')
        .map(ic => ic.length)
        .filter(l => l >= 2)
        .sort((a, b) => b - a)
    }
    const hour = lengthsAt(3600)
    const sixHours = lengthsAt(6 * 3600)
    const threeDays = lengthsAt(3 * 86_400)
    // An hour: a few small icicles where the clusters hang.
    expect(hour.length).toBeGreaterThan(0)
    expect(hour.length).toBeLessThanOrEqual(10)
    expect(hour[0]).toBeLessThan(50)
    // Six hours: clusters of real icicles.
    expect(sixHours.length).toBeGreaterThan(hour.length)
    expect(sixHours[0]).toBeGreaterThan(hour[0] as number)
    // Three days: a heavy curtain of every length.
    expect(threeDays.length).toBeGreaterThanOrEqual(16)
    expect(threeDays[0]).toBeGreaterThan(100)
    expect(threeDays[0]).toBeLessThanOrEqual(MAX_FULL_LEN)
    // Not this card alone: the longest icicle of nearly every card three days cold is past 100 px.
    const level = coldLevel('idle', NOW - 3 * DAY_MS, NOW)
    let past100 = 0
    for (let i = 0; i < 200; i++) {
      const longest = Math.max(...seedSpecsForCard(`curtain-${i}`, 330).map(s => icicleLength(s, level)))
      if (longest >= 100) past100++
    }
    expect(past100).toBeGreaterThanOrEqual(180)
    const short = threeDays.filter(l => l < 30).length
    const long = threeDays.filter(l => l >= 60).length
    expect(short).toBeGreaterThanOrEqual(4)
    expect(long).toBeGreaterThanOrEqual(3)
    // The heaviest cluster's main has a twin hanging within a few px: one fat root.
    const specs = seedSpecsForCard('curtain', 330)
    const main = must(specs[0], 'main')
    expect(specs.some(s => s !== main && Math.abs(s.offsetX - main.offsetX) <= 4.5)).toBe(true)
    expect(main.baseWidth).toBeGreaterThan(8)
  })

  test('a seam keeps within the narrower card, and a stack riding together keeps its columns and its ice', () => {
    // A card a little narrower under it: the seam spans only where both are.
    const seamed = frozen([
      coldCard('wide-top', 40, 40, 3 * 86_400, 'idle', 240, 60),
      coldCard('narrow-below', 42, 108, 3 * 86_400, 'idle', 236, 60),
    ])
    const lip = must(activeFringeFor(seamed.world, 'wide-top'), 'lip')
    expect(lip.seam).toBeGreaterThan(0.5)
    expect(lip.seamFrom).toBe(2)
    expect(lip.seamTo).toBe(238)

    // Two cards 50 px apart, fused by columns, pushed down together by a card put in above them.
    const rects = [
      coldCard('ride-top', 40, 60, 3 * 86_400, 'idle', 240, 90),
      coldCard('ride-below', 40, 200, 3 * 86_400, 'idle', 240, 90),
    ]
    const { snow, world, rand } = frozen(rects)
    const columns = activeIciclesFor(world, 'ride-top').filter(ic => ic.column)
    expect(columns.length).toBeGreaterThan(0)
    const before = activeIciclesFor(world, 'ride-top').map(ic => ic.length)
    const pushed = [
      { ...(rects[0] as CardRect), top: 90, lift: -30 },
      { ...(rects[1] as CardRect), top: 230, lift: -30 },
    ]
    world.nowMs = NOW + FRESH_CARD_MS + 1000
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand, now: world.nowMs })
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    for (const ic of columns) expect(ic.column).toBe(true)
    expect(activeIciclesFor(world, 'ride-top').map(ic => ic.length)).toEqual(before)
    // A growth tick in the middle of the ride finds them whole too.
    world.growthAcc = GROWTH_TICK_SEC - 0.05
    for (let i = 0; i < 6; i++) stepIcicles(world, snow, 1 / 60, { rand })
    expect(world.growthAcc).toBeLessThan(0.1)
    expect(world.shardCount).toBe(0)
    for (const ic of columns) expect(ic.column).toBe(true)
    advance(world, snow, 1, rand)
    expect(world.shardCount).toBe(0)

    // The layout rounds the stack's next shift to 1 px for the top card and 2 px for the one below:
    // only the lower one rides, by a px more than the top. Still one stack, at the sync and at a tick.
    const rounded = [
      { ...(rects[0] as CardRect), top: 91 },
      { ...(rects[1] as CardRect), top: 232 },
    ]
    syncCards(snow, rounded)
    syncIcicles(world, snow, rounded, { rand, now: world.nowMs })
    world.growthAcc = GROWTH_TICK_SEC - 0.01
    stepIcicles(world, snow, 1 / 60, { rand })
    expect(world.growthAcc).toBeLessThan(0.1)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    for (const ic of columns) expect(ic.column).toBe(true)
  })

  test('a lip follows a gap that narrows at once and one that widens from 2 px, so a rounded px does not redraw it', () => {
    const rects = [
      coldCard('teeth-top', 40, 40, 86_400, 'idle', 240, 60),
      coldCard('teeth-below', 40, 114, 300, 'idle', 240, 60),
    ]
    const { snow, world, rand } = frozen(rects)
    const lip = must(activeFringeFor(world, 'teeth-top'), 'lip')
    // Down to the snow on the card below.
    const teeth = lip.maxToothPx
    expect(teeth).toBeGreaterThan(FRINGE_MIN_PX + 1)
    expect(teeth).toBeLessThan(LIP_TOOTH_MAX_PX - 3)
    const shift = (top: number): boolean => {
      const moved = [rects[0] as CardRect, { ...(rects[1] as CardRect), top }]
      world.staticDirty = false
      syncCards(snow, moved)
      syncIcicles(world, snow, moved, { rand, now: NOW })
      return world.staticDirty
    }
    // Narrower by a px: drawn again at once, so its teeth never reach the card below.
    expect(shift(113)).toBe(true)
    expect(lip.maxToothPx).toBe(teeth - 1)
    // Back and forth by the px the layout rounds to: left alone.
    for (const top of [114, 113, 114, 113, 114]) expect(shift(top)).toBe(false)
    expect(lip.maxToothPx).toBe(teeth - 1)
    // 2 px wider than its teeth were drawn for: they follow.
    expect(shift(115)).toBe(true)
    expect(lip.maxToothPx).toBe(teeth + 1)
  })

  test('a card that wakes sheds its ice: big pieces crack and fall, small ones melt, and none regrows while it works', () => {
    const rects = [coldCard('waking', 40, 40, 3 * 86_400, 'idle', 320, 60)]
    const { snow, world, rand } = frozen(rects)
    const before = activeIciclesFor(world, 'waking')
    expect(before.length).toBeGreaterThan(0)

    // It works again: same place, warm now.
    const awake = [card('waking', 40, 40, 'idle', 320, 60, { cold: NOW })]
    syncCards(snow, awake)
    syncIcicles(world, snow, awake, { rand, now: NOW })
    expect(before.some(ic => ic.phase === 'cracking')).toBe(true)
    expect(before.some(ic => ic.phase === 'melting')).toBe(true)
    world.nowMs = NOW
    let fell = 0
    for (let i = 0; i < 180; i++) {
      stepIcicles(world, snow, 1 / 60, { rand })
      fell = Math.max(fell, world.fallingCount)
    }
    expect(fell).toBeGreaterThan(0)
    for (const ic of activeIciclesFor(world, 'waking')) expect(ic.length).toBeLessThanOrEqual(2)
    expect(must(activeFringeFor(world, 'waking'), 'lip').progress).toBeLessThan(0.05)

    // Into the work column: whatever is left goes, and nothing grows back while it works.
    const working = [card('waking', 40, 40, 'work', 320, 60, { cold: NOW - 3 * DAY_MS })]
    syncCards(snow, working)
    syncIcicles(world, snow, working, { rand, now: NOW })
    advance(world, snow, 8, rand)
    for (const ic of activeIciclesFor(world, 'waking')) expect(ic.length).toBe(0)
    expect(activeFringeFor(world, 'waking')?.progress ?? 0).toBe(0)
  })

  test('40 cards asleep for days stay inside the pools and leave the static layer alone frame to frame', () => {
    const rects: CardRect[] = []
    for (let c = 0; c < 5; c++) {
      for (let r = 0; r < 8; r++)
        rects.push(coldCard(`sleep-${c}-${r}`, 20 + c * 260, 40 + r * 68, (2 + r) * 86_400, 'idle', 240, 60))
    }
    const { snow, world, rand } = frozen(rects, 1400, 900)
    expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
    expect(world.fringeCount).toBe(40)
    expect(world.fringeCount).toBeLessThanOrEqual(MAX_FRINGES)
    for (const r of rects) expect(activeFringeFor(world, r.id)).toBeDefined()
    // Stacked pairs fuse; the last card of each stack hangs its icicles.
    expect(must(activeFringeFor(world, 'sleep-0-0'), 'lip').seam).toBeGreaterThan(0)
    expect(activeIciclesFor(world, 'sleep-0-7').length).toBeGreaterThan(0)
    expect(iciclesHasDynamic(world)).toBe(false)

    world.nowMs = NOW
    world.staticDirty = false
    let redraws = 0
    for (let i = 0; i < 600; i++) {
      world.nowMs += 1000 / 60
      stepIcicles(world, snow, 1 / 60, { rand, allowSpawns: false })
      if (world.staticDirty) {
        redraws++
        world.staticDirty = false
      }
      expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
      expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)
    }
    expect(redraws).toBeLessThanOrEqual(1)
  })

  test('the review flag shows the ice of 5 min, 1 h, 6 h, 1 d and 3 d, or the ages it names', () => {
    expect(iceReviewAges('')).toBeNull()
    expect(iceReviewAges('?icicles=fast')).toBeNull()
    expect(iceReviewAges('?icicles=age')).toEqual([300, 3600, 21_600, 86_400, 259_200])
    expect(iceReviewAges('?x=1&icicles=age:1d,5m,90s')).toEqual([86_400, 300, 90])
    expect(iceReviewAges('?icicles=age:soon')).toBeNull()
  })
})

describe('icicles reacting to card moves and impacts (#1197)', () => {
  test('column move snaps long icicles with the card velocity and melts short ones over ~600 ms', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'col-move-card'
    const initial = [card(id, 40, 80, 'done', 240, 100)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })

    const list = activeIciclesFor(world, id)
    const longIc = must(list[0], 'first icicle')
    const shortIc = must(list[1], 'second icicle')
    longIc.length = Math.max(longIc.fullLength * 0.75, 22)
    shortIc.length = Math.min(shortIc.fullLength * 0.25, 6)

    const moved = [card(id, 340, 160, 'ext', 240, 100, { slide: -300, lift: -80 })]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })

    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const falling = must(
      world.falling.find(f => f.active),
      'active falling icicle',
    )
    expect(falling.vx).toBeGreaterThan(200)
    expect(falling.vy).toBeGreaterThan(100)

    expect(shortIc.phase).toBe('melting')
    advance(world, snow, MELT_SHORT_SEC + 0.1, rand)
    expect(shortIc.length).toBe(0)
    expect(shortIc.phase).toBe('attached')
  })

  test('same-column reorder snaps long icicles while gentle push makes them swing without snapping', () => {
    const { snow, world, rand } = makeBoard()
    const initial = [card('reorder-a', 40, 60, 'done', 240, 90), card('reorder-b', 40, 200, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })

    // Free icicles (#1203 fuses some of A's with B as columns), long but within the 50 px between the cards.
    const icA = must(
      activeIciclesFor(world, 'reorder-a').find(ic => !ic.column),
      'free icicle on reorder-a',
    )
    // Its columns out of the way, so what falls on the reorder is A's and B's own icicles.
    for (const other of activeIciclesFor(world, 'reorder-a')) {
      if (!other.column) continue
      keepBare(other)
      other.column = false
      other.columnBelow = ''
    }
    const icB = firstIcicle(world, 'reorder-b')
    icA.length = Math.min(Math.max(icA.fullLength * 0.75, 22), 40)
    icB.length = Math.min(Math.max(icB.fullLength * 0.75, 22), 40)

    const pushed = [
      card('reorder-a', 40, 90, 'done', 240, 90, { lift: -30 }),
      card('reorder-b', 40, 230, 'done', 240, 90, { lift: -30 }),
    ]
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand })
    expect(world.fallingCount).toBe(0)
    advance(world, snow, 0.1, rand)
    expect(Math.abs(icA.swingAngle) + Math.abs(icA.swingVel)).toBeGreaterThan(0.01)

    const reordered = [
      card('reorder-b', 40, 60, 'done', 240, 90, { lift: 170 }),
      card('reorder-a', 40, 200, 'done', 240, 90, { lift: -110 }),
    ]
    syncCards(snow, reordered)
    syncIcicles(world, snow, reordered, { rand })
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    // B's long icicle leaves with B's speed, up.
    expect(world.falling.some(f => f.active && f.vy < -100)).toBe(true)

    const swingCard = firstIcicle(world, 'reorder-a')
    swingCard.isDynamic = true
    swingCard.swingAngle = 0.08
    world.staticDirty = false
    const settled = [card('reorder-b', 40, 60, 'done', 240, 90), card('reorder-a', 40, 200, 'done', 240, 90)]
    syncCards(snow, settled)
    syncIcicles(world, snow, settled, { rand })
    expect(swingCard.isDynamic).toBe(false)
    expect(world.staticDirty).toBe(true)
  })

  test('a jolt over threshold on a same-column ride snaps long icicles with handoff velocity', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'jolt-card'
    const initial = [card(id, 40, 60, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = Math.max(ic.fullLength * 0.75, 22)

    const jolted = [card(id, 40, 60 + JOLT_SNAP_PX + 20, 'done', 240, 90, { lift: -(JOLT_SNAP_PX + 20) })]
    syncCards(snow, jolted)
    syncIcicles(world, snow, jolted, { rand })
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const fell = must(
      world.falling.find(f => f.active),
      'jolted falling icicle',
    )
    expect(fell.vy).toBeGreaterThan(200)
  })

  test('shrinking free space breaks an icicle against the encroaching card below', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'shrink-card'
    const initial = [card(id, 40, 40, 'done', 240, 100)] // bottom = 140
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 34

    // A card moves in right underneath, shrinking free space to 6 px.
    const squeezed = [card(id, 40, 40, 'done', 240, 100), card('intruder', 40, 150, 'done', 240, 100)]
    syncCards(snow, squeezed)
    syncIcicles(world, snow, squeezed, { rand })
    for (const left of activeIciclesFor(world, id)) expect(left.length).toBeLessThanOrEqual(6)
    expect(world.shardCount).toBeGreaterThanOrEqual(8)
  })

  test('impact shatters on a card heap, on the floor drift, and at the viewport bottom', () => {
    // 1. Card heap impact: place snow grains on catcher, verify surfaceBelow sees 'heap', then shatter.
    {
      const { snow, world } = makeBoard(800, 600)
      const id = 'heap-drop'
      const rects = [card(id, 40, 40, 'done', 240, 80), card('catcher', 40, 260, 'done', 240, 100)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      const catcher = must(snow.ledges.get('catcher'), 'catcher ledge')
      const gx = Math.floor(ic.rootX / CELL)
      for (let dx = -3; dx <= 3; dx++) {
        for (let h = 1; h <= 4; h++) placeGrain(snow, gx + dx, catcher.row - h, 180)
      }
      const hit = surfaceBelow(world, snow, ic.rootX, ic.rootY + 1)
      expect(hit.kind).toBe('heap')
      expect(hit.heapDepthPx).toBeGreaterThanOrEqual(4)

      ic.length = 26
      crack(ic)
      const grainsBefore = snow.grains
      const shatters = advanceToShatter(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(world.shardCount).toBeGreaterThanOrEqual(8)
      expect(snow.grains).toBeGreaterThan(grainsBefore)
    }

    // 2. Floor drift impact: grains placed on the floor.
    {
      const { snow, world } = makeBoard(800, 420)
      const id = 'floor-drop'
      const rects = [card(id, 40, 120, 'done', 240, 80)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      expect(surfaceBelow(world, snow, ic.rootX, ic.rootY + 1).kind).toBe('floor')
      ic.length = 26
      crack(ic)
      const grainsBefore = snow.grains
      const shatters = advanceToShatter(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(snow.grains).toBeGreaterThan(grainsBefore)
    }

    // 3. Viewport bottom impact (tall page scrolled so floor is off-screen below viewport).
    {
      const { snow, world } = makeBoard(800, 400)
      resizeGrid(snow, 800, 2000)
      snow.height = 400
      snow.viewY = 0
      const id = 'view-drop'
      const rects = [card(id, 40, 120, 'done', 240, 80)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      expect(surfaceBelow(world, snow, ic.rootX, ic.rootY + 1).kind).toBe('viewBottom')
      ic.length = 26
      crack(ic)
      const grainsBefore = snow.grains
      const shatters = advanceToShatter(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(snow.grains).toBe(grainsBefore)
      expect(world.shardCount).toBeGreaterThanOrEqual(8)
    }
  })

  test('rare stick-in-heap variant lands upright in a deep heap and melts over time', () => {
    const { snow, world } = makeBoard(800, 600)
    const id = 'stick-card'
    const rects = [card(id, 40, 40, 'done', 240, 80), card('deep-catcher', 40, 260, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand: () => 0.5 })
    const ic = firstIcicle(world, id)
    const gx = Math.floor(ic.rootX / CELL)
    const catcher = must(snow.ledges.get('deep-catcher'), 'deep-catcher ledge')
    for (let dx = -3; dx <= 3; dx++) {
      for (let h = 1; h <= 6; h++) placeGrain(snow, gx + dx, catcher.row - h, 180)
    }
    ic.length = STICK_MIN_LEN + 8
    crack(ic)
    advance(world, snow, 0.1, () => 0.05)
    const f = world.falling.find(item => item.active)
    if (f) {
      f.angle = 0.05
      f.angularVel = 0
    }
    advance(world, snow, 1.0, () => 0.05)
    expect(world.stuckCount).toBe(1)
    world.staticDirty = false
    advance(world, snow, GROWTH_TICK_SEC + 0.05, () => 0.5)
    expect(world.staticDirty).toBe(true)
    advance(world, snow, 20, () => 0.5)
    expect(world.stuckCount).toBe(0)
  })
})

describe('icicles budgets, reduced motion, fast mode, and hit test (#1197)', () => {
  test('caps stay within the icicle, falling and shard pools under heavy stress', () => {
    const { snow, world, rand } = makeBoard(2400, 1400)
    world.growthScale = FAST_GROWTH_SCALE
    const rects: CardRect[] = []
    for (let i = 0; i < 30; i++) {
      rects.push(coldCard(`stress-${i}`, (i % 6) * 260 + 10, Math.floor(i / 6) * 160 + 20, 3 * 86_400, 'done', 240, 70))
    }
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand, now: NOW })
    expect(world.aliveCount).toBe(MAX_ICICLES)
    expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    const movedIds = new Set<string>()
    for (let i = 0; i < MAX_ICICLES && movedIds.size < 6; i++) {
      const ic = world.icicles[i]
      if (!ic?.active) continue
      ic.length = Math.max(ic.fullLength * 0.85, 24)
      movedIds.add(ic.cardId)
    }
    const moved = rects.map(r =>
      movedIds.has(r.id) ? { ...r, col: 'ext' as CardCol, left: r.left + 260, slide: -260, lift: -40 } : r,
    )
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })
    expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
    expect(world.fallingCount).toBe(MAX_FALLING)
    expect(world.shardCount).toBeGreaterThan(0)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    for (let step = 0; step < 300; step++) {
      stepIcicles(world, snow, 1 / 60, { rand })
      expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
      expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
      expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)
    }
    expect(SHARD_MAX).toBeLessThanOrEqual(MAX_SHARDS)
  })

  test('reduced motion: icicles are seeded and static, never grow, fall, or shatter', () => {
    const { snow, world, rand } = makeBoard()
    world.still = true
    world.growthScale = FAST_GROWTH_SCALE
    const id = 'reduced-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    const initialLen = ic.length
    expect(initialLen).toBeGreaterThan(0)

    advance(world, snow, 60, rand)
    expect(ic.length).toBe(initialLen)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + initialLen * 0.5, rand)).toBe(false)

    const moved = [card(id, 300, 120, 'ext', 240, 100)]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
  })

  test('hit test snaps visible icicles only outside card bounds and ignores tiny stubs or card interiors', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'hit-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)] // y: 40..140
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = alone(world, firstIcicle(world, id))

    ic.length = MIN_HIT_LEN - 0.5
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 2)).toBeNull()

    ic.length = Math.max(ic.fullLength * 0.8, 24)
    expect(hitTestIcicle(world, ic.rootX, 100)).toBeNull() // inside card [40..140]
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 10)).toBe(ic)

    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + 10, rand)).toBe(true)
    expect(world.fallingCount).toBe(1)
    expect(ic.length).toBeLessThan(MIN_HIT_LEN)
  })

  test('instantRemove clears hidden cards silently without dropping icicles', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'hidden-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = Math.max(ic.fullLength * 0.85, 24)

    syncCards(snow, [])
    syncIcicles(world, snow, [], { instantRemove: true, rand })
    expect(world.aliveCount).toBe(0)
    expect(world.fallingCount).toBe(0)
  })

  test('24-card board at ?icicles=fast: column-end idle and me cards hang icicles, tight stacks a lip only, and the drift or a wake snaps, hits and throws shards', () => {
    // Realistic 24-card sandbox layout (15 idle, 3 me, 6 work), cold five minutes: at the fast pace, five hours (#1203).
    const rand = lcg(99)
    const snow = createSnowWorld(1200, 700, { rand, prefill: false })
    resizeGrid(snow, 1200, 800)
    syncCards(snow, [], { seed: true })
    const world = createIcicleWorld({ growthScale: FAST_GROWTH_SCALE })

    const rects: CardRect[] = []
    // 15 idle cards in 3 stacks of 5 (8 px gaps), leaving column-end cards at bottom of each stack.
    for (let i = 0; i < 15; i++) {
      const colIdx = Math.floor(i / 5)
      const rowIdx = i % 5
      rects.push(coldCard(`idle-${i}`, 20 + colIdx * 260, 40 + rowIdx * 108, 300, 'idle', 240, 100))
    }
    // 3 me cards stacked with 8 px gaps, last one has plenty of room below.
    for (let i = 0; i < 3; i++) rects.push(coldCard(`me-${i}`, 800, 40 + i * 108, 300, 'me', 240, 100))
    // 6 work cards in their own column.
    for (let i = 0; i < 6; i++) rects.push(coldCard(`work-${i}`, 1060, 40 + i * 108, 300, 'work', 240, 100))

    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand, now: NOW })

    // Every column-end card (idle-4, idle-9, idle-14, me-2) hangs icicles.
    for (const endId of ['idle-4', 'idle-9', 'idle-14', 'me-2']) {
      expect(activeIciclesFor(world, endId).length).toBeGreaterThanOrEqual(2)
    }
    // Stacked cards with 8 px gaps do not waste icicle slots: a lip only. Working cards stay clear.
    expect(activeIciclesFor(world, 'idle-0')).toHaveLength(0)
    expect(activeFringeFor(world, 'idle-0')).toBeDefined()
    for (let i = 0; i < 6; i++) {
      expect(activeIciclesFor(world, `work-${i}`)).toHaveLength(0)
      expect(activeFringeFor(world, `work-${i}`)).toBeUndefined()
    }

    // A card above a mid-page 380 px floor band (y=240..320, room ~52 px) hangs icicles, and as the
    // drift rises under them they break on it.
    const aboveFloor = [coldCard('above-floor', 20, 240, 300, 'idle', 240, 80)]
    const snowAbove = createSnowWorld(1200, 700, { rand, prefill: false })
    resizeGrid(snowAbove, 1200, 380)
    syncCards(snowAbove, aboveFloor, { seed: true })
    const worldAbove = createIcicleWorld({ growthScale: FAST_GROWTH_SCALE })
    syncIcicles(worldAbove, snowAbove, aboveFloor, { seed: true, rand, now: NOW })
    const hanging = activeIciclesFor(worldAbove, 'above-floor')
    expect(hanging.length).toBeGreaterThanOrEqual(2)
    const longest = hanging.reduce((a, b) => (b.length > a.length ? b : a))
    expect(longest.length).toBeGreaterThanOrEqual(8)
    const gx = Math.floor(longest.rootX / CELL)
    for (let h = 1; h < 40; h++) {
      const drift = surfaceBelow(worldAbove, snowAbove, longest.rootX, longest.rootY + 1)
      if (drift.surfaceY - longest.rootY < longest.length - 4) break
      const row = Math.floor(drift.surfaceY / CELL) - 1
      for (let dx = -3; dx <= 3; dx++) placeGrain(snowAbove, gx + dx, row, 180)
    }
    const risen = surfaceBelow(worldAbove, snowAbove, longest.rootX, longest.rootY + 1)
    expect(risen.surfaceY - longest.rootY).toBeLessThan(longest.length - 2)
    let aboveShattered = false
    for (let s = 0; s < 55 * 60; s++) {
      if (stepIcicles(worldAbove, snowAbove, 1 / 60, { rand: () => 0.6 }) > 0) {
        aboveShattered = true
        break
      }
    }
    expect(aboveShattered).toBe(true)

    // Two column-end cards wake: within 55 s their big icicles crack, fall, hit and throw shards.
    const woken = rects.map(r => (r.id === 'idle-14' || r.id === 'me-2' ? { ...r, cold: NOW } : r))
    syncCards(snow, woken)
    syncIcicles(world, snow, woken, { rand, now: NOW })
    snow.viewY = 200
    let sawShatter = false
    let sawShards = false
    let sawFallback = false
    for (let s = 0; s < 55 * 60; s++) {
      const shatters = stepIcicles(world, snow, 1 / 60, { rand: () => 0.6 })
      if (shatters > 0) sawShatter = true
      if (world.shardCount > 0) sawShards = true
      if (world.fallingCount > 0) sawFallback = true
      if (sawShatter && sawShards) break
    }
    expect(sawFallback).toBe(true)
    expect(sawShatter).toBe(true)
    expect(sawShards).toBe(true)
  })
})

describe('mouse swipe and click knock-off (#1200)', () => {
  test('fast swipe across three icicles knocks off all three with swipe velocity and inside budgets', () => {
    const { snow, world, rand } = makeBoard(1000, 800)
    const id = 'swipe-three'
    const rects = [card(id, 40, 40, 'done', 260, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })

    const list = activeIciclesFor(world, id)
    expect(list.length).toBeGreaterThanOrEqual(2)
    for (const ic of list) ic.length = Math.max(ic.fullLength * 0.85, 26)
    const count = Math.min(3, list.length)
    // Ensure exactly 3 long icicles on the card for deterministic assertion.
    if (list.length < 3) {
      const id2 = 'swipe-three-b'
      const rects2 = [card(id, 40, 40, 'done', 260, 100), card(id2, 320, 40, 'done', 260, 100)]
      syncCards(snow, rects2, { seed: true })
      syncIcicles(world, snow, rects2, { seed: true, rand })
    }
    const allLong = spreadOut(
      world.icicles.filter(ic => ic.active),
      3,
    )
    expect(allLong.length).toBe(3)
    for (const ic of world.icicles) if (ic.active && !allLong.includes(ic)) keepBare(ic)
    bareOfLips(world)
    for (const ic of allLong) ic.length = Math.max(ic.fullLength * 0.85, 28)

    const minX = Math.min(...allLong.map(ic => ic.rootX)) - 15
    const maxX = Math.max(...allLong.map(ic => ic.rootX)) + 15
    const sweepY = 140 + 12
    const dx = maxX - minX
    const dt = dx / (SWIPE_SNAP_SPEED + 150) // 400 px/s rightward swipe

    const knocked = swipeIcicles(world, snow, minX, sweepY, maxX, sweepY, dt, rand)
    expect(knocked).toBe(3)
    expect(world.fallingCount).toBe(3)
    expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    for (const f of world.falling) {
      if (!f.active) continue
      expect(f.vx).toBeGreaterThan(200)
      expect(f.vx).toBeLessThanOrEqual(SWIPE_MAX_HANDOFF_SPEED)
      // Rightward swipe tilts tip right, which is negative canvas rotation.
      expect(f.angularVel).toBeLessThan(0)
    }

    // Swiping 5 icicles across two cards stays capped at 3 falling and crumbles extras directly to shards.
    const fiveWorld = createIcicleWorld()
    const fiveSnow = createSnowWorld(1200, 800, { rand, prefill: false })
    resizeGrid(fiveSnow, 1200, 800)
    const twoCards = [card('c1', 40, 40, 'done', 260, 100), card('c2', 320, 40, 'done', 260, 100)]
    syncCards(fiveSnow, twoCards, { seed: true })
    syncIcicles(fiveWorld, fiveSnow, twoCards, { seed: true, rand })
    bareOfLips(fiveWorld)
    const five = fiveWorld.icicles.filter(ic => ic.active)
    expect(five.length).toBeGreaterThanOrEqual(4)
    for (const ic of five) ic.length = Math.max(ic.fullLength * 0.85, 28)
    const spanX0 = Math.min(...five.map(ic => ic.rootX)) - 20
    const spanX1 = Math.max(...five.map(ic => ic.rootX)) + 20
    const knockedMany = swipeIcicles(fiveWorld, fiveSnow, spanX0, 152, spanX1, 152, (spanX1 - spanX0) / 420, rand)
    expect(knockedMany).toBe(five.length)
    expect(fiveWorld.fallingCount).toBe(MAX_FALLING)
    expect(fiveWorld.shardCount).toBeGreaterThan(0)
    expect(fiveWorld.shardCount).toBeLessThanOrEqual(MAX_SHARDS)
    expect(count).toBeGreaterThanOrEqual(2)
  })

  test('slow push wobbles an icicle on its spring frame-by-frame; a hard push snaps it', () => {
    const { snow, world, rand } = makeBoard(1000, 800)
    const id = 'push-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const list = activeIciclesFor(world, id)
    const ic = must(list[0], 'push icicle')
    for (const other of list) {
      if (other !== ic) keepBare(other)
    }
    bareOfLips(world)

    const runFramePass = (len: number, speed: number, hz: number) => {
      ic.fullLength = Math.max(20, len)
      ic.length = len
      ic.phase = 'attached'
      ic.swingAngle = 0
      ic.swingVel = 0
      ic.isDynamic = false
      const dt = 1 / hz
      const dx = speed * dt
      const y = ic.rootY + len * 0.6
      let x = ic.rootX - 24
      const endX = ic.rootX + 24
      let knocked = 0
      let maxAngle = 0
      let minAngle = 0
      while (x < endX) {
        const nextX = x + dx
        knocked += swipeIcicles(world, snow, x, y, nextX, y, dt, rand)
        stepIcicles(world, snow, dt, { rand })
        if (ic.swingAngle > maxAngle) maxAngle = ic.swingAngle
        if (ic.swingAngle < minAngle) minAngle = ic.swingAngle
        x = nextX
      }
      return { knocked, peak: Math.max(Math.abs(maxAngle), Math.abs(minAngle)), minAngle }
    }

    // Single pass below 250 px/s wobbles without snapping across 60/120/144 Hz and lengths 10..42 px.
    const peaksAt120: number[] = []
    for (const hz of [60, 120, 144]) {
      for (const speed of [40, 60, 90, 120, 180, 220, 240]) {
        for (const len of [10, 16, 22, 30, 42]) {
          const res = runFramePass(len, speed, hz)
          expect(res.knocked).toBe(0)
          expect(world.fallingCount).toBe(0)
          expect(res.peak).toBeGreaterThan(0.04)
          expect(res.minAngle).toBeLessThan(-0.04)
          if (speed === 120 && len === 22) peaksAt120.push(res.peak)
        }
      }
    }
    expect(Math.max(...peaksAt120) - Math.min(...peaksAt120)).toBeLessThan(0.02)
    expect(PENDULUM_DAMPING).toBe(0.8)
    expect(PUSH_WOBBLE_DAMPING).toBe(0.45)
    expect(ic.pushWobble).toBe(true)

    // Wobble settles cleanly back to rest on the spring.
    advance(world, snow, 1.2, rand)
    expect(Math.abs(ic.swingAngle)).toBeLessThan(0.01)
    expect(ic.isDynamic).toBe(false)

    // Hard slow push fed frame-by-frame (already deflected past 0.28 rad, pushed further at 180 px/s) snaps.
    expect(PUSH_SNAP_ANGLE).toBeGreaterThan(0.32)
    for (const hz of [60, 120]) {
      ic.fullLength = 30
      ic.length = 30
      ic.phase = 'attached'
      ic.swingAngle = -0.32
      ic.swingVel = 0
      ic.isDynamic = true
      const dt = 1 / hz
      const dx = 180 * dt
      const y = ic.rootY + 19.5
      let x = ic.rootX - 2
      let knocked = 0
      const frames = Math.round(0.18 * hz)
      for (let f = 0; f < frames && knocked === 0; f++) {
        knocked += swipeIcicles(world, snow, x, y, x + dx, y, dt, rand)
        stepIcicles(world, snow, dt, { rand })
        x += dx
      }
      expect(knocked).toBe(1)
      expect(world.fallingCount).toBe(1)
      const fell = must(
        world.falling.find(f => f.active),
        'hard-pushed falling icicle',
      )
      expect(fell.vx).toBeGreaterThan(100)
      advance(world, snow, 2.0, rand)
    }

    // Fast swipe (260 px/s) fed frame-by-frame at 60 Hz snaps cleanly.
    const fastRes = runFramePass(30, SWIPE_SNAP_SPEED + 10, 60)
    expect(fastRes.knocked).toBe(1)
    expect(world.fallingCount).toBe(1)
  })

  test('click hit pad (8 px pad, 14 px min width) hits short icicles and ignores snapped 2 px stubs', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'pad-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    bareOfLips(world)
    const ic = alone(world, firstIcicle(world, id))

    // Short visible icicle (<= 40% fullLength, >= MIN_HIT_LEN): click near tip with 7 px horizontal offset.
    ic.length = 6
    expect(ic.length).toBeLessThan(ic.fullLength * LONG_ICICLE_RATIO)
    const hitX = ic.rootX + HIT_MIN_WIDTH_PX * 0.5 - 1
    const hitY = ic.rootY + ic.length + HIT_PAD_PX - 2
    expect(hitTestIcicle(world, hitX, hitY)).toBe(ic)

    expect(tapSnapIcicle(world, snow, hitX, hitY, rand)).toBe(true)
    expect(ic.length).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBeGreaterThanOrEqual(3)

    // Freshly snapped 2 px stub is below MIN_HIT_LEN and cannot be clicked again immediately.
    ic.length = 2
    expect(MIN_HIT_LEN).toBeGreaterThan(2)
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 2)).toBeNull()
    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + 2, rand)).toBe(false)

    // After cooldown it regrows past MIN_HIT_LEN.
    advance(world, snow, 15, rand)
    // Growth runs faster under FAST_GROWTH_SCALE; verify regrowCooldown dropped to 0.
    expect(ic.regrowCooldown).toBe(0)
  })

  test('click and swipe on the lip chips only touched buckets and regrows later', () => {
    const { snow, world, rand } = makeBoard()
    world.growthScale = FAST_GROWTH_SCALE
    const idTop = 'lip-card'
    const rects = [
      card(idTop, 40, 40, 'done', 240, 100), // bottom = 140
      card('below-tight', 40, 148, 'done', 240, 100), // 8 px gap
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const fr = must(activeFringeFor(world, idTop), 'lip')
    expect(fr.chipMask).toBe(0)

    const clickX = fr.rootX + fr.width * 0.25
    const clickY = fr.rootY + 3
    expect(hitTestFringe(world, clickX, clickY)).toBe(fr)
    expect(tapSnapIcicle(world, snow, clickX, clickY, rand)).toBe(true)
    expect(fr.chipMask).not.toBe(0)
    expect(fr.chipMask).not.toBe(0xffffffff)
    expect(world.shardCount).toBeGreaterThanOrEqual(3)
    expect(world.fallingCount).toBe(0)

    // Clicking the exact same already-chipped patch does nothing.
    expect(FRINGE_CLICK_RADIUS).toBeGreaterThan(0)
    expect(tapSnapIcicle(world, snow, clickX, clickY, rand)).toBe(false)

    // Swiping across the right half chips additional buckets.
    const beforeMask = fr.chipMask
    const knocked = swipeIcicles(
      world,
      snow,
      fr.rootX + fr.width * 0.6,
      clickY,
      fr.rootX + fr.width * 0.85,
      clickY,
      0.08,
      rand,
    )
    expect(knocked).toBe(1)
    expect(fr.chipMask).not.toBe(beforeMask)

    // Regrows after cooldown at fast growth pace.
    advance(world, snow, 45, rand)
    expect(fr.chipMask).toBe(0)
  })

  test('click and swipe strictly inside a card rect hit nothing', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'inside-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)] // bottom = 140
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30

    expect(hitTestIcicle(world, ic.rootX, 139)).toBeNull()
    expect(tapSnapIcicle(world, snow, ic.rootX, 139, rand)).toBe(false)
    const knocked = swipeIcicles(world, snow, ic.rootX - 30, 120, ic.rootX + 30, 138, 0.08, rand)
    expect(knocked).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
  })

  test('reduced motion blocks swipes as well as clicks', () => {
    const { snow, world, rand } = makeBoard()
    world.still = true
    const id = 'still-swipe'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30

    expect(swipeIcicles(world, snow, ic.rootX - 20, ic.rootY + 12, ic.rootX + 20, ic.rootY + 12, 0.05, rand)).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    expect(ic.swingAngle).toBe(0)
  })

  test('120 px same-column card push keeps #1197 0.8 damping while pointer pushes use 0.45 wobble damping', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'ride-damping-card'
    const initial = [card(id, 40, 60, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30
    ic.fullLength = 35

    const pushed = [card(id, 40, 180, 'done', 240, 90, { lift: -120 })]
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand })

    expect(world.fallingCount).toBe(0)
    expect(ic.pushWobble).toBe(false)
    expect(PENDULUM_DAMPING).toBe(0.8)

    let maxPos = 0
    let maxNeg = 0
    for (let f = 0; f < 90; f++) {
      stepIcicles(world, snow, 1 / 60, { rand })
      if (ic.swingAngle > maxPos) maxPos = ic.swingAngle
      if (-ic.swingAngle > maxNeg) maxNeg = -ic.swingAngle
    }
    const primaryPeak = Math.max(maxPos, maxNeg)
    const rebound = Math.min(maxPos, maxNeg)
    expect(primaryPeak).toBeGreaterThan(0.05)
    expect(primaryPeak).toBeLessThan(0.105)
    expect(rebound).toBeLessThan(0.008)
  })
})

describe('the static layer draws only what changed, and the light winter (#1206)', () => {
  type Calls = { clearRect: number[][]; drawImage: number }
  /** A canvas context that counts the rects it clears and the pictures it stamps. */
  function countingCtx(): { ctx: CanvasRenderingContext2D; calls: Calls; reset(): void } {
    const calls: Calls = { clearRect: [], drawImage: 0 }
    const ctx = new Proxy(
      {},
      {
        get: (_t, key) => {
          if (key === 'clearRect') return (...rect: number[]) => calls.clearRect.push(rect)
          if (key === 'drawImage') return () => calls.drawImage++
          if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop() {} })
          return () => {}
        },
        set: () => true,
      },
    ) as unknown as CanvasRenderingContext2D
    return {
      ctx,
      calls,
      reset() {
        calls.clearRect = []
        calls.drawImage = 0
      },
    }
  }
  // Every sprite's own canvas draws into this one: a clearRect on it is one sprite drawn anew.
  const sprites = countingCtx()
  const g = globalThis as { document?: unknown }
  let had: PropertyDescriptor | undefined

  /** A sprite's canvas: `drawn` counts the times its picture was drawn anew. */
  type SpriteCanvas = { width: number; height: number; id: number; drawn: number; getContext(): unknown }
  let made = 0
  function spriteCanvas(): SpriteCanvas {
    const ctx = new Proxy(sprites.ctx, {
      get: (target, key) => {
        if (key !== 'clearRect') return Reflect.get(target, key)
        return (...rect: number[]) => {
          canvas.drawn++
          sprites.calls.clearRect.push(rect)
        }
      },
    })
    const canvas: SpriteCanvas = { width: 0, height: 0, id: ++made, drawn: 0, getContext: () => ctx }
    return canvas
  }

  /**
   * A layer canvas that keeps, pixel by pixel, which sprites were stamped on it, where and in what
   * order: two of them alike hold the same picture. A sprite stamped turned (one stuck in a heap)
   * marks all its length can reach around its foot.
   */
  function rasterLayer(pxW: number, pxH: number) {
    const px = new Uint32Array(pxW * pxH)
    type State = { clip: number[]; shift: number[]; turn: number; alpha: number }
    let scale = 1
    let now: State = { clip: [0, 0, pxW, pxH], shift: [0, 0], turn: 0, alpha: 1 }
    let path = now.clip
    const saved: State[] = []
    const layer = { px, fullClears: 0, ctx: null as unknown as CanvasRenderingContext2D }
    /** The canvas pixels a rect in CSS px touches, within the clip. */
    const box = (x: number, y: number, w: number, h: number): number[] => [
      Math.max(now.clip[0] as number, Math.floor(x * scale + 1e-6)),
      Math.max(now.clip[1] as number, Math.floor(y * scale + 1e-6)),
      Math.min(now.clip[2] as number, Math.ceil((x + w) * scale - 1e-6)),
      Math.min(now.clip[3] as number, Math.ceil((y + h) * scale - 1e-6)),
    ]
    layer.ctx = {
      setTransform(a: number) {
        scale = a
      },
      save() {
        saved.push(now)
        now = { ...now }
      },
      restore() {
        now = saved.pop() ?? now
      },
      beginPath() {},
      rect(x: number, y: number, w: number, h: number) {
        path = box(x, y, w, h)
      },
      clip() {
        now.clip = path
      },
      translate(x: number, y: number) {
        now.shift = [(now.shift[0] as number) + x, (now.shift[1] as number) + y]
      },
      rotate(angle: number) {
        now.turn += 1 + angle
      },
      scale(_x: number, y: number) {
        now.turn += 100 * y
      },
      set globalAlpha(alpha: number) {
        now.alpha = alpha
      },
      clearRect(x: number, y: number, w: number, h: number) {
        const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = box(x, y, w, h)
        if (x0 === 0 && y0 === 0 && x1 === pxW && y1 === pxH) layer.fullClears++
        for (let py = y0; py < y1; py++) px.fill(0, py * pxW + x0, py * pxW + x1)
      },
      drawImage(canvas: SpriteCanvas, x: number, y: number, w: number, h: number) {
        const left = (now.shift[0] as number) + x
        const top = (now.shift[1] as number) + y
        const turned = now.turn !== 0 || now.alpha !== 1
        const reach = Math.hypot(w, h)
        const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = turned
          ? box((now.shift[0] as number) - reach, (now.shift[1] as number) - reach, reach * 2, reach * 2)
          : box(left, top, w, h)
        let token = canvas.id * 7919 + canvas.drawn * 104_729
        for (const part of [left * scale, top * scale, now.turn, now.alpha]) {
          token = Math.imul(token ^ Math.round(part * 64), 0x9e3779b1)
        }
        const ox = Math.floor(left * scale)
        const oy = Math.floor(top * scale)
        for (let py = y0; py < y1; py++) {
          for (let qx = x0; qx < x1; qx++) {
            const i = py * pxW + qx
            px[i] = Math.imul((px[i] as number) ^ token, 0x85ebca6b) + (py - oy) * 4099 + (qx - ox)
          }
        }
      },
    } as unknown as CanvasRenderingContext2D
    return layer
  }

  beforeAll(() => {
    had = Object.getOwnPropertyDescriptor(g, 'document')
    Object.defineProperty(g, 'document', {
      configurable: true,
      writable: true,
      value: { createElement: spriteCanvas },
    })
  })
  afterAll(() => {
    if (had) Object.defineProperty(g, 'document', had)
    else delete g.document
  })

  /** Five stacks of eight cards days cold, and one more card 60 px under the last stack, which its icicles reach. */
  function stacks(): CardRect[] {
    const rects: CardRect[] = []
    for (let c = 0; c < 5; c++) {
      for (let r = 0; r < 8; r++)
        rects.push(coldCard(`rest-${c}-${r}`, 20 + c * 260, 40 + r * 68, (2 + r) * 86_400, 'idle', 240, 60))
    }
    rects.push(coldCard('rest-under', 20 + 4 * 260, 40 + 7 * 68 + 60 + 60, 5 * 86_400, 'idle', 240, 60))
    return rects
  }

  test('a resting board measured again and again draws nothing, and a card that got colder draws its own ice only', () => {
    const rects = stacks()
    const { snow, world, rand } = frozen(rects, 1400, 900)
    // A page whose frames rest, as the light winter's ice always does.
    world.still = true
    const cache = createIcicleSpriteCache()
    const layer = countingCtx()
    let now = NOW
    const measure = (next: CardRect[]) => {
      syncIcicles(world, snow, next, { rand, now })
      if (world.staticDirty) drawStaticIcicles(layer.ctx, world, cache, false, 1, 1400, 900)
    }
    world.staticDirty = true
    measure(rects)
    // The first pass is the whole layer: one clear of all of it, and every lip and icicle stamped.
    expect(layer.calls.clearRect).toEqual([[0, 0, 1400, 900]])
    const stamped = layer.calls.drawImage
    expect(stamped).toBeGreaterThan(41)

    // A toolbar folding as the page scrolls asks for a measure every frame. Two seconds of them: the ice
    // has not grown a step, and nothing is cleared, stamped or drawn anew.
    layer.reset()
    sprites.reset()
    for (let i = 0; i < 120; i++) {
      now += 1000 / 60
      measure(rects)
    }
    expect(layer.calls.clearRect).toEqual([])
    expect(layer.calls.drawImage).toBe(0)
    expect(sprites.calls.clearRect).toEqual([])

    // One card got a week colder: its lip is drawn anew, and the layer clears and stamps only around it.
    const colder = rects.map(r => (r.id === 'rest-0-0' ? { ...r, cold: NOW - 9 * DAY_MS } : r))
    measure(colder)
    expect(sprites.calls.clearRect.length).toBeGreaterThan(0)
    expect(layer.calls.clearRect.length).toBeGreaterThan(0)
    for (const [, , w = 0, h = 0] of layer.calls.clearRect) expect(w * h).toBeLessThan((1400 * 900) / 20)
    expect(layer.calls.drawImage).toBeGreaterThan(0)
    expect(layer.calls.drawImage).toBeLessThan(stamped / 4)
  })

  test('a card a rounded pixel off moves its ice with it and draws no icicle a pixel longer or shorter', () => {
    const rects = stacks()
    const { snow, world, rand } = frozen(rects, 1400, 900)
    world.still = true
    const cache = createIcicleSpriteCache()
    const layer = countingCtx()
    let now = NOW
    const measure = (next: CardRect[]) => {
      now += 1000 / 60
      syncIcicles(world, snow, next, { rand, now })
      if (world.staticDirty) drawStaticIcicles(layer.ctx, world, cache, false, 1, 1400, 900)
    }
    world.staticDirty = true
    measure(rects)
    const above = activeIciclesFor(world, 'rest-4-7')
    // Some of its icicles stand on the card below as columns, the others end where its room does.
    expect(above.some(ic => ic.column)).toBe(true)
    expect(above.some(ic => !ic.column)).toBe(true)
    const lengths = above.map(ic => ic.length)
    const stamped = layer.calls.drawImage

    // The card below is laid out a px lower, then where it was (layout rounds as the toolbar folds).
    const lower = rects.map(r => (r.id === 'rest-under' ? { ...r, top: r.top + 1 } : r))
    layer.reset()
    sprites.reset()
    for (let i = 0; i < 10; i++) {
      measure(i % 2 === 0 ? lower : rects)
      expect(above.map(ic => ic.length)).toEqual(lengths)
    }
    expect(sprites.calls.clearRect).toEqual([])
    // Its own lip moved with it: each time that corner of the layer is stamped again, never all of it.
    expect(layer.calls.drawImage).toBeGreaterThan(0)
    expect(layer.calls.drawImage / 10).toBeLessThan(stamped / 4)
    for (const [, , w = 0, h = 0] of layer.calls.clearRect) expect(w * h).toBeLessThan((1400 * 900) / 10)

    // Further off than LENGTH_SLACK_PX the ice does follow: the columns stand on the card again.
    const far = rects.map(r => (r.id === 'rest-under' ? { ...r, top: r.top + LENGTH_SLACK_PX + 1 } : r))
    measure(far)
    for (const ic of above) if (ic.column) expect(ic.length).toBeGreaterThan(lengths[above.indexOf(ic)] as number)
  })

  test('what a pass over the changes leaves on the layer is what a pass over all of it draws', () => {
    const W = 1500
    const H = 1000
    // 28 cards far apart: the ice of each is a place of its own on the layer.
    let rects: CardRect[] = []
    for (let c = 0; c < 7; c++) {
      for (let r = 0; r < 4; r++)
        rects.push(coldCard(`px-${c}-${r}`, 20 + c * 210, 20 + r * 240, (1 + r + c) * 86_400, 'idle', 150, 40))
    }
    const { snow, world, rand } = frozen(rects, W, H)
    world.still = true
    const cache = createIcicleSpriteCache()
    let dpr = 1
    let dark = false
    let part = rasterLayer(W * dpr, H * dpr)
    let whole = rasterLayer(W * dpr, H * dpr)
    let now = NOW
    /** Brings one layer up to date by what changed and draws all of it on another: the two are alike. */
    const check = (what: string) => {
      drawStaticIcicles(part.ctx, world, cache, dark, dpr, W, H)
      forgetStaticIcicles(cache)
      drawStaticIcicles(whole.ctx, world, cache, dark, dpr, W, H)
      let differ = 0
      let ink = 0
      for (let i = 0; i < whole.px.length; i++) {
        if (whole.px[i] !== 0) ink++
        if (whole.px[i] !== part.px[i]) differ++
      }
      expect(`${what}: ${differ} pixels differ`).toBe(`${what}: 0 pixels differ`)
      expect(ink).toBeGreaterThan(1000)
    }
    const sync = (what: string) => {
      now += 1000 / 60
      syncIcicles(world, snow, rects, { rand, now })
      check(what)
    }
    world.staticDirty = true
    check('the first pass')
    expect(part.fullClears).toBe(1)

    rects = rects.map((r, i) => (i % 4 === 0 ? { ...r, top: r.top + 1 } : r))
    sync('cards a rounded pixel off')
    rects = rects.map(r => (r.id === 'px-0-0' ? { ...r, cold: NOW - 12 * DAY_MS } : r))
    sync('a card got colder')
    const gone = must(rects[9], 'card')
    rects = rects.filter(r => r !== gone)
    sync('a card gone')
    rects = [...rects, coldCard('px-new', gone.left + 30, gone.top + 6, 6 * 86_400, 'idle', 150, 40)]
    sync('a card come')
    const a = must(rects[2], 'card')
    const b = must(rects[20], 'card')
    rects = rects.map(r =>
      r === a ? { ...r, left: b.left, top: b.top } : r === b ? { ...r, left: a.left, top: a.top } : r,
    )
    sync('two cards swapped')
    // All of these were passes over the changes alone.
    expect(part.fullClears).toBe(1)

    // More places changed at once than a pass keeps apart: it draws all of the layer.
    rects = rects.map(r => ({ ...r, top: r.top + 7 }))
    sync('every card moved')
    expect(part.fullClears).toBe(2)

    // An icicle stuck in a heap over a card's ice melts where it stands, and is gone.
    const under = must(rects[3], 'card')
    const stuck = must(world.stuck[0], 'stuck slot')
    Object.assign(stuck, { active: true, seed: 77, angle: 0.7, length: 30, baseWidth: 8, age: 0, life: 10 })
    stuck.x = under.left + 80
    stuck.y = under.top + 40 + 20
    world.stuckCount = 1
    check('an icicle stuck in a heap')
    stuck.age = 8
    check('half melted')
    stuck.active = false
    world.stuckCount = 0
    check('melted away')

    // An icicle that swings is drawn elsewhere meanwhile, and comes back.
    const swinging = firstIcicle(world, 'px-1-1')
    swinging.isDynamic = true
    check('an icicle in motion')
    swinging.isDynamic = false
    check('calm again')

    // Every sprite is drawn anew for the other theme, which is all of the layer again.
    dark = true
    check('the other theme')
    expect(part.fullClears).toBe(3)

    // A denser screen: new canvases, and the layer is drawn at the new scale without being told.
    dpr = 1.5
    part = rasterLayer(W * dpr, H * dpr)
    whole = rasterLayer(W * dpr, H * dpr)
    check('a denser screen')
    expect(part.fullClears).toBe(1)
    rects = rects.map((r, i) => (i % 5 === 0 ? { ...r, top: r.top + 1, left: r.left + 1 } : r))
    sync('a rounded pixel off on the denser screen')
    expect(part.fullClears).toBe(1)
  })

  test('the light winter fuses no cards, frosts no sides and stands still, and ice that was fused parts without a shard', () => {
    const rects = [coldCard('top', 40, 100, 5 * 86_400), coldCard('under', 40, 168, 5 * 86_400)]
    const full = frozen(rects)
    expect(must(activeFringeFor(full.world, 'top'), 'lip').seam).toBeGreaterThan(0)

    const board = makeBoard()
    const light = createIcicleWorld({ still: true, plain: true })
    syncCards(board.snow, rects, { seed: true })
    syncIcicles(light, board.snow, rects, { seed: true, rand: board.rand, now: NOW })
    const lip = must(activeFringeFor(light, 'top'), 'lip')
    expect(lip.seam).toBe(0)
    expect(lip.progress).toBeGreaterThan(0.9)
    expect(activeIciclesFor(light, 'under').length).toBeGreaterThan(0)

    // The lip's sprite without the frost that creeps up the card's sides is that much lower.
    const fullCache = createIcicleSpriteCache()
    const lightCache = createIcicleSpriteCache()
    full.world.staticDirty = true
    const lightLayer = countingCtx()
    drawStaticIcicles(countingCtx().ctx, full.world, fullCache, false, 1, 1000, 800)
    drawStaticIcicles(lightLayer.ctx, light, lightCache, false, 1, 1000, 800)
    const fullLip = must(fullCache.fringeSprites[must(activeFringeFor(full.world, 'under'), 'lip').slot], 'sprite')
    const lightLip = must(lightCache.fringeSprites[must(activeFringeFor(light, 'under'), 'lip').slot], 'sprite')
    expect(fullLip.cssH - lightLip.cssH).toBeGreaterThan(15)

    // Ten seconds of frames grow nothing, drip nothing and move nothing.
    const before = iceOf(light, 'under')
    for (let i = 0; i < 600; i++) {
      light.nowMs += 1000 / 60
      stepIcicles(light, board.snow, 1 / 60, { rand: board.rand })
    }
    expect(iceOf(light, 'under')).toEqual(before)
    expect(iciclesHasDynamic(light)).toBe(false)
    expect(light.dripCount).toBe(0)

    // A card measured a rounded pixel off keeps its ice where the layer has it: nothing is drawn. Three
    // pixels off, the ice goes with it.
    const nudged = (by: number) => rects.map(r => (r.id === 'under' ? { ...r, top: r.top + by } : r))
    lightLayer.reset()
    for (const by of [1, 0, 1, 0]) {
      syncIcicles(light, board.snow, nudged(by), { rand: board.rand, now: NOW })
      drawStaticIcicles(lightLayer.ctx, light, lightCache, false, 1, 1000, 800)
    }
    expect(lightLayer.calls.clearRect).toEqual([])
    expect(lightLayer.calls.drawImage).toBe(0)
    syncIcicles(light, board.snow, nudged(3), { rand: board.rand, now: NOW })
    drawStaticIcicles(lightLayer.ctx, light, lightCache, false, 1, 1000, 800)
    expect(lightLayer.calls.drawImage).toBeGreaterThan(0)

    // A page that goes light (slow frames, the setting): its seams part quietly.
    full.world.plain = true
    full.world.still = true
    syncIcicles(full.world, full.snow, rects, { rand: full.rand, now: NOW + 1000 })
    expect(must(activeFringeFor(full.world, 'top'), 'lip').seam).toBe(0)
    expect(full.world.shardCount).toBe(0)
  })
})

describe('ImageBitmap sprite promotion and reuse (#1261)', () => {
  test('promotes static sprites via one shared scratch canvas, honors scrolling/plain/melting guards, and disposes bitmaps', async () => {
    const g = globalThis as Record<string, unknown>
    const hadDoc = Object.getOwnPropertyDescriptor(g, 'document')
    const hadCib = Object.getOwnPropertyDescriptor(g, 'createImageBitmap')
    const hadBmp = Object.getOwnPropertyDescriptor(g, 'ImageBitmap')

    class FakeBitmap {
      closed = false
      constructor(
        public readonly w: number,
        public readonly h: number,
      ) {}
      close() {
        this.closed = true
      }
    }

    const createdCanvases: { width: number; height: number }[] = []
    let cibCalls = 0
    const createdBitmaps: FakeBitmap[] = []
    let layerBitmapDraws = 0
    let layerVectorStrokes = 0
    let overlayBitmapDraws = 0

    const makeMockCtx = (kind: 'scratch' | 'layer' | 'overlay') =>
      new Proxy(
        {},
        {
          get: (_t, key) => {
            if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop() {} })
            if (key === 'drawImage') {
              return (img: unknown) => {
                if (img instanceof FakeBitmap) {
                  if (kind === 'layer') layerBitmapDraws++
                  else if (kind === 'overlay') overlayBitmapDraws++
                }
              }
            }
            if (key === 'stroke') {
              return () => {
                if (kind === 'layer') layerVectorStrokes++
              }
            }
            return () => {}
          },
          set: () => true,
        },
      ) as unknown as CanvasRenderingContext2D

    Object.defineProperty(g, 'ImageBitmap', { configurable: true, writable: true, value: FakeBitmap })
    Object.defineProperty(g, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: async (_src: unknown, _x?: number, _y?: number, w = 10, h = 10) => {
        cibCalls++
        const bmp = new FakeBitmap(w, h)
        createdBitmaps.push(bmp)
        return bmp
      },
    })
    Object.defineProperty(g, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: () => {
          const ctx = makeMockCtx('scratch')
          const c = { width: 0, height: 0, getContext: () => ctx }
          createdCanvases.push(c)
          return c
        },
      },
    })

    try {
      const layerCtx = makeMockCtx('layer')
      const overlayCtx = makeMockCtx('overlay')
      const rects = [coldCard('c0', 40, 80, 5 * 86_400, 'idle', 220, 60)]
      const { snow, world, rand } = frozen(rects, 1000, 700)
      world.still = false
      const cache = createIcicleSpriteCache()

      // 1. Initial full pass promotes via 1 shared scratch canvas; scrolling/plain skips promotion.
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, true)
      expect(cibCalls).toBe(0)
      expect(createdCanvases.length).toBe(0)

      forgetStaticIcicles(cache)
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, false)
      await Promise.resolve()
      await Promise.resolve()
      expect(createdCanvases.length).toBe(1)
      const cibAfterInit = cibCalls
      expect(cibAfterInit).toBeGreaterThan(0)

      // Subsequent full redraw hits promoted ImageBitmaps with 0 vector strokes on layer.
      forgetStaticIcicles(cache)
      layerBitmapDraws = 0
      layerVectorStrokes = 0
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, false)
      expect(layerBitmapDraws).toBe(cibAfterInit)
      expect(layerVectorStrokes).toBe(0)

      // 2. Partial update for a brand-new card: 1st draw is direct vector (0 cib), 2nd draw promotes ('reuse').
      const two = [...rects, coldCard('c1', 340, 80, 5 * 86_400, 'idle', 220, 60)]
      syncIcicles(world, snow, two, { rand, now: NOW + 100 })
      const cibBeforeNew = cibCalls
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, false)
      await Promise.resolve()
      await Promise.resolve()
      expect(cibCalls).toBe(cibBeforeNew)

      // Second static draw of c1 at same version triggers reuse promotion (up to PARTIAL_PROMOTE_BUDGET).
      world.still = true
      syncIcicles(
        world,
        snow,
        two.map(r => (r.id === 'c1' ? { ...r, top: r.top + 3 } : r)),
        { rand, now: NOW + 200 },
      )
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, false)
      world.still = false
      await Promise.resolve()
      await Promise.resolve()
      expect(cibCalls).toBeGreaterThan(cibBeforeNew)

      // 3. Dynamic melting skips promotion; non-melting riding sprite uses passed spriteDpr (1.5) instead of dpr (2).
      const lip = must(activeFringeFor(world, 'c0'), 'lip c0')
      const slot = must(cache.fringeSprites[lip.slot], 'fringe slot')
      lip.isDynamic = true
      overlayBitmapDraws = 0
      drawDynamicIcicles(overlayCtx, world, snow, cache, false, 2, 1, 1.5)
      expect(overlayBitmapDraws).toBe(1)
      expect(slot.drawnDpr).toBe(1.5)

      lip.melting = true
      lip.progress = 0.5 // bumps slot version so bitmap is cleared
      const cibBeforeMelt = cibCalls
      drawDynamicIcicles(overlayCtx, world, snow, cache, false, 2, 1, 1.5)
      drawDynamicIcicles(overlayCtx, world, snow, cache, false, 2, 1, 1.5)
      await Promise.resolve()
      expect(cibCalls).toBe(cibBeforeMelt)

      // 4. Plain (light winter) never promotes.
      world.plain = true
      forgetStaticIcicles(cache)
      const cibBeforePlain = cibCalls
      drawStaticIcicles(layerCtx, world, cache, false, 1.5, 1000, 700, 0, false)
      await Promise.resolve()
      expect(cibCalls).toBe(cibBeforePlain)

      // 5. Dispose closes every ImageBitmap and clears scratch canvas.
      disposeIcicleSprites(cache)
      expect(createdBitmaps.length).toBeGreaterThan(0)
      expect(createdBitmaps.every(b => b.closed)).toBe(true)
      expect(createdCanvases[0]?.width).toBe(0)
      expect(createdCanvases[0]?.height).toBe(0)
    } finally {
      if (hadDoc) Object.defineProperty(g, 'document', hadDoc)
      else delete g.document
      if (hadCib) Object.defineProperty(g, 'createImageBitmap', hadCib)
      else delete g.createImageBitmap
      if (hadBmp) Object.defineProperty(g, 'ImageBitmap', hadBmp)
      else delete g.ImageBitmap
    }
  })
})
