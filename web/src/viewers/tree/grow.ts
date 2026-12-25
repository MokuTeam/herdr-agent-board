// The tree grows (#1634): it creaks, the crown goes up with all that hangs on it and out of the picture, new
// branches open under it one after the other, one steps back until the whole of it is in sight again, and
// the garland goes on over the new rings. The hand is never locked out: the places of the tree move, and
// what is dragged goes by them.
import { canvasOf, type Parts } from '../../components/tree-body.ts'
import { type Bulb, FIRST_SWAGS } from '../../models/tree.ts'
import { heightOf, ringBox } from '../../models/tree-size.ts'
import { make } from './dom.ts'
import type { TreePlace } from './host.ts'

/** The tree at one moment of it. */
export interface Pose {
  /** Its size, between two of them, and the size it goes to. */
  size: number
  to: number
  /** The height of the first tree in it, px: how near one stands. */
  high: number
  /** The size whose branches are there already: one can hang something on them. */
  out: number
  /** How far a bough of ring `n` is open: 0 folded along the trunk, 1 where it stays, a little over on the way. */
  open(n: number, bough: number): number
  /** How much of the light green of new needles is left. */
  young: number
  /** The shade the crown throws on what is new. */
  shade: number
  /** How much of a swag of the garland is there. */
  unrolled(swag: number): number
}

/** What it needs of the stage. */
export interface Ground {
  scene: HTMLElement
  view: HTMLElement
  frog: HTMLElement
  place(): TreePlace
  /** The height of the first tree at which all of a tree of that size is in sight. */
  fits(size: number): number
  pose(now: Pose): void
  /** It is grown: that size from now on. */
  grown(size: number): void
  light(power: ((b: Bulb) => number) | null): void
  stir(from: number, to: number, by: number): void
  say(what: 'hear' | 'out' | 'done', size: number): void
  /** The new rings are open: it has been seen. */
  seen(size: number): void
}

// ---------------------------------------------------------------- the moment, ms

/** One hears it before one sees it. */
const CREAK = 1700
/** From one ring to the next. */
const RING = 1150
/** From the last one until somebody steps back, and how long that takes. */
const LOOK = 2100
const BACK = 2000
/** The garland goes on, a swag after the other. */
const SWAG = 950
const NEXT_SWAG = 380

const clamp = (v: number): number => Math.max(0, Math.min(1, v))
const smooth = (v: number): number => clamp(v) ** 3 * (clamp(v) * (clamp(v) * 6 - 15) + 10)
/** From 0 to 1 as a spring goes there, `ms` after it was let go. */
const spring = (ms: number, fade: number, turn: number): number => {
  const s = Math.max(0, ms) / 1000
  return 1 - Math.exp(-fade * s) * (Math.cos(turn * s) + (fade / turn) * Math.sin(turn * s))
}

/** A ring opens in so many pieces. */
const BOUGHS = 9
/** The outer ones first, and at the end those in front. */
const ORDER = Array.from({ length: BOUGHS }, (_, i) => (i % 2 ? BOUGHS - 1 - (i >> 1) : i >> 1))

interface Grain {
  born: number
  x: number
  y: number
  vx: number
  vy: number
  size: number
}

