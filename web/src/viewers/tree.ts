// What is in the window of the New Year tree (#1415): the big tree with its box, and the backlog of
// tasks that put things into the box. A script of its own beside app.js (server/viewers.ts), asked for
// when the window is opened for the first time, so the board pays nothing for it until then.
import {
  FLAKES,
  isDone,
  LAST_GREEN,
  openCount,
  PARCELS,
  parcelId,
  parcelsOpen,
  QUESTS,
  questsOpen,
  RIDDLE_TOYS,
  riddleId,
  riddlesOpen,
  STAR_TOYS,
  starReady,
  TOYS,
  treeDay,
} from '../models/tree.ts'
import { lamps } from './tree/bisect.ts'
import { button, make, readMade } from './tree/dom.ts'
import { flake } from './tree/flake.ts'
import { fridge } from './tree/fridge.ts'
import { hill } from './tree/hill.ts'
import { history } from './tree/history.ts'
import { type PageHost, say, type Task, type TaskHost, type TreeHost } from './tree/host.ts'
import { hunt } from './tree/hunt.ts'
import { FOUND, log } from './tree/log.ts'
import { merge } from './tree/merge.ts'
import { givenBy, mail, nextParcel, parcel, parcelDate, suitcase } from './tree/parcels.ts'
import { permits } from './tree/permits.ts'
import { riddle } from './tree/riddle.ts'
import { shot } from './tree/shot.ts'
import { stage } from './tree/stage.ts'
import { thinking } from './tree/thinking.ts'

const PLAY: Record<string, (host: TaskHost) => Task> = {
  permits,
  merge,
  thinking,
  bisect: lamps,
  history,
  hunt,
  flake,
  fridge,
  hill,
}

