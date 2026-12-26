// The decorations with a character (#1415): what each one looks like beyond its picture, what it does
// by itself while the tree is on show, and what comes of poking it. The rest of them have a line to
// say, or a few (tree.toy.<id>.poke.<n>), one after the other.

import { flakePicture } from '../../components/flake-paint.ts'
import { bodyOf, paintTree, sheets } from '../../components/tree-paint.ts'
import { nameOf } from '../../models/flake.ts'
import { CELLS, contextOf, MORE_CELLS, TOYS, treeDay } from '../../models/tree.ts'
import { frameOf, sizeOf } from '../../models/tree-size.ts'
import { madeHow, make, showCell } from './dom.ts'
import { type TreeHost, timers } from './host.ts'
import { sparks } from './sparks.ts'

export interface Character {
  /** The line of its story. */
  story(): string
  poke(): void
  /** Somebody looks at it closely. */
  looked?(): void
  /** In the hand, and how fast it goes, px/s. */
  dragged?(vx: number): void
  /** Something was hung, moved or taken off. */
  changed?(): void
  destroy(): void
}

/** Another decoration, as seen from this one. */
export interface Near {
  id: string
  /** From this hook to that one, shares of the tree's height. */
  dx: number
  dy: number
  kick(speed: number): void
  poke(): void
}

export interface Hold {
  host: TreeHost
  el: HTMLElement
  picture: HTMLElement
  /** A number of this browser's own. */
  machine: number
  tell(text: string | HTMLElement): void
  /** The frog says it. */
  say(text: string): void
  /** What else hangs there, the nearest first. */
  near(): Near[]
  /** All the others feel it, degrees per second. */
  sway(speed: number): void
  /** It snows over the whole stage for a while. */
  snow(): void
  /** The angle it hangs at from now on. */
  rest(angle: number): void
  /** A push, degrees per second. */
  kick(speed: number): void
  /** A push down on its branch. */
  press(speed: number): void
}

