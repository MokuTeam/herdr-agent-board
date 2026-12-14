// Winter ice (#1197, #1203): ice that grows with how long a session has been cold. A card's ice
// comes from the time it last worked or went to sleep (its activity on the board), not from the time
// the page has been open, so a reload and a second tab show the same ice. Minutes give a thin rime
// line and a few beads, an hour a fringe and the first real icicles, hours a ragged lip and longer
// icicles of mixed sizes, a day a heavy curtain with frost creeping up the card's sides, and days
// leave the card plainly frozen in. Icicles hang in seeded clusters (a few long ones with shorter
// ones beside them) from a continuous ice lip along the bottom edge; in a stack, two long-cold
// cards freeze together with a seam of ice across their gap, and where there is room an icicle
// reaches the card below and fuses into a column. Moves, wakes, swipes and clicks crack the ice:
// long icicles fall and shatter on the drifts, seams and lips chip into shards, short ice melts.
//
// Everything here is pure (no DOM) and all pools are pre-allocated in createIcicleWorld so a
// running frame never allocates. Attached icicles and calm lips live in board content pixels and
// scroll with the cards on a static layer; only swinging, cracking, melting, falling, dripping,
// and shattering pieces draw into the viewport overlay canvas behind the 30 fps gate.

import {
  CARD_EDGE_INSET,
  type CardCol,
  type CardRect,
  CELL,
  heapHeight,
  MASS_LIMIT,
  placeGrain,
  RIDE_RESPONSE,
  type SnowWorld,
} from './snow.ts'

export const ICICLES_KEY = 'board.icicles'
// shortcut: a board of more cold cards than MAX_FRINGES leaves the last ones bare, and one with
// more cards with room below than about MAX_ICICLES / 26 (a card days cold hangs up to MAX_SPECS)
// gives the last ones in page order fewer icicles; raise both when boards of 100+ cards are common
// (each lip is one sprite of about the card's size).
export const MAX_ICICLES = 256
export const MAX_FRINGES = 96
export const MAX_FALLING = 3
export const MAX_SHARDS = 96
export const MAX_DRIPS = 12
export const MAX_SPLASHES = 16
export const MAX_STUCK = 4
export const FAST_GROWTH_SCALE = 60

export const STAR_MIN_SPACE_PX = 24
export const FRINGE_MIN_PX = 2
export const LIP_TOOTH_MAX_PX = 16

export const MIN_FULL_LEN = 10
export const MAX_FULL_LEN = 160
export const MIN_STAR_WIDTH = 3.5
export const MAX_STAR_WIDTH = 14
export const LONG_ICICLE_RATIO = 0.4
// shortcut: a card's specs are one 32-bit mask (specMask), so MAX_SPECS stays at 31 at most; a
// second mask word if a card ever needs more.
export const MAX_SPECS = 28
export const MAX_CLUSTERS = 3

export const CRACK_SHIVER_SEC = 0.25
export const MELT_SHORT_SEC = 0.6
export const GROWTH_TICK_SEC = 0.5

/** The ice's age scale (iceLevel): nothing for the first LEVEL_DELAY_SEC, full at LEVEL_FULL_SEC. */
export const LEVEL_DELAY_SEC = 45
export const LEVEL_TAU_SEC = 180
export const LEVEL_FULL_SEC = 4 * 86_400
/** The ages ?icicles=age gives the cards in turn: 5 min, 1 h, 6 h, 1 d, 3 d. */
export const ICE_REVIEW_AGES_SEC: readonly number[] = [300, 3600, 21_600, 86_400, 259_200]
/** A drop in level this big while a card stays where it is (it worked again) sheds its ice. */
export const WARM_SHED_DROP = 0.25
/** Icicles at least this long (px) crack and fall when their card wakes; shorter ones melt. */
export const WARM_CRACK_MIN_PX = 14
/** After a knock, ice grows back to its age's length over about this long. */
export const REGROW_SEC = 120
/** How long (ms) after the page first lays a card out its ice still appears at once, while the layout settles. */
export const FRESH_CARD_MS = 2500
/**
 * Ice that is simply set to its length (a column's foot on the snow below, an icicle on a page that
 * rests) keeps it while it is less than this off, px: a grain of snow is CELL px, a layout shift one.
 * A page whose toolbar folds as it scrolls measures its cards a rounded pixel up and down, and each
 * icicle a pixel longer or shorter was drawn anew (#1206).
 * shortcut: a foot or a tip may stay under 2 px off its place for good, exact lengths again once
 * the cards are measured without rounding.
 */
export const LENGTH_SLACK_PX = 2
const REGROW_MIN_PX_PER_SEC = 0.12
const LIP_REGROW_PER_SEC = 1 / 90
/** Young ice still drips (water runs down and freezes at the tip); older ice is quiet. */
export const DRIP_LEVEL_MAX = 0.85

/** Seams: two stacked cards this cold (both) freeze together across a gap of at most SEAM_MAX_GAP_PX. */
export const SEAM_LEVEL = 0.68
export const SEAM_MAX_GAP_PX = 16
export const SEAM_REFREEZE_SEC = 30
/** The steps a seam's cover is drawn in (IcicleRenderer.ts): a change within one redraws nothing. */
export const SEAM_STEPS = 12
/** Columns: an icicle of a card this cold fuses with rime on the card below it, within COLUMN_MAX_PX. */
export const COLUMN_LEVEL = 0.6
export const COLUMN_LOWER_LEVEL = 0.5
export const COLUMN_MAX_PX = 96
/**
 * How far a column's foot follows the card below's snow going away (it was frozen into it), px.
 * shortcut: snow more than this deep going at once cracks the column; follow it down to the card's
 * top if drifts melting under columns crack them where they should not.
 */
const COLUMN_FOOT_PX = 18
/** How far apart two cards of a stack may be drawn while riding and still go as one: a rounded px each, px. */
const RIDE_TOGETHER_PX = 2
/** Frost creeps up the card's sides from FROST_LEVEL on, at most FROST_UP_PX high, never inside its padding. */
export const FROST_LEVEL = 0.5
export const FROST_UP_PX = 30
export const FROST_BAND_PX = 4.5
/** The lip's sprite is drawn anew when its level moves by a step of 1 / LIP_STEPS. */
export const LIP_STEPS = 40
/** A device mark (nodes.css .card-device-corner) in a bottom corner: frost stays off it. */
export const MARK_BOTTOM_LEFT = 1
export const MARK_BOTTOM_RIGHT = 2
/** A status line along a side (the device stripe, nodes.css; a waiting card's accent, design-system.css): frost stays off that side. */
export const MARK_SIDE_LEFT = 4
export const MARK_SIDE_RIGHT = 8

export const PENDULUM_DAMPING = 0.8
export const PUSH_WOBBLE_DAMPING = 0.45
export const PENDULUM_RESPONSE = 0.35
export const JOLT_SNAP_PX = 140
export const JOLT_VEL_THRESHOLD = 380

export const GRAVITY = 920
export const DRIP_GRAVITY = 680
export const MAX_HANDOFF_SPEED = 320
export const FREE_SPACE_CLEARANCE = 4
export const MAX_DT = 0.05

export const STICK_MIN_LEN = 30
export const STICK_MAX_ANGLE = 0.42
export const STICK_MIN_HEAP_PX = 8
export const STICK_ODDS = 0.15
export const STUCK_LIFE_SEC = 18
export const WORK_MELT_RATE = 5

/** Cold pace by card state: idle and done cards freeze at full pace, waiting ones a little slower, working ones never. */
export const ICICLE_STATE_RATE: Readonly<Record<CardCol, number>> = {
  done: 1,
  idle: 1,
  ext: 0.9,
  me: 0.8,
  work: 0,
}

const REGROW_COOLDOWN_SEC = 4
const SHARD_MIN = 8
export const SHARD_MAX = 24
const IMPACT_GRAINS_MIN = 6
const IMPACT_GRAINS_MAX = 18
const VIEW_MARGIN_PX = 40
export const HIT_PAD_PX = 8
export const HIT_MIN_WIDTH_PX = 14
export const MIN_HIT_LEN = 3
export const SWIPE_SNAP_SPEED = 250
export const PUSH_SNAP_ANGLE = 0.44
export const SWIPE_MAX_HANDOFF_SPEED = 460
export const FRINGE_CLICK_RADIUS = 16
const SWIPE_MIN_SPEED = 12
const CHIP_SWIPE_MIN_SPEED = 40
const MIN_SWIPE_DT = 0.004
const MAX_SWIPE_DT = 0.5
const FRINGE_BUCKETS = 32
const MAX_ROOM_PX = Math.max(MAX_FULL_LEN, COLUMN_MAX_PX) + 8
const BAND_STAR_H = MAX_ROOM_PX + HIT_PAD_PX
const BAND_FRINGE_H = Math.max(LIP_TOOTH_MAX_PX, SEAM_MAX_GAP_PX) + HIT_PAD_PX
const SWIPE_BAND_X_PAD = Math.ceil(MAX_FULL_LEN * 0.65) + HIT_PAD_PX
const FLIP_BREAK_T = 0.025

/** Default icicles state: on unless explicitly disabled ('0'). */
export function resolveIciclesEnabled(raw: string | null): boolean {
  return raw !== '0'
}

/** True when the URL asks for fast icicle growth (?icicles=fast) for review: the cold counts 60 times over. */
export function isFastIcicles(search: string): boolean {
  if (!search) return false
  return new URLSearchParams(search).get('icicles') === 'fast'
}

const AGE_UNIT_SEC: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 }

/**
 * The cold ages (seconds) a review of the ice gives the cards in turn, by their order on the page:
 * ?icicles=age gives ICE_REVIEW_AGES_SEC, ?icicles=age:1d or ?icicles=age:5m,3d the ones named.
 * Null without the flag or with an age it cannot read.
 */
export function iceReviewAges(search: string): number[] | null {
  if (!search) return null
  const value = new URLSearchParams(search).get('icicles')
  if (value === 'age') return [...ICE_REVIEW_AGES_SEC]
  if (!value?.startsWith('age:')) return null
  const ages: number[] = []
  for (const part of value.slice(4).split(',')) {
    const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(part.trim())
    const unitSec = m ? AGE_UNIT_SEC[m[2] ?? ''] : undefined
    if (!m || unitSec === undefined) return null
    ages.push(Number(m[1]) * unitSec)
  }
  return ages.length > 0 ? ages : null
}

// ------------------------------------------------------------------ deterministic seeds

