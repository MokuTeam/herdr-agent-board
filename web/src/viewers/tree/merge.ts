// Merge conflict (#1415): the garland is in knots, its bulbs are dragged until no two wires cross.
import { crossings, LEVELS, squashed, type Tangle, tangle } from '../../models/tangle.ts'
import { BULB_COLORS, CELLS, isDone } from '../../models/tree.ts'
import { button, make, sprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

/** What the two of them called their ends of it. */
const TAGS = ['<<<<<<< HEAD', '=======', '>>>>>>> hotfix-2']

export function merge(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let observer: ResizeObserver | null = null
  let level = isDone(host.tree(), 'merge') ? 1 : 0

  function begin(): void {
    wait.clear()
    observer?.disconnect()
    let solved = false
    const field: Tangle = tangle(level)
    const canvas = make('canvas', '', { 'aria-hidden': 'true' })
    const board = make('div', 'tree-field', {}, {}, canvas)
    const left = make('b', 'tree-left', { role: 'status' })
    const levels = make('div', 'tree-levels')
    // The harder ones are for who has done the first.
    if (isDone(host.tree(), 'merge'))
      for (const n of LEVELS.keys()) {
        const pick = button(t(`tree.m.level.${n + 1}`), 'button', () => {
          level = n
          begin()
        })
        pick.setAttribute('aria-pressed', String(n === level))
        levels.append(pick)
      }
    const head = make('div', 'tree-merge-head', {}, {}, make('p', '', {}, {}, t('tree.m.do')), left, levels)
    const foot = make('div', 'tree-merge-foot')
    room.replaceChildren(make('div', 'tree-merge', {}, {}, head, board, foot))

    const bulbs = field.bulbs.map((_, i) => {
      const el = make(
        'button',
        'tree-bulb',
        { type: 'button', 'aria-label': t('tree.m.bulb', { n: i + 1 }) },
        {},
        sprite(CELLS.bulb),
      )
      el.style.setProperty('--glow', BULB_COLORS[i % BULB_COLORS.length] ?? BULB_COLORS[0])
      if (i % 3 === 0 && TAGS[i / 3]) el.append(make('small', '', { 'aria-hidden': 'true' }, {}, TAGS[i / 3]))
      hold(el, i)
      board.append(el)
      return el
    })

    function hold(el: HTMLElement, i: number): void {
      let grip: { id: number; dx: number; dy: number } | null = null
      const spot = () => field.bulbs[i] ?? { x: 0.5, y: 0.5 }
      const put = (x: number, y: number) => {
        field.bulbs[i] = { x: Math.max(0.03, Math.min(0.97, x)), y: Math.max(0.05, Math.min(0.94, y)) }
        draw()
      }
      el.addEventListener('pointerdown', e => {
        if (e.button || solved || grip) return
        el.setPointerCapture(e.pointerId)
        const r = board.getBoundingClientRect()
        grip = {
          id: e.pointerId,
          dx: e.clientX - r.left - spot().x * r.width,
          dy: e.clientY - r.top - spot().y * r.height,
        }
        el.classList.add('held')
      })
      el.addEventListener('pointermove', e => {
        if (!grip || e.pointerId !== grip.id) return
        const r = board.getBoundingClientRect()
        put((e.clientX - r.left - grip.dx) / r.width, (e.clientY - r.top - grip.dy) / r.height)
      })
      const drop = (e: PointerEvent) => {
        if (!grip || e.pointerId !== grip.id) return
        grip = null
        el.classList.remove('held')
        check()
      }
      el.addEventListener('pointerup', drop)
      el.addEventListener('pointercancel', drop)
      el.addEventListener('keydown', e => {
        const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
        if (!by || solved) return
        e.preventDefault()
        put(spot().x + (by[0] ?? 0) * 0.03, spot().y + (by[1] ?? 0) * 0.03)
        check()
      })
    }

    function draw(): void {
      const [w, h] = [board.clientWidth, board.clientHeight]
      const scale = Math.min(2, window.devicePixelRatio || 1)
      if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
      }
      const { count, bad } = crossings(field)
      const tight = count || solved ? [] : squashed(field, w, h)
      left.textContent = solved ? t('tree.m.none') : tight.length ? t('tree.m.squash') : t('tree.m.left', { n: count })
      left.dataset.none = count || tight.length ? '' : '1'
      for (const [i, el] of bulbs.entries()) {
        const p = field.bulbs[i]
        el.classList.toggle('tight', tight.includes(i))
        if (p) el.style.transform = `translate(${p.x * w}px, ${p.y * h}px)`
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      ctx.lineCap = 'round'
      for (const [i, [a, b]] of field.wires.entries()) {
        const [p, q] = [field.bulbs[a], field.bulbs[b]]
        if (!p || !q) continue
        ctx.beginPath()
        ctx.moveTo(p.x * w, p.y * h)
        ctx.lineTo(q.x * w, q.y * h)
        ctx.lineWidth = 6
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.28)'
        ctx.stroke()
        ctx.lineWidth = 3
        ctx.strokeStyle = bad.has(i) ? '#ff7d6e' : '#5fd08f'
        ctx.stroke()
      }
    }

    function check(): void {
      if (solved || crossings(field).count || squashed(field, board.clientWidth, board.clientHeight).length) return
      solved = true
      board.classList.add('solved')
      draw()
      // One bulb after the other, round the garland.
      const pace = host.still() ? 0 : 110
      for (const [i, el] of bulbs.entries()) wait.after(260 + i * pace, () => el.classList.add('on'))
      wait.after(700 + bulbs.length * pace, () => {
        const won = host.done(level ? `merge-${level + 1}` : undefined)
        const again = () => {
          level = (level + 1) % LEVELS.length
          begin()
        }
        foot.replaceChildren(
          ending(host, { title: t('tree.m.none'), note: t(`tree.m.after.${level + 1}`), won, again }),
        )
      })
    }

    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(draw) : null
    observer?.observe(board)
    draw()
  }

  begin()
  return {
    destroy() {
      wait.clear()
      observer?.disconnect()
    },
  }
}
