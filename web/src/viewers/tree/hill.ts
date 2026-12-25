// The snow hill (#1495): move the snow up and down, let the frog go, and see where the sledge ends. The ride
// is reckoned at once (models/hill.ts) and then shown; the last one leaves its track, to learn from.
import { HEAP, HEAPS, HILL, type Ride, ride, STREAM, snowAt, TEA } from '../../models/hill.ts'
import { CELLS, TOYS } from '../../models/tree.ts'
import { button, make, sprite, toySprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

/** After so many rides somebody has an idea. */
const HINTS = 3

export function hill(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let observer: ResizeObserver | null = null
  let frame = 0

  function begin(): void {
    wait.clear()
    observer?.disconnect()
    cancelAnimationFrame(frame)
    const heaps = HEAPS.map(h => h.y)
    let track: Ride['path'] = []
    let rides = 0
    let riding = false
    let hand: { id: number; heap: number; from: number; y: number } | null = null

    const canvas = make('canvas', '', { 'aria-hidden': 'true' })
    const sledge = make(
      'div',
      'hill-sledge',
      { 'aria-hidden': 'true' },
      {},
      toySprite('sledge'),
      make('i', '', {}, {}, host.frog()),
    )
    const tea = make('div', 'hill-tea', { 'aria-hidden': 'true' }, {}, sprite(TOYS.coffee?.cell ?? CELLS.box))
    const grips = HEAPS.map((_, i) => {
      const el = make('button', 'hill-grip', {
        type: 'button',
        role: 'slider',
        'aria-orientation': 'vertical',
        'aria-label': t('tree.h.heap', { n: i + 1 }),
        'aria-valuemin': String(HEAP.min),
        'aria-valuemax': String(HEAP.max),
      })
      el.addEventListener('keydown', e => {
        const by = { ArrowUp: 2, ArrowDown: -2, PageUp: 8, PageDown: -8 }[e.key]
        if (!by) return
        e.preventDefault()
        move(i, (heaps[i] ?? 0) + by)
      })
      return el
    })
    const field = make('div', 'tree-field hill-field', {}, {}, canvas, tea, sledge, ...grips)
    const reply = make('p', 'tree-reply', { role: 'status' }, {}, t('tree.h.do'))
    const go = button(t('tree.h.go'), 'button primary', start)
    const foot = make('div', 'tree-merge-foot hill-foot', {}, {}, reply, go)
    room.replaceChildren(make('div', 'tree-merge tree-hill', {}, {}, field, foot))

    /** One unit of the hill, px, and where its foot is. */
    const place = () => {
      const [w, h] = [field.clientWidth, field.clientHeight]
      // Room for what is said below, and on a narrow page the hill in the middle of it.
      const low = h - Math.min(h * 0.22, 160)
      const k = Math.min(w / HILL.w, (low * 0.93) / HILL.h)
      return { w, h, k, x: (w - HILL.w * k) / 2, y: Math.min(low, h / 2 + (HILL.h / 2) * k + 30) }
    }
    const spot = (x: number, y: number) => {
      const p = place()
      return { x: p.x + x * p.k, y: p.y - y * p.k }
    }

    function draw(): void {
      const { w, h, k, x } = place()
      const scale = Math.min(2, window.devicePixelRatio || 1)
      if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
      }
      for (const [i, el] of grips.entries()) {
        const p = spot(HEAPS[i]?.x ?? 0, heaps[i] ?? 0)
        el.style.transform = `translate(${p.x}px, ${p.y}px)`
        el.setAttribute('aria-valuenow', String(Math.round(heaps[i] ?? 0)))
      }
      const cup = spot(TEA.x, snowAt(heaps, TEA.x) ?? 0)
      tea.style.transform = `translate(${cup.x}px, ${cup.y}px)`
      field.style.setProperty('--k', `${k}px`)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      // The stream first: the snow lies over its banks.
      const [near, far] = [spot(STREAM.from - 1, STREAM.y), spot(STREAM.to + 1, STREAM.y)]
      const water = ctx.createLinearGradient(0, near.y, 0, h)
      water.addColorStop(0, '#5f8fc4')
      water.addColorStop(1, '#27477d')
      ctx.fillStyle = water
      ctx.fillRect(near.x, near.y, far.x - near.x, h - near.y)
      ctx.strokeStyle = 'rgba(226, 240, 255, 0.6)'
      ctx.lineWidth = 1.5
      for (let i = 0; i < 3; i++) {
        ctx.beginPath()
        const [a, y] = [near.x + (far.x - near.x) * (0.14 + i * 0.24), near.y + 7 + i * 9]
        ctx.moveTo(a, y)
        ctx.quadraticCurveTo(a + 6, y - 3, a + (far.x - near.x) * 0.3, y)
        ctx.stroke()
      }
      const snow = ctx.createLinearGradient(0, spot(0, HILL.h * 0.8).y, 0, h)
      snow.addColorStop(0, '#fbfdff')
      snow.addColorStop(0.55, '#e3ecfb')
      snow.addColorStop(1, '#bccbea')
      for (const [from, to] of [
        [-x / k - 1, STREAM.from],
        [STREAM.to, HILL.w + x / k + 1],
      ] as const) {
        ctx.beginPath()
        ctx.moveTo(spot(from, 0).x, h + 4)
        for (let at = from; at < to; at += 0.5) {
          const p = spot(at, snowAt(heaps, Math.max(0, Math.min(HILL.w, at))) ?? 0)
          ctx.lineTo(p.x, p.y)
        }
        const end = spot(to, snowAt(heaps, Math.max(0, Math.min(HILL.w, to))) ?? 0)
        ctx.lineTo(end.x, end.y)
        ctx.lineTo(end.x, h + 4)
        ctx.closePath()
        ctx.fillStyle = snow
        ctx.fill()
      }
      ctx.fillStyle = 'rgba(94, 126, 180, 0.75)'
      for (let i = 0; i < track.length; i += 5) {
        const p = track[i]
        if (!p) continue
        const { x: px, y: py } = spot(p.x, p.y)
        ctx.beginPath()
        ctx.arc(px, py - (p.air ? 3 : 1), p.air ? 1.9 : 1.3, 0, 7)
        ctx.fill()
      }
    }

    let seat = { x: 0, y: 0, angle: 0 }
    function sit(at: { x: number; y: number; angle: number }): void {
      seat = at
      const p = spot(at.x, at.y)
      // Up is up for the hill, down for the screen.
      sledge.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) rotate(${(-at.angle).toFixed(1)}deg)`
    }
    const top = () => {
      const ahead = snowAt(heaps, 7) ?? 0
      sit({ x: 4, y: snowAt(heaps, 4) ?? 0, angle: Math.max(-14, ((ahead - (snowAt(heaps, 4) ?? 0)) / 3) * 30) })
    }

    function move(i: number, y: number): void {
      if (riding) return
      heaps[i] = Math.max(HEAP.min, Math.min(HEAP.max, y))
      sledge.classList.remove('wet', 'over')
      draw()
      top()
    }

    field.addEventListener('pointerdown', e => {
      if (e.button || hand || riding) return
      const r = field.getBoundingClientRect()
      const p = place()
      const x = (e.clientX - r.left - p.x) / p.k
      // The heap under the hand, wherever on the snow it is taken.
      const heap = HEAPS.reduce((best, h, i) => (Math.abs(h.x - x) < Math.abs((HEAPS[best]?.x ?? 0) - x) ? i : best), 0)
      if (Math.abs((HEAPS[heap]?.x ?? 0) - x) > 9) return
      e.preventDefault()
      try {
        field.setPointerCapture(e.pointerId)
      } catch {
        // Gone already.
      }
      hand = { id: e.pointerId, heap, from: heaps[heap] ?? 0, y: e.clientY }
      grips[heap]?.classList.add('held')
      grips[heap]?.focus({ preventScroll: true })
    })
    field.addEventListener('pointermove', e => {
      if (!hand || e.pointerId !== hand.id) return
      move(hand.heap, hand.from + (hand.y - e.clientY) / place().k)
    })
    const drop = (e: PointerEvent) => {
      if (!hand || e.pointerId !== hand.id) return
      grips[hand.heap]?.classList.remove('held')
      hand = null
    }
    field.addEventListener('pointerup', drop)
    field.addEventListener('pointercancel', drop)

    function start(): void {
      if (riding) return
      riding = true
      go.disabled = true
      rides++
      reply.textContent = t('tree.h.goes')
      sledge.classList.remove('wet', 'over')
      field.classList.add('riding')
      const { path, end } = ride(heaps)
      track = []
      const over = () => {
        const last = path.at(-1)
        track = path
        if (last) sit(last)
        draw()
        riding = false
        go.disabled = false
        field.classList.remove('riding')
        if (end === 'stream') sledge.classList.add('wet')
        if (end === 'bump' || end === 'tree') sledge.classList.add('over')
        if (end === 'tea') return finish()
        const hint = rides >= HINTS && rides % 2 === 1 && (end === 'stream' || end === 'stuck')
        reply.textContent = t(hint ? `tree.h.hint.${end}` : `tree.h.${end}`)
        go.textContent = t('tree.h.again')
        // A button that was off has lost the focus.
        if (document.activeElement === document.body) go.focus({ preventScroll: true })
      }
      if (host.still()) {
        over()
        return
      }
      const began = performance.now()
      frame = requestAnimationFrame(function slide(now) {
        const at = path[Math.max(0, Math.floor(((now - began) / 1000) * 60))]
        if (!at) return over()
        sit(at)
        frame = requestAnimationFrame(slide)
      })
    }

    function finish(): void {
      riding = true
      go.disabled = true
      reply.textContent = t('tree.h.tea')
      wait.after(host.still() ? 0 : 900, () => {
        const won = host.done()
        const title = rides === 1 ? t('tree.h.won.first') : t('tree.h.won', { n: rides })
        foot.replaceChildren(ending(host, { title, note: t('tree.h.after'), won, again: begin }))
      })
    }

    observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            draw()
            sit(seat)
          })
        : null
    observer?.observe(field)
    draw()
    top()
    requestAnimationFrame(() => go.isConnected && go.focus({ preventScroll: true }))
  }

  begin()
  return {
    destroy() {
      cancelAnimationFrame(frame)
      wait.clear()
      observer?.disconnect()
    },
  }
}