/** What "works on my machine" shows, by the machine: four signs at the most, its screen is no wider. */
const SCREENS = [':)', 'OK', '0x1', '>_', '♥', '100%', '42', '(ツ)'] as const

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

  // Eaten slice by slice. What is left of it is the peel, until nobody looks.
  mandarin({ host, el, picture, tell }, after) {
    let eaten = 0
    const show = () => {
      showCell(picture, eaten > 3 ? MORE_CELLS.peel : eaten ? MORE_CELLS.peeled : (TOYS.mandarin?.cell ?? 0))
      el.dataset.eaten = String(eaten)
    }
    const grow = () =>
      after(45_000, () => {
        if (el.matches(':hover, .told')) return grow()
        eaten = 0
        show()
      })
    return {
      story: () => host.t(eaten > 3 ? 'tree.toy.mandarin.at.5' : 'tree.toy.mandarin.story'),
      poke() {
        if (eaten > 3) return tell(host.t('tree.toy.mandarin.at.5'))
        eaten++
        show()
        tell(host.t(`tree.toy.mandarin.at.${eaten}`))
        if (eaten < 4) return
        host.found('mandarin')
        grow()
      },
    }
  },

  // What hangs within his reach does not hang still.
  cat({ host, el, picture, tell, kick, near }, after) {
    const REACH = 0.19
    let pushed = 0
    let busy = false
    const push = (): 'heavy' | 'pushed' | 'alone' => {
      const by = near().find(n => Math.hypot(n.dx, n.dy) < REACH && Math.abs(n.dx) > 0.02)
      if (!by) return 'alone'
      busy = true
      const side = Math.sign(by.dx)
      el.classList.toggle('left', side < 0)
      showCell(picture, MORE_CELLS.paw)
      const heavy = !!TOYS[by.id]?.heavy
      after(110, () => (heavy ? kick(-side * 260) : by.kick(-side * 430)))
      after(620, () => {
        showCell(picture, TOYS.cat?.cell ?? 0)
        busy = false
      })
      if (++pushed === 3) host.found('cat')
      return heavy ? 'heavy' : 'pushed'
    }
    const later = () =>
      after(9000 + Math.random() * 9000, () => {
        if (!busy && !document.hidden && !host.still() && !el.matches('.held')) push()
        later()
      })
    later()
    return {
      poke() {
        if (busy) return
        const how = push()
        if (how === 'pushed') tell(host.t(`tree.toy.cat.poke.${1 + ((pushed - 1) % 3)}`))
        else tell(host.t(`tree.toy.cat.${how}`))
      },
    }
  },

  // Somebody was here before.
  candy({ host, picture, tell, near }, after) {
    let asked = 0
    return {
      poke() {
        picture.classList.add('flat')
        after(5200, () => picture.classList.remove('flat'))
        const who = near()[0]?.id
        const n = asked++ % 3
        if (n === 0) tell(host.t('tree.toy.candy.empty'))
        else if (n === 2) tell(host.t('tree.toy.candy.smell'))
        else
          tell(who ? host.t('tree.toy.candy.who', { who: host.t(`tree.toy.${who}`) }) : host.t('tree.toy.candy.nobody'))
      },
    }
  },

  // The very tree it hangs on is in it. Shaken, it snows, and not only in there.
  globe({ host, picture, tell, say, sway, snow }, after) {
    const inside = make('canvas', 'toy-inside', { 'aria-hidden': 'true' })
    picture.append(inside)
    let gone = false
    let looks = ''
    let was = 0
    /** Which way the hand went last, how often it has turned about, and when. */
    let way = 0
    let turns = 0
    let at = 0
    let asked = 0
    let snowing = false
    const paint = () => {
      const { hung, star, made, done } = host.tree()
      const size = sizeOf({ hung, done })
      const next = JSON.stringify([hung.map(h => [h.id, h.x, h.y]), star > 0, made, size])
      if (next === looks) return
      looks = next
      void Promise.all([bodyOf(host.picture, size, 0, true), sheets(host.picture, hung, '-small')]).then(
        ([body, both]) => {
          const ctx = inside.getContext('2d')
          if (gone || !ctx || next !== looks) return
          const frame = frameOf(size)
          inside.height = 148
          const high = inside.height / frame.h
          inside.width = Math.round(high * frame.w)
          ctx.translate(frame.x * high, frame.y * high)
          paintTree(ctx, body, both, { hung, star, made }, size, high)
        },
        () => {},
      )
    }
    paint()
    const shaken = () => {
      if (snowing) return
      snowing = true
      picture.classList.add('shaken')
      snow()
      say(host.t('tree.toy.globe.snow'))
      host.found('globe')
      after(5600, () => say(host.t('tree.toy.globe.who')))
      after(12_000, () => {
        snowing = false
        picture.classList.remove('shaken')
      })
    }
    return {
      changed: paint,
      // What the hand does to the globe is done to all that is in it, and the tree is in it.
      dragged(vx) {
        if (!host.still()) sway((was - vx) * 0.055)
        was = vx
        if (Math.abs(vx) < 260 || Math.sign(vx) === way) return
        const now = performance.now()
        turns = now - at < 700 ? turns + 1 : 1
        way = Math.sign(vx)
        at = now
        if (turns < 5) return
        turns = 0
        shaken()
      },
      poke() {
        if (snowing) return tell(host.t('tree.toy.globe.who'))
        if (performance.now() - at > 4000) asked = 0
        at = performance.now()
        sway(asked % 2 ? 60 : -60)
        if (++asked < 3) return tell(host.t(`tree.toy.globe.more.${asked}`))
        asked = 0
        shaken()
      },
      destroy() {
        gone = true
      },
    }
  },

  // It counts what hangs on this tree and nothing else.
  receipt: ({ host, tell }) => {
    let asked = 0
    return {
      poke() {
        if (asked++ % 2) return tell(host.t('tree.toy.receipt.why'))
        const { hung } = host.tree()
        const vars = { n: hung.length, d: Math.max(1, treeDay(Date.now())) }
        const eaten = document.querySelector('.tree-toy[data-toy="mandarin"][data-eaten="4"]')
        const rows = ['title', 'toys', 'days', 'frog', 'smell', 'hours', 'round', 'total', eaten ? 'paid' : 'end']
        tell(
          make(
            'span',
            'toy-receipt',
            {},
            {},
            ...rows.map((name, i) => {
              const [what = '', much] = host.t(`tree.toy.receipt.${name}`, vars).split('|')
              return make(
                'span',
                much === undefined ? 'wide' : name,
                { style: `--i: ${i}` },
                {},
                make('span', '', {}, {}, what),
                much !== undefined && make('span', '', {}, {}, much),
              )
            }),
          ),
        )
      },
    }
  },

  mitten({ host, tell, kick, near, rest }, after) {
    let n = 0
    return {
      changed: () => holdHands('mitten-2', { host, near, rest }),
      poke() {
        for (const [i, by] of [210, -330, 330, -300].entries()) after(i * 190, () => kick(by))
        const cold = near().some(o => o.id === 'limit' && Math.hypot(o.dx, o.dy) < 0.22)
        n++
        tell(host.t(cold && n % 2 ? 'tree.toy.mitten.thaw' : `tree.toy.mitten.poke.${1 + ((n - 1) % 2)}`))
      },
    }
  },

  // One of the two is out, by what it is like outside.
  house({ host, picture, tell }, after) {
    const duty = () => {
      const now = host.weather()
      return now ? (now.wet ? MORE_CELLS.rainy : MORE_CELLS.sunny) : (TOYS.house?.cell ?? 0)
    }
    showCell(picture, duty())
    return {
      story() {
        const now = host.weather()
        if (!now) return host.t('tree.toy.house.story')
        const t = Math.round(now.t)
        const degrees = `${t > 0 ? '+' : t < 0 ? '\u2212' : ''}${Math.abs(t)}°`
        return host.t(now.wet ? 'tree.toy.house.wet' : 'tree.toy.house.dry', { t: degrees })
      },
      changed: () => showCell(picture, duty()),
      poke() {
        const now = duty()
        const { sunny, rainy } = MORE_CELLS
        // With no weather to go by each of them has a look out and goes back in.
        showCell(picture, now === rainy ? sunny : rainy)
        if (now === TOYS.house?.cell) after(900, () => showCell(picture, sunny))
        after(1900, () => showCell(picture, duty()))
        tell(host.t(now === TOYS.house?.cell ? 'tree.toy.house.both' : 'tree.toy.house.off'))
      },
    }
  },

  walnut({ host, picture, tell }) {
    let n = 0
    return {
      poke() {
        const open = n++ % 2 === 0
        showCell(picture, open ? MORE_CELLS.nutOpen : (TOYS.walnut?.cell ?? 0))
        picture.classList.toggle('lamp', open)
        const night = new Date().getHours() < 6
        if (!open) tell(host.t('tree.toy.walnut.shut'))
        else tell(host.t(night ? 'tree.toy.walnut.night' : `tree.toy.walnut.open.${1 + (((n - 1) / 2) % 2)}`))
      },
    }
  },

  // Burns once. The frog has another one, always the last.
  sparkler({ host, el, tell, say }, after) {
    let at: 'dry' | 'burns' | 'out' = 'dry'
    let fire: { destroy(): void } | null = null
    const BURNS = 14_000
    return {
      story: () => host.t(`tree.toy.sparkler.${at === 'dry' ? 'story' : at}`),
      poke() {
        if (at === 'dry') {
          at = 'burns'
          el.classList.add('burns')
          if (!host.still()) fire = sparks(el, BURNS)
          after(BURNS, () => {
            at = 'out'
            el.classList.replace('burns', 'burnt')
            fire?.destroy()
            fire = null
          })
          after(BURNS + 11_000, () => {
            at = 'dry'
            el.classList.remove('burnt')
            say(host.t('tree.toy.sparkler.new'))
          })
        }
        tell(host.t(`tree.toy.sparkler.${at}`))
      },
      destroy: () => fire?.destroy(),
    }
  },

  // She has been in the sleeve all the time.
  'mitten-2': ({ host, near, rest }) => ({
    changed: () => holdHands('mitten', { host, near, rest }),
  }),

  nutcracker({ host, picture, tell, kick, near }, after) {
    let n = 0
    return {
      poke() {
        showCell(picture, MORE_CELLS.cracks)
        kick(90)
        after(260, () => showCell(picture, TOYS.nutcracker?.cell ?? 0))
        const nut = near().find(o => o.id === 'walnut' && Math.hypot(o.dx, o.dy) < 0.24)
        if (nut && n++ % 2 === 0) {
          host.found('nut')
          nut.kick(260)
          return tell(host.t('tree.toy.nutcracker.nut'))
        }
        tell(host.t(`tree.toy.nutcracker.poke.${1 + (n++ % 3)}`))
      },
    }
  },

  // It finds another station each time, and one of them hangs on this very tree.
  radio({ host, el, tell, near }, after) {
    let n = 0
    return {
      poke() {
        el.classList.add('on-air')
        after(5200, () => el.classList.remove('on-air'))
        const up = near().find(o => o.id === 'astronaut')
        n++
        if (up && n % 2) {
          tell(host.t('tree.toy.radio.contact'))
          after(1500, () => up.poke())
          host.found('contact')
          return
        }
        tell(host.t(`tree.toy.radio.poke.${1 + ((n - 1) % 4)}`))
      },
    }
  },

  // In a warm hand there is less of it, and on the tree it grows again.
  icicle({ host, picture, tell }, after) {
    let size = 1
    let held = 0
    let grows = false
    const show = () => {
      picture.style.scale = size.toFixed(3)
    }
    const grow = () => {
      if (grows) return
      grows = true
      after(1500, () => {
        grows = false
        if (performance.now() - held < 1400) return grow()
        size = Math.min(1, size + 0.03)
        show()
        if (size < 1) grow()
      })
    }
    return {
      story: () => host.t(size < 0.7 ? 'tree.toy.icicle.small' : 'tree.toy.icicle.story'),
      dragged() {
        const now = performance.now()
        size = Math.max(0.42, size - Math.min(60, held ? now - held : 0) * 0.00007)
        held = now
        show()
        grow()
      },
      poke() {
        size = Math.max(0.42, size - 0.08)
        held = performance.now()
        show()
        grow()
        tell(
          host.t(size <= 0.43 ? 'tree.toy.icicle.least' : `tree.toy.icicle.poke.${1 + Math.floor(Math.random() * 2)}`),
        )
      },
    }
  },

  // For him up is where the feet are.
  astronaut({ host, tell, rest }, after) {
    let n = 0
    let floats = false
    return {
      poke() {
        tell(host.t(`tree.toy.astronaut.poke.${1 + (n++ % 3)}`))
        if (floats) return
        floats = true
        rest(172)
        after(7000, () => {
          floats = false
          rest(0)
        })
      },
    }
  },

  // Whose it is, nobody has ever found out.
  button({ host, tell, near }) {
    let n = 0
    return {
      poke() {
        const all = near()
        const one = all[n++ % Math.max(1, Math.min(6, all.length))]
        if (!one) return tell(host.t('tree.toy.button.alone'))
        one.kick(60)
        tell(host.t(`tree.toy.button.asks.${1 + (n % 3)}`, { who: host.t(`tree.toy.${one.id}`) }))
      },
    }
  },

  hedgehog({ host, picture, tell }, after) {
    let n = 0
    let ball = false
    return {
      poke() {
        if (ball) return tell(host.t('tree.toy.hedgehog.ball'))
        ball = true
        showCell(picture, MORE_CELLS.curled)
        tell(host.t(`tree.toy.hedgehog.poke.${1 + (n++ % 3)}`))
        after(4600, () => {
          ball = false
          showCell(picture, TOYS.hedgehog?.cell ?? 0)
        })
      },
    }
  },

  sledge: ({ host, tell, kick }) => {
    let n = 0
    return {
      poke() {
        kick(n % 2 ? -520 : 520)
        tell(host.t(`tree.toy.sledge.poke.${1 + (n++ % 3)}`))
      },
    }
  },

  flake: paper,
  'flake-2': paper,
  'flake-3': paper,
  'flake-4': paper,
  'flake-5': paper,

  friday: ({ host, tell }) => ({
    poke() {
      const now = new Date()
      const weekday = new Intl.DateTimeFormat(host.lang, { weekday: 'long' }).format(now)
      tell(now.getDay() === 5 ? host.t('tree.toy.friday.today') : host.t('tree.toy.friday.poke.1', { weekday }))
    },
  }),
}