const unit = (h: number): number => h / 0x100000000

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mix(a: number, b: number): number {
  let h = (a ^ Math.imul(b + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  return (h ^ (h >>> 16)) >>> 0
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

/** 0 below `lo`, 1 above `hi`, a smooth S between. */
export function smoothstep(lo: number, hi: number, x: number): number {
  const t = clamp((x - lo) / (hi - lo), 0, 1)
  return t * t * (3 - 2 * t)
}

/** The seed a card's ice is laid out by (its clusters, lip teeth and seams): the same on every page. */
export function iceSeed(cardId: string): number {
  return hashString(cardId)
}

// ------------------------------------------------------------------ how cold, how much ice

/**
 * How much ice `coldSec` seconds of cold give, 0..1, on a log scale tuned by eye: about 0.12 at
 * 5 min, 0.4 at 1 h, 0.63 at 6 h, 0.82 at 1 d, 0.96 at 3 d, and 1 from LEVEL_FULL_SEC on.
 */
export function iceLevel(coldSec: number): number {
  const a = coldSec - LEVEL_DELAY_SEC
  if (!(a > 0)) return 0
  return Math.min(1, Math.log1p(a / LEVEL_TAU_SEC) / Math.log1p(LEVEL_FULL_SEC / LEVEL_TAU_SEC))
}

/**
 * How frozen a card in column `col` is at `nowMs` when it has been cold since `coldMs` (the time it
 * last worked or went to sleep). Working cards, and a time not known (0, NaN): 0.
 */
export function coldLevel(col: CardCol, coldMs: number, nowMs: number, scale = 1): number {
  const pace = ICICLE_STATE_RATE[col]
  if (pace <= 0) return 0
  if (!(coldMs > 0) || !Number.isFinite(coldMs)) return 0
  return iceLevel((Math.max(0, nowMs - coldMs) / 1000) * pace * scale)
}

/** The lip's thickness under a card at `level`, px: a hairline of rime first, a heavy ledge at last. */
export function lipThickness(level: number): number {
  return level <= 0.02 ? 0 : 0.8 + 4.2 * smoothstep(0.03, 0.95, level)
}

/** The longest tooth the lip grows at `level`, px, within `cap` px of room below the card. */
export function lipToothLength(level: number, cap: number): number {
  if (level < 0.08) return 0
  return Math.max(0, Math.min(cap, 2 + (LIP_TOOTH_MAX_PX - 2) * smoothstep(0.08, 1, level)))
}

/** How far frost has crept up the card's sides at `level`, 0..1. */
export function frostAmount(level: number): number {
  return smoothstep(FROST_LEVEL, 0.97, level)
}

/** How much of a seam's width two stacked cards at levels `a` and `b` freeze across, 0..1. */
export function seamCover(a: number, b: number): number {
  const m = a < b ? a : b
  return m < SEAM_LEVEL ? 0 : 0.3 + 0.7 * smoothstep(SEAM_LEVEL, 1, m)
}

/** The seam the ice of `w` wants between two such cards: none in the light winter. */
function seamWanted(w: IcicleWorld, a: number, b: number): number {
  return w.plain ? 0 : seamCover(a, b)
}

// ------------------------------------------------------------------ clusters and icicle specs

/** Where a card's ice gathers: up to MAX_CLUSTERS centres (px from its left edge) and their weights. */
export interface ClusterLayout {
  count: number
  x: Float64Array
  weight: Float64Array
}

export function createClusterLayout(): ClusterLayout {
  return { count: 0, x: new Float64Array(MAX_CLUSTERS), weight: new Float64Array(MAX_CLUSTERS) }
}

/**
 * Seeded, unevenly spaced cluster centres along a card of `cardWidth`: one or two on narrow
 * cards, up to three on wide ones, the first the heaviest. Fills `out` without allocating.
 */
export function layoutClusters(seed: number, cardWidth: number, out: ClusterLayout): number {
  const margin = CARD_EDGE_INSET + 6
  const usable = cardWidth - margin * 2
  out.count = 0
  if (usable < 28) return 0
  const want = usable < 130 ? 1 : usable < 210 ? 2 : 2 + (unit(mix(seed, 3)) < 0.55 ? 1 : 0)
  const minSep = Math.min(62, (usable / want) * 0.62)
  for (let tries = 0; out.count < want && tries < 32; tries++) {
    const x = margin + 4 + unit(mix(seed, 40 + tries)) * (usable - 8)
    let ok = true
    for (let i = 0; i < out.count; i++) {
      if (Math.abs((out.x[i] as number) - x) < minSep) {
        ok = false
        break
      }
    }
    if (!ok) continue
    out.x[out.count] = x
    out.weight[out.count] = out.count === 0 ? 1 : 0.55 + 0.35 * unit(mix(seed, 70 + out.count))
    out.count++
  }
  return out.count
}

export interface IcicleSpec {
  /** Its root, px from the card's left edge. */
  offsetX: number
  /** Its length at full cold, px (room below cuts it shorter, or makes a column of it). */
  fullLength: number
  baseWidth: number
  /** The level it starts to show at. */
  threshold: number
  /** How far its tip leans sideways, as a share of its length. */
  lean: number
  /** 0 for a cluster's long main icicle, 1 for its twins, 2.. for the shorter ones beside it, 9 for the curtain. */
  rank: number
  seed: number
}

const specClusters = createClusterLayout()

/**
 * Deterministic icicles of a card with room below (`freeSpace` px, unbounded when not given):
 * a long main icicle at each cluster centre, up to two twins fused to its root into one fat one on
 * the heavier clusters, two to five shorter ones beside it leaning outward, each showing from its
 * own level on, and later icicles of every length between the clusters that close them into a
 * curtain. Mains come first. None with less room than STAR_MIN_SPACE_PX: tight gaps get the lip alone.
 */
export function seedSpecsForCard(cardId: string, cardWidth: number, freeSpace?: number): IcicleSpec[] {
  if ((freeSpace ?? Infinity) < STAR_MIN_SPACE_PX) return []
  const salt = iceSeed(cardId)
  const n = layoutClusters(salt, cardWidth, specClusters)
  const lo = CARD_EDGE_INSET + 6
  const hi = cardWidth - CARD_EDGE_INSET - 6
  const specs: IcicleSpec[] = []
  const far = (x: number, min = 3.2): boolean => {
    for (const s of specs) if (Math.abs(s.offsetX - x) < min) return false
    return true
  }
  for (let c = 0; c < n; c++) {
    const cx = specClusters.x[c] as number
    const weight = specClusters.weight[c] as number
    const seed = mix(salt, 10 + c * 17)
    const fullLength = clamp((80 + unit(mix(seed, 1)) * 88) * (0.64 + 0.36 * weight), MIN_FULL_LEN, MAX_FULL_LEN)
    const lenT = (fullLength - MIN_FULL_LEN) / (MAX_FULL_LEN - MIN_FULL_LEN)
    specs.push({
      offsetX: clamp(cx + (unit(mix(seed, 5)) - 0.5) * 4, lo, hi),
      fullLength,
      baseWidth: clamp(6 + lenT * 7.4 + (unit(mix(seed, 2)) - 0.5) * 1.4, MIN_STAR_WIDTH, MAX_STAR_WIDTH),
      threshold: 0.2 + unit(mix(seed, 3)) * 0.07 + (1 - weight) * 0.1,
      lean: (unit(mix(seed, 4)) - 0.5) * 0.08,
      rank: 0,
      seed,
    })
  }
  for (let c = 0; c < n && specs.length < MAX_SPECS; c++) {
    const main = specs[c]
    if (!main) continue
    const weight = specClusters.weight[c] as number
    const salt2 = mix(main.seed, 50)
    // Heavier clusters: one or two twins hang so close to the main that their roots fuse into one fat icicle.
    const twins = weight > 0.8 ? 2 : weight > 0.62 ? 1 : 0
    for (let t = 0; t < twins && specs.length < MAX_SPECS; t++) {
      const seed = mix(salt2, 90 + t)
      const x = main.offsetX + (t === 0 ? 1 : -1) * (2.6 + unit(mix(seed, 1)) * 1.6)
      if (x < lo || x > hi || !far(x, 2.4)) continue
      const fullLength = clamp(main.fullLength * (0.5 + 0.3 * unit(mix(seed, 2))), MIN_FULL_LEN, MAX_FULL_LEN)
      specs.push({
        offsetX: x,
        fullLength,
        baseWidth: clamp(main.baseWidth * (0.7 + 0.15 * unit(mix(seed, 3))), MIN_STAR_WIDTH, MAX_STAR_WIDTH),
        threshold: Math.min(0.9, main.threshold + 0.03 + unit(mix(seed, 4)) * 0.05),
        lean: (t === 0 ? 1 : -1) * (0.015 + unit(mix(seed, 5)) * 0.03),
        rank: 1,
        seed,
      })
    }
    const count = 2 + Math.min(3, Math.floor(weight * 2.6 + unit(mix(salt2, 1)) * 1.6))
    let side = unit(mix(salt2, 2)) < 0.5 ? -1 : 1
    for (let k = 1; k <= count && specs.length < MAX_SPECS; k++) {
      const seed = mix(salt2, 10 + k)
      const u = unit(mix(seed, 1))
      const dist = 6 + Math.ceil(k / 2) * 5.5 + u * 4
      const x = main.offsetX + side * dist
      side = -side
      if (x < lo || x > hi || !far(x)) continue
      const fullLength = clamp(
        main.fullLength * (0.7 - 0.09 * k + (unit(mix(seed, 2)) - 0.5) * 0.34),
        MIN_FULL_LEN,
        main.fullLength * 0.82,
      )
      const lenT = (fullLength - MIN_FULL_LEN) / (MAX_FULL_LEN - MIN_FULL_LEN)
      specs.push({
        offsetX: x,
        fullLength,
        baseWidth: clamp(4 + lenT * 6.4 + (unit(mix(seed, 3)) - 0.5), MIN_STAR_WIDTH, MAX_STAR_WIDTH - 1),
        threshold: Math.min(0.9, main.threshold + 0.05 + 0.06 * k + unit(mix(seed, 4)) * 0.07),
        lean: -side * (0.02 + unit(mix(seed, 5)) * 0.06),
        rank: 1 + k,
        seed,
      })
    }
  }
  // From about six hours on: icicles of every length, most of them short, fill the stretches
  // between the clusters into a curtain.
  const room = Math.max(0, MAX_SPECS - specs.length)
  const slots = Math.min(room, Math.floor((hi - lo) / 15))
  for (let k = 0; k < slots; k++) {
    const seed = mix(salt, 300 + k)
    const x = lo + ((hi - lo) * (k + 0.2 + 0.6 * unit(mix(seed, 1)))) / slots
    if (!far(x) || !farFromMains(specs, n, x)) continue
    const fullLength = MIN_FULL_LEN + unit(mix(seed, 2)) ** 1.7 * 58
    const lenT = (fullLength - MIN_FULL_LEN) / (MAX_FULL_LEN - MIN_FULL_LEN)
    specs.push({
      offsetX: x,
      fullLength,
      baseWidth: clamp(3.4 + lenT * 6 + unit(mix(seed, 3)) * 1.6, MIN_STAR_WIDTH, MAX_STAR_WIDTH - 2),
      threshold: 0.5 + unit(mix(seed, 4)) * 0.32,
      lean: (unit(mix(seed, 5)) - 0.5) * 0.06,
      rank: 9,
      seed,
    })
  }
  return specs
}

/** Whether `x` is clear of the first `mains` specs' clusters, so the curtain fills between them. */
function farFromMains(specs: readonly IcicleSpec[], mains: number, x: number): boolean {
  for (let i = 0; i < mains; i++) {
    const s = specs[i]
    if (s && Math.abs(s.offsetX - x) < 16) return false
  }
  return true
}

/** An icicle's length at `level`, px, before room below cuts it: none below its threshold. */
export function icicleLength(spec: { fullLength: number; threshold: number }, level: number): number {
  if (level <= spec.threshold) return 0
  const u = Math.min(1, (level - spec.threshold) / (1 - spec.threshold))
  return spec.fullLength * u ** 0.75
}

// ------------------------------------------------------------------ world & pre-allocated pools

export type IciclePhase = 'attached' | 'cracking' | 'melting'
export type SurfaceKind = 'heap' | 'card' | 'floor' | 'viewBottom'

export interface Icicle {
  active: boolean
  slot: number
  id: string
  cardId: string
  col: CardCol
  seed: number
  offsetX: number
  rootX: number
  rootY: number
  drawX: number
  drawY: number
  length: number
  /** Its length at full cold (IcicleSpec.fullLength), px. */
  fullLength: number
  baseWidth: number
  threshold: number
  lean: number
  /** Its spec on the card (TrackedCard.specs, specMask). */
  spec: number
  /** Fused with rime on the card below (columnBelow): it reaches that card's top or the snow on it. */
  column: boolean
  columnBelow: string
  phase: IciclePhase
  crackTimer: number
  meltAge: number
  meltDuration: number
  meltStartLen: number
  meltDropsLeft: number
  swingAngle: number
  swingVel: number
  swingSign: number
  dripCooldown: number
  glintCooldown: number
  glintProgress: number
  regrowCooldown: number
  drawnLen: number
  isDynamic: boolean
  pushWobble: boolean
}

/**
 * A card's ice lip: the ledge along its bottom edge with its short teeth and beads, the frost on its
 * sides, and the seam that freezes it to the card under it in a stack. Spans the card's full width
 * from its left edge (rootX), with the bottom edge at rootY.
 */
export interface FrostFringe {
  active: boolean
  slot: number
  cardId: string
  col: CardCol
  seed: number
  rootX: number
  rootY: number
  drawX: number
  drawY: number
  width: number
  cardH: number
  /** The longest tooth room below allows (a tight gap keeps them short), px. */
  maxToothPx: number
  /** The level the lip is drawn at, 0..1: it follows the card's level, melts on work. */
  progress: number
  /** The seam to the card under it (seamBelow, seamGap px down), 0..1 of its age's cover. */
  seam: number
  seamGap: number
  seamBelow: string
  /** Where the card under it starts and ends, px from its own left edge: the seam keeps within both. */
  seamFrom: number
  seamTo: number
  seamCooldown: number
  /** Device marks in its bottom corners and status lines along its sides (MARK_*) its frost keeps off. */
  mark: number
  melting: boolean
  meltAge: number
  meltStart: number
  isDynamic: boolean
  chipMask: number
  regrowCooldown: number
  chipRegrowAcc: number
}

export interface FallingIcicle {
  active: boolean
  seed: number
  cx: number
  cy: number
  vx: number
  vy: number
  angle: number
  angularVel: number
  length: number
  baseWidth: number
  lean: number
  originBottomY: number
  age: number
}

export interface IceShard {
  active: boolean
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  angularVel: number
  size: number
  shapeId: number
  age: number
  life: number
  bouncesLeft: number
  surfaceY: number
}

export interface WaterDrip {
  active: boolean
  icicleSlot: number
  x: number
  y: number
  vy: number
  phase: 'swell' | 'fall'
  age: number
  swellDuration: number
  radius: number
  originBottomY: number
}

export interface DripSplash {
  active: boolean
  x: number
  y: number
  age: number
  life: number
  seed: number
}

export interface StuckIcicle {
  active: boolean
  seed: number
  x: number
  y: number
  angle: number
  length: number
  baseWidth: number
  age: number
  life: number
}

export interface TrackedCard {
  id: string
  col: CardCol
  left: number
  top: number
  width: number
  height: number
  bottom: number
  order: number
  rideFromX: number
  rideFromY: number
  rideT: number
  offsetX: number
  offsetY: number
  velX: number
  velY: number
  accX: number
  accY: number
  riding: boolean
  icicleHead: number
  fringeSlot: number
  /** When it went cold (ms; when the page first saw it, its age not known); its level now (coldLevel). */
  cold: number
  level: number
  /** Room below it for icicles (cardFreeRoom), px. */
  room: number
  specs: IcicleSpec[]
  /** Which of its specs have an icicle in the pool, a bit each. */
  specMask: number
  mark: number
  /** When the ice first saw it (the world's clock, ms): ice that fits it in its first moments is simply there. */
  seenAt: number
}

export interface SurfaceHit {
  surfaceY: number
  kind: SurfaceKind
  heapDepthPx: number
  /** The card it is the top of (or the snow on), '' for the floor and the view's bottom. */
  cardId: string
}

const BUCKET_PX = 160
const BUCKET_COUNT = 32

export interface IcicleWorld {
  icicles: Icicle[]
  fringes: FrostFringe[]
  falling: FallingIcicle[]
  shards: IceShard[]
  drips: WaterDrip[]
  splashes: DripSplash[]
  stuck: StuckIcicle[]
  aliveCount: number
  fringeCount: number
  fallingCount: number
  shardCount: number
  dripCount: number
  splashCount: number
  stuckCount: number
  growthAcc: number
  growthScale: number
  /** The clock the cards' cold is read against (ms): set by syncIcicles and by the host each frame. */
  nowMs: number
  /** The cards' corner radius (px), which lips hug and frost stays inside. */
  cornerPx: number
  still: boolean
  /** The light winter (#1206): no seams between cards and no frost up their sides, on ice that stands still. */
  plain: boolean
  staticDirty: boolean
  cards: TrackedCard[]
  cardById: Map<string, TrackedCard>
  /** Horizontal spatial buckets sorted by `top` ascending, matching `bucketsCardsRef`. */
  buckets: TrackedCard[][]
  bucketsCardsRef: TrackedCard[] | null
  hasRiding: boolean
  icicleNext: Int16Array
  surfaceHit: SurfaceHit
}

function makeIcicleSlot(slot: number): Icicle {
  return {
    active: false,
    slot,
    id: '',
    cardId: '',
    col: 'idle',
    seed: 0,
    offsetX: 0,
    rootX: 0,
    rootY: 0,
    drawX: 0,
    drawY: 0,
    length: 0,
    fullLength: MIN_FULL_LEN,
    baseWidth: MIN_STAR_WIDTH,
    threshold: 0,
    lean: 0,
    spec: -1,
    column: false,
    columnBelow: '',
    phase: 'attached',
    crackTimer: 0,
    meltAge: 0,
    meltDuration: MELT_SHORT_SEC,
    meltStartLen: 0,
    meltDropsLeft: 0,
    swingAngle: 0,
    swingVel: 0,
    swingSign: 1,
    dripCooldown: 25,
    glintCooldown: 20,
    glintProgress: 0,
    regrowCooldown: 0,
    drawnLen: -1,
    isDynamic: false,
    pushWobble: false,
  }
}

function makeFringeSlot(slot: number): FrostFringe {
  return {
    active: false,
    slot,
    cardId: '',
    col: 'idle',
    seed: 0,
    rootX: 0,
    rootY: 0,
    drawX: 0,
    drawY: 0,
    width: 0,
    cardH: 0,
    maxToothPx: 5,
    progress: 0,
    seam: 0,
    seamGap: 0,
    seamBelow: '',
    seamFrom: 0,
    seamTo: 0,
    seamCooldown: 0,
    mark: 0,
    melting: false,
    meltAge: 0,
    meltStart: 0,
    isDynamic: false,
    chipMask: 0,
    regrowCooldown: 0,
    chipRegrowAcc: 0,
  }
}

function makeFallingSlot(): FallingIcicle {
  return {
    active: false,
    seed: 0,
    cx: 0,
    cy: 0,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVel: 0,
    length: 0,
    baseWidth: 0,
    lean: 0,
    originBottomY: 0,
    age: 0,
  }
}

function makeShardSlot(): IceShard {
  return {
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVel: 0,
    size: 2,
    shapeId: 0,
    age: 0,
    life: 1,
    bouncesLeft: 1,
    surfaceY: 0,
  }
}

function makeDripSlot(): WaterDrip {
  return {
    active: false,
    icicleSlot: -1,
    x: 0,
    y: 0,
    vy: 0,
    phase: 'swell',
    age: 0,
    swellDuration: 0.45,
    radius: 1.5,
    originBottomY: 0,
  }
}

function makeSplashSlot(): DripSplash {
  return { active: false, x: 0, y: 0, age: 0, life: 0.3, seed: 0 }
}

function makeStuckSlot(): StuckIcicle {
  return { active: false, seed: 0, x: 0, y: 0, angle: 0, length: 0, baseWidth: 0, age: 0, life: STUCK_LIFE_SEC }
}

export function createIcicleWorld(opts?: {
  growthScale?: number | undefined
  still?: boolean | undefined
  plain?: boolean | undefined
}): IcicleWorld {
  const icicles: Icicle[] = []
  for (let i = 0; i < MAX_ICICLES; i++) icicles.push(makeIcicleSlot(i))
  const fringes: FrostFringe[] = []
  for (let i = 0; i < MAX_FRINGES; i++) fringes.push(makeFringeSlot(i))
  const falling: FallingIcicle[] = []
  for (let i = 0; i < MAX_FALLING; i++) falling.push(makeFallingSlot())
  const shards: IceShard[] = []
  for (let i = 0; i < MAX_SHARDS; i++) shards.push(makeShardSlot())
  const drips: WaterDrip[] = []
  for (let i = 0; i < MAX_DRIPS; i++) drips.push(makeDripSlot())
  const splashes: DripSplash[] = []
  for (let i = 0; i < MAX_SPLASHES; i++) splashes.push(makeSplashSlot())
  const stuck: StuckIcicle[] = []
  for (let i = 0; i < MAX_STUCK; i++) stuck.push(makeStuckSlot())

  const buckets: TrackedCard[][] = []
  for (let i = 0; i < BUCKET_COUNT; i++) buckets.push([])

  return {
    icicles,
    fringes,
    falling,
    shards,
    drips,
    splashes,
    stuck,
    aliveCount: 0,
    fringeCount: 0,
    fallingCount: 0,
    shardCount: 0,
    dripCount: 0,
    splashCount: 0,
    stuckCount: 0,
    growthAcc: 0,
    growthScale: Math.max(0.1, opts?.growthScale ?? 1),
    nowMs: 0,
    cornerPx: 8,
    still: opts?.still ?? false,
    plain: opts?.plain ?? false,
    staticDirty: false,
    cards: [],
    cardById: new Map(),
    buckets,
    bucketsCardsRef: null,
    hasRiding: false,
    icicleNext: new Int16Array(MAX_ICICLES).fill(-1),
    surfaceHit: { surfaceY: Infinity, kind: 'viewBottom', heapDepthPx: 0, cardId: '' },
  }
}

function at<T>(arr: readonly T[], index: number): T | undefined {
  return arr[index]
}

/** Clears all dynamic animations (falling, shards, drips, splashes, swings) while preserving settled icicles. */
export function clearDynamicIcicles(w: IcicleWorld): void {
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = at(w.falling, i)
    if (f) f.active = false
  }
  w.fallingCount = 0
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = at(w.shards, i)
    if (s) s.active = false
  }
  w.shardCount = 0
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = at(w.drips, i)
    if (d) d.active = false
  }
  w.dripCount = 0
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = at(w.splashes, i)
    if (sp) sp.active = false
  }
  w.splashCount = 0
  let dirty = false
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (!ic?.active) continue
    ic.swingAngle = 0
    ic.swingVel = 0
    ic.pushWobble = false
    ic.glintProgress = 0
    ic.drawX = ic.rootX
    ic.drawY = ic.rootY
    if (ic.phase === 'melting') {
      ic.active = false
      w.aliveCount = Math.max(0, w.aliveCount - 1)
      dirty = true
    } else if (ic.phase === 'cracking') {
      ic.phase = 'attached'
      ic.crackTimer = 0
      dirty = true
    }
    if (ic.isDynamic) {
      ic.isDynamic = false
      dirty = true
    }
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (!fr?.active) continue
    fr.drawX = fr.rootX
    fr.drawY = fr.rootY
    if (fr.melting) {
      fr.melting = false
      fr.progress = 0
      fr.chipMask = 0
      fr.regrowCooldown = 0
      fr.chipRegrowAcc = 0
      dirty = true
    }
    if (fr.isDynamic) {
      fr.isDynamic = false
      dirty = true
    }
  }
  if (dirty) w.staticDirty = true
}

