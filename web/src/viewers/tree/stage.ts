// The big tree (#1415): its picture, which bends under what is heavy, the garland, and the decorations,
// each a button that hangs from its hook as a pendulum. They are dragged from the box, about the tree
// and back; a click or Enter does the same for who has no wish to drag. One clock runs while something
// moves and stops with it.
import type { TreeDevice } from '../../../../src/core/winter-tree.ts'
import {
  canvasOf,
  type Green,
  greenOf,
  type Parts,
  paintOver,
  paintRing,
  paintStand,
  paintTip,
  SHADE,
} from '../../components/tree-body.ts'
import { bodyOf } from '../../components/tree-paint.ts'
import { type PointerSample, Spring, velocityOf } from '../../models/spring.ts'
import {
  BULB_LAYERS,
  type Bulb,
  branchAt,
  contextOf,
  dryness,
  freeSpot,
  garlandHangs,
  garlandLit,
  isDone,
  LAST_GREEN,
  oldNewYear,
  parcelId,
  starReady,
  TOYS,
  treeDay,
} from '../../models/tree.ts'
import {
  frameOf,
  GROWS,
  grownId,
  growsTo,
  heightOf,
  keptPlace,
  placeOf,
  STAR_OVER,
  sizeOf,
  starOf,
  TREE_ASPECT,
} from '../../models/tree-size.ts'
import { atRest, type Sag, type Swing, sagAt, stepSwing, swing } from '../../models/tree-swing.ts'
import { chime } from './chime.ts'
import { button, madeHow, make, toySprite } from './dom.ts'
import { sweeping } from './dry.ts'
import { finds } from './finds.ts'
import { growth, type Pose, paintOpening, youngOf } from './grow.ts'
import { type TreeHost, type TreePlace, timers } from './host.ts'
import { paintGarland, paintGlow } from './lights.ts'
import { snowfall } from './sparks.ts'
import { star as theStar } from './star.ts'
import { type Character, character, type Near } from './toys.ts'

interface Hung {
  id: string
  el: HTMLButtonElement
  picture: HTMLElement
  /** Its place on the tree, shares of the first tree's picture (models/tree-size.ts). */
  x: number
  y: number
  swing: Swing
  /** Away from its place: in the hand, or on its way to or from it. px of the room. */
  air: { x: number; y: number; vx: number; vy: number; to: 'hand' | 'tree' | 'box' } | null
  /** How far its branch gives way under it, shares of the height. */
  sag: Spring | null
  character: Character
}

interface Hand {
  toy: Hung
  pointer: number
  /** From the hook to where it was gripped, px. */
  dx: number
  dy: number
  fromX: number
  fromY: number
  moved: boolean
  trail: PointerSample[]
  /** It came out of the box: a press that does not move hangs it by itself. */
  fresh: boolean
}

export interface Stage {
  destroy(): void
  key(e: KeyboardEvent): boolean
  /** The tree is on show again, or a task covers it. */
  show(on: boolean): void
  say(text: string, ms?: number): void
  /** The star's row was pressed. */
  star(): void
  /** And the key's. */
  wind(): void
  /** The frog puts something down in her log. */
  writes(): void
}

const device = (): TreeDevice =>
  !window.matchMedia?.('(pointer: coarse)').matches
    ? 'desktop'
    : Math.min(window.screen.width, window.screen.height) < 600
      ? 'phone'
      : 'tablet'

/** The same for this browser every time: what "works on my machine" shows on it. */
const machine = (): number =>
  [...`${navigator.userAgent}|${window.screen.width}`].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 9973, 7)

const NEAR = 5
/** The parcel she came in. */
const COUSIN = parcelId(22)

