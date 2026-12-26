// The star (#1415): its deploy, which stops at 99%, the last percent, which the owner carries up by
// hand, and what the tree does then: it goes dark and quiet, its lights come on from the bottom up,
// and when they reach the top the star shines. Every light fades in; nothing blinks.
import { type PointerSample, project, Spring, velocityOf } from '../../models/spring.ts'
import { type Bulb, CELLS, starReady } from '../../models/tree.ts'
import { lowestOf, STAR_OVER, starOf } from '../../models/tree-size.ts'
import { make, sprite } from './dom.ts'
import { type TreeHost, type TreePlace, timers } from './host.ts'

/** What the star needs of the stage it stands on. */
export interface Sky {
  host: TreeHost
  scene: HTMLElement
  view: HTMLElement
  place(): TreePlace
  /** The needles of the top that stand before the star's foot, painted on a canvas whose zero is that foot. */
  needles(ctx: CanvasRenderingContext2D): void
  /** How bright each bulb is; null: as the garland is by itself. */
  light(power: ((b: Bulb) => number) | null): void
  /** How bright each layer of the lights is as it breathes right now. */
  breath(): number[]
  /** What hangs between two heights feels the light go past. */
  stir(from: number, to: number, by: number): void
  say(text: string, ms?: number): void
  /** Nothing is being said. */
  hush(): void
}

export interface Star {
  /** The row of the backlog was pressed: the deploy, or the lights once more. */
  start(): void
  /** The tree changed, here or on another device. */
  sync(): void
  /** The stage was measured. */
  lay(): void
  destroy(): void
}

// ---------------------------------------------------------------- the deploy

/** How far it has got after each step, and how long the step takes, ms. */
const STEPS = [
  [22, 700],
  [57, 950],
  [76, 800],
  [99, 1100],
] as const
/** What it says at 99%, and when the frog has seen enough, ms. */
const STUCK_MS = [1500, 3300, 5400] as const
const ENOUGH_MS = 6600

// ---------------------------------------------------------------- the moment, ms from the click into place

/** The old lights are out by then, and it stays dark a little longer than one expects. */
const OUT = 700
const RISE = 1500
/** From the lowest bulb to the highest: slow at first, then as if it could not wait. */
const RISING = 3700
const BULB_ON = 460
/** A breath between the last bulb and the star. */
const SHINE = RISE + RISING + 520
const LINE = SHINE + 1500
const REST = LINE + 2600
const END = SHINE + 13_000

/** The highest bulb, about. */
const HIGHEST = 0.14
/** When the light passes the height `y` of a tree whose lowest branch is at `low`. */
const passes = (y: number, low: number): number => {
  const up = Math.max(0, Math.min(1, (low - y) / (low - HIGHEST)))
  return RISE + RISING * (1 - (1 - up) ** 1.75)
}
const smooth = (p: number): number => {
  const v = Math.max(0, Math.min(1, p))
  return v * v * (3 - 2 * v)
}

