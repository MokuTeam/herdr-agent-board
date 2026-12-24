// The hand in the floor's snow (#1414): what a pointer may start there, the balls it makes, drawn,
// and who stands in their way. The physics is models/snowball.ts; SnowCanvas gives it frames, the
// frog and the snowmen.
//
// Work comes first. Only a press on the floor's snow, on a ball or on a snowman starts anything, and
// never on a card, a button or a panel over them. A mouse needs no element for it: the snow is only
// looked up under the press. A finger needs one, as the browser decides about scrolling before the
// page is asked: a strip over the free floor under the last card that leaves every vertical swipe to
// the page, and takes a sideways one or a finger that rests a moment.
//
// A ball is three layers that only ever change by a transform: the snow, its grains (a small canvas
// each grain is drawn on once, where it was taken in, which is what turns) and the light, which does not.
import type { Snowman } from '../../../src/core/winter.ts'
import { CELL, FLOOR_CAP_MAX, puffSnow, type SnowWorld } from '../models/snow.ts'
import {
  type Ball,
  ballAt,
  createYard,
  grab,
  grainsOf,
  groundAt,
  MAX_BALL_R,
  type Post,
  pileOf,
  pinch,
  release,
  snowUnder,
  stepYard,
  takeBall,
  wakeYard,
  type YardEvents,
  yardBusy,
} from '../models/snowball.ts'
import type { Figure } from '../models/snowman.ts'

export const BALL_BOX = 2 * (MAX_BALL_R + 1)
/** A finger that rests this long takes the snow under it. */
const HOLD_MS = 230
/** A mouse that moved no further than this has clicked. */
const SLOP_PX = 4
const HEAD_OFF_PX = 14
/** The hand's speed is that of its last moments. */
const SPEED_MS = 90
/** How high over the snow a hand may still be looked for, px. */
const NEAR_PX = FLOOR_CAP_MAX * CELL + 60

/** What a snowball picks up on the floor of a board for developers. */
const LOST = [';', '}', '//', '=>', '?.', 'TODO', '()', '{}']
const LOST_EVERY = 170

