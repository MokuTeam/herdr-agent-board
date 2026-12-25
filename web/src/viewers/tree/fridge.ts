// The refrigerator on the evening of the 31st (#1495): eight dishes, not much room, and a jar of mustard that
// has always been there. Dragged from the table, or moved with the arrows. It can always be done, and for who
// has had enough of it there is the balcony.
import { allIn, DISHES, type Dish, FRIDGE, inTheWay, TABLE } from '../../models/fridge.ts'
import { button, make, toySprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

/** So often it did not fit before somebody says it: the balcony. */
const PATIENCE = 6

export function fridge(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let observer: ResizeObserver | null = null

  function begin(): void {
    wait.clear()
    observer?.disconnect()
    const packed = new Map<string, readonly [number, number]>()
    let refused = 0
    let shut = false
    let hand: { id: number; dish: Dish; dx: number; dy: number; moved: boolean; x: number; y: number } | null = null
    /** One place in the refrigerator, px, and where it and the table begin. */
    let size = { c: 60, fx: 0, fy: 0, tx: 0, ty: 0 }

    const reply = make('p', 'tree-reply', { role: 'status' }, {}, t('tree.k.do'))
    const mustard = make(
      'button',
      'fridge-mustard',
      { type: 'button', 'aria-label': t('tree.toy.mustard') },
      { click: () => say(t('tree.k.mustard')) },
      toySprite('mustard'),
    )
    const ghost = make('i', 'fridge-ghost', { hidden: '', 'aria-hidden': 'true' })
    const door = make('i', 'fridge-door', { 'aria-hidden': 'true' }, {}, make('i', 'fridge-note', {}, {}, host.frog()))
    const box = make('div', 'fridge-box', {}, {}, make('i', 'fridge-lamp', { 'aria-hidden': 'true' }), ghost, mustard)
    const kitchen = make(
      'div',
      'tree-field fridge-field',
      {},
      {},
      box,
      make('i', 'fridge-table', { 'aria-hidden': 'true' }),
    )
    const foot = make('div', 'tree-merge-foot fridge-foot', {}, {}, reply)
    room.replaceChildren(make('div', 'tree-merge tree-fridge', {}, {}, kitchen, foot))

    const say = (text: string) => {
      reply.textContent = text
    }

    const things = new Map(
      DISHES.map(dish => {
        const [col, row] = dish.at
        const el = make('button', 'fridge-dish', {
          type: 'button',
          'aria-label': t(`tree.k.${dish.id}`),
          style: `--w: ${dish.w}; --h: ${dish.h}; --col: ${col}; --row: ${row}`,
        })
        listen(el, dish)
        return [dish.id, el] as const
      }),
    )
    kitchen.append(...things.values(), door)

    /** Where a dish belongs now, px of the kitchen. */
    function home(dish: Dish): { x: number; y: number } {
      const at = packed.get(dish.id)
      const { c, fx, fy, tx, ty } = size
      const [col, row] = at ?? TABLE[dish.id] ?? [0, 0]
      return at ? { x: fx + col * c, y: fy + row * c } : { x: tx + col * c, y: ty + row * c }
    }
    const put = (el: HTMLElement, x: number, y: number) => {
      el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`
    }

    function lay(): void {
      const [w, h] = [kitchen.clientWidth, kitchen.clientHeight]
      if (!w) return
      // Beside each other where there is room for it, else the table under the refrigerator.
      const wide = w > h * 1.05
      const c = Math.floor(wide ? Math.min(h / 6.7, w / 12.6) : Math.min(w / 6.3, h / 10.9))
      const [cols, rows] = [FRIDGE.cols, FRIDGE.rows]
      size = wide
        ? {
            c,
            fx: (w - c * 11) / 2 + c * 0.45,
            fy: (h - c * rows) / 2,
            tx: (w - c * 11) / 2 + c * 5.45,
            ty: (h + c * rows) / 2 - c * 4,
          }
        : { c, fx: (w - c * cols) / 2, fy: (h - c * 10.6) / 2, tx: (w - c * 6) / 2, ty: (h - c * 10.6) / 2 + c * 6.6 }
      kitchen.style.setProperty('--c', `${c}px`)
      for (const [name, v] of Object.entries(size)) kitchen.style.setProperty(`--${name}`, `${v}px`)
      for (const dish of DISHES) {
        const el = things.get(dish.id)
        const { x, y } = home(dish)
        if (el && hand?.dish !== dish) put(el, x, y)
      }
    }

    /** The place in the refrigerator a dish at x, y is over, if it is one, and what stands there. */
    function under(dish: Dish, x: number, y: number) {
      const [col, row] = [(x - size.fx) / size.c, (y - size.fy) / size.c]
      if (col < -0.7 || row < -0.8 || col > FRIDGE.cols - dish.w + 0.7 || row > FRIDGE.rows - dish.h + 0.8) return null
      const near = (v: number, most: number) => Math.max(0, Math.min(most, Math.round(v)))
      const [c, r] = [near(col, FRIDGE.cols - dish.w), near(row, FRIDGE.rows - dish.h)]
      // The nearest place it fits into, when that is no more than a nudge away.
      for (const [dc, dr] of [
        [0, 0],
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const to = [c + dc, r + dr] as const
        if (Math.hypot(to[0] - col, to[1] - row) < 0.95 && !inTheWay(packed, dish, ...to).length) return { to, by: [] }
      }
      return { to: [c, r] as const, by: inTheWay(packed, dish, c, r) }
    }

    function place(dish: Dish, to: readonly [number, number] | null): void {
      if (to) packed.set(dish.id, to)
      else packed.delete(dish.id)
      const el = things.get(dish.id)
      el?.classList.toggle('in', !!to)
      lay()
      if (to && allIn(packed)) close(false)
      else if (to) say(t(`tree.k.in.${1 + ((packed.size - 1) % 4)}`))
    }

    function refuse(dish: Dish, by: readonly string[]): void {
      refused++
      const who = by[0]
      say(who && who !== 'wall' ? t(`tree.k.no.${who}`) : t('tree.k.no'))
      const el = things.get(dish.id)
      if (!host.still())
        el?.animate?.([{ rotate: '0deg' }, { rotate: '-3deg' }, { rotate: '3deg' }, { rotate: '0deg' }], 260)
      if (refused === PATIENCE) offer()
    }

    /** There is one more cold place in every home. */
    function offer(): void {
      say(t('tree.k.balcony'))
      foot.append(button(t('tree.k.balcony.do'), 'button', () => close(true)))
    }

    function listen(el: HTMLElement, dish: Dish): void {
      el.addEventListener('pointerdown', e => {
        if (e.button || hand || shut) return
        try {
          el.setPointerCapture(e.pointerId)
        } catch {
          // Gone already.
        }
        const [k, r] = [kitchen.getBoundingClientRect(), el.getBoundingClientRect()]
        // From where it is on the screen, also when it is still on its way.
        hand = {
          id: e.pointerId,
          dish,
          dx: e.clientX - r.left,
          dy: e.clientY - r.top,
          moved: false,
          x: r.left - k.left,
          y: r.top - k.top,
        }
        el.classList.add('held')
        put(el, hand.x, hand.y)
      })
      el.addEventListener('pointermove', e => {
        if (!hand || e.pointerId !== hand.id) return
        const k = kitchen.getBoundingClientRect()
        const [x, y] = [e.clientX - k.left - hand.dx, e.clientY - k.top - hand.dy]
        if (!hand.moved && Math.hypot(x - hand.x, y - hand.y) < 5) return
        hand = { ...hand, x, y, moved: true }
        put(el, x, y)
        const over = under(dish, x, y)
        ghost.hidden = !over || over.by.length > 0
        if (over) {
          ghost.style.cssText = `--w: ${dish.w}; --h: ${dish.h}; left: calc(${over.to[0]} * var(--c)); top: calc(${over.to[1]} * var(--c))`
        }
      })
      const drop = (e: PointerEvent) => {
        if (!hand || e.pointerId !== hand.id) return
        const { moved, x, y } = hand
        hand = null
        ghost.hidden = true
        el.classList.remove('held')
        if (!moved || e.type === 'pointercancel') {
          lay()
          if (!moved) say(t(`tree.k.about.${dish.id}`))
          return
        }
        const over = under(dish, x, y)
        if (!over) return place(dish, null)
        if (!over.by.length) return place(dish, over.to)
        // It goes back to where it was taken from.
        lay()
        refuse(dish, over.by)
      }
      el.addEventListener('pointerup', drop)
      el.addEventListener('pointercancel', drop)
      el.addEventListener('keydown', e => {
        if (shut) return
        const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
        const at = packed.get(dish.id)
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (at) return place(dish, null)
          const free = places(dish)[0]
          if (free) place(dish, free)
          else refuse(dish, [])
        } else if (by) {
          e.preventDefault()
          if (!at) {
            const free = places(dish)[0]
            if (free) place(dish, free)
            else refuse(dish, [])
            return
          }
          // On in that direction to the next place it fits into.
          const [dc = 0, dr = 0] = by
          for (let n = 1; n < FRIDGE.rows; n++) {
            const to = [at[0] + dc * n, at[1] + dr * n] as const
            const way = inTheWay(packed, dish, ...to)
            if (way[0] === 'wall') return refuse(dish, way)
            if (!way.length) return place(dish, to)
          }
        }
      })
    }

    const places = (dish: Dish): (readonly [number, number])[] =>
      Array.from(
        { length: FRIDGE.cols * FRIDGE.rows },
        (_, n) => [n % FRIDGE.cols, Math.floor(n / FRIDGE.cols)] as const,
      ).filter(([col, row]) => !inTheWay(packed, dish, col, row).length)

    /** The door shuts, and what the lamp does then nobody knows. */
    function close(balcony: boolean): void {
      if (shut) return
      shut = true
      say('')
      foot.replaceChildren(reply)
      if (balcony) for (const dish of DISHES) if (!packed.has(dish.id)) things.get(dish.id)?.classList.add('out')
      for (const el of [...things.values(), mustard]) el.tabIndex = -1
      wait.after(host.still() ? 0 : 520, () => kitchen.classList.add('shut'))
      wait.after(host.still() ? 300 : 1500, () => {
        const won = host.done(balcony ? 'fridge-balcony' : undefined)
        foot.replaceChildren(
          ending(host, {
            title: t('tree.k.shut'),
            note: t(balcony ? 'tree.k.after.balcony' : 'tree.k.after'),
            won,
            again: begin,
          }),
        )
      })
    }

    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(lay) : null
    observer?.observe(kitchen)
    lay()
    const first = things.get(DISHES[0]?.id ?? '')
    requestAnimationFrame(() => first?.isConnected && first.focus({ preventScroll: true }))
  }

  begin()
  return {
    destroy() {
      wait.clear()
      observer?.disconnect()
    },
  }
}