const CASE = 'case'
const LOG = 'log'
const MAIL = 'mail'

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
  const host: TreeHost = {
    ...page,
    t,
    found(name) {
      const id = `${FOUND}${name}`
      if (isDone(page.tree(), id)) return
      page.change({ op: 'tree-done', id, won: [] })
      big?.writes()
    },
  }
  readMade(id => page.tree().made.find(m => m.id === id)?.how)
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
  const picture = button(t('tree.shot'), 'button tree-snap', () => start('shot', t('tree.shot.title'), shot, []))
  const view = make('div', 'tree-view', {}, {}, side, picture)
  const room = make('div', 'tree-play', { hidden: '' })
  for (const name of ['toys', 'more', 'parcel', 'twine', 'case', 'alive', 'dishes', 'key'])
    root.style.setProperty(`--tree-${name}`, `url("${host.asset(`tree-${name}.webp`)}")`)
  root.append(view, room)

  let gone = false
  let task: Task | null = null
  /** Where Esc and the arrow in the head go from the task. */
  let back = leave
  let big: ReturnType<typeof stage> | null = null
  // Nothing is measured before its style is there.
  void style(host).then(() => {
    if (!gone) big = stage(host, view, box, () => start(LOG, t('tree.log'), log, []))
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

  function start(
    id: string,
    title: string,
    play: (host: TaskHost) => Task,
    won: readonly string[],
    to: () => void = leave,
  ): void {
    back = to
    task?.destroy()
    big?.show(false)
    view.hidden = true
    room.replaceChildren()
    room.hidden = false
    room.dataset.task = id
    host.task({ title, back })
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
        if (id.startsWith('r-')) {
          const n = nextRiddle()
          return n < 0 ? undefined : () => startRiddle(n)
        }
        const n = parcels.get(id)
        const after = n === undefined ? -1 : nextParcel(host, n)
        return after < 0 || after === n ? undefined : () => startParcel(after)
      },
    })
  }

  const parcels = new Map(Array.from({ length: PARCELS }, (_, n) => [parcelId(n), n]))
  const startCase = () => start(CASE, t('tree.case'), h => suitcase(h, startParcel), [])
  function startParcel(n: number): void {
    const title = t('tree.parcel', { date: parcelDate(n, host.lang) })
    start(parcelId(n), title, h => parcel(h, n, startCase), givenBy(n), startCase)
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
    const now = Date.now()
    const rows = questsOpen(now).map(q => {
      const title = t(`tree.quest.${q.id}`)
      return row(title, t(`tree.quest.${q.id}.note`), isDone(tree, q.id), () => {
        const play = PLAY[q.id]
        if (play) start(q.id, title, play, q.won)
        // The key is on the tree, where one sees what it does.
        else big?.wind()
      })
    })
    const n = nextRiddle()
    const line = (key: string) => make('p', 'tree-later', {}, {}, t(key))
    if (n >= 0) rows.push(row(t('tree.riddle', { n: n + 1 }), t('tree.riddle.note'), false, () => startRiddle(n)))
    rows.push(starRow())
    const played = rows.every(el => el.dataset.done)
    const wrapped = Array.from({ length: parcelsOpen(now) }, (_, i) => i).filter(i => !isDone(tree, parcelId(i))).length
    if (parcelsOpen(now)) {
      const el = row(
        t('tree.case'),
        t(wrapped ? 'tree.case.note' : 'tree.case.empty', { n: wrapped }),
        false,
        startCase,
      )
      el.classList.add('tree-case-row', wrapped ? 'open' : 'read')
      rows.push(el)
    }
    if (host.letter()) {
      const read = isDone(tree, MAIL)
      const el = row(t('tree.mail'), t(read ? 'tree.mail.read' : 'tree.mail.note'), false, () =>
        start(MAIL, t('tree.mail'), mail, []),
      )
      el.classList.add(read ? 'read' : 'open')
      rows.push(el)
    }
    const finds = tree.done.filter(d => d.id.startsWith(FOUND)).length
    if (finds) {
      const el = row(t('tree.log'), t('tree.log.note', { n: finds }), false, () => start(LOG, t('tree.log'), log, []))
      el.classList.add('read')
      rows.push(el)
    }
    // What waits for somebody comes first: the star before all once it is open, then the suitcase. What is
    // there to be read again comes before what is done.
    const order = ({ dataset, classList }: HTMLElement) =>
      dataset.done
        ? 4
        : classList.contains('read')
          ? 3
          : !classList.contains('open')
            ? 2
            : classList.contains('tree-case-row')
              ? 1
              : 0
    rows.sort((a, b) => order(a) - order(b))
    // Said from the first look on, and not of a tree switched on before its days.
    const more =
      treeDay(now) > 0 &&
      (questsOpen(now).length < QUESTS.length || riddlesOpen(now) < RIDDLE_TOYS.length || parcelsOpen(now) < PARCELS)
    if (more && (n >= 0 || wrapped)) rows.unshift(line('tree.more'))
    else if (more) rows.push(line('tree.tomorrow'))
    else if (played && !wrapped) rows.unshift(line('tree.all'))
    if (treeDay(now) > LAST_GREEN && !tree.later) rows.unshift(fate())
    // Rows that say the same stay, and the focus with them.
    const same =
      rows.length === list.children.length && rows.every((r, i) => r.textContent === list.children[i]?.textContent)
    if (!same) list.replaceChildren(...rows)
  }

  /** The star: what it waits for, then its deploy, and later its lights once more. */
  function starRow(): HTMLElement {
    const tree = host.tree()
    const open = starReady(tree)
    const note = tree.star
      ? t('tree.star.again')
      : open
        ? t(new Date().getDay() === 5 ? 'tree.star.friday' : 'tree.star.ready')
        : t('tree.star.wait', { need: STAR_TOYS, n: tree.hung.length })
    const el = row(t('tree.star'), note, !!tree.star, () => {
      if (tree.star || open) big?.star()
      else big?.say(note)
    })
    el.classList.toggle('open', open)
    el.classList.add('tree-star-row')
    return el
  }

  /** The tree is past its time, and nobody has said yet what becomes of it. */
  function fate(): HTMLElement {
    const answer = (to: 'stay' | 'away') => {
      host.change({ op: 'tree-later', to })
      if (to === 'stay') host.change({ op: 'tree-done', id: 'stay', won: ['cactus'] })
      big?.say(t(`tree.dry.${to}.say`), 7000)
      if (to === 'away') leaving = setTimeout(host.close, 3200)
    }
    return make(
      'div',
      'tree-fate',
      {},
      {},
      make('b', '', {}, {}, t('tree.dry.title')),
      make('small', '', {}, {}, t('tree.dry.note')),
      button(t('tree.dry.stay'), 'button primary', () => answer('stay')),
      button(t('tree.dry.away'), 'button', () => answer('away')),
    )
  }
  let leaving: ReturnType<typeof setTimeout> | undefined

  /** What was cut is in the box, under whatever name the board has kept it (core/winter-tree.ts). */
  function boxed(): void {
    const { made, won } = host.tree()
    // The first one is what the quest gives.
    const cut = made.find(({ id }) => TOYS[id]?.drawn && id !== FLAKES[0] && !won.some(w => w.id === id))
    if (cut) host.change({ op: 'tree-done', id: `cut-${cut.id}`, won: [cut.id] })
  }
  const unwatch = host.watch(() => {
    if (!gone) boxed()
    if (!gone && !task) fill()
  })
  boxed()
  fill()
  // Seen: the frog puts her box away on every device.
  host.change({ op: 'tree-seen', n: openCount(host.tree(), Date.now()) })

  return {
    key(e) {
      if (!task) return big?.key(e) ?? false
      if (task.key?.(e)) return true
      if (e.key !== 'Escape') return false
      back()
      return true
    },
    destroy() {
      gone = true
      clearTimeout(leaving)
      unwatch()
      task?.destroy()
      big?.destroy()
      root.replaceChildren()
    },
  }
}