export function star(sky: Sky): Star {
  const { host, scene, view } = sky
  const { t } = host
  const wait = timers()
  const el = make('button', 'tree-star', { type: 'button', 'aria-label': t('tree.star'), hidden: '' })
  // The needles before its foot, and the same in its light, which is behind it and in front of the tree.
  const tips = ['', ' warm'].map(warm => make('canvas', `star-tip${warm}`, { 'aria-hidden': 'true' }))
  el.append(make('i', 'star-halo'), make('i', 'star-rays'), sprite(CELLS.star), ...tips)
  const words = make('div', 'tree-words', { role: 'status' })
  scene.append(el, words)

  /** On the top, waiting for the hand, or nowhere yet. */
  let at: 'none' | 'hand' | 'up' = 'none'
  let card: { el: HTMLElement; bar: HTMLElement; percent: HTMLElement; log: HTMLElement } | null = null
  let grip: { id: number; dx: number; dy: number; trail: PointerSample[] } | null = null
  let show: { began: number; seen: number; first: boolean; breath: number[]; fall: Fall | null; lit: boolean } | null =
    null
  /** The same without motion is on its way. */
  let calming = false
  let frame = 0

  const x = new Spring({ onUpdate: () => draw(), precision: 0.1 })
  const y = new Spring({ onUpdate: () => draw(), precision: 0.1 })

  /** Where it stands on the top, and where it waits: its foot, px of the stage. */
  const top = () => {
    const p = sky.place()
    return { x: p.left + p.w / 2, y: p.top + p.h * starOf(p.size) * STAR_OVER }
  }
  const ground = () => {
    const p = sky.place()
    return { x: p.left + p.w * 0.79, y: p.foot - p.h * 0.015 }
  }

  function draw(): void {
    el.style.transform = `translate(${x.value.toFixed(2)}px, ${y.value.toFixed(2)}px)`
    if (at === 'hand' && card) {
      const [from, to] = [ground().y, top().y]
      const part = Math.max(0, Math.min(0.94, (from - y.value) / Math.max(1, from - to)))
      percent(99 + part)
    }
  }

  function percent(value: number): void {
    if (!card) return
    const digits = value > 99 && value < 100 ? 1 : 0
    const text = new Intl.NumberFormat(host.lang, { minimumFractionDigits: digits, maximumFractionDigits: digits })
    card.percent.textContent = `${text.format(value)}%`
    card.bar.style.transform = `scaleX(${value / 100})`
  }

  // ---------------------------------------------------------------- the deploy

  function deploy(): void {
    if (card || show) return
    const bar = make('i')
    const number = make('b', '', {}, {}, '0%')
    const log = make('div', 'deploy-log', { role: 'log' })
    const head = make('p', '', {}, {}, t('tree.star.title'), number)
    card = {
      el: make('div', 'tree-deploy', {}, {}, head, make('span', 'deploy-bar', {}, {}, bar), log),
      bar,
      percent: number,
      log,
    }
    scene.append(card.el)
    let ms = 350
    for (const [i, [value, long]] of STEPS.entries()) {
      wait.after(ms, () => {
        note(t(`tree.star.step.${i + 1}`))
        percent(value)
      })
      ms += long
    }
    for (const [i, later] of STUCK_MS.entries())
      wait.after(ms + later, () => {
        const last = log.lastElementChild
        // One line that changes: it has nothing new to say.
        if (i && last) last.textContent = t(`tree.star.stuck.${i + 1}`)
        else note(t('tree.star.stuck.1'), true)
      })
    wait.after(ms + ENOUGH_MS, offer)
  }

  function note(text: string, stuck = false): void {
    card?.log.append(make('small', stuck ? 'stuck' : '', {}, {}, text))
  }

  /** It lies in the snow, for the hand to take. */
  function offer(): void {
    at = 'hand'
    el.hidden = false
    el.classList.add('waits')
    el.setAttribute('aria-label', t('tree.star.pull'))
    const from = ground()
    x.set(from.x)
    y.set(from.y)
    sky.say(t('tree.star.hand'), 9000)
    el.focus({ preventScroll: true })
  }

  // ---------------------------------------------------------------- the last percent

  el.addEventListener('pointerdown', e => {
    if (e.button || at !== 'hand' || grip) return
    el.setPointerCapture(e.pointerId)
    x.stop()
    y.stop()
    grip = { id: e.pointerId, dx: e.clientX - x.value, dy: e.clientY - y.value, trail: [] }
    el.classList.add('held')
  })
  el.addEventListener('pointermove', e => {
    if (!grip || e.pointerId !== grip.id) return
    grip.trail.push({ x: e.clientX, y: e.clientY, t: performance.now() })
    if (grip.trail.length > 12) grip.trail.shift()
    x.set(e.clientX - grip.dx)
    y.set(e.clientY - grip.dy)
    const goal = top()
    // Near enough: the top takes it out of the hand.
    if (Math.hypot(x.value - goal.x, y.value - goal.y) < sky.place().h * 0.035 + 12) dock(velocityOf(grip.trail))
  })
  const drop = (e: PointerEvent) => {
    if (!grip || e.pointerId !== grip.id) return
    const speed = velocityOf(grip.trail)
    grip = null
    el.classList.remove('held')
    const goal = top()
    const lands = { x: x.value + project(speed.x, 0.995), y: y.value + project(speed.y, 0.995) }
    // Thrown up there it arrives too.
    if (lands.y < goal.y + 30 && Math.abs(lands.x - goal.x) < sky.place().w * 0.3) return dock(speed)
    const from = ground()
    const fell = y.value < from.y - 60
    x.to(from.x, { velocity: speed.x, damping: 1, response: 1.5 })
    y.to(from.y, { velocity: speed.y, damping: 1, response: 1.5 })
    if (fell) sky.say(t('tree.star.slip'))
  }
  el.addEventListener('pointerup', drop)
  el.addEventListener('pointercancel', drop)
  el.addEventListener('keydown', e => {
    if (at !== 'hand') return
    const up = e.key === 'ArrowUp' ? 0.12 : e.key === 'ArrowDown' ? -0.12 : 0
    if (up) {
      e.preventDefault()
      const [from, goal] = [ground(), top()]
      const part = Math.max(0, (from.y - y.target) / (from.y - goal.y) + up)
      if (part > 0.93) return dock()
      x.to(from.x + (goal.x - from.x) * part, { damping: 1, response: 0.4 })
      y.to(from.y + (goal.y - from.y) * part, { damping: 1, response: 0.4 })
    }
  })
  el.addEventListener('click', e => {
    if (at === 'up') tell()
    // Enter or Space does the whole way.
    else if (at === 'hand' && e.detail === 0) dock()
  })

  /** It clicks into place: the last percent. */
  function dock(speed = { x: 0, y: 0 }): void {
    if (at !== 'hand') return
    grip = null
    at = 'up'
    el.classList.remove('held', 'waits')
    el.classList.add('up')
    el.setAttribute('aria-label', t('tree.star'))
    const goal = top()
    x.to(goal.x, { velocity: speed.x * 0.4, damping: 0.6, response: 0.26 })
    y.to(goal.y, { velocity: speed.y * 0.4, damping: 0.6, response: 0.26 })
    percent(100)
    const last = card?.log.lastElementChild
    if (last) last.textContent = t('tree.star.up')
    const { el: gone } = card ?? {}
    gone?.classList.add('gone')
    wait.after(900, () => {
      gone?.remove()
      card = null
    })
    begin(true)
    host.change({ op: 'tree-star' })
  }

  function tell(): void {
    const { star: when } = host.tree()
    if (view.classList.contains('hush') || calming || !when) return
    const date = new Intl.DateTimeFormat(host.lang, {
      day: 'numeric',
      month: 'long',
      hour: '2-digit',
      minute: '2-digit',
    })
    sky.say(t('tree.star.story', { when: date.format(when) }), 7000)
  }

  // ---------------------------------------------------------------- the moment

  function begin(first: boolean): void {
    stop()
    words.replaceChildren()
    sky.hush()
    if (host.still()) {
      calm(first)
      return
    }
    show = { began: performance.now(), seen: 0, first, breath: sky.breath(), fall: null, lit: false }
    view.classList.add('hush')
    view.classList.remove('star-lit')
    el.classList.add('out')
    host.shine('dark')
    frame = requestAnimationFrame(play)
  }

  /** Without motion: the same in three quiet steps. */
  function calm(first: boolean): void {
    calming = true
    view.classList.remove('star-lit')
    host.shine('dark')
    sky.light(() => 0)
    for (const [i, from] of [0.56, 0.3, 0].entries())
      wait.after(400 + i * 600, () => sky.light(b => (b.y >= from ? 1 : 0)))
    wait.after(2300, () => {
      calming = false
      sky.light(null)
      view.classList.add('star-lit')
      if (first) host.shine('lit')
      speak(0)
      speak(1)
    })
    wait.after(16_000, () => words.replaceChildren())
  }

  function play(now: number): void {
    if (!show) return
    const ms = now - show.began
    const { breath } = show
    const before = 1 - smooth(ms / OUT)
    const low = lowestOf(sky.place().size)
    if (ms < SHINE + 900)
      sky.light(b => {
        const on = (ms - passes(b.y, low)) / BULB_ON
        // A little brighter as it comes on, then as it stays.
        return ms < RISE
          ? before * (breath[b.layer] ?? 1)
          : smooth(on) * (1 + 0.45 * Math.exp(-Math.max(0, on - 1) * 1.6) * smooth(on))
      })
    else if (show.seen < SHINE + 900) sky.light(null)
    if (ms > RISE && ms < SHINE) {
      // The heights the light went past since the last frame.
      const height = (at: number) => {
        const part = Math.max(0, Math.min(1, (at - RISE) / RISING))
        return low - (low - HIGHEST) * (1 - (1 - part) ** (1 / 1.75))
      }
      sky.stir(height(ms), height(Math.max(RISE, show.seen)), 26)
    }
    if (ms >= SHINE && !show.lit) {
      show.lit = true
      show.fall = fall(scene, top(), sky.place().h)
      view.classList.remove('hush')
      view.classList.add('star-lit')
      el.classList.remove('out')
      sky.stir(0, 9, 34)
      if (show.first) host.shine('lit')
    }
    if (ms >= LINE && show.seen < LINE) speak(0)
    if (ms >= REST && show.seen < REST) speak(1)
    show.fall?.draw(ms - SHINE, END - SHINE)
    show.seen = ms
    if (ms < END) frame = requestAnimationFrame(play)
    else {
      stop()
      words.classList.add('gone')
      wait.after(1600, () => {
        words.replaceChildren()
        words.classList.remove('gone')
      })
    }
  }

  function speak(line: 0 | 1): void {
    const year = new Date().getMonth() === 11 ? 'old' : 'new'
    words.append(
      line
        ? make('small', '', {}, {}, t(`tree.star.rest.${year}`))
        : make('p', '', {}, {}, t(`tree.star.line.${year}`)),
    )
  }

  function stop(): void {
    cancelAnimationFrame(frame)
    frame = 0
    show?.fall?.remove()
    show = null
    view.classList.remove('hush')
    el.classList.remove('out')
    sky.light(null)
  }

  // ----------------------------------------------------------------

  function sync(): void {
    if (host.tree().star && at !== 'up') {
      // Another device was quicker.
      at = 'up'
      grip = null
      card?.el.remove()
      card = null
      wait.clear()
      el.classList.remove('held', 'waits')
    }
    el.classList.toggle('up', at === 'up')
    if (at !== 'up') return
    el.hidden = false
    if (!show && !calming) view.classList.add('star-lit')
  }

  function needles(tip: HTMLCanvasElement, size: number): void {
    const fine = Math.min(2, window.devicePixelRatio || 1)
    const [w, h] = [Math.round(size * 0.5 * fine), Math.round(size * 0.44 * fine)]
    ;[tip.width, tip.height] = [w, h]
    const ctx = tip.getContext('2d')
    if (!ctx) return
    ctx.setTransform(fine, 0, 0, fine, w / 2, h / 2)
    sky.needles(ctx)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    const wash = (how: GlobalCompositeOperation, to: readonly [number, number], stops: readonly [number, string][]) => {
      const ends = ctx.createLinearGradient(0, 0, w * to[0], h * to[1])
      for (const [part, color] of stops) ends.addColorStop(part, color)
      ctx.globalCompositeOperation = how
      ctx.fillStyle = ends
      ctx.fillRect(0, 0, w, h)
    }
    // What the halo and the ray (tree.css) put over the branches at that distance.
    if (tip.classList.contains('warm')) {
      const [side, middle] = ['rgba(255, 222, 142, 0.62)', 'rgba(255, 232, 168, 0.72)']
      wash(
        'source-atop',
        [1, 0],
        [
          [0.3, side],
          [0.5, middle],
          [0.7, side],
        ],
      )
    }
    // They go over into the branches behind them without an edge.
    const clear = 'transparent'
    wash(
      'destination-in',
      [0, 1],
      [
        [0.46, '#000'],
        [0.7, clear],
      ],
    )
    wash(
      'destination-in',
      [1, 0],
      [
        [0.21, clear],
        [0.33, '#000'],
        [0.67, '#000'],
        [0.79, clear],
      ],
    )
  }

  return {
    start() {
      if (at === 'up') begin(false)
      else if (at === 'none' && starReady(host.tree())) deploy()
    },
    sync() {
      const was = at
      sync()
      if (was !== at) this.lay()
    },
    lay() {
      const p = sky.place()
      const size = p.h * starOf(p.size)
      if (!size) return
      el.style.width = el.style.height = `${size}px`
      for (const tip of tips) needles(tip, size)
      if (at === 'none' || grip || x.moving || y.moving) return
      const spot = at === 'up' ? top() : ground()
      x.set(spot.x)
      y.set(spot.y)
    },
    destroy() {
      stop()
      wait.clear()
      x.stop()
      y.stop()
      el.remove()
      words.remove()
      card?.el.remove()
    },
  }
}