/** `log` opens what the frog has written down. */
export function stage(host: TreeHost, view: HTMLElement, box: HTMLElement, log: () => void): Stage {
  const { t } = host
  const canvas = make('canvas', 'tree-canvas', { 'aria-hidden': 'true' })
  const layers = Array.from({ length: BULB_LAYERS }, () => make('canvas', 'tree-light', { 'aria-hidden': 'true' }))
  const scene = make('div', 'tree-stage', {}, {}, make('div', 'tree-sky'), canvas, ...layers)
  const toys = make('div', 'tree-toys')
  const bubble = make('p', 'tree-say', { role: 'status' })
  const frog = make('button', 'tree-frog', { type: 'button', 'aria-label': t('tree.log') }, {}, host.frog())
  const story = make('div', 'tree-story', { hidden: '' })
  scene.append(frog, bubble)
  view.prepend(scene)
  view.append(toys, story)

  const hung = new Map<string, Hung>()
  const wait = timers()
  const dry = dryness(Date.now())
  let size = sizeOf(host.tree())
  let parts: Parts | null = null
  /** The branches of a tree of that size, as one picture. */
  let green: Green | null = null
  let sheet: HTMLImageElement | null = null
  let place: TreePlace = { left: 0, top: 0, w: 0, h: 0, foot: 0, size }
  /** While it grows (grow.ts): how it is right now, and the canvas for its branches, which throw their shade on the new ones. */
  let pose: Pose | null = null
  let over: HTMLCanvasElement | null = null
  let young: HTMLCanvasElement | null = null
  /** The height of the first tree the decorations were cut out for. */
  let fitted = 0
  /** Its new rings are being asked for. */
  let asking = false
  let hand: Hand | null = null
  let frame = 0
  let last = 0
  let shown = true
  let gone = false
  let lit = garlandLit(host.tree())
  /** How bright each bulb is while the star has its moment. */
  let power: ((b: Bulb) => number) | null = null
  let told: string | null = null
  let limit: { until: number; seconds: number } | null = null

  // ---------------------------------------------------------------- drawing

  const sags = (): Sag[] =>
    [...hung.values()].flatMap(h => (h.sag && h.sag.value > 0.0004 ? [{ x: h.x, y: h.y, by: h.sag.value }] : []))

  /** Where a hook at (x, y) of the picture is, px of the room. */
  function at(x: number, y: number, bent: readonly Sag[]): { x: number; y: number } {
    const by = bent.length ? sagAt(bent, x, y) : { x: 0, y: 0 }
    return { x: place.left + (x + by.x) * place.w, y: place.top + (y + by.y) * place.h }
  }

  function paint(): void {
    const ctx = canvas.getContext('2d')
    if (!ctx || !parts || !green || !place.w) return
    const scale = canvas.width / Math.max(1, scene.clientWidth)
    const bent = sags()
    const clear = (on: CanvasRenderingContext2D) => {
      on.setTransform(scale, 0, 0, scale, 0, 0)
      on.clearRect(0, 0, scene.clientWidth, scene.clientHeight)
      on.imageSmoothingQuality = 'high'
    }
    clear(ctx)
    const front = over?.getContext('2d')
    if (pose && over && front) {
      const { to, open, young: fresh, shade } = pose
      ctx.translate(place.left, place.top)
      for (let n = to; n > size; n--)
        paintOpening(
          ctx,
          on => {
            if (!parts) return
            paintRing(on, parts, n, place.h)
            if (!young || fresh < 0.01) return
            on.globalAlpha = fresh
            paintRing(on, { ...parts, rings: young }, n, place.h)
          },
          n,
          place.h,
          bough => open(n, bough),
        )
      clear(front)
      paintGreen(front, bent)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      paintOver(ctx, over, SHADE * place.h * scale, shade)
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
    } else paintGreen(ctx, bent)
    // The trunk is behind all of them.
    ctx.save()
    ctx.globalCompositeOperation = 'destination-over'
    ctx.translate(place.left, place.top)
    paintStand(ctx, parts, place.size, place.h)
    ctx.restore()
    if (!garlandHangs(host.tree())) return
    paintGarland(ctx, (x, y) => at(x, y, bent), place.h, sheet, pose?.to ?? size, pose?.unrolled)
    glow(bent)
  }

  function paintGreen(ctx: CanvasRenderingContext2D, bent: readonly Sag[]): void {
    if (!green) return
    const { picture, x, y, w, h } = green
    ctx.drawImage(picture, place.left + x * place.w, place.top + y * place.h, w * place.w, h * place.h)
    for (const s of bent) bend(ctx, bent, s)
  }

  /** The part of the picture around a pressed branch, drawn again in small pieces, each where it went. */
  function bend(ctx: CanvasRenderingContext2D, bent: readonly Sag[], s: Sag): void {
    if (!green) return
    // The whole width, so that no upright seam is left where a piece would end.
    const [x0, x1] = [green.x, green.x + green.w]
    const y0 = Math.max(0, s.y - 0.15)
    const y1 = Math.min(green.h, s.y + 0.34)
    ctx.clearRect(place.left + x0 * place.w - 1, place.top + y0 * place.h, (x1 - x0) * place.w + 2, (y1 - y0) * place.h)
    const cols = Math.ceil((x1 - x0) * 76)
    const rows = 18
    // The points of the picture to a whole width and height of the first tree.
    const [iw, ih] = [green.picture.width / green.w, green.picture.height / green.h]
    // Each piece laps over the next ones, or the sky shows through their soft edges.
    const lap = 0.8
    const [lapX, lapY] = [(lap * iw) / place.w, (lap * ih) / place.h]
    for (let c = 0; c < cols; c++) {
      const u0 = x0 + ((x1 - x0) * c) / cols
      const u1 = x0 + ((x1 - x0) * (c + 1)) / cols
      const um = (u0 + u1) / 2
      let top = at(um, y0, bent)
      for (let r = 0; r < rows; r++) {
        const v0 = y0 + ((y1 - y0) * r) / rows
        const v1 = y0 + ((y1 - y0) * (r + 1)) / rows
        const low = at(um, v1, bent)
        const left = at(u0, (v0 + v1) / 2, bent).x
        const right = at(u1, (v0 + v1) / 2, bent).x
        ctx.drawImage(
          green.picture,
          (u0 - x0) * iw - lapX,
          v0 * ih - lapY,
          (u1 - u0) * iw + 2 * lapX,
          (v1 - v0) * ih + 2 * lapY,
          left - lap,
          top.y - lap,
          right - left + 2 * lap,
          low.y - top.y + 2 * lap,
        )
        top = low
      }
    }
  }

  function glow(bent: readonly Sag[]): void {
    for (const [i, layer] of layers.entries()) {
      const ctx = layer.getContext('2d')
      if (!ctx) continue
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, layer.width, layer.height)
      if (!lit) continue
      const scale = layer.width / Math.max(1, scene.clientWidth)
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      paintGlow(ctx, i, (x, y) => at(x, y, bent), place.h, pose?.to ?? size, power ?? undefined)
    }
  }

  function measure(): void {
    if (gone || !scene.clientWidth) return
    const { clientWidth: w, clientHeight: h } = scene
    const scale = Math.min(2, window.devicePixelRatio || 1)
    for (const el of [canvas, ...layers]) {
      // The lights are soft: half the points do.
      const own = el === canvas ? scale : Math.max(0.75, scale / 2)
      const [cw, ch] = [Math.round(w * own), Math.round(h * own)]
      if (el.width === cw && el.height === ch) continue
      el.width = cw
      el.height = ch
    }
    if (over) [over.width, over.height] = [canvas.width, canvas.height]
    stand(pose?.high ?? fits(size), pose?.size ?? size)
    fitted = place.h
    for (const toy of hung.values()) fit(toy)
    paint()
    draw()
  }

  /** Under the head of the window, with room for the star. */
  function fits(of: number): number {
    const { w, h } = frameOf(of)
    return Math.min((scene.clientHeight * 0.95 - 8) / h, (scene.clientWidth * 0.94) / w)
  }

  /** The tree with its foot on the snow, and what goes with it. */
  function stand(high: number, now: number): void {
    const { clientWidth: w, clientHeight: h } = scene
    const foot = h - Math.min(26, h * 0.035)
    const wide = high * TREE_ASPECT
    place = { h: high, w: wide, left: (w - wide) / 2, top: foot - high * heightOf(now), foot, size: now }
    // One sees how big it is by who stands beside it.
    scene.style.setProperty('--far', Math.sqrt(high / fits(0)).toFixed(4))
    star.lay()
    music.lay()
  }

  /** Its size, and the point it swings from. */
  function fit({ id, el, picture }: Hung): void {
    const toy = TOYS[id]
    if (!toy) return
    const wide = wideOf(id, fitted)
    el.style.width = el.style.height = `${wide}px`
    el.style.marginLeft = `${-toy.hook * wide}px`
    el.style.transformOrigin = `${toy.hook * 100}% 2%`
    picture.style.transformOrigin = `${toy.hook * 100}% 2%`
    if (id === 'context') {
      const { size: grown } = contextOf(host.tree().hung)
      picture.style.transform = `scale(${grown})`
    }
  }

  /** How large it is on a first tree `high` px high. */
  const wideOf = (id: string, high: number): number => Math.max(26, (TOYS[id]?.size ?? 0) * high)

  function draw(): void {
    const bent = sags()
    for (const toy of hung.values()) {
      const spot = toy.air ?? at(toy.x, toy.y, bent)
      const nearer = pose ? ` scale(${(wideOf(toy.id, place.h) / wideOf(toy.id, fitted)).toFixed(4)})` : ''
      toy.el.style.transform = `translate(${spot.x.toFixed(2)}px, ${spot.y.toFixed(2)}px) rotate(${toy.swing.angle.toFixed(2)}deg)${nearer}`
    }
  }

  // ---------------------------------------------------------------- motion

  function step(now: number): void {
    frame = 0
    const dt = Math.min(0.05, (now - (last || now)) / 1000)
    last = now
    let moving = !!hand
    let bending = false
    for (const toy of [...hung.values()]) {
      const weight = TOYS[toy.id]?.weight ?? 1
      const air = toy.air
      if (air && air.to === 'hand' && hand) {
        // The hand's speed as the body feels it, not each single report of the pointer.
        const seen = velocityOf([...hand.trail, { x: hand.trail.at(-1)?.x ?? 0, y: hand.trail.at(-1)?.y ?? 0, t: now }])
        air.vx += (seen.x - air.vx) * Math.min(1, dt * 14)
        air.vy += (seen.y - air.vy) * Math.min(1, dt * 14)
        toy.character.dragged?.(seen.x)
      } else if (air) {
        const goal = air.to === 'box' ? boxSpot(toy.id) : at(toy.x, toy.y, sags())
        // Critically damped, from where it is and as fast as it goes: it can be caught on the way.
        const [k, c] = air.to === 'box' ? [190, 27] : [260, 31]
        for (let left = dt; left > 0; left -= 1 / 240) {
          const h = Math.min(left, 1 / 240)
          air.vx += (-k * (air.x - goal.x) - c * air.vx) * h
          air.vy += (-k * (air.y - goal.y) - c * air.vy) * h
          air.x += air.vx * h
          air.y += air.vy * h
        }
        if (Math.hypot(air.x - goal.x, air.y - goal.y) < 0.6 && Math.hypot(air.vx, air.vy) < 14) arrived(toy, air.to)
        moving = true
      }
      stepSwing(toy.swing, dt, toy.air?.vx ?? 0, weight)
      if (!atRest(toy.swing)) moving = true
      if (toy.sag?.moving) bending = moving = true
    }
    if (bending) paint()
    draw()
    if (told) tellAt(told)
    // One frame at a time, also when something on the way has asked for the next one already.
    if (moving) wake()
    if (!frame) last = 0
  }

  function wake(): void {
    if (!frame && shown && !gone) frame = requestAnimationFrame(step)
  }

  /** The middle of its place in the box, or of the box while it has none there. */
  function boxSpot(id: string): { x: number; y: number } {
    const target = box.querySelector(`[data-toy="${id}"]`) ?? box
    const r = target.getBoundingClientRect()
    const v = view.getBoundingClientRect()
    return { x: r.left - v.left + r.width / 2, y: r.top - v.top + Math.min(r.height / 2 - 20, 40) }
  }

  function arrived(toy: Hung, where: 'hand' | 'tree' | 'box'): void {
    if (where === 'box') {
      toy.character.destroy()
      toy.el.remove()
      hung.delete(toy.id)
      fill()
      return
    }
    toy.air = null
    press(toy)
    nudge(toy)
  }

  /** What is heavy takes its branch down with it. */
  function press(toy: Hung): void {
    const heavy = TOYS[toy.id]?.heavy
    if (!heavy) return
    toy.sag ??= new Spring({ value: 0, precision: 0.0002, onUpdate: wake })
    toy.sag.to(heavy, { damping: 0.42, response: 0.62 })
    if (host.still()) paint()
  }

  /** What hangs near by feels it. */
  function nudge(by: Hung): void {
    if (host.still()) return
    const strong = TOYS[by.id]?.heavy ? 3 : 1
    for (const toy of hung.values()) {
      const [dx, dy] = [(toy.x - by.x) * TREE_ASPECT, toy.y - by.y]
      const near = Math.exp(-(dx * dx + dy * dy) / (0.02 * strong))
      if (toy !== by) toy.swing.speed += near * 42 * strong * Math.sign(dx || 1)
    }
    shed(by, 9 * strong)
    wake()
  }

  /** A dry tree lets go of its needles when it is touched. */
  function shed(toy: Hung, count: number): void {
    if (!dry) return
    const spot = at(toy.x, toy.y, sags())
    broom.shed(spot.x, spot.y, Math.round(count * dry))
  }

  // ---------------------------------------------------------------- hanging

  function create(id: string, x: number, y: number): Hung | null {
    const toy = TOYS[id]
    if (!toy) return null
    const picture = toySprite(id)
    const el = make(
      'button',
      'tree-toy',
      { type: 'button', 'data-toy': id, 'aria-label': t(`tree.toy.${id}`) },
      {},
      picture,
      // As large as a finger needs, however small it looks.
      make('i', 'tree-reach'),
    )
    const one: Hung = {
      id,
      el,
      picture,
      x,
      y,
      swing: swing(toy.rest ?? 0),
      air: null,
      sag: null,
      character: character(id, {
        host,
        el,
        picture,
        machine: machine(),
        tell: text => tell(id, text),
        say,
        near: () => near(one),
        sway: by => {
          if (host.still()) return
          for (const toy of hung.values()) if (toy !== one && !toy.air) toy.swing.speed += by
          wake()
        },
        snow: () => {
          if (host.still()) return
          snowing?.destroy()
          snowing = snowfall(scene, () => {
            snowing = null
          })
        },
        rest: angle => {
          one.swing.rest = angle
          if (host.still()) one.swing.angle = angle
          wake()
        },
        kick: speed => {
          if (!host.still()) one.swing.speed += speed
          wake()
        },
        press: by => {
          one.sag?.to(one.sag.target, { velocity: by })
          wake()
        },
      }),
    }
    listen(one)
    toys.append(el)
    hung.set(id, one)
    fit(one)
    return one
  }

  /** What hangs around it, the nearest first: shares of the tree's height. */
  function near(one: Hung): Near[] {
    return [...hung.values()]
      .filter(toy => toy !== one && !toy.air)
      .map(toy => ({
        id: toy.id,
        dx: (toy.x - one.x) * TREE_ASPECT,
        dy: toy.y - one.y,
        kick(speed: number) {
          if (!host.still()) toy.swing.speed += speed
          shed(toy, 4)
          wake()
        },
        poke: () => toy.character.poke(),
      }))
      .sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy))
  }
  let snowing: { destroy(): void } | null = null

  function listen(toy: Hung): void {
    const { el, id } = toy
    el.addEventListener('pointerdown', e => {
      if (e.button || hand) return
      grip(e, toy, el, false)
    })
    el.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse' || hand) return
      // Brushed by the hand in passing.
      if (!host.still()) toy.swing.speed -= Math.max(-90, Math.min(90, e.movementX * 9))
      wake()
      wait.after(told ? 0 : 180, () => {
        // A quick click has had its answer already.
        if (el.matches(':hover') && !hand && told !== id) tell(id)
      })
    })
    el.addEventListener('pointerleave', () => wait.after(260, maybeQuiet))
    el.addEventListener('focus', () => {
      if (el.matches(':focus-visible')) tell(id)
    })
    el.addEventListener('blur', () => wait.after(60, maybeQuiet))
    // A press with the hand is told apart from a drag in release(); this is Enter and Space.
    el.addEventListener('click', e => {
      if (e.detail === 0) poke(toy)
    })
    el.addEventListener('keydown', e => {
      const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
      if (by) {
        const spot = branchAt(toy.x + (by[0] ?? 0) * 0.02, toy.y + (by[1] ?? 0) * 0.02, reach())
        if (spot) {
          ;[toy.x, toy.y] = [spot.x, spot.y]
          keep(toy)
          if (toy.sag) paint()
          draw()
          tellAt(id)
        }
        e.preventDefault()
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        takeOff(id)
        e.preventDefault()
      }
    })
  }

  const keep = ({ id, x, y }: Hung) => {
    host.change({ op: 'tree-hang', id, ...keptPlace({ x, y }), from: device() })
  }

  function grip(e: PointerEvent, toy: Hung, on: HTMLElement, fresh: boolean): void {
    const v = view.getBoundingClientRect()
    const spot = toy.air ?? at(toy.x, toy.y, sags())
    const [x, y] = [e.clientX - v.left, e.clientY - v.top]
    try {
      on.setPointerCapture(e.pointerId)
    } catch {
      // Gone already (a very quick tap): it ends as a press.
    }
    hand = {
      toy,
      pointer: e.pointerId,
      dx: fresh ? 0 : x - spot.x,
      dy: fresh ? toy.el.offsetHeight * 0.4 : y - spot.y,
      fromX: x,
      fromY: y,
      moved: false,
      trail: [{ x, y, t: performance.now() }],
      fresh,
    }
    // Caught in the air it stays with the hand at once.
    if (toy.air && !fresh) lift(hand)
    on.addEventListener('pointermove', moveHand)
    on.addEventListener('pointerup', release)
    on.addEventListener('pointercancel', cancel)
  }

  function lift(h: Hand): void {
    const { toy } = h
    h.moved = true
    const spot = toy.air ?? at(toy.x, toy.y, sags())
    toy.air = { x: spot.x, y: spot.y, vx: 0, vy: 0, to: 'hand' }
    toy.el.hidden = false
    toy.el.classList.add('held')
    if (toy.sag) {
      toy.sag.to(0, { damping: 0.5, response: 0.5 })
      if (host.still()) paint()
    }
    quiet()
    wake()
  }

  function moveHand(e: PointerEvent): void {
    if (!hand || e.pointerId !== hand.pointer) return
    const v = view.getBoundingClientRect()
    const [x, y] = [e.clientX - v.left, e.clientY - v.top]
    hand.trail.push({ x, y, t: performance.now() })
    if (hand.trail.length > 12) hand.trail.shift()
    if (!hand.moved) {
      if (Math.hypot(x - hand.fromX, y - hand.fromY) < NEAR) return
      lift(hand)
      if (hand.fresh) fill()
    }
    const { air } = hand.toy
    if (!air) return
    air.x = x - hand.dx
    air.y = y - hand.dy
    if (host.still()) draw()
    wake()
  }

  function letGo(e: PointerEvent): Hand | null {
    if (!hand || e.pointerId !== hand.pointer) return null
    const h = hand
    const on = e.currentTarget as HTMLElement
    on.removeEventListener('pointermove', moveHand)
    on.removeEventListener('pointerup', release)
    on.removeEventListener('pointercancel', cancel)
    h.toy.el.classList.remove('held')
    hand = null
    return h
  }

  function release(e: PointerEvent): void {
    const h = letGo(e)
    if (!h) return
    const { toy } = h
    if (!h.moved || !toy.air) {
      if (h.fresh) byItself(toy)
      else poke(toy, e.pointerType !== 'mouse')
      return
    }
    const speed = velocityOf(h.trail)
    toy.air.vx = speed.x
    toy.air.vy = speed.y
    const spot = branchAt((toy.air.x - place.left) / place.w, (toy.air.y - place.top) / place.h, reach())
    if (!spot) {
      const was = host.tree().hung.some(o => o.id === toy.id)
      // Let go over the box it goes in without a word.
      const over = box.getBoundingClientRect()
      if (e.clientX < over.left || e.clientX > over.right || e.clientY < over.top || e.clientY > over.bottom)
        say(t('tree.say.offTree'))
      if (was) takeOff(toy.id)
      else home(toy)
      return
    }
    hang(toy, spot)
  }

  function cancel(e: PointerEvent): void {
    const h = letGo(e)
    if (!h) return
    const { toy } = h
    if (h.fresh) {
      if (toy.air) home(toy)
      else discard(toy)
    } else if (toy.air) toy.air.to = 'tree'
    wake()
  }

  /** Not taken after all: as if it had never left the box. */
  function discard(toy: Hung): void {
    toy.character.destroy()
    toy.el.remove()
    hung.delete(toy.id)
    fill()
  }

  /** Back into the box. */
  function home(toy: Hung): void {
    if (toy.air && !host.still()) {
      toy.air.to = 'box'
      fill()
      wake()
    } else discard(toy)
  }

  function hang(toy: Hung, spot: { x: number; y: number }): void {
    if (toy.id === 'limit' && refused()) {
      home(toy)
      return
    }
    ;[toy.x, toy.y] = [spot.x, spot.y]
    if (toy.air && !host.still()) toy.air.to = 'tree'
    else {
      toy.air = null
      press(toy)
    }
    keep(toy)
    fill()
    draw()
    wake()
  }

  /** The 429 does not hang at the first go; asked again too soon it wants twice the time, but not for ever. */
  function refused(): boolean {
    if (isDone(host.tree(), 'limit-met')) return false
    const now = Date.now()
    if (limit && now >= limit.until) {
      host.change({ op: 'tree-done', id: 'limit-met', won: [] })
      return false
    }
    if (limit && limit.seconds >= 12) {
      say(t('tree.toy.limit.most'))
      return true
    }
    const seconds = limit ? limit.seconds * 2 : 3
    say(limit ? t('tree.toy.limit.early', { s: limit.seconds, next: seconds }) : t('tree.toy.limit.refused', { s: 3 }))
    const mine = { until: now + seconds * 1000, seconds }
    limit = mine
    wait.after(seconds * 1000, () => {
      if (limit === mine) say(t('tree.toy.limit.ready'))
    })
    return true
  }

  /** Pressed in the box, not dragged: it goes to a place that is free. */
  function byItself(toy: Hung): void {
    const spot = boxSpot(toy.id)
    toy.el.hidden = false
    toy.air = { ...spot, vx: 0, vy: -240, to: 'tree' }
    hang(toy, freeSpot(host.tree().hung.map(placeOf), reach()))
    // The place in the box is gone, and the focus with it.
    if (document.activeElement === document.body || box.contains(document.activeElement))
      toy.el.focus({ preventScroll: true })
  }

  function takeOff(id: string): void {
    const toy = hung.get(id)
    quiet()
    host.change({ op: 'tree-off', id })
    if (!toy) return
    const spot = toy.air ?? at(toy.x, toy.y, sags())
    toy.sag?.to(0, { damping: 0.5, response: 0.5 })
    toy.air = { x: spot.x, y: spot.y, vx: toy.air?.vx ?? 0, vy: toy.air?.vy ?? -160, to: 'box' }
    if (toy.el === document.activeElement) toy.el.blur()
    if (host.still()) {
      discard(toy)
      paint()
    }
    fill()
    wake()
  }

  // ---------------------------------------------------------------- the box

  function fill(): void {
    const { won } = host.tree()
    const known = new Map([...box.children].map(el => [(el as HTMLElement).dataset.toy, el]))
    const items: Element[] = []
    for (const { id } of won) {
      const toy = hung.get(id)
      if (!TOYS[id] || host.tree().hung.some(o => o.id === id) || toy?.air?.to === 'tree') continue
      const kept = drawnAs.get(id) === madeHow(id) || toy ? known.get(id) : undefined
      const el = kept ?? inTheBox(id)
      // Its place is kept while it is out in the hand (which holds on to this very element) or on its way back.
      el.classList.toggle('out', !!toy && (toy.air !== null || !hand?.fresh))
      items.push(el)
    }
    for (const el of [...box.children]) if (!items.includes(el)) el.remove()
    for (const [i, el] of items.entries()) if (box.children[i] !== el) box.insertBefore(el, box.children[i] ?? null)
    if (!items.length) box.append(make('p', 'tree-empty', {}, {}, t(won.length ? 'tree.box.out' : 'tree.box.empty')))
  }

  /** How each in the box was made when its picture was drawn: another device may have cut a new one. */
  const drawnAs = new Map<string, string | undefined>()
  function inTheBox(id: string): HTMLElement {
    drawnAs.set(id, madeHow(id))
    const name = t(`tree.toy.${id}`)
    const el = make(
      'button',
      'tree-item',
      { type: 'button', 'data-toy': id, title: name, 'aria-label': name },
      {},
      toySprite(id),
    )
    el.addEventListener('pointerdown', e => {
      if (e.button || hand || hung.has(id)) return
      const toy = create(id, 0.5, 0.5)
      if (!toy) return
      // Not in sight until it is pulled out.
      toy.el.hidden = true
      const spot = boxSpot(id)
      ;[toy.x, toy.y] = [(spot.x - place.left) / place.w, (spot.y - place.top) / place.h]
      grip(e, toy, el, true)
    })
    el.addEventListener('click', e => {
      if (e.detail !== 0 || hung.has(id)) return
      const toy = create(id, 0.5, 0.5)
      if (toy) byItself(toy)
    })
    return el
  }

  // ---------------------------------------------------------------- what is told

  function say(text: string, ms = 5200, hers = false): void {
    bubble.textContent = text
    bubble.classList.toggle('hers', hers)
    const mine = {}
    speaking = mine
    if (!text) {
      delete bubble.dataset.on
      return
    }
    bubble.dataset.on = '1'
    wait.after(ms, () => {
      if (speaking === mine) delete bubble.dataset.on
    })
  }
  let speaking: object | null = null

  function tell(id: string, line?: string | HTMLElement): void {
    const toy = hung.get(id)
    const kept = host.tree().hung.find(o => o.id === id)
    if (!toy || !kept || toy.air) return
    const by = host.tree().won.find(w => w.id === id)?.by ?? ''
    const how = by.startsWith('r-')
      ? t('tree.riddle.of')
      : by.startsWith('day-')
        ? t('tree.case.of')
        : by
          ? t(`tree.quest.${by}`)
          : ''
    const when = new Intl.DateTimeFormat(host.lang, {
      day: 'numeric',
      month: 'long',
      hour: '2-digit',
      minute: '2-digit',
    }).format(kept.at)
    const meta =
      id === 'context' && contextOf(host.tree().hung).compact
        ? '…'
        : [how, when, t(`tree.from.${kept.from}`)].filter(Boolean).join(' · ')
    story.replaceChildren(
      make('b', '', {}, {}, t(`tree.toy.${id}`)),
      make('p', '', { role: 'status' }, {}, line ?? toy.character.story()),
      make('small', '', {}, {}, meta),
      button(t('tree.off'), 'tree-off', () => takeOff(id)),
    )
    story.hidden = false
    if (told !== id) hung.get(told ?? '')?.el.classList.remove('told')
    told = id
    toy.el.classList.add('told')
    toy.character.looked?.()
    tellAt(id)
  }

  /** Beside what it is about, inside the stage. */
  function tellAt(id: string): void {
    const toy = hung.get(id)
    if (!toy || story.hidden) return
    const spot = at(toy.x, toy.y, sags())
    const [w, h] = [story.offsetWidth, story.offsetHeight]
    const size = toy.el.offsetHeight
    const room = scene.clientWidth
    const right = spot.x + size * 0.62 + 10
    const left = spot.x - size * 0.62 - 10 - w
    // On a narrow stage under it or over it, else beside it.
    const beside = right + w < room - 6 ? right : left > 6 ? left : Math.max(6, Math.min(room - w - 6, spot.x - w / 2))
    const under = right + w >= room - 6 && left <= 6
    const top = under ? (spot.y + size + h + 10 < scene.clientHeight ? spot.y + size + 8 : spot.y - h - 10) : spot.y
    story.style.transform = `translate(${Math.round(beside)}px, ${Math.round(Math.max(6, Math.min(scene.clientHeight - h - 6, top)))}px)`
  }

  function quiet(): void {
    hung.get(told ?? '')?.el.classList.remove('told')
    told = null
    story.hidden = true
  }

  function maybeQuiet(): void {
    const toy = hung.get(told ?? '')
    if (toy && (toy.el.matches(':hover') || toy.el === document.activeElement || story.matches(':hover'))) return
    if (toy && story.contains(document.activeElement)) return
    // On a touch screen nothing hovers: it stays until something else is touched.
    if (window.matchMedia?.('(hover: none)').matches) return
    quiet()
  }

  function poke(toy: Hung, touch = false): void {
    // The first tap of a finger asks what it is, as a hovering mouse does.
    if (touch && told !== toy.id) {
      tell(toy.id)
      return
    }
    if (!host.still()) toy.swing.speed += (Math.random() < 0.5 ? -1 : 1) * 130
    shed(toy, 7)
    wake()
    toy.character.poke()
  }

  const elsewhere = (e: PointerEvent) => {
    if (told && e.target instanceof Element && !e.target.closest('.tree-story, .tree-toy')) quiet()
  }
  view.addEventListener('pointerdown', elsewhere)
  story.addEventListener('pointerleave', () => wait.after(260, maybeQuiet))

  // ---------------------------------------------------------------- the star, and a tree past its time

  /** What hangs between two heights swings away from the trunk, degrees per second. */
  function stir(from: number, to: number, by: number): void {
    if (host.still()) return
    for (const toy of hung.values())
      if (toy.y >= from && toy.y < to && !toy.air) toy.swing.speed += by * Math.sign(toy.x - 0.5 || 1)
    wake()
  }

  /** How bright each bulb is; null: as the garland is by itself. */
  function lights(next: ((b: Bulb) => number) | null): void {
    view.classList.toggle('showing', !!next)
    // They breathe on from full light, all of them.
    if (power && !next) for (const layer of layers) layer.style.animationDelay = '0s'
    power = next
    if (garlandHangs(host.tree())) glow(sags())
  }

  const star = theStar({
    host,
    scene,
    view,
    place: () => place,
    needles(ctx) {
      if (!parts) return
      ctx.translate(-place.w / 2, -starOf(place.size) * STAR_OVER * place.h)
      paintTip(ctx, parts.crown, place.size, place.h)
    },
    light: lights,
    breath: () => layers.map(layer => Number(getComputedStyle(layer).opacity)),
    hush() {
      delete bubble.dataset.on
      quiet()
    },
    stir,
    say,
  })
  const music = chime({
    host,
    view,
    scene,
    place: () => place,
    ring(id, ms) {
      const toy = hung.get(id)
      if (!toy || toy.air) return
      toy.el.animate?.([{ opacity: 0.95 }, { opacity: 0 }], {
        duration: ms,
        pseudoElement: '::after',
        easing: 'ease-out',
      })
      if (!host.still()) toy.swing.speed += 26 * Math.sign(toy.x - 0.5 || 1)
      wake()
    },
    say,
  })
  const broom = sweeping(host, scene, frog, say)
  const eggs = finds({
    host,
    view,
    scene,
    frog,
    say,
    log,
    size: () => size,
    spot: (x, y) => at(x, y, sags()),
    light: lights,
    stir,
  })

  // ---------------------------------------------------------------- it grows

  /** The size a hook goes by: while it grows, with the branches that are out already. */
  const reach = (): number => pose?.out ?? size

  const rise = growth({
    scene,
    view,
    frog,
    place: () => place,
    fits,
    pose(now) {
      pose = now
      stand(now.high, now.size)
      paint()
      draw()
      if (told) tellAt(told)
    },
    grown: settle,
    light: lights,
    stir,
    say: grows,
    seen: mark,
  })

  function grows(what: 'hear' | 'out' | 'done', to: number): void {
    const next = GROWS[to]
    if (what !== 'done') say(t(`tree.grow.${what}`), 5000)
    // With enough on it for one more by now, that is still to come.
    else if (growsTo(host.tree()) <= to) say(next ? t('tree.grow.done', { next }) : t('tree.grow.top'), 9000)
  }

  /** Whatever is taken off later, it has grown: on every device, and once. Each ring is a line in her log. */
  function mark(to: number): void {
    for (let n = 1; n <= to; n++)
      if (!isDone(host.tree(), grownId(n))) host.change({ op: 'tree-done', id: grownId(n), won: [] })
  }

  /** That size from now on. */
  function settle(to: number): void {
    size = to
    pose = over = young = null
    if (parts) green = greenOf(parts, size)
    mark(to)
    measure()
    // What was hung meanwhile may have earned one more.
    if (growsTo(host.tree()) > size) wait.after(1500, grow)
  }

  /** It grows when there is enough on it, nothing in the hand, and somebody to see it. */
  function grow(): void {
    const to = growsTo(host.tree())
    if (gone || !shown || !parts || to <= size || asking || rise.busy()) return
    // Not behind another tab.
    if (document.hidden) {
      document.addEventListener('visibilitychange', grow, { once: true })
      return
    }
    // A moment later: something else is going on.
    if (hand || view.classList.contains('hush') || view.classList.contains('fogged')) {
      wait.after(900, grow)
      return
    }
    asking = true
    bodyOf(host.picture, to, dry).then(
      next => {
        asking = false
        // Without the picture of the rings it stays as it is; the next time asks again.
        if (gone || !shown || !next.rings) return
        parts = next
        green = greenOf(parts, size)
        if (host.still()) {
          settle(to)
          for (const el of [canvas, toys]) el.animate?.([{ opacity: 0.2 }, { opacity: 1 }], 500)
          grows('done', to)
          return
        }
        over = canvasOf(canvas.width, canvas.height)
        young = youngOf(parts)
        quiet()
        rise.start(size, to)
      },
      () => {
        asking = false
      },
    )
  }

  // ---------------------------------------------------------------- the state

  let ready = starReady(host.tree())

  /** She came by post and stays (parcels.ts). */
  let cousin: HTMLButtonElement | null = null
  let asked = 0
  function settles(): void {
    cousin = make(
      'button',
      'tree-frog tree-cousin',
      { type: 'button', 'aria-label': t('tree.cousin') },
      { click: () => say(t(`tree.cousin.${1 + (asked++ % 5)}`), 7000, true) },
      host.frog(),
    )
    scene.append(cousin)
  }

  /** What another device did, and what a task gave. */
  function sync(): void {
    const tree = host.tree()
    for (const { id, ...kept } of tree.hung) {
      const one = { id, ...placeOf(kept) }
      const toy = hung.get(id)
      if (!toy) {
        const made = create(one.id, one.x, one.y)
        if (made) press(made)
      } else if (
        hand?.toy !== toy &&
        toy.air?.to !== 'box' &&
        (Math.abs(toy.x - one.x) > 1e-3 || Math.abs(toy.y - one.y) > 1e-3)
      ) {
        const spot = at(toy.x, toy.y, sags())
        toy.air ??= { ...spot, vx: 0, vy: 0, to: 'tree' }
        ;[toy.x, toy.y] = [one.x, one.y]
        if (host.still()) toy.air = null
      }
    }
    for (const toy of [...hung.values()])
      if (hand?.toy !== toy && !toy.air && !tree.hung.some(o => o.id === toy.id)) discard(toy)
    const balloon = hung.get('context')
    if (balloon) {
      const small = balloon.el.dataset.compact === '1'
      const { compact } = contextOf(tree.hung)
      if (compact && !small && balloon.el.dataset.compact !== undefined) say(t('tree.toy.context.now'))
      balloon.el.dataset.compact = compact ? '1' : '0'
      fit(balloon)
    }
    for (const toy of hung.values()) toy.character.changed?.()
    if (!cousin && isDone(tree, COUSIN)) settles()
    const now = garlandLit(tree)
    if (now !== lit) {
      lit = now
      say(t(now ? 'tree.say.lit' : 'tree.say.unlit'))
    }
    view.classList.toggle('lit', lit)
    star.sync()
    const open = starReady(tree)
    if (open && !ready) say(t('tree.star.say'), 8000)
    ready = open
    paint()
    fill()
    draw()
    wake()
    if (growsTo(tree) > size) wait.after(700, grow)
  }

  const unwatch = host.watch(() => {
    if (!gone) sync()
  })
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  observer?.observe(scene)

  void Promise.all([host.picture('tree-toys.webp'), bodyOf(host.picture, size, dry)]).then(
    ([toysSheet, body]) => {
      if (gone) return
      ;[sheet, parts, green] = [toysSheet, body, greenOf(body, size)]
      measure()
      wait.after(900, grow)
    },
    () => {},
  )
  measure()
  sync()

  function greet(): void {
    const { won, hung: up } = host.tree()
    const hour = new Date().getHours()
    if (growsTo(host.tree()) > size) return
    if (oldNewYear(new Date())) {
      say(t('tree.say.old'), 9000)
      snowing ??= host.still()
        ? null
        : snowfall(scene, () => {
            snowing = null
          })
      host.found('oldyear')
      return
    }
    if (treeDay(Date.now()) > LAST_GREEN) broom.sweep()
    else if (!won.length) say(t('tree.say.bare'), 9000)
    else if (!up.length) say(t('tree.say.hint'), 9000)
    else if (garlandHangs(host.tree()) && !lit) say(t('tree.say.syntax'), 9000)
    else if (ready) say(t('tree.star.say'), 8000)
    else if (hour < 5) say(t('tree.say.night'))
    else if (won.length === up.length && won.length >= 24) say(t('tree.say.full'))
    else say(t('tree.say.back'))
  }
  greet()

  return {
    say,
    star() {
      rise.finish()
      star.start()
    },
    wind: () => music.wind(),
    writes() {
      frog.classList.remove('writes')
      void frog.offsetWidth
      frog.classList.add('writes')
    },
    show(on) {
      shown = on
      eggs.show(on)
      music.show(on)
      if (on) {
        measure()
        sync()
        const { won, hung: up } = host.tree()
        if (won.length > up.length && !up.length) say(t('tree.say.hint'), 9000)
        else if (garlandHangs(host.tree()) && !lit) say(t('tree.say.syntax'), 9000)
      } else {
        rise.finish()
        quiet()
        cancelAnimationFrame(frame)
        frame = 0
        last = 0
      }
    },
    key(e) {
      if (eggs.key(e)) return true
      if (e.key !== 'Escape' || !told) return false
      quiet()
      return true
    },
    destroy() {
      gone = true
      cancelAnimationFrame(frame)
      wait.clear()
      unwatch()
      observer?.disconnect()
      view.removeEventListener('pointerdown', elsewhere)
      document.removeEventListener('visibilitychange', grow)
      rise.destroy()
      star.destroy()
      broom.destroy()
      eggs.destroy()
      music.destroy()
      snowing?.destroy()
      view.classList.remove('lit', 'star-lit', 'showing')
      for (const toy of hung.values()) {
        toy.sag?.stop()
        toy.character.destroy()
      }
      scene.remove()
      toys.remove()
      story.remove()
    },
  }
}