/** Whether any dynamic motion needs to draw into the viewport overlay right now. */
export function iciclesHasDynamic(w: IcicleWorld): boolean {
  if (w.fallingCount > 0 || w.shardCount > 0 || w.dripCount > 0 || w.splashCount > 0) return true
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (ic?.active && (ic.isDynamic || ic.glintProgress > 0)) return true
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (fr?.active && fr.isDynamic) return true
  }
  return false
}

/** Whether any falling icicles, shards, drips, or snapping icicles are still mid-flight. */
export function iciclesInFlight(w: IcicleWorld): boolean {
  if (w.fallingCount > 0 || w.shardCount > 0 || w.dripCount > 0 || w.splashCount > 0) return true
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (ic?.active && (ic.phase !== 'attached' || Math.abs(ic.swingAngle) > 0.008 || Math.abs(ic.swingVel) > 0.05)) {
      return true
    }
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (fr?.active && fr.melting) return true
  }
  return false
}

// ------------------------------------------------------------------ surface & free-space lookup

function heapColumnAt(snow: SnowWorld, id: string, xPx: number): number {
  const ledge = snow.ledges.get(id)
  if (!ledge?.solid || snow.cols === 0) return 0
  const gx = clamp(Math.floor(xPx / CELL), ledge.x0, ledge.x1 - 1)
  return heapHeight(snow, ledge, gx) * CELL
}

/** Binary search for first card with `c.top >= targetTop` in a `top`-ascending list. */
function lowerBoundTop(list: readonly TrackedCard[], targetTop: number): number {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((list[mid] as TrackedCard).top < targetTop) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Physical obstacle surface strictly below `rootYPx` at `xPx` (cards/heaps and floor drift).
 * Unlike `surfaceBelow`, this ignores the viewport bottom so cards below the initial scroll fold
 * still grow full icicles cleanly.
 */
function physicalSurfaceBelow(w: IcicleWorld, snow: SnowWorld, xPx: number, rootYPx: number): SurfaceHit {
  const hit = w.surfaceHit
  let bestY = Infinity
  let bestKind: SurfaceKind = 'viewBottom'
  let bestHeap = 0
  let bestCard = ''

  const indexed = w.bucketsCardsRef === w.cards
  const list = indexed ? (w.buckets[clamp(Math.floor(xPx / BUCKET_PX), 0, BUCKET_COUNT - 1)] as TrackedCard[]) : w.cards
  const minTop = rootYPx - 2
  const start = indexed ? lowerBoundTop(list, minTop) : 0

  for (let i = start; i < list.length; i++) {
    const c = list[i]
    if (!c) continue
    if (c.top < minTop) continue
    // At rest (`!hasRiding`), cardVisualTop === c.top and max heap height < 64 px, so lower cards cannot beat bestY.
    if (indexed && !w.hasRiding && bestY < Infinity && c.top - 64 >= bestY) break
    if (xPx < c.left || xPx > c.left + c.width) continue
    const cardVisualTop = c.top + c.offsetY
    const hPx = heapColumnAt(snow, c.id, xPx)
    const sy = cardVisualTop - hPx
    if (sy >= minTop && sy < bestY) {
      bestY = sy
      bestKind = hPx >= 2 ? 'heap' : 'card'
      bestHeap = hPx
      bestCard = c.id
    }
  }

  if (snow.floor?.solid && snow.cols > 0) {
    const gx = clamp(Math.floor(xPx / CELL), snow.floor.x0, snow.floor.x1 - 1)
    const floorBaseY = snow.floor.row * CELL
    const hPx = heapHeight(snow, snow.floor, gx) * CELL
    const sy = floorBaseY - hPx
    if (sy >= rootYPx - 2 && sy < bestY) {
      bestY = sy
      bestKind = 'floor'
      bestHeap = hPx
      bestCard = ''
    }
  }

  hit.surfaceY = bestY
  hit.kind = bestKind
  hit.heapDepthPx = bestHeap
  hit.cardId = bestCard
  return hit
}

/**
 * Finds the nearest impact surface below `startYPx` at horizontal coordinate `xPx`:
 * a card's heap or top edge, the floor drift below, or the bottom of the viewport.
 */
export function surfaceBelow(w: IcicleWorld, snow: SnowWorld, xPx: number, startYPx: number): SurfaceHit {
  const hit = physicalSurfaceBelow(w, snow, xPx, startYPx)
  if (snow.height > 0) {
    const viewBottom = snow.viewY + snow.height
    if (viewBottom >= startYPx - 2 && viewBottom < hit.surfaceY) {
      hit.surfaceY = viewBottom
      hit.kind = 'viewBottom'
      hit.heapDepthPx = 0
      hit.cardId = ''
    }
  }
  return hit
}

/**
 * Free vertical room below a single horizontal point on a card, ignoring viewport fold. What it hit
 * stays in `w.surfaceHit` (surfaceY Infinity when nothing is below).
 */
function freeSpaceUnder(w: IcicleWorld, snow: SnowWorld, xPx: number, rootYPx: number): number {
  const hit = physicalSurfaceBelow(w, snow, xPx, rootYPx + 1)
  if (!Number.isFinite(hit.surfaceY)) return MAX_ROOM_PX
  return Math.max(0, hit.surfaceY - rootYPx - FREE_SPACE_CLEARANCE)
}

/**
 * Physical vertical room under a card across left/center/right probes, used to decide between
 * star icicles (>= 24 px) and tight-gap frost fringe (< 24 px).
 */
function cardFreeRoom(w: IcicleWorld, snow: SnowWorld, card: TrackedCard): number {
  const inset = Math.min(card.width * 0.25, CARD_EDGE_INSET + 12)
  const a = freeSpaceUnder(w, snow, card.left + inset, card.bottom)
  const b = freeSpaceUnder(w, snow, card.left + card.width * 0.5, card.bottom)
  const c = freeSpaceUnder(w, snow, card.left + card.width - inset, card.bottom)
  return Math.min(a, b, c)
}

function rawGapUnder(w: IcicleWorld, snow: SnowWorld, card: TrackedCard): number {
  const hit = physicalSurfaceBelow(w, snow, card.left + card.width * 0.5, card.bottom + 1)
  if (!Number.isFinite(hit.surfaceY)) return LIP_TOOTH_MAX_PX + 2
  return Math.max(0, hit.surfaceY - card.bottom)
}

// ------------------------------------------------------------------ shatter & impacts

function scatterImpactGrains(snow: SnowWorld, xPx: number, surfaceY: number, length: number, rand: () => number): void {
  if (snow.cols === 0 || snow.rows === 0) return
  const count = Math.round(
    IMPACT_GRAINS_MIN + clamp(length / MAX_FULL_LEN, 0, 1) * (IMPACT_GRAINS_MAX - IMPACT_GRAINS_MIN),
  )
  const gxCenter = Math.floor(xPx / CELL)
  const gyBase = Math.floor(surfaceY / CELL) - 1
  for (let n = 0; n < count; n++) {
    const gx = gxCenter + Math.round((rand() - 0.5) * 8)
    const gy = gyBase - ((rand() * 3) | 0)
    if (gy < 0) continue
    placeGrain(snow, gx, gy, 180 + ((rand() * 75) | 0))
  }
}

function spawnShards(
  w: IcicleWorld,
  xPx: number,
  surfaceY: number,
  length: number,
  vxBase: number,
  rand: () => number,
): void {
  const want = Math.round(SHARD_MIN + clamp(length / MAX_FULL_LEN, 0, 1) * (SHARD_MAX - SHARD_MIN))
  const room = MAX_SHARDS - w.shardCount
  const count = Math.min(want, room)
  let slot = 0
  for (let n = 0; n < count; n++) {
    while (slot < MAX_SHARDS && w.shards[slot]?.active) slot++
    const s = w.shards[slot]
    if (!s) break
    const spread = (rand() - 0.5) * 2
    s.active = true
    s.x = xPx + spread * 4
    s.y = surfaceY - 2 - rand() * 3
    s.vx = vxBase * 0.25 + spread * (45 + rand() * 115)
    s.vy = -(75 + rand() * 145)
    s.angle = rand() * Math.PI * 2
    s.angularVel = (rand() - 0.5) * 18
    s.size = 1.6 + rand() * 3.1
    s.shapeId = (rand() * 8) | 0
    s.age = 0
    s.life = 0.78 + rand() * 0.42
    s.bouncesLeft = rand() < 0.45 ? 2 : 1
    s.surfaceY = surfaceY
    w.shardCount++
    slot++
  }
}

function spawnStuck(
  w: IcicleWorld,
  xPx: number,
  surfaceY: number,
  angle: number,
  length: number,
  baseWidth: number,
  seed: number,
): boolean {
  if (w.stuckCount >= MAX_STUCK) return false
  for (let i = 0; i < MAX_STUCK; i++) {
    const st = w.stuck[i]
    if (!st || st.active) continue
    st.active = true
    st.seed = seed
    st.x = xPx
    st.y = surfaceY
    st.angle = clamp(angle, -STICK_MAX_ANGLE, STICK_MAX_ANGLE)
    st.length = length
    st.baseWidth = baseWidth
    st.age = 0
    st.life = STUCK_LIFE_SEC
    w.stuckCount++
    w.staticDirty = true
    return true
  }
  return false
}

function shatterAt(
  w: IcicleWorld,
  snow: SnowWorld,
  xPx: number,
  surfaceY: number,
  kind: SurfaceKind,
  heapDepthPx: number,
  length: number,
  baseWidth: number,
  angle: number,
  vx: number,
  seed: number,
  rand: () => number,
): boolean {
  const canStick =
    (kind === 'heap' || kind === 'floor') &&
    length >= STICK_MIN_LEN &&
    Math.abs(angle) <= STICK_MAX_ANGLE &&
    heapDepthPx >= STICK_MIN_HEAP_PX &&
    w.stuckCount < MAX_STUCK &&
    rand() < STICK_ODDS
  if (canStick && spawnStuck(w, xPx, surfaceY, angle, length, baseWidth, seed)) {
    scatterImpactGrains(snow, xPx, surfaceY, length * 0.4, rand)
    return false
  }
  spawnShards(w, xPx, surfaceY, length, vx, rand)
  if (kind !== 'viewBottom') scatterImpactGrains(snow, xPx, surfaceY, length, rand)
  return true
}

function spawnChipShards(
  w: IcicleWorld,
  xPx: number,
  yPx: number,
  countWant: number,
  vxBase: number,
  vyBase: number,
  surfaceY: number,
  rand: () => number,
): void {
  const room = MAX_SHARDS - w.shardCount
  const count = Math.min(countWant, room)
  if (count <= 0) return
  let slot = 0
  for (let n = 0; n < count; n++) {
    while (slot < MAX_SHARDS && w.shards[slot]?.active) slot++
    const s = w.shards[slot]
    if (!s) break
    const spread = (rand() - 0.5) * 2
    s.active = true
    s.x = xPx + spread * 4
    s.y = yPx + (rand() - 0.5) * 4
    s.vx = clamp(vxBase * 0.45, -240, 240) + spread * (45 + rand() * 55)
    s.vy = clamp(vyBase * 0.25, -120, 80) - (35 + rand() * 75)
    s.angle = rand() * Math.PI * 2
    s.angularVel = (rand() - 0.5) * 18
    s.size = 1.2 + rand() * 1.8
    s.shapeId = (rand() * 8) | 0
    s.age = 0
    s.life = 0.55 + rand() * 0.35
    s.bouncesLeft = 1
    s.surfaceY = surfaceY
    w.shardCount++
    slot++
  }
}

function snapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  ic: Icicle,
  vx: number,
  vy: number,
  rand: () => number,
  deactivate = false,
  angularVel?: number,
  maxSpeed = MAX_HANDOFF_SPEED,
  crumbleInPlace = false,
): number {
  const len = ic.length
  const bw = ic.baseWidth
  const seed = ic.seed
  const lean = ic.lean
  const angle = ic.swingAngle
  const cx = ic.drawX - Math.sin(angle) * (len * 0.5)
  const cy = ic.drawY + Math.cos(angle) * (len * 0.5)
  const rootY = ic.drawY

  if (deactivate) {
    ic.active = false
    ic.isDynamic = false
    ic.pushWobble = false
    w.aliveCount = Math.max(0, w.aliveCount - 1)
  } else {
    ic.length = 2
    ic.column = false
    ic.columnBelow = ''
    ic.phase = 'attached'
    ic.crackTimer = 0
    ic.swingAngle = 0
    ic.swingVel = 0
    ic.pushWobble = false
    ic.glintProgress = 0
    ic.regrowCooldown = REGROW_COOLDOWN_SEC
    ic.drawnLen = -1
    ic.isDynamic = false
  }
  w.staticDirty = true

  // Clear any swelling drop tied to this slot.
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (d?.active && d.icicleSlot === ic.slot && d.phase === 'swell') {
      d.active = false
      w.dripCount = Math.max(0, w.dripCount - 1)
    }
  }

  if (len < 4) return 0

  if (w.fallingCount < MAX_FALLING) {
    for (let i = 0; i < MAX_FALLING; i++) {
      const f = w.falling[i]
      if (!f || f.active) continue
      const u = unit(mix(seed, (len * 100) | 0))
      f.active = true
      f.seed = seed
      f.cx = cx
      f.cy = cy
      f.vx = clamp(vx + (angularVel === undefined ? (u - 0.5) * 18 : 0), -maxSpeed, maxSpeed)
      f.vy = clamp(vy, angularVel === undefined ? -140 : -180, maxSpeed)
      f.angle = angle + (u - 0.5) * 0.14
      f.angularVel = angularVel ?? (u < 0.5 ? -1 : 1) * (1.2 + unit(mix(seed, 7)) * 1.9)
      f.length = len
      f.baseWidth = bw
      f.lean = lean
      f.originBottomY = rootY
      f.age = 0
      w.fallingCount++
      return 0
    }
  }

  // Falling cap is full: crumble in place for pointer knocks, or shatter at the surface below for card moves.
  const hit = surfaceBelow(w, snow, cx, rootY)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : rootY + len
  if (crumbleInPlace) {
    const want = Math.round(SHARD_MIN + clamp(len / MAX_FULL_LEN, 0, 1) * (SHARD_MAX - SHARD_MIN))
    spawnChipShards(w, cx, cy, want, vx, vy, sy, rand)
    return 1
  }
  return shatterAt(w, snow, cx, sy, hit.kind, hit.heapDepthPx, len, bw, angle, vx, seed, rand) ? 1 : 0
}