/** One grain on a ball, or now and then something that lay in the snow. */
export function drawGrain(ctx: CanvasRenderingContext2D, angle: number, at: number, shade: number, nth: number): void {
  const mid = BALL_BOX / 2
  if (nth % LOST_EVERY === 50) {
    const text = LOST[(Math.floor(nth / LOST_EVERY) + shade) % LOST.length] as string
    // As far out as its corners stay in the ball.
    const inside = Math.sqrt(Math.max(0, (at - 1) ** 2 - (text.length * 3) ** 2)) - 4
    ctx.save()
    ctx.translate(mid + Math.cos(angle) * inside, mid + Math.sin(angle) * inside)
    ctx.rotate(angle + Math.PI / 2)
    ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    // Clean snow around it, or it reads as dirt.
    ctx.lineWidth = 3
    ctx.lineJoin = 'round'
    ctx.strokeStyle = 'rgba(246, 250, 255, 0.9)'
    ctx.strokeText(text, 0, 0)
    ctx.fillStyle = 'rgba(34, 56, 100, 0.92)'
    ctx.fillText(text, 0, 0)
    ctx.restore()
    return
  }
  const dent = nth % 13 === 0 ? 1.2 + shade / 190 : 0
  // Nothing of it stands out over the ball's edge.
  const within = Math.max(0, at - (dent || 1.5) - 0.8)
  const x = mid + Math.cos(angle) * within
  const y = mid + Math.sin(angle) * within
  if (dent) {
    // A dent with its lit lower lip: what the eye follows when it rolls.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.5)'
    ctx.beginPath()
    ctx.arc(x + 0.5, y + 0.7, dent, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = `rgba(66, 98, 152, ${0.09 + shade / 2800})`
    ctx.beginPath()
    ctx.arc(x, y, dent, 0, Math.PI * 2)
    ctx.fill()
    return
  }
  ctx.fillStyle = shade > 140 ? 'rgba(255, 255, 255, 0.55)' : `rgba(74, 106, 160, ${0.05 + shade / 1100})`
  ctx.fillRect(x - 1.1, y - 1.1, 2.2, 2.2)
}

/** A canvas for a ball's grains, sharp on this screen. */
export function grainCanvas(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.ceil(BALL_BOX * dpr)
  canvas.height = Math.ceil(BALL_BOX * dpr)
  const ctx = canvas.getContext('2d')
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
  return ctx
}

/** A ball nobody saw being rolled: its grains from the middle out. `clean`: with nothing lost in it. */
export function drawGrains(ctx: CanvasRenderingContext2D, r: number, rand: () => number, clean = false): void {
  const count = grainsOf(r)
  for (let n = 0; n < count; n++) {
    const at = Math.max(0, r * Math.sqrt((n + 1) / count) - rand() * 1.6)
    const nth = clean && n % LOST_EVERY === 50 ? 1 : n
    drawGrain(ctx, rand() * Math.PI * 2, at, (rand() * 256) | 0, nth)
  }
}

/** A snowman where he stands on this page. */
export interface Placed {
  man: Snowman
  /** Content px. */
  x: number
  figure: Figure
}

export interface YardHost {
  world: SnowWorld
  /** Where the content's corner is in the document. */
  origin: { x: number; y: number }
  balls(): HTMLElement | null
  strip(): HTMLElement | null
  /** Whether what was pressed is the board's own ground. */
  free(target: EventTarget | null): boolean
  wake(): void
  whole(balls: readonly [Ball, Ball, Ball]): void
  hit(post: Post, ball: Ball, speed: number): void
  ice(x0: number, y0: number, x1: number, y1: number, dt: number): number
  /** A tap on him; `nose`: in his face. */
  poke(placed: Placed, nose: boolean): void
  /** His head was pulled off: he is a pile of two again and a ball in the hand. */
  apart(placed: Placed): void
}

interface View {
  el: HTMLDivElement
  body: HTMLElement
  light: HTMLElement
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D | null
  drawn: number
  move: string
  size: string
  turn: string
}

interface Press {
  id: number
  touch: boolean
  target: Element | null
  x: number
  y: number
  ball: Ball | null
  man: Placed | null
  started: boolean
  /** The finger rested on a snowman's head: it comes off in any direction now. */
  held: boolean
  trail: { x: number; y: number; at: number }[]
  timer?: ReturnType<typeof setTimeout>
}

const manHigh = (p: Placed): number => p.figure.high * p.figure.scale * (1 - 0.52 * p.man.melt)
const manHalf = (p: Placed): number => p.man.r[0] * p.figure.scale * (1 + 0.24 * p.man.melt)

export function snowYard(host: YardHost) {
  const { world, origin } = host
  const yard = createYard()
  const views = new Map<Ball, View>()
  const root = document.documentElement
  let men: readonly Placed[] = []
  let frog: Post | null = null
  let press: Press | null = null
  let swallowTimer: ReturnType<typeof setTimeout> | undefined
  let leaving: View[] = []
  let over = ''
  let strip: HTMLElement | null = null
  /** Where a pointer was last, content px. */
  const last = { x: 0, y: 0, at: Number.NEGATIVE_INFINITY }

  function viewOf(ball: Ball): View {
    const known = views.get(ball)
    if (known) return known
    const el = document.createElement('div')
    el.className = 'snow-ball'
    const body = document.createElement('i')
    body.className = 'snow-ball-body'
    const canvas = document.createElement('canvas')
    const light = document.createElement('i')
    light.className = 'snow-ball-light'
    el.append(body, canvas, light)
    const view: View = { el, body, light, canvas, ctx: grainCanvas(canvas), drawn: 0, move: '', size: '', turn: '' }
    views.set(ball, view)
    host.balls()?.append(el)
    return view
  }

  function dropView(view: View): void {
    view.el.remove()
    view.canvas.width = 0
    view.canvas.height = 0
  }

  const events: YardEvents = {
    grain(ball, angle, at, shade) {
      const view = viewOf(ball)
      if (view.ctx) drawGrain(view.ctx, angle, at, shade, view.drawn++)
    },
    gone(ball) {
      const view = views.get(ball)
      views.delete(ball)
      if (view) dropView(view)
    },
    whole(balls) {
      // Their pictures stay until the snowman is on the page, so nothing blinks.
      for (const ball of balls) {
        const view = views.get(ball)
        views.delete(ball)
        if (view) leaving.push(view)
        takeBall(yard, ball, events)
      }
      host.whole(balls)
    },
    hit: (post, ball, speed) => host.hit(post, ball, speed),
    ice: (x0, y0, x1, y1, dt) => host.ice(x0, y0, x1, y1, dt),
  }

  function draw(): void {
    for (const ball of yard.balls) {
      const view = viewOf(ball)
      const flat = Math.max(-0.35, Math.min(0.35, ball.squash.v))
      // Squashed on the ground side: its foot stays where it stands.
      const foot = ball.r * flat * 0.6
      const move = `translate(${ball.x.toFixed(2)}px, ${(ball.y + foot).toFixed(2)}px) scale(${(1 + flat * 0.5).toFixed(4)}, ${(1 - flat * 0.6).toFixed(4)})`
      if (move !== view.move) {
        view.move = move
        view.el.style.transform = move
      }
      const size = `scale(${((ball.r * 2) / BALL_BOX).toFixed(4)})`
      if (size !== view.size) {
        view.size = size
        view.body.style.transform = size
        view.light.style.transform = size
      }
      const turn = `rotate(${ball.angle.toFixed(4)}rad)`
      if (turn !== view.turn) {
        view.turn = turn
        view.canvas.style.transform = turn
      }
    }
  }

  const at = (e: { clientX: number; clientY: number }) => ({
    px: e.clientX + (window.scrollX || 0) - origin.x,
    py: e.clientY + (window.scrollY || 0) - origin.y,
  })
  const floorY = (): number => (world.floor?.solid ? world.floor.row * CELL : 0)

  function manAt(px: number, py: number): Placed | null {
    const up = floorY() - py
    for (const p of men) {
      if (Math.abs(px - p.x) > manHalf(p) + 4 || up < -4) continue
      if (up <= (p.man.melt >= 1 ? 14 : manHigh(p) + 6)) return p
    }
    return null
  }

  /** Whether it is his head there, and still one that comes off. */
  function headAt({ man, figure }: Placed, py: number): boolean {
    return man.melt < 0.35 && py < floorY() - (figure.at[2] - man.r[2] * 0.8) * figure.scale
  }

  function hover(what: string): void {
    if (what === over) return
    over = what
    if (what) root.dataset.snowHand = what
    else delete root.dataset.snowHand
  }

  const noSelect = (e: Event): void => e.preventDefault()
  /** What the browser makes of a drag that was ours is no click. */
  const noClick = (e: Event): void => {
    e.stopImmediatePropagation()
    e.preventDefault()
  }

  function letGo(): void {
    if (press?.timer) clearTimeout(press.timer)
    press = null
    document.removeEventListener('selectstart', noSelect)
    hover('')
  }

  function start(p: Press, px: number, py: number): void {
    if (!p.ball && !pinch(yard, world, p.x, p.y, events)) {
      letGo()
      return
    }
    if (p.ball) grab(yard, p.ball, p.x, p.y)
    if (p.timer) clearTimeout(p.timer)
    p.started = true
    p.target?.setPointerCapture?.(p.id)
    if (yard.hold) {
      yard.hold.px = px
      yard.hold.py = py
    }
    if (p.touch) navigator.vibrate?.(8)
    hover('hold')
    host.wake()
  }

  /** The head comes off in the hand; the two under it stay as they stood. */
  function behead(p: Press, placed: Placed, px: number, py: number): void {
    const { man, figure, x } = placed
    const pile: Ball[] = []
    for (let i = 0; i < 3; i++) {
      const r = (man.r[i] as number) * figure.scale
      const ball: Ball = {
        id: yard.nextId++,
        x,
        y: floorY() - (figure.at[i] as number) * figure.scale,
        vx: 0,
        vy: 0,
        r,
        grains: grainsOf(r),
        angle: 0,
        state: 'rest',
        below: i === 1 ? (pile[0] ?? null) : null,
        squash: { v: 0, vel: i === 2 ? 0 : 1.6 },
      }
      const view = viewOf(ball)
      if (view.ctx) drawGrains(view.ctx, r, Math.random)
      view.drawn = ball.grains
      pile.push(ball)
      yard.balls.push(ball)
    }
    draw()
    host.apart(placed)
    p.man = null
    p.ball = pile[2] as Ball
    start(p, px, py)
  }

  const down = (e: PointerEvent): void => {
    // A second finger: they are here to zoom.
    if (press?.touch && !press.started && !e.isPrimary) letGo()
    if (press || yard.hold || !world.floor?.solid) return
    if (!e.isPrimary || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    // A pen scrolls like a finger where the strip is, and is a mouse where there is none.
    const touch = e.pointerType === 'touch' || (e.pointerType === 'pen' && e.target === strip)
    if (touch ? !strip || e.target !== strip : !host.free(e.target)) return
    const { px, py } = at(e)
    const ball = ballAt(yard, px, py, touch ? 14 : 4)
    const man = ball ? null : manAt(px, py)
    if (!ball && !man && !snowUnder(world, px, py)) return
    const p: Press = {
      id: e.pointerId,
      touch,
      target: e.target instanceof Element ? e.target : null,
      x: px,
      y: py,
      ball,
      man,
      started: false,
      held: false,
      trail: [{ x: px, y: py, at: performance.now() }],
    }
    press = p
    document.addEventListener('selectstart', noSelect)
    if (touch) {
      p.timer = setTimeout(() => {
        if (!man) start(p, p.x, p.y)
        else if (headAt(man, py)) {
          p.held = true
          navigator.vibrate?.(8)
        }
      }, HOLD_MS)
    } else if (ball) start(p, px, py)
    else if (!man) {
      puffSnow(world, px, py, 0, -30, 4)
      host.wake()
    }
  }

  const move = (e: PointerEvent): void => {
    const p = press
    last.x = e.clientX + (window.scrollX || 0) - origin.x
    last.y = e.clientY + (window.scrollY || 0) - origin.y
    last.at = performance.now()
    if (!p) {
      if (e.pointerType !== 'mouse' || e.buttons) return
      const floor = floorY()
      const y = e.clientY + (window.scrollY || 0) - origin.y
      const { px, py } = at(e)
      const mine =
        floor > 0 &&
        y >= floor - NEAR_PX &&
        host.free(e.target) &&
        (ballAt(yard, px, py, 4) || manAt(px, py) || snowUnder(world, px, py))
      hover(mine ? 'over' : '')
      return
    }
    if (e.pointerId !== p.id) return
    const { px, py } = at(e)
    const now = performance.now()
    p.trail.push({ x: px, y: py, at: now })
    while (p.trail.length > 2 && now - (p.trail[0]?.at ?? now) > SPEED_MS) p.trail.shift()
    if (p.started) {
      if (yard.hold) {
        yard.hold.px = px
        yard.hold.py = py
        host.wake()
      }
      return
    }
    const dx = px - p.x
    const dy = py - p.y
    // Up and down is the page's, for him as for the snow, until the finger has held on for a moment.
    const sideways = Math.abs(dx) > Math.abs(dy) * 1.3
    if (p.man) {
      if (Math.hypot(dx, dy) < HEAD_OFF_PX) return
      if (headAt(p.man, p.y) && (sideways || p.held || !p.touch)) behead(p, p.man, px, py)
      else letGo()
    } else if (p.touch) {
      if (Math.abs(dx) > 8 && sideways) start(p, px, py)
      else if (Math.hypot(dx, dy) > 14) letGo()
    } else if (Math.hypot(dx, dy) > SLOP_PX) start(p, px, py)
  }

  const up = (e: PointerEvent): void => {
    const p = press
    if (!p || e.pointerId !== p.id) return
    if (p.started) {
      const now = performance.now()
      const first = p.trail.find(s => now - s.at <= SPEED_MS)
      const last = p.trail.at(-1)
      const dt = first && last ? (now - first.at) / 1000 : 0
      const thrown = e.type === 'pointerup' && first && last && dt > 0.008
      release(yard, thrown ? (last.x - first.x) / dt : 0, thrown ? (last.y - first.y) / dt : 0)
      host.wake()
      window.addEventListener('click', noClick, { capture: true, once: true })
      clearTimeout(swallowTimer)
      swallowTimer = setTimeout(() => window.removeEventListener('click', noClick, true), 60)
    } else if (p.man && e.type === 'pointerup') host.poke(p.man, headAt(p.man, p.y))
    letGo()
  }

  /** With the snow in the hand a swipe is the hand's, not the page's. */
  const touchMove = (e: TouchEvent): void => {
    if (press?.started || press?.held) e.preventDefault()
  }
  const menu = (e: Event): void => {
    if (press) e.preventDefault()
  }

  window.addEventListener('pointerdown', down, { passive: true })
  window.addEventListener('pointermove', move, { passive: true })
  window.addEventListener('pointerup', up, { passive: true })
  window.addEventListener('pointercancel', up, { passive: true })

  /** The effects can go off and on again while the scene fades: the nodes are others then. */
  function adopt(): void {
    const now = host.strip()
    if (now !== strip) {
      strip?.removeEventListener('touchmove', touchMove)
      strip?.removeEventListener('contextmenu', menu)
      strip = now
      strip?.addEventListener('touchmove', touchMove, { passive: false })
      strip?.addEventListener('contextmenu', menu)
    }
    const balls = host.balls()
    for (const view of views.values()) if (balls && view.el.parentNode !== balls) balls.append(view.el)
  }
  adopt()

  return {
    yard,
    last,
    /** Whether the hand has something, or is about to. */
    get held(): boolean {
      return press !== null
    },
    busy: (): boolean => yardBusy(yard),
    step(dt: number): void {
      yard.posts = men
        .filter(p => p.man.melt < 0.9)
        .map(p => ({ id: p.man.id, x: p.x, half: manHalf(p) * 0.86, high: manHigh(p) }))
      if (frog) yard.posts.push(frog)
      stepYard(yard, world, dt, events)
      draw()
    },
    /** Who stands on the floor and is not to be driven over: the snowmen, and one that is not finished yet. */
    standing(): Post[] {
      const posts = men
        .filter(p => p.man.melt < 1)
        .map(p => ({ id: p.man.id, x: p.x, half: manHalf(p), high: manHigh(p) }))
      for (const b of yard.balls) {
        if (b.below || b.state === 'hold' || pileOf(yard, b).length < 2) continue
        posts.push({ id: `pile-${b.id}`, x: b.x, half: b.r, high: b.r * 3 })
      }
      return posts
    },
    setMen(next: readonly Placed[]): void {
      men = next
    },
    men: (): readonly Placed[] => men,
    setFrog(post: Post | null): void {
      frog = post
    },
    /** The snowman is on the page: the balls he was made of go. */
    settled(): void {
      for (const view of leaving) dropView(view)
      leaving = []
    },
    /** The lone balls between two places go into the frog's machine. Returns their grains. */
    swallow(from: number, to: number): number {
      let grains = 0
      for (const b of [...yard.balls]) {
        if (b.state === 'hold' || b.state === 'fly' || pileOf(yard, b).length > 1) continue
        if (b.x < Math.min(from, to) || b.x > Math.max(from, to)) continue
        grains += b.grains
        takeBall(yard, b, events)
      }
      return grains
    },
    /** Somebody else's throw: from one place so as to be at the other after `time` seconds. */
    toss(from: string, x: number, y: number, tx: number, ty: number, r: number, time: number, gravity: number): void {
      const ball: Ball = {
        id: yard.nextId++,
        x,
        y,
        vx: (tx - x) / time,
        vy: (ty - y) / time - (gravity * time) / 2,
        r,
        grains: grainsOf(r),
        angle: 0,
        state: 'fly',
        below: null,
        squash: { v: 0, vel: 0 },
        fuse: time,
        from,
      }
      const view = viewOf(ball)
      if (view.ctx) drawGrains(view.ctx, r, Math.random)
      view.drawn = ball.grains
      yard.balls.push(ball)
      draw()
    },
    /** The page was measured: its balls find their ground again, and the finger's strip its height. */
    layout(width: number, high: number, lowest: number): void {
      adopt()
      if (!world.floor?.solid) {
        for (const b of [...yard.balls]) takeBall(yard, b, events)
        letGo()
      }
      for (const b of yard.balls) {
        b.x = Math.max(b.r, Math.min(width - b.r, b.x))
        if (b.state === 'rest' && !b.below) b.y = Math.min(b.y, groundAt(world, b.x, b.r))
      }
      wakeYard(yard)
      if (!strip) return
      const room = world.floor?.solid ? Math.max(0, Math.min(96, high - lowest - 8)) : 0
      const height = `${Math.round(room)}px`
      if (strip.style.height !== height) strip.style.height = height
    },
    /** The hand is gone (another window, another tab): what it held stays where it is. */
    cancel(): void {
      if (press?.started) release(yard, 0, 0)
      letGo()
    },
    dispose(): void {
      letGo()
      clearTimeout(swallowTimer)
      window.removeEventListener('click', noClick, true)
      window.removeEventListener('pointerdown', down)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      strip?.removeEventListener('touchmove', touchMove)
      strip?.removeEventListener('contextmenu', menu)
      for (const view of [...views.values(), ...leaving]) dropView(view)
      views.clear()
      leaving = []
    },
  }
}

export type SnowYard = ReturnType<typeof snowYard>
