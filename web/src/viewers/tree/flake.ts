// A paper snowflake (#1495): scissors along the folded sheet, or the button for who has no hand free, and
// then the moment it is unfolded. What was cut is kept with the tree (Tree.made) and hangs on it.
import { flakePicture, paintFlake, paintWedge } from '../../components/flake-paint.ts'
import { type Cut, cutOf, flakeText, HALF, holds, nameOf, type Point, SNIPS } from '../../models/flake.ts'
import { FLAKES } from '../../models/tree.ts'
import { button, make } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

const OPENS_MS = 1500
/** A cut shorter than this, in the units of the sheet, is a slip of the hand. */
const LEAST = 6

export function flake(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let observer: ResizeObserver | null = null
  let frame = 0

  function begin(): void {
    // Which threads are free is asked now and once more while it unfolds: another device may have cut one.
    host.refresh()
    wait.clear()
    observer?.disconnect()
    cancelAnimationFrame(frame)
    let cuts: Cut[] = []
    let path: Point[] = []
    let hand: number | null = null
    let opened = false
    const bits: { cut: Cut; y: number; v: number; turn: number; side: number }[] = []
    let last = 0

    const canvas = make('canvas', '', { 'aria-hidden': 'true' })
    const board = make('div', 'tree-field flake-field', {}, {}, canvas)
    const reply = make('p', 'tree-reply', { role: 'status' }, {}, t('tree.f.do'))
    const snip = button(t('tree.f.snip'), 'button', () => {
      const free = SNIPS.filter(s => !cuts.includes(s))
      const next = free[Math.floor(Math.random() * free.length)]
      if (next) cut(next)
      else reply.textContent = t('tree.f.enough')
    })
    const undo = button(t('tree.f.undo'), 'button', () => {
      cuts = cuts.slice(0, -1)
      reply.textContent = t('tree.f.undone')
      draw()
    })
    const open = button(t('tree.f.open'), 'button primary', unfold)
    const foot = make(
      'div',
      'tree-merge-foot flake-foot',
      {},
      {},
      reply,
      make('div', 'tree-ways', {}, {}, snip, undo, open),
    )
    room.replaceChildren(make('div', 'tree-merge tree-flake', {}, {}, board, foot))

    /** The fold on the table: its point at the bottom, px. */
    const place = () => {
      const [w, h] = [board.clientWidth, board.clientHeight]
      const r = Math.min(h * 0.9, (w * 0.86) / (2 * Math.tan(HALF)))
      return { w, h, r, x: w / 2, y: h * 0.5 + r / 2 }
    }

    function screen(): CanvasRenderingContext2D | null {
      const { w, h } = place()
      const scale = Math.min(2, window.devicePixelRatio || 1)
      if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
      }
      const ctx = canvas.getContext('2d')
      ctx?.setTransform(scale, 0, 0, scale, 0, 0)
      ctx?.clearRect(0, 0, w, h)
      return ctx
    }

    const along = (ctx: CanvasRenderingContext2D, points: readonly Point[], r: number) => {
      ctx.beginPath()
      for (const [x, y] of points) ctx.lineTo(((x - 50) / 99) * r, (-y / 99) * r)
    }

    function draw(): void {
      undo.disabled = open.disabled = !cuts.length
      const ctx = screen()
      if (!ctx || opened) return
      const { r, x, y } = place()
      ctx.translate(x, y)
      // The folds under it show at the edges, or it would be one thin sheet.
      for (const [i, shade] of ['#97add0', '#b4c6e0', '#cfdcef', '#f4f9ff'].entries()) {
        ctx.save()
        ctx.translate((3 - i) * 2.2, (3 - i) * 1.6)
        paintWedge(ctx, cuts, r, shade)
        ctx.restore()
      }
      for (const bit of bits) {
        ctx.save()
        const half = Math.tan(HALF) * r
        ctx.translate(bit.side * bit.y * 0.16, bit.y)
        ctx.rotate(bit.turn)
        ctx.globalAlpha = Math.max(0, 1 - bit.y / 420)
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.lineTo(-half, -r)
        ctx.lineTo(half, -r)
        ctx.clip()
        along(ctx, bit.cut, r)
        ctx.fillStyle = '#e6eefb'
        ctx.fill()
        ctx.restore()
      }
      if (path.length > 1) {
        along(ctx, path, r)
        ctx.lineJoin = 'round'
        ctx.lineWidth = 2
        ctx.setLineDash([7, 5])
        ctx.strokeStyle = '#ff7d6e'
        ctx.stroke()
        ctx.setLineDash([])
      }
    }

    function cut(shape: Cut): void {
      if (opened) return
      const next = [...cuts, shape]
      if (!flakeText(next)) {
        reply.textContent = t('tree.f.thick')
        return
      }
      if (!holds(next)) {
        // Nothing left to hold it together. There is more paper.
        cuts = []
        bits.length = 0
        reply.textContent = t('tree.f.apart')
        draw()
        return
      }
      cuts = next
      reply.textContent = t(`tree.f.cut.${1 + ((cuts.length - 1) % 5)}`)
      if (!host.still()) {
        bits.push({ cut: shape, y: 0, v: 40, turn: 0, side: Math.random() < 0.5 ? -1 : 1 })
        if (!last) {
          last = performance.now()
          frame = requestAnimationFrame(fall)
        }
      }
      draw()
    }

    function fall(now: number): void {
      const dt = Math.max(0, Math.min(0.034, (now - last) / 1000))
      last = now
      for (const bit of bits) {
        bit.v += 900 * dt
        bit.y += bit.v * dt
        bit.turn += bit.side * 0.9 * dt
      }
      while (bits[0] && bits[0].y > 420) bits.shift()
      draw()
      if (bits.length && !opened) frame = requestAnimationFrame(fall)
      else last = 0
    }

    const at = (e: PointerEvent): Point => {
      const b = board.getBoundingClientRect()
      const { r, x, y } = place()
      const limit = (v: number) => Math.max(0, Math.min(99, v))
      return [limit(50 + ((e.clientX - b.left - x) / r) * 99), limit(((y - (e.clientY - b.top)) / r) * 99)]
    }
    board.addEventListener('pointerdown', e => {
      if (e.button || hand !== null || opened) return
      hand = e.pointerId
      try {
        board.setPointerCapture(e.pointerId)
      } catch {
        // Gone already.
      }
      path = [at(e)]
    })
    board.addEventListener('pointermove', e => {
      if (e.pointerId !== hand) return
      const [p, q] = [at(e), path.at(-1)]
      if (q && Math.hypot(p[0] - q[0], p[1] - q[1]) < 2.6) return
      path.push(p)
      draw()
    })
    const drop = (e: PointerEvent) => {
      if (e.pointerId !== hand) return
      hand = null
      const done = path
      path = []
      const far = done.reduce(
        (sum, p, i) => sum + (i ? Math.hypot(p[0] - (done[i - 1]?.[0] ?? 0), p[1] - (done[i - 1]?.[1] ?? 0)) : 0),
        0,
      )
      if (e.type === 'pointerup' && done.length > 2 && far > LEAST) cut(cutOf(done))
      else draw()
    }
    board.addEventListener('pointerup', drop)
    board.addEventListener('pointercancel', drop)

    function unfold(): void {
      if (opened || !cuts.length) return
      opened = true
      host.refresh()
      reply.textContent = ''
      foot.replaceChildren(reply)
      const began = performance.now()
      const whole = () => {
        const { w, h } = place()
        return Math.min(w, h) * 0.46
      }
      const show = (part: number) => {
        const ctx = screen()
        if (!ctx) return
        const { w, h, r, y } = place()
        const ease = (k: number) => k * k * (3 - 2 * k)
        // First off the table and to the middle, where there is room for all of it, and open on the way.
        const up = ease(Math.min(1, part / 0.45))
        ctx.translate(w / 2, y + (h / 2 - y) * up)
        paintFlake(ctx, cuts, r + (whole() - r) * up, ease(Math.max(0, (part - 0.12) / 0.88)))
      }
      observer?.disconnect()
      const over = () => {
        show(1)
        observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => show(1)) : null
        observer?.observe(board)
        wait.after(host.still() ? 0 : 420, () => keep())
      }
      if (host.still()) {
        over()
        return
      }
      frame = requestAnimationFrame(function turn(now) {
        const part = Math.max(0, Math.min(1, (now - began) / OPENS_MS))
        if (part >= 1) return over()
        show(part)
        frame = requestAnimationFrame(turn)
      })
    }

    /** On the first free thread; with all of them taken it asks before it takes the last one. */
    function keep(): void {
      const how = flakeText(cuts)
      const made = host.tree().made
      const free = FLAKES.find(id => !made.some(m => m.id === id))
      const title = t('tree.f.name', { name: t(`tree.f.name.${1 + nameOf(how)}`) })
      const hang = (id: string, over: string): string[] => {
        const had = host.tree().won.some(w => w.id === id)
        host.change({ op: 'tree-made', id, how, over })
        host.done()
        return had ? [] : [id]
      }
      if (free) {
        const won = hang(free, '')
        foot.replaceChildren(ending(host, { title, note: t('tree.f.after'), won, again: begin }))
        return
      }
      const id = FLAKES.at(-1) ?? FLAKES[0]
      const over = made.find(m => m.id === id)?.how ?? ''
      const old = make('span', 'flake-old', { 'aria-hidden': 'true' }, {}, flakePicture(over, 128))
      const swap = button(t('tree.f.swap'), 'button', () => {
        hang(id, over)
        swap.replaceWith(make('p', 'tree-won', { role: 'status' }, {}, t('tree.f.swapped')))
        old.remove()
      })
      const extra = make('div', 'flake-swap', {}, {}, old, swap)
      foot.replaceChildren(ending(host, { title, note: t('tree.f.full'), won: [], extra, again: begin }))
    }

    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(draw) : null
    observer?.observe(board)
    draw()
    requestAnimationFrame(() => snip.isConnected && snip.focus({ preventScroll: true }))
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
