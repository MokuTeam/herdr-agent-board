// The decorations with a character (#1415): what each one looks like beyond its picture, what it does
// by itself while the tree is on show, and what comes of poking it. The rest of them have a line to
// say, or a few (tree.toy.<id>.poke.<n>), one after the other.
import { CELLS, contextOf, TOYS } from '../../models/tree.ts'
import { make, showCell } from './dom.ts'
import { type TreeHost, timers } from './host.ts'

export interface Character {
  /** The line of its story. */
  story(): string
  poke(): void
  /** Somebody looks at it closely. */
  looked?(): void
  destroy(): void
}

export interface Hold {
  host: TreeHost
  el: HTMLElement
  picture: HTMLElement
  /** A number of this browser's own. */
  machine: number
  tell(text: string): void
  /** The angle it hangs at from now on. */
  rest(angle: number): void
  /** A push, degrees per second. */
  kick(speed: number): void
  /** A push down on its branch. */
  press(speed: number): void
}

/** What "works on my machine" shows, by the machine. */
const SCREENS = [':)', 'OK', '0x1', '>_', '♥', '100%', '42', '¯\\_(ツ)_/¯'] as const

type Special = (hold: Hold, after: (ms: number, run: () => void) => void) => Partial<Character>

const SPECIAL: Record<string, Special> = {
  duck: ({ host, tell }, after) => ({
    // She listens first.
    poke() {
      tell('…')
      after(2600, () => tell(host.t('tree.toy.duck.poke.1')))
    },
  }),

  lgtm: ({ host, tell, rest }, after) => ({
    poke() {
      rest(0)
      after(1500, () => {
        rest(TOYS.lgtm?.rest ?? 0)
        tell(host.t('tree.toy.lgtm.poke.1'))
      })
    },
  }),

  flaky({ host, el, picture, tell }, after) {
    const green = () => {
      showCell(picture, TOYS.flaky?.cell ?? 0)
      delete el.dataset.red
    }
    // It never fails while somebody watches.
    const watched = () => el.matches(':hover, .told, .held')
    const later = () =>
      after(7000 + Math.random() * 9000, () => {
        if (!watched() && !document.hidden) {
          showCell(picture, CELLS.flakyRed)
          el.dataset.red = '1'
          after(5200, green)
        }
        later()
      })
    later()
    el.addEventListener('pointerenter', green)
    return {
      looked: green,
      poke() {
        green()
        tell(host.t('tree.toy.flaky.poke.1'))
      },
    }
  },

  limit({ host, picture, tell }) {
    picture.append(make('span', 'toy-429', {}, {}, '429'))
    let until = 0
    let seconds = 3
    return {
      poke() {
        const now = Date.now()
        seconds = now < until ? Math.min(3072, seconds * 2) : 3
        until = now + seconds * 1000
        tell(host.t('tree.toy.limit.poke.1', { s: seconds }))
      },
    }
  },

  undefined({ picture }) {
    picture.append(make('span', 'toy-label', {}, {}, 'undefined'))
    return {}
  },

  'works-here'({ picture, machine }) {
    const screen = make('span', 'toy-screen', {}, {}, SCREENS[machine % SCREENS.length] ?? ':)')
    screen.style.setProperty('--ink', `hsl(${(machine * 47) % 360} 90% 72%)`)
    picture.append(screen)
    return {}
  },

  'node-modules': ({ press }) => ({
    poke: () => press(0.9),
  }),

  context: ({ host }) => ({
    story: () => host.t(contextOf(host.tree().hung).compact ? 'tree.toy.context.compact' : 'tree.toy.context.story'),
  }),

  cron: ({ host }) => ({
    story: () => host.t('tree.toy.cron.story', { utc: new Date().toISOString().slice(11, 16) }),
  }),

  // Dead on the tree, and as good as new for whoever looks into it.
  bulb: ({ host, picture, tell }, after) => ({
    poke() {
      showCell(picture, CELLS.bulb)
      picture.classList.add('works')
      tell(host.t('tree.toy.bulb.poke.1'))
      after(2400, () => {
        showCell(picture, TOYS.bulb?.cell ?? CELLS.bulb)
        picture.classList.remove('works')
      })
    },
  }),

  friday: ({ host, tell }) => ({
    poke() {
      const now = new Date()
      const weekday = new Intl.DateTimeFormat(host.lang, { weekday: 'long' }).format(now)
      tell(now.getDay() === 5 ? host.t('tree.toy.friday.today') : host.t('tree.toy.friday.poke.1', { weekday }))
    },
  }),
}

export function character(id: string, hold: Hold): Character {
  const { host, tell } = hold
  const wait = timers()
  let pokes = 0
  const own: Partial<Character> = Object.hasOwn(SPECIAL, id) ? (SPECIAL[id]?.(hold, wait.after) ?? {}) : {}
  /** The next of its lines; after the last one the first again. */
  const line = (): string => {
    const lines = [1, 2, 3].map(n => `tree.toy.${id}.poke.${n}`).filter(key => host.t(key) !== key)
    return host.t(lines[pokes++ % Math.max(1, lines.length)] ?? `tree.toy.${id}.story`)
  }
  return {
    story: own.story ?? (() => host.t(`tree.toy.${id}.story`)),
    poke() {
      own.poke?.()
      // The heavy one shakes its branch and has its lines too.
      if (!own.poke || id === 'node-modules') tell(line())
    },
    ...(own.looked && { looked: own.looked }),
    destroy: wait.clear,
  }
}