function spawnDrip(w: IcicleWorld, ic: Icicle, immediateFall = false): void {
  if (w.dripCount >= MAX_DRIPS) return
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (!d || d.active) continue
    const tipX = ic.drawX - Math.sin(ic.swingAngle) * ic.length
    const tipY = ic.drawY + Math.cos(ic.swingAngle) * ic.length
    d.active = true
    d.icicleSlot = ic.slot
    d.x = tipX
    d.y = tipY
    d.vy = immediateFall ? 28 : 0
    d.phase = immediateFall ? 'fall' : 'swell'
    d.age = 0
    d.swellDuration = 0.42
    d.radius = 1.6
    d.originBottomY = ic.drawY
    w.dripCount++
    return
  }
}

function spawnSplash(w: IcicleWorld, x: number, y: number, seed: number): void {
  if (w.splashCount >= MAX_SPLASHES) return
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = w.splashes[i]
    if (!sp || sp.active) continue
    sp.active = true
    sp.x = x
    sp.y = y
    sp.age = 0
    sp.life = 0.28
    sp.seed = seed
    w.splashCount++
    return
  }
}

// ------------------------------------------------------------------ card sync

/**
 * Computes longest increasing subsequence mask over `orders`: cards whose relative top order
 * stayed monotonic in the column were pushed rather than reordered.
 */
function markMonotonic(orders: number[], outInLis: Uint8Array): void {
  const n = orders.length
  outInLis.fill(0, 0, n)
  if (n === 0) return
  if (n === 1) {
    outInLis[0] = 1
    return
  }
  const tails: number[] = []
  const prev = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    const val = orders[i] ?? 0
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const tailIdx = tails[mid] ?? 0
      if ((orders[tailIdx] ?? 0) < val) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1] ?? -1
    tails[lo] = i
  }
  for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = prev[k] ?? -1) outInLis[k] = 1
}

const lisMaskScratch = new Uint8Array(256)

function findReorderedCards(prevCards: Map<string, TrackedCard>, rects: readonly CardRect[]): Set<string> {
  const reordered = new Set<string>()
  const byCol = new Map<CardCol, { id: string; prevOrder: number; nextTop: number }[]>()
  for (const r of rects) {
    const prev = prevCards.get(r.id)
    if (!prev) continue
    const col = r.col ?? 'idle'
    if (col !== prev.col || Math.abs(r.left - prev.left) > 4) continue
    let list = byCol.get(col)
    if (!list) {
      list = []
      byCol.set(col, list)
    }
    list.push({ id: r.id, prevOrder: prev.order, nextTop: r.top })
  }
  for (const list of byCol.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => a.nextTop - b.nextTop)
    const orders = list.map(item => item.prevOrder)
    const mask = list.length <= lisMaskScratch.length ? lisMaskScratch : new Uint8Array(list.length)
    markMonotonic(orders, mask)
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]
      if (entry && !mask[i]) reordered.add(entry.id)
    }
  }
  return reordered
}

/** Velocity of a critically damped FLIP spring starting at `offset` early in its flight. */
function flipVelocity(offset: number): number {
  if (Math.abs(offset) < 0.75) return 0
  const omega = (2 * Math.PI) / RIDE_RESPONSE
  const v = -offset * omega * omega * FLIP_BREAK_T * Math.exp(-omega * FLIP_BREAK_T)
  return clamp(v, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
}

function handoffVelocity(prev: TrackedCard | undefined, lift: number, slide: number): { vx: number; vy: number } {
  const vx =
    Math.abs(slide) > 0.75
      ? flipVelocity(slide)
      : prev?.riding
        ? clamp(prev.velX, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
        : 0
  const vy =
    Math.abs(lift) > 0.75
      ? flipVelocity(lift)
      : prev?.riding
        ? clamp(prev.velY, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
        : 0
  return { vx, vy }
}

function computeRideKinematics(card: TrackedCard): void {
  const omega = (2 * Math.PI) / RIDE_RESPONSE
  const t = card.rideT
  const e = Math.exp(-omega * t)
  const factor = (1 + omega * t) * e
  const velFactor = -(omega * omega) * t * e
  const accFactor = omega * omega * (omega * t - 1) * e
  card.offsetX = card.rideFromX * factor
  card.offsetY = card.rideFromY * factor
  card.velX = card.rideFromX * velFactor
  card.velY = card.rideFromY * velFactor
  card.accX = card.rideFromX * accFactor
  card.accY = card.rideFromY * accFactor
}

function startMelt(ic: Icicle): void {
  ic.phase = 'melting'
  ic.meltAge = 0
  ic.meltDuration = MELT_SHORT_SEC
  ic.meltStartLen = ic.length
  ic.meltDropsLeft = ic.length >= 8 ? 2 : 1
  ic.isDynamic = true
}

function startFringeMelt(fr: FrostFringe): void {
  if (fr.progress <= 0) return
  fr.melting = true
  fr.meltAge = 0
  fr.meltStart = fr.progress
  fr.isDynamic = true
}

function clearCardStarIcicles(w: IcicleWorld, cardId: string): void {
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.cardId !== cardId) continue
    ic.active = false
    ic.isDynamic = false
    w.aliveCount = Math.max(0, w.aliveCount - 1)
    w.staticDirty = true
  }
}
/** Shards out of a lip that cracks as its card wakes or warms: more of them the heavier the ice. */
function crackLip(w: IcicleWorld, fr: FrostFringe, vx: number, vy: number, rand: () => number): void {
  if (fr.progress < 0.3 || fr.width <= 0) return
  const pieces = Math.round(3 + fr.progress * 9)
  const batches = 3
  for (let b = 0; b < batches; b++) {
    const x = fr.drawX + fr.width * (0.18 + (0.64 * b) / (batches - 1))
    const y = fr.drawY + 1 + lipThickness(fr.progress) * 0.5
    spawnChipShards(w, x, y, Math.ceil(pieces / batches), vx, vy, y + 24 + rand() * 30, rand)
  }
}

/** A seam that cracks (a fused card moved, woke or went): shards out of the gap, frozen again later. */
function crackSeam(w: IcicleWorld, fr: FrostFringe, vx: number, vy: number, rand: () => number, quiet = false): void {
  if (!quiet && fr.seam > 0.04 && fr.seamGap > 0) {
    const pieces = Math.round(4 + 12 * fr.seam)
    const y = fr.drawY + fr.seamGap * 0.5
    // Out of the bridge: about the middle of where both cards are, as wide as the seam had grown.
    const from = fr.seamTo > fr.seamFrom ? fr.seamFrom : 0
    const span = fr.seamTo > fr.seamFrom ? fr.seamTo - fr.seamFrom : fr.width
    for (let b = 0; b < 4; b++) {
      const x = fr.drawX + from + span * (0.5 + (0.14 + 0.24 * b - 0.5) * fr.seam)
      spawnChipShards(w, x, y, Math.ceil(pieces / 4), vx, vy, fr.drawY + fr.seamGap + 1, rand)
    }
  }
  if (fr.seam > 0) w.staticDirty = true
  fr.seam = 0
  fr.seamCooldown = quiet ? 0 : SEAM_REFREEZE_SEC
}

/** The card right under `card` in its stack (same column, a gap of at most SEAM_MAX_GAP_PX), or undefined. */
function cardBelowInStack(w: IcicleWorld, card: TrackedCard): TrackedCard | undefined {
  let best: TrackedCard | undefined
  let bestGap = Infinity
  const indexed = w.bucketsCardsRef === w.cards
  const list = indexed
    ? (w.buckets[clamp(Math.floor((card.left + card.width * 0.5) / BUCKET_PX), 0, BUCKET_COUNT - 1)] as TrackedCard[])
    : w.cards
  const start = indexed ? lowerBoundTop(list, card.bottom - 1) : 0
  for (let i = start; i < list.length; i++) {
    const c = list[i]
    if (!c || c === card) continue
    const gap = c.top - card.bottom
    if (indexed && gap > SEAM_MAX_GAP_PX) break
    if (gap < -1 || gap > SEAM_MAX_GAP_PX || gap >= bestGap) continue
    if (Math.abs(c.left - card.left) > 4 || Math.abs(c.width - card.width) > 6) continue
    best = c
    bestGap = gap
  }
  return best
}

function freeIcicleSlot(w: IcicleWorld): Icicle | undefined {
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (ic && !ic.active) return ic
  }
  return undefined
}

/** Puts a card's spec `k` into the pool: at its age's length when `instant`, else from nothing. */
function allocIcicle(w: IcicleWorld, snow: SnowWorld, card: TrackedCard, k: number, instant: boolean): boolean {
  const spec = card.specs[k]
  const ic = spec ? freeIcicleSlot(w) : undefined
  if (!spec || !ic) return false
  const rootX = card.left + spec.offsetX
  const rootY = card.bottom
  const cap = freeSpaceUnder(w, snow, rootX, rootY)
  ic.active = true
  ic.id = `${card.id}#${k}`
  ic.cardId = card.id
  ic.col = card.col
  ic.seed = spec.seed
  ic.offsetX = spec.offsetX
  ic.rootX = rootX
  ic.rootY = rootY
  ic.drawX = rootX + card.offsetX
  ic.drawY = rootY + card.offsetY
  ic.length = instant ? Math.min(cap, icicleLength(spec, card.level)) : 0
  ic.fullLength = spec.fullLength
  ic.baseWidth = spec.baseWidth
  ic.threshold = spec.threshold
  ic.lean = spec.lean
  ic.spec = k
  ic.column = false
  ic.columnBelow = ''
  ic.phase = 'attached'
  ic.crackTimer = 0
  ic.meltAge = 0
  ic.meltDuration = MELT_SHORT_SEC
  ic.meltStartLen = 0
  ic.meltDropsLeft = 0
  ic.swingAngle = 0
  ic.swingVel = 0
  ic.swingSign = (mix(spec.seed, 99) & 1) === 0 ? 1 : -1
  ic.dripCooldown = 12 + unit(mix(spec.seed, 101)) * 38
  ic.glintCooldown = 10 + unit(mix(spec.seed, 102)) * 30
  ic.glintProgress = 0
  ic.regrowCooldown = 0
  ic.drawnLen = -1
  ic.isDynamic = card.riding
  ic.pushWobble = false
  card.specMask |= 1 << k
  w.aliveCount++
  w.staticDirty = true
  return true
}