// ---------------------------------------------------------------- what falls

interface Fall {
  draw(ms: number, end: number): void
  remove(): void
}

/** Gold dust off the star, and then a slow snow over the whole evening. */
export function fall(scene: HTMLElement, from: { x: number; y: number }, high: number, grains = 54): Fall {
  const canvas = make('canvas', 'tree-fall', { 'aria-hidden': 'true' })
  scene.append(canvas)
  const [w, h] = [scene.clientWidth, scene.clientHeight]
  // Soft dots: the points of the screen are not worth it.
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  const dust = Array.from({ length: grains }, () => {
    const a = Math.random() * Math.PI * 2
    const v = high * (0.05 + Math.random() * 0.17)
    return {
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v * 0.7 - high * 0.03,
      long: 2.6 + Math.random() * 3,
      size: 0.8 + Math.random() * 1.7,
      phase: Math.random() * 6,
    }
  })
  const flakes = Array.from({ length: Math.min(90, Math.round((w * h) / 6500)) }, () => ({
    x: Math.random() * w,
    y: Math.random() * h,
    v: 13 + Math.random() * 22,
    size: 0.9 + Math.random() * 2,
    phase: Math.random() * 6,
  }))
  return {
    draw(ms, end) {
      if (!ctx) return
      const s = ms / 1000
      ctx.clearRect(0, 0, w, h)
      const snow = smooth((s - 0.6) / 3) * (1 - smooth((ms - end + 2200) / 2200))
      ctx.fillStyle = '#f6faff'
      for (const f of flakes) {
        ctx.globalAlpha = snow * (0.35 + f.size * 0.2)
        ctx.beginPath()
        ctx.arc(f.x + Math.sin(s * 0.7 + f.phase) * 9, (f.y + f.v * s) % h, f.size, 0, 7)
        ctx.fill()
      }
      ctx.fillStyle = '#ffdf8e'
      for (const d of dust) {
        const p = s / d.long
        if (p >= 1) continue
        // Thrown out, slowed by the air, then only falling.
        const out = (1 - Math.exp(-s * 1.9)) / 1.9
        ctx.globalAlpha = (1 - p) * (0.62 + 0.38 * Math.sin(s * 3 + d.phase))
        ctx.beginPath()
        ctx.arc(from.x + d.vx * out * 1.9, from.y - high * 0.06 + d.vy * out * 1.9 + s * s * 7 + s * 9, d.size, 0, 7)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    },
    remove: () => canvas.remove(),
  }
}
