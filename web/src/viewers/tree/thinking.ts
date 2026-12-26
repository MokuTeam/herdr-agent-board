// Thinking (#1415): twenty seconds of nothing. Whoever moves, types, touches or looks away has
// interrupted it, and may start again.
import { button, make } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

const SECONDS = 20
/** A mouse on a desk trembles: this much of it is nothing yet, px. */
const TREMBLE = 6
/** What tempts, and when, seconds. */
const NOTES = [
  [6, 'tree.t.note.1'],
  [10, 'tree.t.note.2'],
  [15, 'tree.t.note.3'],
] as const
const SPINNER = ['·', '✧', '❅', '❄', '❆', '❄', '❅', '✧'] as const
const WATCHED = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart'] as const

export function thinking(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  let clock: ReturnType<typeof setInterval> | undefined
  let began = 0
  let tries = 0
  let from: { x: number; y: number } | null = null

  function intro(): void {
    room.replaceChildren(
      make(
        'div',
        'tree-think',
        {},
        {},
        make('p', 'tree-q', {}, {}, t('tree.t.do')),
        button(t('tree.t.start'), 'button primary', begin),
      ),
    )
    room.querySelector('button')?.focus({ preventScroll: true })
  }

  function begin(): void {
    stop()
    const mark = make('span', 'tree-mark', { 'aria-hidden': 'true' })
    const verb = make('b', '')
    const meta = make('small', '')
    const notes = make('div', 'tree-notes', { role: 'log' })
    const verbs = t('tree.t.verbs').split('|')
    verb.textContent = t('tree.t.go')
    room.replaceChildren(
      make('div', 'tree-think on', {}, {}, make('p', 'tree-verb', { role: 'timer' }, {}, mark, verb, meta), notes),
    )
    let tick = 0
    const beat = () => {
      mark.textContent = SPINNER[tick++ % SPINNER.length] ?? '·'
      if (!began) return
      const s = (performance.now() - began) / 1000
      if (s >= SECONDS) return finish()
      verb.textContent = `${verbs[Math.min(verbs.length - 1, Math.floor((s / SECONDS) * verbs.length))]}…`
      meta.textContent = t('tree.t.tokens', { s: Math.floor(s), n: (s * 0.31 + 0.2).toFixed(1) })
    }
    beat()
    clock = setInterval(beat, 160)
    // Time to take the hand away.
    wait.after(1400, () => {
      began = performance.now()
      from = null
      for (const name of WATCHED) window.addEventListener(name, moved, { capture: true, passive: true })
      document.addEventListener('visibilitychange', moved)
      for (const [s, key] of NOTES)
        wait.after(s * 1000, () => {
          const said = t(key)
          if (key === 'tree.t.note.1') notes.append(make('p', '', {}, {}, said), make('small', '', {}, {}, ''))
          else if (notes.lastElementChild) notes.lastElementChild.textContent = said
        })
    })
  }

  function moved(e: Event): void {
    if (e.type === 'pointermove') {
      const { clientX: x, clientY: y } = e as PointerEvent
      from ??= { x, y }
      if (Math.hypot(x - from.x, y - from.y) < TREMBLE) return
    }
    const s = Math.floor((performance.now() - began) / 1000)
    stop()
    tries++
    const line = s >= NOTES[0][0] && s < NOTES[2][0] ? 2 : ([1, 3, 4] as const)[tries % 3]
    const again = button(t('tree.again'), 'button primary', begin)
    room.replaceChildren(
      make(
        'div',
        'tree-think',
        { role: 'status' },
        {},
        make('p', 'tree-stopped', {}, {}, t('tree.t.stop', { s })),
        make('p', 'tree-q', {}, {}, t(`tree.t.stop.${line}`)),
        again,
      ),
    )
    // The press that broke it off must not press this too.
    again.disabled = true
    wait.after(450, () => {
      again.disabled = false
      again.focus({ preventScroll: true })
    })
  }

  function finish(): void {
    stop()
    const won = host.done()
    const message = make(
      'div',
      'tree-notes',
      {},
      {},
      make('p', '', {}, {}, t('tree.t.note.1')),
      make('p', '', {}, {}, t('tree.t.note.4')),
    )
    room.replaceChildren(
      ending(host, { title: t('tree.t.end'), note: t('tree.t.end.note'), extra: message, won, again: begin }),
    )
  }

  function stop(): void {
    began = 0
    clearInterval(clock)
    wait.clear()
    for (const name of WATCHED) window.removeEventListener(name, moved, { capture: true })
    document.removeEventListener('visibilitychange', moved)
  }

  intro()
  return { destroy: stop }
}