/** Gives a card a lip at `progress` (its level when it is simply there, 0 when it starts to freeze). */
function allocLip(w: IcicleWorld, snow: SnowWorld, card: TrackedCard, progress: number): boolean {
  if (card.width < 20) return false
  let fr: FrostFringe | undefined
  for (let i = 0; i < MAX_FRINGES; i++) {
    const f = w.fringes[i]
    if (f && !f.active) {
      fr = f
      break
    }
  }
  if (!fr) return false
  fr.active = true
  fr.cardId = card.id
  fr.col = card.col
  fr.seed = iceSeed(card.id)
  fr.rootX = card.left
  fr.rootY = card.bottom
  fr.drawX = fr.rootX + card.offsetX
  fr.drawY = fr.rootY + card.offsetY
  fr.width = card.width
  fr.cardH = card.height
  fr.maxToothPx = clamp(Math.floor(rawGapUnder(w, snow, card) - 1), FRINGE_MIN_PX, LIP_TOOTH_MAX_PX)
  fr.progress = progress
  fr.seam = 0
  fr.seamGap = 0
  fr.seamBelow = ''
  fr.seamFrom = 0
  fr.seamTo = 0
  fr.seamCooldown = 0
  fr.mark = card.mark
  fr.melting = false
  fr.meltAge = 0
  fr.meltStart = 0
  fr.isDynamic = card.riding
  fr.chipMask = 0
  fr.regrowCooldown = 0
  fr.chipRegrowAcc = 0
  card.fringeSlot = fr.slot
  w.fringeCount++
  w.staticDirty = true
  return true
}

/** The per-card lists hit tests and swipes walk: each card's icicles, and its lip. */
function rebuildIndex(w: IcicleWorld): void {
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    c.icicleHead = -1
    c.fringeSlot = -1
  }
  w.icicleNext.fill(-1)
  for (let i = MAX_ICICLES - 1; i >= 0; i--) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = w.cardById.get(ic.cardId)
    if (!card) continue
    w.icicleNext[i] = card.icicleHead
    card.icicleHead = i
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = w.cardById.get(fr.cardId)
    if (card) card.fringeSlot = i
  }
}

/**
 * Updates tracked cards and their ice: levels from each card's cold time, icicles where there is
 * room below, a lip on every cold card, seams between long-cold stacked cards. Detects column
 * changes, reorders, same-column rides and jolts, warming, and shrinking free space. With `seed`
 * (a first look, a reload) or while still, the ice is simply there as its age says.
 */
export function syncIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  rects: readonly CardRect[],
  opts?: {
    seed?: boolean | undefined
    instantRemove?: boolean | undefined
    rand?: (() => number) | undefined
    now?: number | undefined
    corner?: number | undefined
  },
): void {
  const rand = opts?.rand ?? Math.random
  if (opts?.now !== undefined) w.nowMs = opts.now
  else if (w.nowMs === 0) w.nowMs = Date.now()
  if (opts?.corner !== undefined && opts.corner > 0 && opts.corner !== w.cornerPx) {
    w.cornerPx = opts.corner
    w.staticDirty = true
  }
  const prevById = w.cardById

  let movedCount = 0
  let flyingCount = 0
  for (const r of rects) {
    const prev = prevById.get(r.id)
    if (prev && Math.abs(r.left - prev.left) > 4) movedCount++
    if (!w.still && Math.abs(r.lift ?? 0) > 0.75) flyingCount++
  }
  const mass = opts?.seed === true || movedCount > MASS_LIMIT || flyingCount > MASS_LIMIT
  const quiet = mass || w.still
  const reordered = quiet ? new Set<string>() : findReorderedCards(prevById, rects)

  const colRank = new Map<CardCol, number>()
  const sortedForOrder = [...rects].sort((a, b) => a.top - b.top)
  const orderById = new Map<string, number>()
  for (const r of sortedForOrder) {
    const col = r.col ?? 'idle'
    const n = colRank.get(col) ?? 0
    orderById.set(r.id, n)
    colRank.set(col, n + 1)
  }

  const nextCards: TrackedCard[] = []
  const nextById = new Map<string, TrackedCard>()
  const nextRectById = new Map<string, CardRect>()
  // Cards that moved to another column, were reordered, or warmed in place: their ice breaks.
  const disturbed = new Set<string>()
  const warmed = new Set<string>()
  for (const r of rects) {
    if (r.width < 20 || r.height === undefined || r.height < 10) continue
    const col = r.col ?? 'idle'
    const lift = quiet ? 0 : (r.lift ?? 0)
    const slide = quiet ? 0 : (r.slide ?? 0)
    const prev = prevById.get(r.id)
    let rideFromX = 0
    let rideFromY = 0
    let rideT = 0
    let riding = false
    if (!quiet && (Math.abs(lift) > 0.75 || Math.abs(slide) > 0.75)) {
      rideFromX = slide
      rideFromY = lift
      rideT = 0
      riding = true
    } else if (!quiet && prev && col === prev.col && Math.abs(r.top - prev.top) > 1 && !reordered.has(r.id)) {
      const prevVisualY = prev.top + prev.offsetY
      const dy = prevVisualY - r.top
      if (Math.abs(dy) > 0.75) {
        rideFromY = dy
        rideT = 0
        riding = true
      }
    }
    // A card of unknown age (a service, a pane with no session file) freezes from when this page first saw it.
    const seenAt = prev ? prev.seenAt : w.nowMs
    const cold = r.cold !== undefined && r.cold > 0 && Number.isFinite(r.cold) ? r.cold : seenAt
    const level = coldLevel(col, cold, w.nowMs, w.growthScale)
    const card: TrackedCard = {
      id: r.id,
      col,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      bottom: r.top + r.height,
      order: orderById.get(r.id) ?? 0,
      rideFromX,
      rideFromY,
      rideT,
      offsetX: 0,
      offsetY: 0,
      velX: 0,
      velY: 0,
      accX: 0,
      accY: 0,
      riding,
      icicleHead: -1,
      fringeSlot: -1,
      cold,
      level,
      room: 0,
      specs: prev && prev.width === r.width ? prev.specs : seedSpecsForCard(r.id, r.width),
      specMask: 0,
      mark: r.mark ?? 0,
      seenAt,
    }
    if (riding) computeRideKinematics(card)
    if (prev && (prev.col !== col || Math.abs(prev.left - r.left) > 4 || reordered.has(r.id))) disturbed.add(r.id)
    else if (prev && !quiet && prev.col === col && prev.level - level > WARM_SHED_DROP) warmed.add(r.id)
    nextCards.push(card)
    nextById.set(card.id, card)
    nextRectById.set(card.id, r)
  }

  w.cards = nextCards
  w.cardById = nextById
  for (let b = 0; b < BUCKET_COUNT; b++) (w.buckets[b] as TrackedCard[]).length = 0
  let riding = false
  for (let i = 0; i < sortedForOrder.length; i++) {
    const r = sortedForOrder[i]
    if (!r) continue
    const c = nextById.get(r.id)
    if (!c) continue
    if (c.riding) riding = true
    const b0 = clamp(Math.floor(c.left / BUCKET_PX), 0, BUCKET_COUNT - 1)
    const b1 = clamp(Math.floor((c.left + c.width) / BUCKET_PX), 0, BUCKET_COUNT - 1)
    for (let b = b0; b <= b1; b++) (w.buckets[b] as TrackedCard[]).push(c)
  }
  w.bucketsCardsRef = nextCards
  w.hasRiding = riding

  if (mass) {
    for (let i = 0; i < MAX_FALLING; i++) {
      const f = w.falling[i]
      if (f) f.active = false
    }
    w.fallingCount = 0
    for (let i = 0; i < MAX_SHARDS; i++) {
      const s = w.shards[i]
      if (s) s.active = false
    }
    w.shardCount = 0
    for (let i = 0; i < MAX_DRIPS; i++) {
      const d = w.drips[i]
      if (d) d.active = false
    }
    w.dripCount = 0
    for (let i = 0; i < MAX_SPLASHES; i++) {
      const sp = w.splashes[i]
      if (sp) sp.active = false
    }
    w.splashCount = 0
    for (let i = 0; i < MAX_STUCK; i++) {
      const st = w.stuck[i]
      if (st) st.active = false
    }
    w.stuckCount = 0
  }

  // Update existing star icicles.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = nextById.get(ic.cardId)
    const prev = prevById.get(ic.cardId)
    if (!card || (prev && prev.width !== card.width)) {
      if (
        card === undefined &&
        !quiet &&
        !opts?.instantRemove &&
        ic.phase === 'attached' &&
        ic.length > ic.fullLength * LONG_ICICLE_RATIO
      ) {
        snapIcicle(w, snow, ic, 0, 0, rand, true)
      } else {
        ic.active = false
        ic.isDynamic = false
        w.aliveCount = Math.max(0, w.aliveCount - 1)
      }
      w.staticDirty = true
      continue
    }

    card.specMask |= 1 << ic.spec
    const rect = nextRectById.get(card.id)
    if (!rect) continue
    const newRootX = card.left + ic.offsetX
    const newRootY = card.bottom

    ic.col = card.col
    ic.rootX = newRootX
    ic.rootY = newRootY
    ic.drawX = newRootX + card.offsetX
    ic.drawY = newRootY + card.offsetY

    if (quiet) {
      ic.swingAngle = 0
      ic.swingVel = 0
      ic.pushWobble = false
      ic.isDynamic = false
      if (ic.phase !== 'attached') {
        ic.phase = 'attached'
        ic.crackTimer = 0
      }
      w.staticDirty = true
      continue
    }

    if (disturbed.has(card.id) && ic.phase !== 'melting') {
      const { vx, vy } = handoffVelocity(prev, rect.lift ?? 0, rect.slide ?? 0)
      if (ic.length > ic.fullLength * LONG_ICICLE_RATIO || ic.column) {
        snapIcicle(w, snow, ic, vx, vy, rand, false)
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
      } else if (ic.length > 0.5) {
        startMelt(ic)
      } else {
        ic.length = 0
      }
      w.staticDirty = true
      continue
    }

    if (warmed.has(card.id) && ic.phase === 'attached') {
      // It worked again where it stands: big pieces crack and fall, small ones melt.
      if (ic.length >= WARM_CRACK_MIN_PX || ic.column) {
        ic.phase = 'cracking'
        ic.crackTimer = CRACK_SHIVER_SEC * (0.6 + unit(mix(ic.seed, 7)) * 1.4)
        ic.isDynamic = true
      } else if (ic.length > 0.5) {
        startMelt(ic)
      }
      w.staticDirty = true
      continue
    }

    if (card.riding && ic.phase === 'attached') {
      const jump = Math.hypot(card.rideFromX, card.rideFromY)
      const prevSpeed = prev?.riding ? Math.hypot(prev.velX, prev.velY) : 0
      if (ic.column && rideTogether(card, nextById.get(ic.columnBelow))) {
        // The card below rides with it: the column goes along, it cannot swing.
        ic.isDynamic = true
        w.staticDirty = true
        continue
      }
      if (
        ic.column ||
        ((jump >= JOLT_SNAP_PX || prevSpeed >= JOLT_VEL_THRESHOLD) && ic.length > ic.fullLength * LONG_ICICLE_RATIO)
      ) {
        // A column cannot swing: a ride on its own cracks it off the card below.
        const { vx, vy } = handoffVelocity(prev, card.rideFromY, card.rideFromX)
        snapIcicle(w, snow, ic, vx, vy, rand, false)
        w.staticDirty = true
        continue
      }
      const kick = clamp((card.rideFromY * 0.035 + card.rideFromX * 0.025) * ic.swingSign, -4.5, 4.5)
      ic.swingVel += kick
      ic.pushWobble = false
      ic.isDynamic = true
      w.staticDirty = true
    } else if (!card.riding) {
      const nextDyn = ic.phase !== 'attached'
      if (ic.isDynamic !== nextDyn || ic.swingAngle !== 0 || ic.swingVel !== 0 || ic.glintProgress !== 0) {
        w.staticDirty = true
      }
      ic.swingAngle = 0
      ic.swingVel = 0
      ic.pushWobble = false
      ic.glintProgress = 0
      ic.drawX = ic.rootX
      ic.drawY = ic.rootY
      ic.isDynamic = nextDyn
    }
  }

  // Update existing lips.
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = nextById.get(fr.cardId)
    if (!card) {
      if (!quiet && !opts?.instantRemove) crackSeam(w, fr, 0, 0, rand)
      fr.active = false
      fr.isDynamic = false
      w.fringeCount = Math.max(0, w.fringeCount - 1)
      w.staticDirty = true
      continue
    }
    card.fringeSlot = i
    const prev = prevById.get(card.id)
    fr.col = card.col
    fr.rootX = card.left
    fr.rootY = card.bottom
    const toothPx = clamp(Math.floor(rawGapUnder(w, snow, card) - 1), FRINGE_MIN_PX, LIP_TOOTH_MAX_PX)
    // The teeth follow the gap under the card: at once when it narrows, as they must not reach the
    // card below, and from 2 px when it widens, so a board shifting by a rounded px (the toolbar
    // folding as the page scrolls) does not draw every lip again on each measure.
    const teeth = toothPx < fr.maxToothPx || toothPx >= fr.maxToothPx + 2 ? toothPx : fr.maxToothPx
    // What its sprite is drawn from changed: the static layer draws it again.
    if (fr.width !== card.width || fr.mark !== card.mark || fr.maxToothPx !== teeth || fr.cardH !== card.height) {
      w.staticDirty = true
    }
    fr.width = card.width
    fr.cardH = card.height
    fr.mark = card.mark
    fr.maxToothPx = teeth
    fr.drawX = fr.rootX + card.offsetX
    fr.drawY = fr.rootY + card.offsetY

    if (quiet) {
      fr.melting = false
      fr.isDynamic = false
      if (mass) {
        fr.chipMask = 0
        fr.regrowCooldown = 0
        fr.chipRegrowAcc = 0
      }
      w.staticDirty = true
      continue
    }

    if ((disturbed.has(card.id) || warmed.has(card.id)) && !fr.melting) {
      if (card.col === 'work' || warmed.has(card.id)) {
        const { vx, vy } = handoffVelocity(prev, card.rideFromY, card.rideFromX)
        crackLip(w, fr, vx, vy, rand)
      }
      startFringeMelt(fr)
      w.staticDirty = true
    } else if (card.riding) {
      fr.isDynamic = true
      w.staticDirty = true
    } else if (!card.riding) {
      if (fr.isDynamic !== fr.melting) w.staticDirty = true
      fr.drawX = fr.rootX
      fr.drawY = fr.rootY
      fr.isDynamic = fr.melting
    }
  }

  // Enforce shrinking free space across attached star icicles, and the columns' hold on the card below.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.phase !== 'attached' || ic.length <= 0) continue
    const owner = nextById.get(ic.cardId)
    const cap = freeSpaceUnder(w, snow, ic.rootX, ic.rootY)
    const hit = w.surfaceHit
    const reach = Number.isFinite(hit.surfaceY) ? hit.surfaceY - ic.rootY : Infinity
    if (ic.column) {
      // Riding with the card below (its snow lifted off while it rides), it holds as it is.
      const lower = nextById.get(ic.columnBelow)
      if (rideTogether(owner, lower)) continue
      if (holdsColumn(ic, lower, hit.cardId, reach)) {
        if (Math.abs(reach - ic.length) >= LENGTH_SLACK_PX) {
          ic.length = Math.max(0, reach)
          w.staticDirty = true
        }
        continue
      }
      // The card below moved or went: the column cracks off it (quietly when a filter hid it).
      if (!quiet && !opts?.instantRemove) snapIcicle(w, snow, ic, 0, 0, rand, false)
      else {
        ic.length = Math.min(ic.length, cap)
        ic.column = false
        ic.columnBelow = ''
      }
      w.staticDirty = true
      continue
    }
    // A riding card's ice keeps as it is till it lands: its room is judged where it comes to rest.
    if (owner?.riding) continue
    // Growing down into a column with the card below: not in its way.
    const level = w.cardById.get(ic.cardId)?.level ?? 0
    if (ic.length <= reach + 0.5 && ic.col !== 'work' && columnFits(w, ic, level, hit.kind, hit.cardId, reach)) continue
    if (ic.length > cap + 2) {
      if (!quiet && ic.length >= 8) {
        const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : ic.rootY + cap
        shatterAt(
          w,
          snow,
          ic.rootX,
          sy,
          hit.kind,
          hit.heapDepthPx,
          ic.length,
          ic.baseWidth,
          ic.swingAngle,
          0,
          ic.seed,
          rand,
        )
        ic.length = Math.min(2, cap)
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
        ic.drawnLen = -1
      } else {
        ic.length = cap
      }
      w.staticDirty = true
    }
  }

  // Room below each card, and its icicles: none in a tight gap, its specs where there is room.
  for (const card of nextCards) {
    card.room = cardFreeRoom(w, snow, card)
    // A tight gap clears a card's icicles once it is laid out there, not while it rides past one.
    if (card.room >= STAR_MIN_SPACE_PX || card.riding) continue
    let busy = false
    for (let i = 0; i < MAX_ICICLES; i++) {
      const ic = w.icicles[i]
      if (ic?.active && ic.cardId === card.id && ic.phase !== 'attached') {
        busy = true
        break
      }
    }
    if (!busy && card.specMask !== 0) {
      clearCardStarIcicles(w, card.id)
      card.specMask = 0
    }
  }

  // Seams: each lip finds the card under it in its stack; one that moved apart, rode off on its own,
  // went or warmed cracks the seam.
  for (const card of nextCards) {
    const fr = card.fringeSlot >= 0 ? w.fringes[card.fringeSlot] : undefined
    if (!fr?.active) continue
    const below = card.col === 'work' ? undefined : cardBelowInStack(w, card)
    const belowId = below?.id ?? ''
    const gap = below ? Math.max(0, below.top - card.bottom) : 0
    // While the page is still laying a card out it shifts without cracking anything: its seam is
    // simply there as the two cards' ages say.
    // shortcut: a real crack in a card's first FRESH_CARD_MS on the page is swallowed too; tell layout
    // shifts from moves (a settled ResizeObserver) if one is ever missed there.
    const settling = w.nowMs - card.seenAt < FRESH_CARD_MS && (!below || w.nowMs - below.seenAt < FRESH_CARD_MS)
    if (fr.seam > 0 && !settling) {
      const apart =
        belowId !== fr.seamBelow ||
        Math.abs(gap - fr.seamGap) > 1.5 ||
        disturbed.has(card.id) ||
        warmed.has(card.id) ||
        (below !== undefined && (disturbed.has(below.id) || warmed.has(below.id))) ||
        (below !== undefined && !sameRide(card, below)) ||
        (below !== undefined && seamWanted(w, card.level, below.level) === 0)
      if (apart) {
        const { vx, vy } = handoffVelocity(prevById.get(card.id), card.rideFromY, card.rideFromX)
        crackSeam(w, fr, vx, vy, rand, quiet || opts?.instantRemove === true)
      }
    }
    const seam = settling ? (below ? seamWanted(w, card.level, below.level) : 0) : fr.seam
    const seamFrom = below ? clamp(below.left - card.left, 0, card.width) : 0
    const seamTo = below ? clamp(below.left + below.width - card.left, 0, card.width) : 0
    if (
      seamFrom !== fr.seamFrom ||
      seamTo !== fr.seamTo ||
      Math.round(seam * SEAM_STEPS) !== Math.round(fr.seam * SEAM_STEPS)
    ) {
      w.staticDirty = true
    }
    fr.seamBelow = belowId
    fr.seamGap = gap
    fr.seam = seam
    fr.seamFrom = seamFrom
    fr.seamTo = seamTo
  }

  // A lip for every cold card, and icicles as its age says where there is room.
  for (const card of nextCards) {
    // A card the page has only just laid out (a load, a reload, a lane opened) shows the ice its age
    // has grown at once; on a card that has been in view a while new ice grows in.
    const isNew = !prevById.has(card.id) || w.nowMs - card.seenAt < FRESH_CARD_MS
    if (card.fringeSlot < 0 && card.col !== 'work' && card.level > 0.01 && w.fringeCount < MAX_FRINGES) {
      if (allocLip(w, snow, card, isNew ? card.level : 0)) {
        const fr = w.fringes[card.fringeSlot]
        if (fr) wireSeam(w, card, fr, isNew)
      }
    }
    if (card.room < STAR_MIN_SPACE_PX || card.col === 'work') continue
    for (let k = 0; k < card.specs.length && w.aliveCount < MAX_ICICLES; k++) {
      if ((card.specMask & (1 << k)) !== 0) continue
      const spec = card.specs[k]
      if (!spec || icicleLength(spec, card.level) < 1.5) continue
      allocIcicle(w, snow, card, k, isNew)
    }
  }

  rebuildIndex(w)
  // A first look, a reload, or a page whose frames rest: the ice is simply there as its age says.
  if (opts?.seed || w.still) tickIce(w, snow, 0, false, rand, true)
}