export function growth(ground: Ground) {
  let frame = 0
  /** `at`: the time of its last frame. */
  let show: { from: number; to: number; began: number; seen: number; at: number } | null = null
  let snow: HTMLCanvasElement | null = null
  let grains: Grain[] = []

  /** When ring number `i` of the show, from 0, lets go. */
  const lets = (i: number): number => CREAK + i * RING
  /** When the first of its boughs is out. */
  const outAt = (i: number): number => lets(i) + 420

  function sizeAt(ms: number, from: number, to: number): number {
    // Twice it tries, and gives way a little.
    const tries = [650, 1150].reduce(
      (sum, at, i) => sum + (0.03 + i * 0.02) * Math.sin(clamp((ms - at) / 300) * Math.PI),
      0,
    )
    let size = from + tries
    for (let i = 0; i < to - from; i++) size += spring(ms - lets(i), 4.4, 5.2)
    return size
  }

  function play(now: number): void {
    if (!show) return
    // Nobody saw what went by while the tab was out of view.
    if (now - show.at > 600) show.began += now - show.at
    show.at = now
    const { from, to, began, seen } = show
    const ms = Math.max(0, now - began)
    const rings = to - from
    const back = lets(rings - 1) + LOOK
    const lit = back + BACK - 500
    const end = lit + SWAG + (rings - 1) * NEXT_SWAG + 900
    const passed = (at: number) => ms >= at && seen < at
    const near = ground.fits(from)
    const unrolled = (swag: number) =>
      swag < FIRST_SWAGS + from ? 1 : smooth((ms - lit - (swag - FIRST_SWAGS - from) * NEXT_SWAG) / SWAG)
    ground.pose({
      size: sizeAt(ms, from, to),
      to,
      high: near * (ground.fits(to) / near) ** smooth((ms - back) / BACK),
      out: from + Array.from({ length: rings }, (_, i) => outAt(i)).filter(at => ms >= at).length,
      open: (n, bough) => spring(ms - lets(n - from - 1) - 130 - ORDER.indexOf(bough) * 48, 4.4, 8.4),
      young: 1 - smooth((ms - back) / (end - back)),
      shade: smooth((ms - lets(0) - 700) / 900),
      unrolled,
    })
    // The old lights go down to listen, and come up again with the new ones.
    const dim = 1 - 0.72 * smooth(ms / 900) * (1 - smooth((ms - lit) / 900))
    ground.light(b => {
      if (b.swag < FIRST_SWAGS + from) return dim
      const on = ms - lit - (b.swag - FIRST_SWAGS - from) * NEXT_SWAG - SWAG * 0.35 - (b.x + 0.2) * SWAG * 0.6
      return smooth(on / 420) * (1 + 0.4 * Math.exp(-Math.max(0, on - 420) / 400))
    })
    for (const at of [650, 1150]) if (passed(at)) ground.stir(0, 9, 16)
    for (let i = 0; i < rings; i++) {
      if (passed(lets(i))) {
        ground.stir(0, 9, 40)
        shake(ms)
        if (!i) hop()
      }
      for (let bough = 0; bough < BOUGHS; bough++)
        if (passed(outAt(i) + ORDER.indexOf(bough) * 48)) puff(from + i + 1, bough, ms)
    }
    if (passed(back - 1300)) {
      ground.say('out', to)
      ground.seen(to)
    }
    if (passed(end - 700)) ground.say('done', to)
    fly(ms)
    show.seen = ms
    if (ms < end) frame = requestAnimationFrame(play)
    else finish()
  }

  /** She did not expect it. */
  function hop(): void {
    ground.frog.animate?.([{ translate: '0 0' }, { translate: '0 -17px', easing: 'ease-in' }, { translate: '0 0' }], {
      duration: 460,
      easing: 'cubic-bezier(0.2, 0.7, 0.4, 1)',
    })
  }

  // ---------------------------------------------------------------- the snow it shakes off

  /** Off the crown, wherever it is. */
  function shake(ms: number): void {
    const { left, top, w, h, size } = ground.place()
    const tall = heightOf(Math.floor(size)) * 0.8
    for (let i = 0; i < 70; i++) {
      const y = 0.1 + Math.random() * (tall - 0.1)
      const x = 0.5 + (Math.random() - 0.5) * y * 1.15
      grains.push({
        born: ms + Math.random() * 260,
        x: left + x * w,
        y: top + y * h,
        vx: (Math.random() - 0.5) * 60,
        vy: -30 - Math.random() * 60,
        size: 0.8 + Math.random() * 2,
      })
    }
  }

  /** Off the end of a bough that has just swung open. */
  function puff(n: number, bough: number, ms: number): void {
    const { left, top, h } = ground.place()
    const box = ringBox(n)
    const wide = box.w * h
    const a = angleOf(bough + 0.5)
    const x = left + box.x * h + wide * (0.5 + Math.cos(a) * 0.46)
    const y = top + (box.y + box.h * (0.14 + Math.sin(a) * 0.76)) * h
    for (let i = 0; i < 9; i++)
      grains.push({
        born: ms,
        x: x + (Math.random() - 0.5) * wide * 0.1,
        y,
        vx: Math.cos(a) * 70 + (Math.random() - 0.5) * 90,
        vy: -50 - Math.random() * 90,
        size: 0.8 + Math.random() * 2.2,
      })
  }

  function fly(ms: number): void {
    if (!snow) return
    const { clientWidth: w, clientHeight: h } = ground.scene
    if (snow.width !== w || snow.height !== h) [snow.width, snow.height] = [w, h]
    const ctx = snow.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = '#f6faff'
    grains = grains.filter(g => ms - g.born < 1900)
    for (const g of grains) {
      const s = (ms - g.born) / 1000
      if (s < 0) continue
      // Slowed by the air: it comes down as snow does, not as sand.
      const out = (1 - Math.exp(-s * 2.2)) / 2.2
      ctx.globalAlpha = 0.9 * (1 - s / 1.9) ** 0.8
      ctx.beginPath()
      ctx.arc(g.x + g.vx * out, g.y + g.vy * out + 190 * (s - out), g.size, 0, 7)
      ctx.fill()
    }
    ctx.globalAlpha = 1
  }

  // ----------------------------------------------------------------

  function finish(): void {
    if (!show) return
    const { to } = show
    cancelAnimationFrame(frame)
    show = null
    snow?.remove()
    snow = null
    grains = []
    ground.view.classList.remove('grows')
    ground.light(null)
    ground.grown(to)
  }

  return {
    busy: (): boolean => !!show,
    start(from: number, to: number): void {
      if (show) return
      const now = performance.now()
      show = { from, to, began: now, seen: -1, at: now }
      snow = make('canvas', 'tree-fall', { 'aria-hidden': 'true' })
      ground.scene.append(snow)
      ground.view.classList.add('grows')
      ground.say('hear', to)
      frame = requestAnimationFrame(play)
    },
    /** At once: a task covers the tree. */
    finish,
    destroy(): void {
      cancelAnimationFrame(frame)
      snow?.remove()
      show = null
      ground.view.classList.remove('grows')
    },
  }
}

