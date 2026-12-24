// Commit history (#1415): the eight commits of one evening, to be dragged back into their order.
import { moved, shuffled } from '../../models/tree-quests.ts'
import { button, make } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

const STORIES = 5
/** When the evening's commits were made: told only once they are in order. */
const TIMES = ['17:40', '17:52', '18:07', '19:30', '21:48', '23:59', '02:14', '02:15']

export function history(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let story = 0

  function begin(): void {
    wait.clear()
    const lines = t(`tree.h.story.${story + 1}`).split('|')
    let order = shuffled(lines.length)
    let solved = false
    const list = make('ol', 'tree-commits')
    const right = make('b', 'tree-left', { role: 'status' })
    const check = button(t('tree.h.check'), 'button primary', look)
    const foot = make('div', 'tree-foot', {}, {}, make('div', 'tree-check', {}, {}, check, right))
    const head = make('div', 'tree-merge-head', {}, {}, make('p', '', {}, {}, t('tree.h.do')))
    room.replaceChildren(make('div', 'tree-history', {}, {}, head, list, foot))

    const rows = lines.map((text, i) => {
      const el = make(
        'li',
        'tree-commit',
        { tabindex: '0' },
        {},
        make('i', '', { 'aria-hidden': 'true' }),
        make('code', '', {}, {}, text),
        make('time', '', { 'aria-hidden': 'true' }, {}, TIMES[i] ?? ''),
      )
      hold(el, i)
      return el
    })
    // As they lie at first: in their order here, Tab would tell the answer.
    for (const line of order) list.append(rows[line] as HTMLElement)

    const place = (line: number) => order.indexOf(line)

    /** Every line to its place; the one in the hand stays there. */
    function lay(but = -1): void {
      for (const [line, el] of rows.entries()) {
        if (line !== but) el.style.setProperty('--at', String(place(line)))
        el.setAttribute('aria-label', t('tree.h.line', { n: place(line) + 1, text: lines[line] ?? '' }))
      }
    }

    function hold(el: HTMLElement, line: number): void {
      let grip: { id: number; from: number; high: number } | null = null
      el.addEventListener('pointerdown', e => {
        if (e.button || solved || grip) return
        el.setPointerCapture(e.pointerId)
        const high = el.offsetHeight || 1
        // From where it is seen now, also on its way to a place.
        const top = el.getBoundingClientRect().top - list.getBoundingClientRect().top
        grip = { id: e.pointerId, from: e.clientY - top, high }
        el.classList.add('held')
        el.style.setProperty('--at', String(top / high))
      })
      el.addEventListener('pointermove', e => {
        if (!grip || e.pointerId !== grip.id) return
        const at = Math.max(-0.4, Math.min(rows.length - 0.6, (e.clientY - grip.from) / grip.high))
        el.style.setProperty('--at', String(at))
        const to = Math.max(0, Math.min(rows.length - 1, Math.round(at)))
        if (to === place(line)) return
        order = moved(order, place(line), to)
        unmark()
        lay(line)
      })
      const drop = (e: PointerEvent) => {
        if (!grip || e.pointerId !== grip.id) return
        grip = null
        el.classList.remove('held')
        lay()
        if (order.every((l, i) => l === i)) finish()
      }
      el.addEventListener('pointerup', drop)
      el.addEventListener('pointercancel', drop)
      el.addEventListener('keydown', e => {
        const by = { ArrowUp: -1, ArrowDown: 1 }[e.key]
        if (!by || solved) return
        e.preventDefault()
        const to = place(line) + by
        if (to < 0 || to >= rows.length) return
        order = moved(order, place(line), to)
        unmark()
        lay()
        if (order.every((l, i) => l === i)) finish()
      })
    }

    function unmark(): void {
      for (const el of rows) el.classList.remove('right')
      right.textContent = ''
    }

    function look(): void {
      const good = rows.filter((_, line) => place(line) === line)
      for (const el of rows) el.classList.toggle('right', good.includes(el))
      right.textContent = t('tree.h.right', { n: good.length, all: rows.length })
    }

    function finish(): void {
      if (solved) return
      solved = true
      list.classList.add('solved')
      const pace = host.still() ? 0 : 130
      for (const [i, el] of rows.entries()) wait.after(i * pace, () => el.classList.add('right'))
      wait.after(rows.length * pace + (host.still() ? 0 : 700), () => {
        const won = host.done()
        const at = story
        story = (story + 1) % STORIES
        foot.replaceChildren(
          ending(host, { title: t('tree.h.end'), note: t(`tree.h.story.${at + 1}.end`), won, again: begin }),
        )
      })
    }

    lay()
    rows[order[0] ?? 0]?.focus({ preventScroll: true })
  }

  begin()
  return { destroy: wait.clear }
}