// ------------------------------------------------------------------ simulation step

function stepPendulum(ic: Icicle, accY: number, accX: number, dt: number, damping = PENDULUM_DAMPING): void {
  const omega = (2 * Math.PI) / PENDULUM_RESPONSE
  const k = omega * omega
  const c = 2 * damping * omega
  const drive = (accY * 0.0014 * ic.swingSign + accX * 0.0022) / Math.max(12, ic.length * 0.5)
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240)
    const force = -k * ic.swingAngle - c * ic.swingVel + drive
    ic.swingVel += force * h
    ic.swingAngle += ic.swingVel * h
  }
  ic.swingAngle = clamp(ic.swingAngle, -0.65, 0.65)
}

/**
 * Advances star icicles, lips, drips, falling pieces, shards, and stuck icicles by `dtSeconds`. The
 * cards' age is read against `w.nowMs`, which the host keeps at the wall clock.
 * Returns the number of shatters that occurred in this step (used for optional glass tinkle).
 */
export function stepIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  dtSeconds: number,
  opts?: { allowSpawns?: boolean | undefined; rand?: (() => number) | undefined },
): number {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0 || w.still) return 0
  const rand = opts?.rand ?? Math.random
  const allowSpawns = opts?.allowSpawns !== false
  let shatters = 0

  // 1. Advance card FLIP rides cleanly with analytical spring kinematics.
  if (w.hasRiding) {
    let stillRiding = false
    for (let i = 0; i < w.cards.length; i++) {
      const c = w.cards[i]
      if (!c?.riding) continue
      c.rideT += dt
      computeRideKinematics(c)
      if (Math.abs(c.offsetX) < 0.35 && Math.abs(c.offsetY) < 0.35 && Math.abs(c.velX) < 4 && Math.abs(c.velY) < 4) {
        c.offsetX = 0
        c.offsetY = 0
        c.velX = 0
        c.velY = 0
        c.accX = 0
        c.accY = 0
        c.riding = false
      } else {
        stillRiding = true
      }
    }
    w.hasRiding = stillRiding
  }

  // 2. Step attached star icicles (riding, pendulum, cracking, melting, glints).
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = w.cardById.get(ic.cardId)
    const prevDyn = ic.isDynamic
    if (card) {
      ic.drawX = ic.rootX + card.offsetX
      ic.drawY = ic.rootY + card.offsetY
      if (card.riding || Math.abs(ic.swingAngle) > 0.003 || Math.abs(ic.swingVel) > 0.02) {
        const damping = ic.pushWobble && !card.riding ? PUSH_WOBBLE_DAMPING : PENDULUM_DAMPING
        stepPendulum(ic, card.accY, card.accX, dt, damping)
        if (!card.riding && Math.abs(ic.swingAngle) <= 0.003 && Math.abs(ic.swingVel) <= 0.02) {
          ic.swingAngle = 0
          ic.swingVel = 0
          ic.pushWobble = false
        }
      }
    }

    if (ic.glintProgress > 0) {
      ic.glintProgress += dt * 1.45
      if (ic.glintProgress >= 1) ic.glintProgress = 0
    }

    if (ic.phase === 'cracking') {
      ic.crackTimer -= dt
      if (ic.crackTimer <= 0) {
        const vx = card ? card.velX : 0
        const vy = card ? card.velY : 0
        shatters += snapIcicle(w, snow, ic, vx, vy, rand, false)
        continue
      }
    } else if (ic.phase === 'melting') {
      ic.meltAge += dt
      const t = clamp(ic.meltAge / Math.max(0.05, ic.meltDuration), 0, 1)
      if (ic.meltDropsLeft > 0 && t >= (ic.meltDropsLeft === 2 ? 0.25 : 0.65)) {
        ic.meltDropsLeft--
        spawnDrip(w, ic, true)
      }
      ic.length = ic.meltStartLen * (1 - t)
      if (t >= 1) {
        ic.length = 0
        ic.phase = 'attached'
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
        ic.isDynamic = false
        ic.drawnLen = -1
        w.staticDirty = true
        continue
      }
    }

    const nextDyn =
      ic.phase !== 'attached' ||
      (card?.riding ?? false) ||
      Math.abs(ic.swingAngle) > 0.003 ||
      Math.abs(ic.swingVel) > 0.02
    if (nextDyn !== prevDyn) {
      ic.isDynamic = nextDyn
      w.staticDirty = true
    }
  }

  // 2b. Step tight-gap frost fringes (riding and short melts).
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = w.cardById.get(fr.cardId)
    const prevDyn = fr.isDynamic
    if (card) {
      fr.drawX = fr.rootX + card.offsetX
      fr.drawY = fr.rootY + card.offsetY
    }
    if (fr.melting) {
      fr.meltAge += dt
      const t = clamp(fr.meltAge / MELT_SHORT_SEC, 0, 1)
      fr.progress = fr.meltStart * (1 - t)
      if (t >= 1) {
        fr.progress = 0
        fr.melting = false
        fr.isDynamic = false
        fr.chipMask = 0
        fr.regrowCooldown = 0
        fr.chipRegrowAcc = 0
        w.staticDirty = true
        continue
      }
    }
    const nextDyn = fr.melting || (card?.riding ?? false)
    if (nextDyn !== prevDyn) {
      fr.isDynamic = nextDyn
      w.staticDirty = true
    }
  }

  // 3. Throttled growth from the cards' age, work melting, shrinking space, and rare drips/glints (~2 Hz).
  w.growthAcc += dt
  if (w.growthAcc >= GROWTH_TICK_SEC) {
    const dtGrowth = w.growthAcc
    w.growthAcc = 0
    shatters += tickIce(w, snow, dtGrowth, allowSpawns, rand, false)
  }

  // 4. Step falling icicles under gravity and check impact.
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = w.falling[i]
    if (!f?.active) continue
    const prevY = f.cy + Math.cos(f.angle) * f.length * 0.5
    f.age += dt
    f.vy += GRAVITY * dt
    f.vx *= Math.max(0, 1 - 0.35 * dt)
    f.cx += f.vx * dt
    f.cy += f.vy * dt
    f.angle += f.angularVel * dt
    const tipY = f.cy + Math.abs(Math.cos(f.angle)) * (f.length * 0.5)
    const hit = surfaceBelow(w, snow, f.cx, Math.min(prevY, f.originBottomY))
    if (tipY >= hit.surfaceY || f.age > 4) {
      const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : tipY
      f.active = false
      w.fallingCount = Math.max(0, w.fallingCount - 1)
      if (shatterAt(w, snow, f.cx, sy, hit.kind, hit.heapDepthPx, f.length, f.baseWidth, f.angle, f.vx, f.seed, rand)) {
        shatters++
      }
    }
  }

  // 5. Step shards (spin, bounce once or twice, fade out within ~1.2 s).
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = w.shards[i]
    if (!s?.active) continue
    s.age += dt
    if (s.age >= s.life) {
      s.active = false
      w.shardCount = Math.max(0, w.shardCount - 1)
      continue
    }
    s.vy += GRAVITY * dt
    s.x += s.vx * dt
    s.y += s.vy * dt
    s.angle += s.angularVel * dt
    if (s.y >= s.surfaceY && s.vy > 0) {
      s.y = s.surfaceY
      if (s.bouncesLeft > 0) {
        s.bouncesLeft--
        s.vy = -s.vy * 0.42
        s.vx *= 0.72
        s.angularVel *= 0.65
      } else {
        s.vy = 0
        s.vx *= 0.85
        s.angularVel = 0
      }
    }
  }

  // 6. Step drips (swell at tip -> fall -> splash on surface below).
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (!d?.active) continue
    d.age += dt
    if (d.phase === 'swell') {
      const ic = d.icicleSlot >= 0 ? w.icicles[d.icicleSlot] : undefined
      if (!ic?.active || ic.length < 4) {
        d.active = false
        w.dripCount = Math.max(0, w.dripCount - 1)
        continue
      }
      d.x = ic.drawX - Math.sin(ic.swingAngle) * ic.length
      d.y = ic.drawY + Math.cos(ic.swingAngle) * ic.length
      const t = clamp(d.age / d.swellDuration, 0, 1)
      d.radius = 0.8 + t * 1.4
      if (t >= 1) {
        d.phase = 'fall'
        d.vy = 18
        d.originBottomY = d.y
      }
    } else {
      d.vy += DRIP_GRAVITY * dt
      d.y += d.vy * dt
      const hit = surfaceBelow(w, snow, d.x, d.originBottomY)
      if (d.y >= hit.surfaceY || d.age > 3) {
        const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : d.y
        d.active = false
        w.dripCount = Math.max(0, w.dripCount - 1)
        spawnSplash(w, d.x, sy, (d.x * 13 + sy * 7) | 0)
      }
    }
  }

  // 7. Step splashes.
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = w.splashes[i]
    if (!sp?.active) continue
    sp.age += dt
    if (sp.age >= sp.life) {
      sp.active = false
      w.splashCount = Math.max(0, w.splashCount - 1)
    }
  }

  // 8. Step rare stuck icicles melting in a heap.
  for (let i = 0; i < MAX_STUCK; i++) {
    const st = w.stuck[i]
    if (!st?.active) continue
    st.age += dt
    if (st.age >= st.life) {
      st.active = false
      w.stuckCount = Math.max(0, w.stuckCount - 1)
      w.staticDirty = true
    }
  }

  return shatters
}

/**
 * Whether icicle `ic` of a card at `level` may grow down to the card under it (`belowId`, its top
 * or the snow on it `reach` px below the root, `kind`) and fuse with its rime as a column.
 */