// ---------------------------------------------------------------- a ring that opens

/** Where bough number `i` begins, from the left one to the right one: from the trunk, 0 to the right, down is a quarter of a turn. */
const angleOf = (i: number): number => Math.PI - 0.16 - (i / BOUGHS) * (Math.PI - 0.32)

/** The rings in the light green of needles that are a day old. */
export function youngOf({ rings }: Parts): HTMLCanvasElement | null {
  if (!rings) return null
  const el = canvasOf(rings.width, rings.height)
  const ctx = el.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(rings, 0, 0)
  ctx.globalCompositeOperation = 'soft-light'
  ctx.fillStyle = 'rgba(222, 250, 130, 0.6)'
  ctx.fillRect(0, 0, el.width, el.height)
  ctx.globalCompositeOperation = 'destination-in'
  ctx.drawImage(rings, 0, 0)
  return el
}

/** Ring `n` cut into its boughs, each on its way from the trunk to where it stays. All open they are the ring. */
export function paintOpening(
  ctx: CanvasRenderingContext2D,
  draw: (ctx: CanvasRenderingContext2D) => void,
  n: number,
  high: number,
  open: (bough: number) => number,
): void {
  const box = ringBox(n)
  const [w, h] = [box.w * high, box.h * high]
  const [px, py] = [box.x * high + w / 2, box.y * high + h * 0.14]
  for (const bough of ORDER) {
    const part = open(bough)
    if (part <= 0.02) continue
    // The outermost two have the slopes above them too, and each laps over the next one.
    const from = bough ? angleOf(bough) + 0.1 : Math.PI + 0.5
    const to = bough === BOUGHS - 1 ? -0.5 : angleOf(bough + 1) - 0.1
    const middle = angleOf(bough + 0.5)
    const long = 0.3 + 0.7 * part
    ctx.save()
    ctx.translate(px, py)
    ctx.rotate((Math.PI / 2 - middle) * (1 - part) * 0.9)
    ctx.scale(long, long)
    ctx.beginPath()
    ctx.moveTo(0, -h * 0.2)
    for (const a of [from, middle, to]) ctx.lineTo(Math.cos(a) * w, Math.sin(a) * w)
    ctx.clip()
    ctx.translate(-px, -py)
    draw(ctx)
    ctx.restore()
  }
}