/** Cut once more, it is another one. It turns on its thread, first one way and then back. */
function paper({ host, el, picture, tell }: Hold): Partial<Character> {
  const id = el.dataset.toy ?? ''
  let how = madeHow(id)
  let n = 0
  const line = () => host.t('tree.toy.flake.named', { name: host.t(`tree.f.name.${1 + nameOf(how ?? '')}`) })
  return {
    story: line,
    changed() {
      const now = madeHow(id)
      if (now === how) return
      how = now
      picture.replaceChildren(flakePicture(how, 224))
    },
    poke() {
      if (!host.still())
        picture.firstElementChild?.animate?.(
          [{ transform: 'rotateY(0)' }, { transform: `rotateY(${n % 2 ? -720 : 720}deg)` }],
          { duration: 2600, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' },
        )
      tell(host.t(`tree.toy.flake.poke.${1 + (n++ % 3)}`))
    },
  }
}

/** Two that belong together, side by side: they lean to each other. */
function holdHands(other: string, { host, near, rest }: Pick<Hold, 'host' | 'near' | 'rest'>): void {
  const by = near().find(o => o.id === other && Math.hypot(o.dx, o.dy) < 0.2)
  rest(by ? -Math.sign(by.dx || 1) * 15 : 0)
  if (by) host.found('mittens')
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
    ...(own.dragged && { dragged: own.dragged }),
    ...(own.changed && { changed: own.changed }),
    destroy() {
      wait.clear()
      own.destroy?.()
    },
  }
}