function columnFits(
  w: IcicleWorld,
  ic: Icicle,
  level: number,
  kind: SurfaceKind,
  belowId: string,
  reach: number,
): boolean {
  const lower = belowId ? w.cardById.get(belowId) : undefined
  return (
    lower !== undefined &&
    (kind === 'card' || kind === 'heap') &&
    level >= COLUMN_LEVEL &&
    lower.level >= COLUMN_LOWER_LEVEL &&
    reach <= COLUMN_MAX_PX &&
    reach >= STAR_MIN_SPACE_PX * 0.5 &&
    icicleLength(ic, level) >= reach - 1
  )
}

/**
 * Whether column `ic` still stands on `lower`, the card it fused with, whose snow or top lies `reach`
 * px under its root (`hitCard` what lies there): that card stays put, and the surface has not moved
 * further than its foot can follow: up as snow buries it, down by up to COLUMN_FOOT_PX as snow goes.
 */
function holdsColumn(ic: Icicle, lower: TrackedCard | undefined, hitCard: string, reach: number): boolean {
  return (
    lower !== undefined &&
    !lower.riding &&
    hitCard === ic.columnBelow &&
    reach >= ic.length - 6 &&
    reach <= ic.length + COLUMN_FOOT_PX
  )
}

/** Whether `a` and `b` are drawn the same way off their places, within the px or two layout rounds to. */
function sameRide(a: TrackedCard, b: TrackedCard): boolean {
  return (
    Math.abs(b.rideFromY - a.rideFromY) <= RIDE_TOGETHER_PX && Math.abs(b.rideFromX - a.rideFromX) <= RIDE_TOGETHER_PX
  )
}

/**
 * Whether `card` and `below` ride together, a stack shifting as one (one of them may stay put when
 * the layout rounded its shift to a px): a column between them holds.
 */
function rideTogether(card: TrackedCard | undefined, below: TrackedCard | undefined): boolean {
  return card !== undefined && below !== undefined && (card.riding || below.riding) && sameRide(card, below)
}

/** Points lip `fr` of `card` at the card under it in its stack; `settle`: its seam at once as their ages say. */
function wireSeam(w: IcicleWorld, card: TrackedCard, fr: FrostFringe, settle: boolean): void {
  const below = cardBelowInStack(w, card)
  if (!below) return
  fr.seamBelow = below.id
  fr.seamGap = Math.max(0, below.top - card.bottom)
  fr.seamFrom = clamp(below.left - card.left, 0, card.width)
  fr.seamTo = clamp(below.left + below.width - card.left, 0, card.width)
  if (settle) fr.seam = seamWanted(w, card.level, below.level)
}

/**
 * The ice's slow life, every GROWTH_TICK_SEC: each card's level from its age, icicles growing (or
 * growing back after a knock) toward their age's length and fusing into columns, new icicles where
 * a card got colder, lips and seams following, work melting, drips on young ice. With `settle`
 * everything is set to what its age says at once, nothing falls and nothing drips (a page that
 * rests, reduced motion, a first look). Returns the shatters it caused.
 */
function tickIce(
  w: IcicleWorld,
  snow: SnowWorld,
  dtGrowth: number,
  allowSpawns: boolean,
  rand: () => number,
  settle: boolean,
): number {
  let shatters = 0
  const viewTop = snow.viewY - VIEW_MARGIN_PX
  const viewBottom = snow.height > 0 && !settle ? snow.viewY + snow.height + VIEW_MARGIN_PX : Infinity
  const culled = snow.height > 0 && !settle
  if (w.stuckCount > 0 && !settle) w.staticDirty = true

  // 1. Each card's level now, and which of its specs have icicles.
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    c.level = coldLevel(c.col, c.cold, w.nowMs, w.growthScale)
    c.specMask = 0
  }
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.spec < 0) continue
    const card = w.cardById.get(ic.cardId)
    if (card) card.specMask |= 1 << ic.spec
  }

  // 2. Icicles toward their age's length, within the room below, or down to the card below as a column.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.phase !== 'attached') continue
    if (culled && (ic.rootY + ic.fullLength < viewTop || ic.rootY > viewBottom)) continue
    if (ic.regrowCooldown > 0) ic.regrowCooldown = Math.max(0, ic.regrowCooldown - dtGrowth)
    const card = w.cardById.get(ic.cardId)
    // A riding card's ice keeps as it is till it lands: room and columns are judged where it rests.
    if (card?.riding) continue

    const cap = freeSpaceUnder(w, snow, ic.rootX, ic.rootY)
    const hit = w.surfaceHit
    const surfaceY = hit.surfaceY
    const surfaceKind = hit.kind
    const surfaceCard = hit.cardId
    const heapDepth = hit.heapDepthPx
    const reach = Number.isFinite(surfaceY) ? surfaceY - ic.rootY : Infinity
    const level = card?.level ?? 0
    const canColumn = ic.col !== 'work' && columnFits(w, ic, level, surfaceKind, surfaceCard, reach)

    if (ic.column) {
      const lower = w.cardById.get(ic.columnBelow)
      if (rideTogether(card, lower)) continue
      if (holdsColumn(ic, lower, surfaceCard, reach)) {
        // Snow piling up on the card below buries the column's foot; snow gone from it bares it.
        if (Math.abs(reach - ic.length) >= LENGTH_SLACK_PX) {
          ic.length = Math.max(0, reach)
          w.staticDirty = true
        }
        continue
      }
      if (settle) {
        ic.column = false
        ic.columnBelow = ''
        ic.length = Math.min(ic.length, cap)
        w.staticDirty = true
      } else {
        snapIcicle(w, snow, ic, 0, 0, rand, false)
        shatters++
        continue
      }
    }

    // Past the room below: it breaks on what is there, unless it is growing into a column with it.
    if (ic.length > cap + 2 && !(canColumn && ic.length <= reach + 0.5)) {
      if (ic.length >= 8 && !settle) {
        const sy = Number.isFinite(surfaceY) ? surfaceY : ic.rootY + cap
        if (
          shatterAt(
            w,
            snow,
            ic.rootX,
            sy,
            surfaceKind,
            heapDepth,
            ic.length,
            ic.baseWidth,
            ic.swingAngle,
            0,
            ic.seed,
            rand,
          )
        ) {
          shatters++
        }
        ic.length = Math.min(2, cap)
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
        ic.drawnLen = -1
        w.staticDirty = true
      } else {
        ic.length = cap
        if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
      }
      continue
    }

    if (ic.col === 'work') {
      if (ic.length > 0) {
        ic.length = settle ? 0 : Math.max(0, ic.length - WORK_MELT_RATE * dtGrowth)
        if (allowSpawns && ic.length > 4 && rand() < 0.14) spawnDrip(w, ic, true)
        if (ic.length <= 0.5) ic.length = 0
        if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
      }
      continue
    }

    const target = icicleLength(ic, level)
    const maxLen = canColumn ? reach : Math.min(target, cap)
    if (settle) {
      // What its age says at once, but not for under LENGTH_SLACK_PX either way: the room below moves
      // by a rounded px with the board (the toolbar folding as the page scrolls), and every icicle
      // that fills its room would be drawn again on each measure, a px longer, a px shorter (#1206).
      if (Math.abs(ic.length - maxLen) >= LENGTH_SLACK_PX || ic.column !== canColumn) {
        ic.length = Math.max(0, maxLen)
        w.staticDirty = true
      }
      ic.column = canColumn
      ic.columnBelow = canColumn ? surfaceCard : ''
      continue
    }
    if (allowSpawns && ic.regrowCooldown <= 0 && ic.length < maxLen) {
      const rate = Math.max(REGROW_MIN_PX_PER_SEC, ic.fullLength / REGROW_SEC) * w.growthScale
      ic.length = Math.min(maxLen, ic.length + rate * dtGrowth)
      // The last stretch to the rime below closes in one go: it touches, and the two fuse.
      if (canColumn && ic.length >= maxLen - 2.5) {
        ic.length = maxLen
        ic.column = true
        ic.columnBelow = surfaceCard
        w.staticDirty = true
      }
      if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
    }

    if (allowSpawns && ic.length >= 10) {
      // Young ice drips: water runs down and freezes at the tip. Old ice is still.
      if (level < DRIP_LEVEL_MAX && !ic.column) {
        const dripScale = Math.min(10, w.growthScale)
        ic.dripCooldown -= dtGrowth * dripScale
        if (ic.dripCooldown <= 0) {
          ic.dripCooldown = 18 + rand() * 37
          spawnDrip(w, ic, false)
        }
      }
      ic.glintCooldown -= dtGrowth
      if (ic.glintCooldown <= 0 && ic.glintProgress === 0) {
        ic.glintCooldown = 18 + rand() * 27
        ic.glintProgress = 0.01
      }
    }
  }

  // 3. New icicles where a card got colder than their threshold.
  let added = false
  if (allowSpawns || settle) {
    for (let i = 0; i < w.cards.length && w.aliveCount < MAX_ICICLES; i++) {
      const c = w.cards[i]
      if (!c || c.room < STAR_MIN_SPACE_PX || c.col === 'work') continue
      if (culled && (c.bottom + MAX_FULL_LEN < viewTop || c.bottom > viewBottom)) continue
      for (let k = 0; k < c.specs.length && w.aliveCount < MAX_ICICLES; k++) {
        if ((c.specMask & (1 << k)) !== 0) continue
        const spec = c.specs[k]
        if (!spec || icicleLength(spec, c.level) < 1.5) continue
        if (allocIcicle(w, snow, c, k, settle)) added = true
      }
    }
  }

  // 4. Lips toward their card's level, seams toward their cover, work melting, chips growing back.
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active || fr.melting) continue
    if (culled && (fr.rootY + LIP_TOOTH_MAX_PX + SEAM_MAX_GAP_PX < viewTop || fr.rootY - FROST_UP_PX > viewBottom))
      continue
    const card = w.cardById.get(fr.cardId)
    const stepBefore = Math.round(fr.progress * LIP_STEPS)
    const seamBefore = Math.round(fr.seam * SEAM_STEPS)
    if (fr.col === 'work') {
      if (fr.progress > 0) {
        fr.progress = settle ? 0 : Math.max(0, fr.progress - 0.35 * dtGrowth)
        if (fr.progress === 0) {
          fr.chipMask = 0
          fr.regrowCooldown = 0
          fr.chipRegrowAcc = 0
        }
      }
      if (fr.seam > 0) crackSeam(w, fr, 0, 0, rand, settle)
    } else {
      const pace = ICICLE_STATE_RATE[fr.col] * w.growthScale
      if (settle) {
        fr.chipMask = 0
        fr.regrowCooldown = 0
        fr.chipRegrowAcc = 0
      } else if (allowSpawns && fr.chipMask !== 0) {
        if (fr.regrowCooldown > 0) {
          fr.regrowCooldown = Math.max(0, fr.regrowCooldown - dtGrowth)
        } else {
          fr.chipRegrowAcc += dtGrowth * 0.12 * pace
          while (fr.chipRegrowAcc >= 1 && fr.chipMask !== 0) {
            fr.chipMask = (fr.chipMask & (fr.chipMask - 1)) >>> 0
            fr.chipRegrowAcc -= 1
            w.staticDirty = true
          }
        }
      }
      const target = card?.level ?? 0
      if (settle) fr.progress = target
      else if (allowSpawns && fr.progress < target) {
        fr.progress = Math.min(target, fr.progress + LIP_REGROW_PER_SEC * Math.max(1, pace) * dtGrowth)
      } else if (fr.progress > target + 0.02) {
        fr.progress = Math.max(target, fr.progress - LIP_REGROW_PER_SEC * dtGrowth)
      }

      const below = fr.seamBelow ? w.cardById.get(fr.seamBelow) : undefined
      const want = below && card ? seamWanted(w, card.level, below.level) : 0
      if (fr.seamCooldown > 0) fr.seamCooldown = settle ? 0 : Math.max(0, fr.seamCooldown - dtGrowth)
      if (fr.seam > 0 && want === 0) crackSeam(w, fr, 0, 0, rand, settle)
      else if (settle) fr.seam = want
      else if (allowSpawns && fr.seamCooldown <= 0 && fr.seam < want) {
        fr.seam = Math.min(want, fr.seam + (Math.max(1, pace) / SEAM_REFREEZE_SEC) * dtGrowth)
      }
    }
    if (Math.round(fr.progress * LIP_STEPS) !== stepBefore || Math.round(fr.seam * SEAM_STEPS) !== seamBefore) {
      w.staticDirty = true
    }
  }

  // 5. A lip for a card that got cold since the last sync.
  if (allowSpawns || settle) {
    for (let i = 0; i < w.cards.length && w.fringeCount < MAX_FRINGES; i++) {
      const c = w.cards[i]
      if (!c || c.fringeSlot >= 0 || c.col === 'work' || c.level <= 0.01) continue
      if (allocLip(w, snow, c, settle ? c.level : 0)) {
        added = true
        const fr = w.fringes[c.fringeSlot]
        if (fr) wireSeam(w, c, fr, settle)
      }
    }
  }
  if (added) rebuildIndex(w)
  return shatters
}

/**
 * Brings the ice up to `nowMs` at once, as its age says, with no growth to watch and nothing falling
 * or dripping: for a page whose frames rest (reduced motion, a quiet board). True when it changed.
 */
export function ageIcicles(w: IcicleWorld, snow: SnowWorld, nowMs: number): boolean {
  w.nowMs = nowMs
  tickIce(w, snow, 0, false, Math.random, true)
  return w.staticDirty
}

// ------------------------------------------------------------------ pointer hit test & swipe

let clipLo = 0
let clipHi = 1

function clipRange(a: number, b: number, lo: number, hi: number): boolean {
  const d = b - a
  if (Math.abs(d) < 1e-6) {
    if (a < lo || a > hi) return false
    clipLo = 0
    clipHi = 1
    return true
  }
  let t0 = (lo - a) / d
  let t1 = (hi - a) / d
  if (t0 > t1) {
    const tmp = t0
    t0 = t1
    t1 = tmp
  }
  clipLo = t0 > 0 ? t0 : 0
  clipHi = t1 < 1 ? t1 : 1
  return clipLo <= clipHi
}

function pointInAnyCard(w: IcicleWorld, contentX: number, contentY: number): boolean {
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    const left = c.left + c.offsetX
    const top = c.top + c.offsetY
    if (contentX >= left && contentX <= left + c.width && contentY >= top && contentY <= top + c.height) {
      return true
    }
  }
  return false
}

function icicleHitHalfW(ic: Icicle, localY: number): number {
  const t = clamp(localY / Math.max(1, ic.length), 0, 1)
  const growFrac = Math.min(1, ic.length / Math.max(1, ic.fullLength))
  const drawWidth = ic.baseWidth * (0.45 + 0.55 * growFrac)
  return Math.max(HIT_MIN_WIDTH_PX * 0.5, drawWidth * 0.5 * (1 - t) ** 1.32 + HIT_PAD_PX)
}

