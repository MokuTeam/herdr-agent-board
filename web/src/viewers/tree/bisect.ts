// Bisect (#1415): sixteen lamps, one of them dead and all after it dark, and as many checks as halving
// takes. Whoever runs out of them gets a new garland.

import { BULB_COLORS, CELLS, TOYS } from '../../models/tree.ts'
import { bisect, CHECKS, checkLamp, isKnown, LAMPS, suspects } from '../../models/tree-quests.ts'
import { button, make, showCell, sprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

/** How long a lamp keeps one waiting for its answer, ms. */
const LOOK_MS = 480

export function lamps(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let observer: ResizeObserver | null = null
  let lost = 0
  let games = 0

  function begin(): void {
    wait.clear()
    observer?.disconnect()
    let now = bisect(Math.floor(Math.random() * LAMPS))
    let busy = false
    const canvas = make('canvas', '', { 'aria-hidden': 'true' })
    const row = make('div', 'tree-lamps', {}, {}, canvas)
    const left = make('b', 'tree-left')
    const log = make('div', 'tree-log', { role: 'log' }, {}, make('p', '', {}, {}, t('tree.b.start')))
    const foot = make('div', 'tree-foot', {}, {}, log)
    const head = make('div', 'tree-merge-head', {}, {}, make('p', '', {}, {}, t('tree.b.do')), left)
    room.replaceChildren(make('div', 'tree-bisect', {}, {}, head, row, foot))

    const all = Array.from({ length: LAMPS }, (_, i) => {
      const el = button('', 'tree-lamp', () => check(i))
      el.style.setProperty('--glow', BULB_COLORS[i % BULB_COLORS.length] ?? BULB_COLORS[0])
      el.append(sprite(CELLS.bulb), make('small', '', { 'aria-hidden': 'true' }, {}, String(i + 1)))
      row.append(el)
      return el
    })

    function say(text: string): void {
      log.append(make('p', '', {}, {}, text))
      while (log.children.length > 5) log.firstElementChild?.remove()
    }

    function show(): void {
      left.textContent = t('tree.b.left', { n: now.left })
      left.dataset.none = now.left === CHECKS ? '1' : ''
      for (const [i, el] of all.entries()) {
        const state = i <= now.good ? 'good' : i >= now.bad ? 'bad' : ''
        el.dataset.is = state
        el.setAttribute('aria-label', t(state ? `tree.b.lamp.${state}` : 'tree.b.lamp', { n: i + 1 }))
      }
    }

    function check(lamp: number): void {
      if (busy || !now.left || suspects(now) === 1) return
      if (isKnown(now, lamp)) {
        say(t('tree.b.known'))
        return
      }
      busy = true
      all[lamp]?.classList.add('asked')
      wait.after(host.still() ? 0 : LOOK_MS, () => {
        busy = false
        all[lamp]?.classList.remove('asked')
        now = checkLamp(now, lamp)
        show()
        say(t(now.good === lamp ? 'tree.b.good' : 'tree.b.bad', { n: lamp + 1, left: suspects(now) }))
        if (suspects(now) === 1) found()
        else if (!now.left) out()
      })
    }

    function found(): void {
      const lamp = all[now.dead]
      const picture = lamp?.querySelector<HTMLElement>('.tree-sprite')
      if (picture) showCell(picture, TOYS.bulb?.cell ?? CELLS.bulb)
      lamp?.classList.add('dead')
      const commit = make(
        'pre',
        'tree-blame',
        {},
        {},
        `commit ${now.dead + 1}\n${t('tree.b.author')}\n${t('tree.b.date')}\n\n    ${t(`tree.b.commit.${(games++ % 3) + 1}`)}`,
      )
      wait.after(host.still() ? 0 : 1300, () => {
        const won = host.done()
        // A new lamp in its place, and the rest of the garland comes on.
        if (picture) showCell(picture, CELLS.bulb)
        lamp?.classList.remove('dead')
        for (const [i, el] of all.entries())
          if (i >= now.dead)
            wait.after(host.still() ? 0 : (i - now.dead) * 70, () => el.setAttribute('data-is', 'good'))
        foot.replaceChildren(
          ending(host, {
            title: t('tree.b.found', { n: now.dead + 1 }),
            note: t('tree.b.found.note'),
            extra: commit,
            won,
            again: begin,
          }),
        )
      })
    }

    function out(): void {
      lost++
      const line = make(
        'div',
        'tree-out',
        { role: 'status' },
        {},
        make('h4', '', {}, {}, t('tree.b.out', { n: suspects(now) })),
        make('p', '', {}, {}, t(`tree.b.out.${((lost - 1) % 2) + 1}`)),
        lost > 1 && make('p', '', {}, {}, t('tree.b.hint')),
        button(t('tree.b.again'), 'button primary', begin),
      )
      wait.after(host.still() ? 0 : 500, () => {
        foot.replaceChildren(line)
        foot.querySelector('button')?.focus({ preventScroll: true })
      })
    }

    /** The wire from lamp to lamp, sagging between them, row after row. */
    function wire(): void {
      const [w, h] = [row.clientWidth, row.clientHeight]
      const ctx = canvas.getContext('2d')
      if (!ctx || !w) return
      const scale = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(w * scale)
      canvas.height = Math.round(h * scale)
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.lineWidth = 3
      ctx.lineCap = 'round'
      ctx.strokeStyle = '#3f8a62'
      const at = all.map(el => ({ x: el.offsetLeft + el.offsetWidth / 2, y: el.offsetTop + el.offsetHeight * 0.1 }))
      ctx.beginPath()
      for (const [i, p] of at.entries()) {
        const q = at[i - 1]
        // A new row starts at the other side: the wire goes on out of sight.
        if (!q || q.y !== p.y) {
          if (q) ctx.quadraticCurveTo(q.x + 40, q.y + 16, w, q.y + 6)
          ctx.moveTo(q ? 0 : p.x - 34, q ? p.y + 6 : p.y - 6)
          ctx.quadraticCurveTo(p.x - 26, p.y + 14, p.x, p.y)
        } else ctx.quadraticCurveTo((p.x + q.x) / 2, p.y + 24, p.x, p.y)
      }
      ctx.stroke()
    }

    show()
    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(wire) : null
    observer?.observe(row)
    all[0]?.focus({ preventScroll: true })
  }

  begin()
  return {
    key(e) {
      const at = [...room.querySelectorAll('.tree-lamp')].indexOf(document.activeElement as Element)
      const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 }[e.key]
      if (at < 0 || !by) return false
      e.preventDefault()
      room.querySelectorAll<HTMLElement>('.tree-lamp')[Math.max(0, Math.min(LAMPS - 1, at + by))]?.focus()
      return true
    },
    destroy() {
      wait.clear()
      observer?.disconnect()
    },
  }
}
