// What moves over the tree for a few seconds and then is gone (#1495): the sparks of a sparkler, and snow.

import { make } from './dom.ts'
import { fall } from './star.ts'

/** Sparks off the stick in `el`, whose fire climbs it for `ms`. Each is a short soft streak that fades: nothing flashes. */
export function sparks(el: HTMLElement, ms: number): { destroy(): void } {
  const canvas = make('canvas', 'toy-sparks', { 'aria-hidden': 'true', width: '260', height: '260' })
  el.append(canvas)
  const ctx = canvas.getContext('2d')
  const flying: { x: number; y: number; vx: number; vy: number; born: number; long: number; pale: boolean }[] = []
  const began = performance.now()
  let last = began
  let frame = 0
  const draw = (now: number) => {
    if (!ctx) return
    const p = (now - began) / ms
    const dt = Math.min(0.05, (now - last) / 1000)
    last = now
    // From the lower end of the coating up to where the bare wire begins.
    const [fx, fy] = [130, 188 - 88 * p]
    const force = Math.min(1, p * 14) * Math.min(1, (1 - p) * 9)
    for (let n = 150 * dt * force; n > Math.random(); n--) {
      const a = Math.random() * Math.PI * 2
      const v = 70 + Math.random() * 130
      const long = 0.28 + Math.random() * 0.5
      flying.push({
        x: fx,
        y: fy,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v,
        born: now,
        long,
        pale: Math.random() < 0.5,
      })
    }
    ctx.clearRect(0, 0, 260, 260)
    ctx.lineCap = 'round'
    for (let i = flying.length - 1; i >= 0; i--) {
      const s = flying[i]
      if (!s) continue
      const left = 1 - (now - s.born) / 1000 / s.long
      if (left <= 0) {
        flying.splice(i, 1)
        continue
      }
      s.vy += 130 * dt
      s.x += s.vx * dt
      s.y += s.vy * dt
      ctx.globalAlpha = left ** 0.7
      ctx.strokeStyle = s.pale ? '#fff3cf' : '#ffc65c'
      ctx.lineWidth = 0.8 + left * 1.3
      ctx.beginPath()
      ctx.moveTo(s.x, s.y)
      ctx.lineTo(s.x - s.vx * 0.045, s.y - s.vy * 0.045)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    if (p < 1.05) frame = requestAnimationFrame(draw)
  }
  frame = requestAnimationFrame(draw)
  return {
    destroy() {
      cancelAnimationFrame(frame)
      canvas.remove()
    },
  }
}

const SNOWS_MS = 11_000

/** A slow snow over the whole stage, as after the star; `onEnd` when the last of it is gone. */
export function snowfall(scene: HTMLElement, onEnd: () => void): { destroy(): void } {
  const snow = fall(scene, { x: 0, y: 0 }, 0, 0)
  const began = performance.now()
  let frame = requestAnimationFrame(function draw(now) {
    snow.draw(now - began, SNOWS_MS)
    if (now - began < SNOWS_MS) frame = requestAnimationFrame(draw)
    else {
      snow.remove()
      onEnd()
    }
  })
  return {
    destroy() {
      cancelAnimationFrame(frame)
      snow.remove()
    },
  }
}
