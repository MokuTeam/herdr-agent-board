// The window between the evening and whoever looks at it (#1495). A press on the sky that stays breathes on
// it, and the finger draws in what is left there, until it clears. With keys: "ha" breathes, the arrows draw.
import { make } from './dom.ts'
import { type TreeHost, timers } from './host.ts'

const HOLD_MS = 420
const SLOP = 9
/** It stays for so long after the last stroke, ms, and then takes this long to clear (.tree-glass in tree.css). */
const STAYS_MS = 9_000
const CLEARS_MS = 3_200
const FINGER = 13
/** A stroke this long is a drawing, px. */
const DRAWN = 110

export function glass(host: TreeHost, view: HTMLElement, scene: HTMLElement, onDrawn: () => void) {
  const canvas = make('canvas', 'tree-glass', { 'aria-hidden': 'true' })
  const ctx = canvas.getContext('2d')
  const wait = timers()
  let fog = false
  let frame = 0
  let drawn = 0
  /** The finger on the glass: where it is, and whether it breathes or draws. */
  let hand: { id: number; x: number; y: number; does: 'waits' | 'breathes' | 'draws' } | null = null
  /** Where the arrows have got to. */
  let tip = { x: 0, y: 0 }

  function start(): void {
    if (fog || !ctx) return
    fog = true
    drawn = 0
    // Soft all over: half the points do.
    canvas.width = Math.round(scene.clientWidth / 2)
    canvas.height = Math.round(scene.clientHeight / 2)
    ctx.setTransform(0.5, 0, 0, 0.5, 0, 0)
    canvas.classList.remove('clears')
    scene.append(canvas)
    // The whole window is to draw on now, over the decorations too.
    view.classList.add('fogged')
  }

  function clear(): void {
    cancelAnimationFrame(frame)
    wait.clear()
    hand = null
    if (!fog) return
    fog = false
    canvas.remove()
    view.classList.remove('fogged')
  }

  /** It clears by itself, later with each stroke. */
  function stay(): void {
    wait.clear()
    canvas.classList.remove('clears')
    wait.after(STAYS_MS, () => {
      canvas.classList.add('clears')
      wait.after(CLEARS_MS, clear)
    })
  }

  function puff(x: number, y: number, size: number, alpha: number): void {
    if (!ctx) return
    const soft = ctx.createRadialGradient(x, y, 0, x, y, size)
    soft.addColorStop(0, `rgba(226, 236, 250, ${alpha})`)
    soft.addColorStop(0.55, `rgba(226, 236, 250, ${alpha * 0.62})`)
    soft.addColorStop(1, 'rgba(226, 236, 250, 0)')
    ctx.fillStyle = soft
    ctx.fillRect(x - size, y - size, size * 2, size * 2)
  }

  /** One breath, as long as the press; `ms` for one that needs none. */
  function breathe(x: number, y: number, ms: number): void {
    start()
    const began = performance.now()
    let last = 0
    frame = requestAnimationFrame(function grow(now) {
      const s = (now - began) / 1000
      if (now - last > 45 && s < 1.9) {
        last = now
        const a = Math.random() * Math.PI * 2
        const far = Math.random() * (26 + s * 62)
        puff(x + Math.cos(a) * far, y + Math.sin(a) * far * 0.8, 62 + s * 44, 0.16)
      }
      if (ms ? now - began < ms : hand?.does === 'breathes') frame = requestAnimationFrame(grow)
    })
    stay()
  }

  /** The finger takes the fog with it. */
  function stroke(x0: number, y0: number, x1: number, y1: number): void {
    if (!ctx) return
    ctx.globalCompositeOperation = 'destination-out'
    ctx.lineCap = 'round'
    ctx.lineWidth = FINGER
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)'
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1 + 0.01, y1)
    ctx.stroke()
    ctx.globalCompositeOperation = 'source-over'
    const before = drawn
    drawn += Math.hypot(x1 - x0, y1 - y0)
    if (before < DRAWN && drawn >= DRAWN) onDrawn()
    stay()
  }

  /** A drop runs down from where a stroke ended. */
  function drip(x: number, y: number): void {
    if (host.still() || drawn < 40 || Math.random() < 0.35) return
    const long = 24 + Math.random() * 46
    const began = performance.now()
    let at = 0
    const run = (now: number) => {
      if (!fog || !ctx) return
      const next = long * Math.min(1, (now - began) / 1600) ** 0.7
      ctx.globalCompositeOperation = 'destination-out'
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)'
      ctx.fillRect(x - 1.6, y + at, 3.2, next - at + 1)
      ctx.globalCompositeOperation = 'source-over'
      at = next
      if (next < long) requestAnimationFrame(run)
    }
    requestAnimationFrame(run)
  }

  const place = (e: PointerEvent) => {
    const r = scene.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const move = (e: PointerEvent) => {
    if (!hand || e.pointerId !== hand.id) return
    const { x, y } = place(e)
    if (Math.hypot(x - hand.x, y - hand.y) < (hand.does === 'draws' ? 1.5 : SLOP)) return
    // It moved before it had breathed: that was nothing.
    if (hand.does === 'waits') return up(e)
    stroke(hand.x, hand.y, x, y)
    hand = { ...hand, x, y, does: 'draws' }
  }
  const up = (e: PointerEvent) => {
    if (!hand || e.pointerId !== hand.id) return
    if (hand.does === 'waits') holding.clear()
    if (hand.does === 'draws') drip(hand.x, hand.y)
    hand = null
  }
  const holding = timers()
  scene.addEventListener('pointermove', move)
  scene.addEventListener('pointerup', up)
  scene.addEventListener('pointercancel', up)

  return {
    fogged: () => fog,
    press(e: PointerEvent, x: number, y: number): void {
      if (hand) return
      hand = { id: e.pointerId, x, y, does: fog ? 'draws' : 'waits' }
      try {
        scene.setPointerCapture(e.pointerId)
      } catch {
        // Gone already.
      }
      if (fog) {
        stroke(x, y, x, y)
        return
      }
      holding.after(HOLD_MS, () => {
        if (!hand) return
        hand.does = 'breathes'
        breathe(x, y, 0)
      })
    },
    breathe(): void {
      tip = { x: scene.clientWidth * 0.2, y: scene.clientHeight * 0.3 }
      breathe(tip.x, tip.y, 1500)
    },
    key(e: KeyboardEvent): boolean {
      const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
      if (!by || !fog) return false
      const to = { x: tip.x + (by[0] ?? 0) * 9, y: tip.y + (by[1] ?? 0) * 9 }
      stroke(tip.x, tip.y, to.x, to.y)
      tip = to
      return true
    },
    clear,
    destroy(): void {
      clear()
      holding.clear()
      scene.removeEventListener('pointermove', move)
      scene.removeEventListener('pointerup', up)
      scene.removeEventListener('pointercancel', up)
    },
  }
}
