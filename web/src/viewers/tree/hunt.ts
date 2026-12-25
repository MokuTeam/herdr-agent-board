// The bug hunt (#1415): a bug walks along the garland and sees most of the snowballs coming. The third
// one that hits it makes a feature of it. One clock runs while the task is on show.

import { CELLS } from '../../models/tree.ts'
import { type Bug, bugAt, dodge, REST_S, stepBug, WAY_END } from '../../models/tree-quests.ts'
import { TREE_ASPECT } from '../../models/tree-size.ts'
import { make, showCell, sprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

interface Ball {
  x: number
  y: number
  from: { x: number; y: number }
  /** Seconds in the air, and until it lands. */
  t: number
  land: number
  seen: boolean
}

interface Grain {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  left: number
}

/** The bug's size and a snowball's reach, shares of the tree's height. */
const SIZE = 0.13
const REACH = 0.075
/** How long after a throw the bug has seen it, seconds. */
const SEEN_S = 0.13
const HITS = 3

export function hunt(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  const canvas = make('canvas', 'hunt-snow', { 'aria-hidden': 'true' })
  /** What stays where it hit: behind the bug, drawn only when there is more of it. */
  const lying = make('canvas', 'hunt-lying', { 'aria-hidden': 'true' })
  const tree = make('img', 'hunt-tree', { src: host.asset('tree-big.webp'), alt: '', draggable: 'false' })
  const picture = sprite(CELLS.bug)
  const tag = make('small', '', {}, {}, t('tree.u.tag.0'))
  const el = make('div', 'hunt-bug', { 'aria-hidden': 'true' }, {}, tag, picture)
  const frog = make('div', 'tree-frog', { 'aria-hidden': 'true' }, {}, host.frog())
  const bubble = make('p', 'tree-say', { role: 'status' })
  const aim = make('i', 'hunt-aim', { 'aria-hidden': 'true', hidden: '' })
  const scene = make(
    'div',
    'tree-hunt',
    { tabindex: '0', role: 'application', 'aria-label': t('tree.u.aim') },
    {},
    tree,
    lying,
    el,
    canvas,
    aim,
    frog,
    bubble,
  )

  let place = { left: 0, top: 0, w: 0, h: 0 }
  let bug: Bug = bugAt(0)
  let hits = 0
  let misses = 0
  /** Hit and falling, or gone for a moment. */
  let down: { x: number; y: number; vx: number; vy: number; spin: number } | null = null
  let away = false
  let balls: Ball[] = []
  let grains: Grain[] = []
  /** Snow that stays where it hit the tree, shares of the picture. */
  let patches: { x: number; y: number; r: number; soft: number }[] = []
  const cross = { x: 0.5, y: 0.45 }
  let frame = 0
  let last = 0
  let speaking = {}

  function say(text: string, ms = 3600): void {
    bubble.textContent = text
    bubble.dataset.on = '1'
    const mine = {}
    speaking = mine
    wait.after(ms, () => {
      if (speaking === mine) delete bubble.dataset.on
    })
  }

  function measure(): void {
    const [w, h] = [scene.clientWidth, scene.clientHeight]
    if (!w) return
    const scale = Math.min(2, window.devicePixelRatio || 1)
    for (const one of [canvas, lying]) {
      one.width = Math.round(w * scale)
      one.height = Math.round(h * scale)
    }
    const high = Math.min(h * 0.92, (w * 0.94) / TREE_ASPECT)
    place = { h: high, w: high * TREE_ASPECT, left: (w - high * TREE_ASPECT) / 2, top: h * 0.965 - high }
    tree.style.cssText = `left:${place.left}px;top:${place.top}px;width:${place.w}px;height:${place.h}px`
    el.style.width = el.style.height = `${Math.max(44, place.h * SIZE)}px`
    pile()
  }

  function pile(): void {
    const ctx = lying.getContext('2d')
    if (!ctx) return
    const scale = lying.width / Math.max(1, scene.clientWidth)
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.clearRect(0, 0, scene.clientWidth, scene.clientHeight)
    ctx.fillStyle = '#f4f9ff'
    for (const p of patches) {
      ctx.globalAlpha = p.soft
      ctx.beginPath()
      ctx.arc(place.left + p.x * place.w, place.top + p.y * place.h, p.r * place.h, 0, 7)
      ctx.fill()
    }
  }

  const hand = () => ({
    x: frog.offsetLeft + frog.offsetWidth * 0.8,
    y: frog.offsetTop + frog.offsetHeight * 0.35,
  })

  function toss(x: number, y: number): void {
    if (hits >= HITS || balls.length > 2) return
    const from = hand()
    const far = Math.hypot(x - from.x, y - from.y) / Math.max(1, place.h)
    balls.push({ x, y, from, t: 0, land: host.still() ? 0.12 : 0.3 + far * 0.2, seen: false })
    frog.classList.remove('throws')
    void frog.offsetWidth
    frog.classList.add('throws')
  }

  function burst(x: number, y: number, on: boolean): void {
    for (let i = 0; i < 18; i++) {
      const [a, v] = [Math.random() * Math.PI * 2, 40 + Math.random() * 150]
      grains.push({
        x,
        y,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v - 60,
        size: 1.4 + Math.random() * 2.6,
        left: 0.5 + Math.random() * 0.5,
      })
    }
    if (!on) return
    // Thick in the middle, a few grains around it.
    for (let i = 0; i < 26; i++) {
      const [a, far] = [Math.random() * Math.PI * 2, Math.random() ** 1.5]
      patches.push({
        x: (x - place.left) / place.w + Math.cos(a) * far * 0.05,
        y: (y - place.top) / place.h + Math.sin(a) * far * 0.022,
        r: 0.0085 * (1 - far * 0.75) * (0.6 + Math.random() * 0.4),
        soft: 0.95 - far * 0.45,
      })
    }
    patches = patches.slice(-900)
    pile()
  }

  function landed(ball: Ball): void {
    const at = { x: place.left + bug.x * place.w, y: place.top + bug.y * place.h + el.offsetHeight * 0.5 }
    const hit = !down && !away && Math.hypot(at.x - ball.x, at.y - ball.y) < place.h * REACH + 8
    burst(ball.x, ball.y, !hit)
    if (!hit) {
      misses++
      // A word now and then, not after every one.
      if (misses === 1) say(t('tree.u.miss.1'))
      else if (misses % 5 === 4) say(t('tree.u.miss.3'), 5200)
      else if (misses % 5 === 2) say(t('tree.u.miss.2'))
      return
    }
    hits++
    say(t(`tree.u.hit.${hits}`))
    if (hits >= HITS) {
      feature()
      return
    }
    down = { x: at.x, y: at.y, vx: (Math.random() - 0.5) * 160, vy: -230, spin: 0 }
    const n = hits
    wait.after(2100, () => {
      down = null
      away = false
      bug = n % 2 ? bugAt(WAY_END, -1) : bugAt(0)
      tag.textContent = t(`tree.u.tag.${n}`)
      say(t(`tree.u.back.${n}`))
    })
  }

  /** It stops, puts its hat on, and that is that. */
  function feature(): void {
    showCell(picture, CELLS.bugHat)
    tag.textContent = t('tree.u.tag.3')
    el.classList.add('hat')
    wait.after(host.still() ? 300 : 1900, () => {
      const won = host.done()
      stop()
      room.replaceChildren(
        ending(host, {
          title: t('tree.u.end'),
          note: t('tree.u.end.note'),
          won,
          again: () => {
            room.replaceChildren(scene)
            reset()
          },
        }),
      )
    })
  }

  function step(now: number): void {
    const dt = Math.min(0.05, (now - (last || now)) / 1000)
    last = now
    if (down) {
      down.vy += 900 * dt
      down.x += down.vx * dt
      down.y += down.vy * dt
      down.spin += dt * 520
      const floor = scene.clientHeight * 0.95
      if (down.y > floor && !away) {
        away = true
        burst(down.x, floor, false)
      }
    } else if (hits < HITS) stepBug(bug, dt, hits)
    for (const ball of balls) {
      ball.t += dt
      if (!ball.seen && ball.t > SEEN_S) {
        ball.seen = true
        const [x, y] = [(ball.x - place.left) / place.w, (ball.y - el.offsetHeight * 0.5 - place.top) / place.h]
        if (!down && dodge(bug, x, y)) el.classList.add('runs')
      }
    }
    const landing = balls.filter(b => b.t >= b.land)
    balls = balls.filter(b => b.t < b.land)
    for (const ball of landing) landed(ball)
    if (!bug.dash) el.classList.remove('runs')
    el.classList.toggle('cleans', bug.rest > 0 && bug.rest < REST_S && !down)
    for (const g of grains) {
      g.vy += 520 * dt
      g.x += g.vx * dt
      g.y += g.vy * dt
      g.left -= dt
    }
    grains = grains.filter(g => g.left > 0)
    draw()
    frame = requestAnimationFrame(step)
  }

  function draw(): void {
    const at = down ?? { x: place.left + bug.x * place.w, y: place.top + bug.y * place.h, spin: 0 }
    el.style.transform = `translate(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px)`
    el.hidden = away
    picture.style.rotate = `${Math.round(at.spin)}deg`
    el.style.setProperty('--face', String(bug.facing))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const scale = canvas.width / Math.max(1, scene.clientWidth)
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.clearRect(0, 0, scene.clientWidth, scene.clientHeight)
    ctx.fillStyle = 'rgba(244, 249, 255, 0.92)'
    for (const g of grains) {
      ctx.globalAlpha = Math.min(1, g.left * 3)
      ctx.beginPath()
      ctx.arc(g.x, g.y, g.size, 0, 7)
      ctx.fill()
    }
    ctx.globalAlpha = 1
    for (const b of balls) {
      const p = b.t / b.land
      const x = b.from.x + (b.x - b.from.x) * p
      const y = b.from.y + (b.y - b.from.y) * p - Math.sin(p * Math.PI) * place.h * 0.09
      // Smaller as it goes: the tree is a little way off.
      const r = place.h * (0.026 - 0.009 * p)
      const ball = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r)
      ball.addColorStop(0, '#ffffff')
      ball.addColorStop(1, '#bfd0ea')
      ctx.fillStyle = ball
      ctx.beginPath()
      ctx.arc(x, y, r, 0, 7)
      ctx.fill()
    }
  }

  function stop(): void {
    cancelAnimationFrame(frame)
    frame = 0
    last = 0
  }

  function reset(): void {
    wait.clear()
    ;[hits, misses, down, away, balls, grains, patches] = [0, 0, null, false, [], [], []]
    bug = bugAt(0)
    showCell(picture, CELLS.bug)
    el.classList.remove('hat', 'runs')
    tag.textContent = t('tree.u.tag.0')
    delete bubble.dataset.on
    measure()
    stop()
    frame = requestAnimationFrame(step)
    say(t('tree.u.do'), 6000)
    scene.focus({ preventScroll: true })
  }

  scene.addEventListener('pointerdown', e => {
    if (e.button) return
    const r = scene.getBoundingClientRect()
    aim.hidden = true
    toss(e.clientX - r.left, e.clientY - r.top)
  })
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  observer?.observe(scene)
  room.replaceChildren(scene)
  reset()

  return {
    key(e) {
      if (!scene.isConnected || !scene.contains(document.activeElement)) return false
      const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
      if (!by && e.key !== 'Enter' && e.key !== ' ') return false
      e.preventDefault()
      if (by) {
        cross.x = Math.max(0, Math.min(1, cross.x + (by[0] ?? 0) * 0.05))
        cross.y = Math.max(0, Math.min(0.95, cross.y + (by[1] ?? 0) * 0.035))
      }
      const [x, y] = [place.left + cross.x * place.w, place.top + cross.y * place.h]
      aim.hidden = false
      aim.style.transform = `translate(${x}px, ${y}px)`
      if (!by && !e.repeat) toss(x, y)
      return true
    },
    destroy() {
      stop()
      wait.clear()
      observer?.disconnect()
    },
  }
}
