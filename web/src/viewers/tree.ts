// What is in the window of the New Year tree (#1415): the big tree with its box, and the backlog of
// tasks that put things into the box. A script of its own beside app.js (server/viewers.ts), asked for
// when the window is opened for the first time, so the board pays nothing for it until then.
import { isDone, QUESTS, RIDDLE_TOYS, riddleId, riddlesOpen, tasksOpen } from '../models/tree.ts'
import { button, make } from './tree/dom.ts'
import { type PageHost, say, type Task, type TaskHost, type TreeHost } from './tree/host.ts'
import { merge } from './tree/merge.ts'
import { permits } from './tree/permits.ts'
import { riddle } from './tree/riddle.ts'
import { stage } from './tree/stage.ts'
import { thinking } from './tree/thinking.ts'

const PLAY: Record<string, (host: TaskHost) => Task> = { permits, merge, thinking }

export interface TreeView {
  /** A key before the page sees it; true when it was for the tree. */
  key(e: KeyboardEvent): boolean
  destroy(): void
}

/** The window's own style sheet, asked for with the script. */
function style(host: TreeHost): Promise<void> {
  const href = host.asset('styles/tree.css')
  if (document.querySelector(`link[href="${href}"]`)) return Promise.resolve()
  return new Promise(done => {
    const link = make('link', '', { rel: 'stylesheet', href }, { load: () => done(), error: () => done() })
    document.head.append(link)
  })
}

export function mount(root: HTMLElement, page: PageHost): TreeView {
  const t = say(page.lang)
  const host: TreeHost = { ...page, t }
  const box = make('div', 'tree-box')
  const list = make('div', 'tree-list')
  const side = make(
    'aside',
    'tree-side',
    {},
    {},
    make('section', '', {}, {}, make('h4', '', {}, {}, t('tree.box')), box),
    make('section', 'tree-backlog', {}, {}, make('h4', '', {}, {}, t('tree.backlog')), list),
  )
  const view = make('div', 'tree-view', {}, {}, side)
  const room = make('div', 'tree-play', { hidden: '' })
  root.style.setProperty('--tree-toys', `url("${host.asset('tree-toys.webp')}")`)
  root.append(view, room)

  let gone = false
  let task: Task | null = null
  let big: ReturnType<typeof stage> | null = null
  // Nothing is measured before its style is there.
  void style(host).then(() => {
    if (!gone) big = stage(host, view, box)
  })

  /** The first riddle that is open and has no answer yet. */
  const nextRiddle = (): number =>
    RIDDLE_TOYS.slice(0, riddlesOpen(Date.now())).findIndex(toy => !isDone(host.tree(), riddleId(toy)))

  function leave(): void {
    if (!task) return
    task.destroy()
    task = null
    room.replaceChildren()
    room.hidden = true
    view.hidden = false
    host.task(null)
    fill()
    big?.show(true)
    list.querySelector('button')?.focus({ preventScroll: true })
  }

  function start(id: string, title: string, play: (host: TaskHost) => Task, won: readonly string[]): void {
    task?.destroy()
    big?.show(false)
    view.hidden = true
    room.replaceChildren()
    room.hidden = false
    room.dataset.task = id
    host.task({ title, back: leave })
    task = play({
      ...host,
      room,
      leave,
      done(extra) {
        const had = new Set(host.tree().won.map(w => w.id))
        host.change({ op: 'tree-done', id, won: [...won] })
        if (extra) host.change({ op: 'tree-done', id: extra, won: [] })
        return won.filter(toy => !had.has(toy))
      },
      get next() {
        const n = id.startsWith('r-') ? nextRiddle() : -1
        return n < 0 ? undefined : () => startRiddle(n)
      },
    })
  }

  function startRiddle(n: number): void {
    const toy = RIDDLE_TOYS[n]
    if (toy) start(riddleId(toy), t('tree.riddle', { n: n + 1 }), h => riddle(h, toy), [toy])
  }

  function row(title: string, note: string, done: boolean, go: () => void): HTMLElement {
    const el = button('', 'tree-task', go)
    el.append(
      make('b', '', {}, {}, title),
      make('small', '', {}, {}, note),
      ...(done ? [make('i', '', {}, {}, t('tree.done'))] : []),
    )
    if (done) el.dataset.done = '1'
    return el
  }

  function fill(): void {
    const tree = host.tree()
    const rows = QUESTS.map(q => {
      const title = t(`tree.quest.${q.id}`)
      return row(title, t(`tree.quest.${q.id}.note`), isDone(tree, q.id), () => {
        const play = PLAY[q.id]
        if (play) start(q.id, title, play, q.won)
      })
    })
    const n = nextRiddle()
    const line = (key: string) => make('p', 'tree-later', {}, {}, t(key))
    if (n >= 0) rows.push(row(t('tree.riddle', { n: n + 1 }), t('tree.riddle.note'), false, () => startRiddle(n)))
    // What waits for somebody comes first.
    rows.sort((a, b) => Number(!!a.dataset.done) - Number(!!b.dataset.done))
    const all = QUESTS.every(q => isDone(tree, q.id)) && n < 0
    if (n < 0 && riddlesOpen(Date.now()) < RIDDLE_TOYS.length) rows.push(line('tree.tomorrow'))
    else if (all) rows.unshift(line('tree.all'))
    // Rows that say the same stay, and the focus with them.
    const same =
      rows.length === list.children.length && rows.every((r, i) => r.textContent === list.children[i]?.textContent)
    if (!same) list.replaceChildren(...rows)
  }

  const unwatch = host.watch(() => {
    if (!gone && !task) fill()
  })
  fill()
  // Seen: the frog puts her box away on every device.
  host.change({ op: 'tree-seen', n: tasksOpen(Date.now()).length })

  return {
    key(e) {
      if (!task) return big?.key(e) ?? false
      if (task.key?.(e)) return true
      if (e.key !== 'Escape') return false
      leave()
      return true
    },
    destroy() {
      gone = true
      unwatch()
      task?.destroy()
      big?.destroy()
      root.replaceChildren()
    },
  }
}