function chipIcicle(w: IcicleWorld, snow: SnowWorld, ic: Icicle, vx: number, vy: number, rand: () => number): number {
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (d?.active && d.icicleSlot === ic.slot && d.phase === 'swell') {
      d.active = false
      w.dripCount = Math.max(0, w.dripCount - 1)
    }
  }
  const hitY = ic.drawY + ic.length * 0.5
  const hit = surfaceBelow(w, snow, ic.drawX, ic.drawY)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : ic.drawY + ic.length + 24
  const count = Math.round(3 + clamp(ic.length / 18, 0, 1) * 4)
  spawnChipShards(w, ic.drawX, hitY, count, vx, vy, sy, rand)
  ic.length = 0
  ic.column = false
  ic.columnBelow = ''
  ic.phase = 'attached'
  ic.crackTimer = 0
  ic.swingAngle = 0
  ic.swingVel = 0
  ic.pushWobble = false
  ic.glintProgress = 0
  ic.regrowCooldown = REGROW_COOLDOWN_SEC
  ic.drawnLen = -1
  ic.isDynamic = false
  w.staticDirty = true
  return 1
}

function chipFringeSpan(
  w: IcicleWorld,
  snow: SnowWorld,
  fr: FrostFringe,
  spanMinX: number,
  spanMaxX: number,
  vx: number,
  vy: number,
  rand: () => number,
): number {
  if (fr.melting || fr.progress <= 0.05 || fr.width <= 0) return 0
  const clampedMin = Math.max(fr.drawX, spanMinX)
  const clampedMax = Math.min(fr.drawX + fr.width, spanMaxX)
  if (clampedMax <= clampedMin) return 0
  const b0 = clamp(Math.floor(((clampedMin - fr.drawX) / fr.width) * FRINGE_BUCKETS), 0, FRINGE_BUCKETS - 1)
  const b1 = clamp(Math.floor(((clampedMax - fr.drawX) / fr.width) * FRINGE_BUCKETS), 0, FRINGE_BUCKETS - 1)
  let mask = 0
  for (let b = b0; b <= b1; b++) mask = (mask | (1 << b)) >>> 0
  const newlyChipped = (mask & ~fr.chipMask) >>> 0
  if (newlyChipped === 0) return 0
  fr.chipMask = (fr.chipMask | newlyChipped) >>> 0
  fr.regrowCooldown = REGROW_COOLDOWN_SEC
  w.staticDirty = true

  let bits = 0
  let m = newlyChipped
  while (m !== 0) {
    m = (m & (m - 1)) >>> 0
    bits++
  }
  const hitX = (clampedMin + clampedMax) * 0.5
  const hitY = fr.drawY + Math.min(3, fr.maxToothPx * 0.5)
  const hit = surfaceBelow(w, snow, hitX, fr.drawY + 1)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : hitY + 24
  const count = Math.min(8, Math.max(3, Math.ceil(bits * 1.2)))
  spawnChipShards(w, hitX, hitY, count, vx, vy, sy, rand)
  // A seam chips with it: its pieces drop out of the gap onto the card below.
  if (fr.seam > 0.05 && fr.seamGap > 2) {
    spawnChipShards(
      w,
      hitX,
      fr.drawY + fr.seamGap * 0.5,
      Math.min(6, 1 + bits),
      vx,
      vy,
      fr.drawY + fr.seamGap + 1,
      rand,
    )
  }
  return 1
}

/** How far below a lip's card it can be hit: its teeth, or its seam down to the card below. */
function lipBand(fr: FrostFringe): number {
  return fr.seam > 0.05 && fr.seamGap > fr.maxToothPx ? fr.seamGap : fr.maxToothPx
}

/**
 * Returns the closest visible star icicle hit at `(contentX, contentY)` strictly outside every
 * card rect, or null when reduced motion is active or the point falls inside a card.
 */
export function hitTestIcicle(w: IcicleWorld, contentX: number, contentY: number): Icicle | null {
  if (w.still || pointInAnyCard(w, contentX, contentY)) return null
  let best: Icicle | null = null
  let bestDist = Infinity
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || c.icicleHead < 0) continue
    const cardLeft = c.left + c.offsetX
    const cardBottom = c.bottom + c.offsetY
    if (
      contentY < cardBottom ||
      contentY > cardBottom + BAND_STAR_H ||
      contentX < cardLeft - SWIPE_BAND_X_PAD ||
      contentX > cardLeft + c.width + SWIPE_BAND_X_PAD
    ) {
      continue
    }
    for (let slot = c.icicleHead; slot >= 0; slot = w.icicleNext[slot] ?? -1) {
      const ic = w.icicles[slot]
      if (!ic?.active || (ic.phase !== 'attached' && ic.phase !== 'cracking')) continue
      if (ic.length < MIN_HIT_LEN) continue
      const dx = contentX - ic.drawX
      const dy = contentY - ic.drawY
      const cos = Math.cos(-ic.swingAngle)
      const sin = Math.sin(-ic.swingAngle)
      const lx = dx * cos - dy * sin
      const ly = dx * sin + dy * cos
      if (ly < 0 || ly > ic.length + HIT_PAD_PX) continue
      const dist = Math.abs(lx)
      if (dist <= icicleHitHalfW(ic, ly) && dist < bestDist) {
        best = ic
        bestDist = dist
      }
    }
  }
  return best
}

/**
 * Returns the lip (or its seam) hit at `(contentX, contentY)` outside cards when unchipped ice exists
 * around the point, or null otherwise.
 */
export function hitTestFringe(w: IcicleWorld, contentX: number, contentY: number): FrostFringe | null {
  if (w.still || pointInAnyCard(w, contentX, contentY)) return null
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || c.fringeSlot < 0) continue
    const fr = w.fringes[c.fringeSlot]
    if (!fr?.active || fr.melting || fr.progress <= 0.05 || fr.width <= 0) continue
    if (contentY <= fr.drawY || contentY > fr.drawY + lipBand(fr) + HIT_PAD_PX) continue
    if (contentX < fr.drawX - HIT_PAD_PX || contentX > fr.drawX + fr.width + HIT_PAD_PX) continue
    const b0 = clamp(
      Math.floor(((contentX - FRINGE_CLICK_RADIUS - fr.drawX) / fr.width) * FRINGE_BUCKETS),
      0,
      FRINGE_BUCKETS - 1,
    )
    const b1 = clamp(
      Math.floor(((contentX + FRINGE_CLICK_RADIUS - fr.drawX) / fr.width) * FRINGE_BUCKETS),
      0,
      FRINGE_BUCKETS - 1,
    )
    let mask = 0
    for (let b = b0; b <= b1; b++) mask = (mask | (1 << b)) >>> 0
    if ((~fr.chipMask & mask) >>> 0 !== 0) return fr
  }
  return null
}

/** Snaps or chips a star icicle, or a patch of a lip or seam, at `(contentX, contentY)` if hit outside cards. */
export function tapSnapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  contentX: number,
  contentY: number,
  rand: () => number = Math.random,
): boolean {
  const ic = hitTestIcicle(w, contentX, contentY)
  if (ic) {
    const vx = (contentX - ic.drawX < 0 ? 1 : -1) * (24 + rand() * 24)
    if (ic.length > ic.fullLength * LONG_ICICLE_RATIO) {
      snapIcicle(w, snow, ic, vx, 20, rand, false, undefined, MAX_HANDOFF_SPEED, true)
    } else {
      chipIcicle(w, snow, ic, vx, 10, rand)
    }
    return true
  }
  const fr = hitTestFringe(w, contentX, contentY)
  if (fr) {
    return chipFringeSpan(w, snow, fr, contentX - FRINGE_CLICK_RADIUS, contentX + FRINGE_CLICK_RADIUS, 0, 10, rand) > 0
  }
  return false
}

/**
 * Sweeps a pointer segment `(x0, y0) -> (x1, y1)` over `dtSeconds` in board content space.
 * Fast swipes snap long icicles with the pointer's velocity and spin; slow pushes bend and wobble
 * them on their pendulum spring (or snap past PUSH_SNAP_ANGLE); short icicles, lips and seams chip.
 * Returns the number of icicles/fringe spans broken off (used for rate-limited glass tinkle).
 */
export function swipeIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  dtSeconds: number,
  rand: () => number = Math.random,
): number {
  if (w.still) return 0
  const dx = x1 - x0
  const dy = y1 - y0
  const dist = Math.hypot(dx, dy)
  if (dist < 0.05) return 0
  const dt = clamp(dtSeconds, MIN_SWIPE_DT, MAX_SWIPE_DT)
  const vx = dx / dt
  const vy = dy / dt
  const speed = dist / dt
  if (speed < SWIPE_MIN_SPEED) return 0
  if (pointInAnyCard(w, x0, y0) && pointInAnyCard(w, x1, y1)) return 0

  const segMinX = x0 < x1 ? x0 : x1
  const segMaxX = x0 > x1 ? x0 : x1
  const segMinY = y0 < y1 ? y0 : y1
  const segMaxY = y0 > y1 ? y0 : y1
  let knocked = 0

  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || (c.icicleHead < 0 && c.fringeSlot < 0)) continue
    const cardLeft = c.left + c.offsetX
    const cardBottom = c.bottom + c.offsetY
    const bandH = c.icicleHead >= 0 ? BAND_STAR_H : BAND_FRINGE_H
    if (segMaxY < cardBottom || segMinY > cardBottom + bandH) continue
    if (segMaxX < cardLeft - SWIPE_BAND_X_PAD || segMinX > cardLeft + c.width + SWIPE_BAND_X_PAD) continue

    for (let slot = c.icicleHead; slot >= 0; slot = w.icicleNext[slot] ?? -1) {
      const ic = w.icicles[slot]
      if (!ic?.active || (ic.phase !== 'attached' && ic.phase !== 'cracking')) continue
      if (ic.length < MIN_HIT_LEN) continue

      const cos = Math.cos(-ic.swingAngle)
      const sin = Math.sin(-ic.swingAngle)
      const dx0 = x0 - ic.drawX
      const dy0 = y0 - ic.drawY
      const dx1 = x1 - ic.drawX
      const dy1 = y1 - ic.drawY
      const lx0 = dx0 * cos - dy0 * sin
      const ly0 = dx0 * sin + dy0 * cos
      const lx1 = dx1 * cos - dy1 * sin
      const ly1 = dx1 * sin + dy1 * cos

      if (!clipRange(ly0, ly1, 0.5, ic.length + HIT_PAD_PX)) continue
      const sLo = clipLo
      const sHi = clipHi
      const dlx = lx1 - lx0
      const a = lx0 + sLo * dlx
      const b = lx0 + sHi * dlx
      let sHit: number
      if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) {
        sHit = Math.abs(dlx) > 1e-6 ? clamp(-lx0 / dlx, sLo, sHi) : sLo
      } else {
        sHit = Math.abs(a) <= Math.abs(b) ? sLo : sHi
      }
      const hitLx = lx0 + sHit * dlx
      const hitLy = ly0 + sHit * (ly1 - ly0)
      if (Math.abs(hitLx) > icicleHitHalfW(ic, hitLy)) continue

      const hx = x0 + sHit * dx
      const hy = y0 + sHit * dy
      if (pointInAnyCard(w, hx, hy)) continue

      if (ic.length <= ic.fullLength * LONG_ICICLE_RATIO) {
        if (speed >= CHIP_SWIPE_MIN_SPEED) knocked += chipIcicle(w, snow, ic, vx, vy, rand)
        continue
      }

      const lever = clamp(hitLy / Math.max(8, ic.length), 0.3, 1)
      if (speed >= SWIPE_SNAP_SPEED) {
        // Canvas +angle swings the tip left (-sin(angle)), so rightward motion (vx > 0) spins negative.
        const spin =
          Math.abs(vx) >= 25
            ? clamp(ic.swingVel * 0.6 - (vx / Math.max(24, ic.length)) * 0.45 * lever, -9, 9)
            : (hitLx <= 0 ? -1 : 1) * clamp((speed / Math.max(24, ic.length)) * 0.25, 1.5, 5)
        snapIcicle(w, snow, ic, vx, vy, rand, false, spin, SWIPE_MAX_HANDOFF_SPEED, true)
        knocked++
        continue
      }

      const slowLever = clamp(hitLy / Math.max(8, ic.length), 0.35, 1)
      const pushDx = Math.abs(dx) >= Math.abs(dy) * 0.25 ? dx : (hitLx <= 0 ? 1 : -1) * dist * 0.6
      const pushSign = pushDx >= 0 ? -1 : 1
      const omega = (2 * Math.PI) / PENDULUM_RESPONSE
      const k = omega * omega
      const speedRatio = clamp(speed / SWIPE_SNAP_SPEED, 0, 1)
      const baseTarget = 0.36 * speedRatio * (0.65 + 0.35 * slowLever)
      const sameDir = ic.swingAngle * pushSign
      // Once bent past 0.28 rad in the push direction, continued pushing overcomes the spring and snaps it.
      const thetaTarget = sameDir > 0.28 ? sameDir + baseTarget * 1.15 : baseTarget
      const effDt = Math.min(dt, 0.06)
      ic.swingVel += pushSign * k * thetaTarget * effDt

      if (
        Math.abs(ic.swingAngle) >= PUSH_SNAP_ANGLE ||
        Math.abs(ic.swingAngle + ic.swingVel * 0.03) >= PUSH_SNAP_ANGLE
      ) {
        const fallbackDir = ic.swingAngle >= 0 ? -1 : 1
        const snapVx = Math.abs(vx) >= 20 ? vx : fallbackDir * 120
        const snapVy = Math.max(vy, 20)
        const spin = clamp(ic.swingVel * 0.75, -7, 7)
        snapIcicle(w, snow, ic, snapVx, snapVy, rand, false, spin, SWIPE_MAX_HANDOFF_SPEED, true)
        knocked++
      } else {
        ic.pushWobble = true
        if (!ic.isDynamic) {
          ic.isDynamic = true
          w.staticDirty = true
        }
      }
    }

    if (c.fringeSlot >= 0 && speed >= CHIP_SWIPE_MIN_SPEED) {
      const fr = w.fringes[c.fringeSlot]
      if (fr?.active && !fr.melting && fr.progress > 0.05) {
        if (clipRange(y0, y1, fr.drawY + 0.5, fr.drawY + lipBand(fr) + HIT_PAD_PX)) {
          const sLo = clipLo
          const sHi = clipHi
          const ax = x0 + sLo * dx
          const bx = x0 + sHi * dx
          const mx = (ax + bx) * 0.5
          const my = y0 + (sLo + sHi) * 0.5 * dy
          const minX = ax < bx ? ax : bx
          const maxX = ax > bx ? ax : bx
          if (maxX >= fr.drawX - HIT_PAD_PX && minX <= fr.drawX + fr.width + HIT_PAD_PX && !pointInAnyCard(w, mx, my)) {
            knocked += chipFringeSpan(w, snow, fr, minX - 6, maxX + 6, vx, vy, rand)
          }
        }
      }
    }
  }

  return knocked
}
