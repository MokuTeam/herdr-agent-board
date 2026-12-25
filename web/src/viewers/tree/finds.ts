// What nobody announces around the big tree (#1495): shouting at it, breathing on the window, a star for
// who can sit still, and a frog who sleeps at night. What was found goes into her log (log.ts). It waits
// for a hand, a key or a pause while the window is open, and for nothing at all once it is closed.
import { type Bulb, garlandHangs, garlandLit } from '../../models/tree.ts'
import { lowestOf } from '../../models/tree-size.ts'
import { make } from './dom.ts'
import { glass } from './glass.ts'
import { type TreeHost, timers } from './host.ts'
import { garlandAt } from './lights.ts'
import { logged } from './log.ts'

interface Around {
  host: TreeHost
  view: HTMLElement
  scene: HTMLElement
  frog: HTMLButtonElement
  say(text: string, ms?: number): void
  /** Opens the frog's log. */
  log(): void
  /** How big the tree is (models/tree-size.ts). */
  size(): number
  /** Where a place of the tree is, px of the stage. */
  spot(x: number, y: number): { x: number; y: number }
  /** How bright each bulb is; null: as the garland is by itself. */
  light(power: ((b: Bulb) => number) | null): void
  stir(from: number, to: number, by: number): void
}

/** So long without a hand or a key, ms. */
const DOZES_MS = 6_000
const TALKS_MS = 20_000
const COMET_MS = 45_000
/** Shouts belong together for this long. */
const SHOUT_MS = 25_000
const DARK_MS = 520
const RISE_MS = 1_900

export function finds(around: Around) {
  const { host, view, scene, frog, say, spot } = around
  const { t } = host
  const wait = timers()
  const words = t('tree.shout.words').split('|')
  let shown = true
  let active = performance.now()
  let typed = ''
  let shouts = 0
  let shoutedAt = Number.NEGATIVE_INFINITY
  let frame = 0
  let fell = false
  let talked = false
  let asleep = false
  let waits = false

  const window = glass(host, view, scene, () => host.found('glass'))

  // ---------------------------------------------------------------- one, two, three

  /** Another call for lights: by the bulbs, or by the word itself, which at first nobody hears. */
  function shout(by: 'hand' | 'word'): void {
    if (view.classList.contains('hush') || frame) return
    if (!garlandLit(host.tree())) {
      say(t('tree.shout.dark'))
      return
    }
    const now = performance.now()
    shouts = now - shoutedAt < SHOUT_MS ? shouts + 1 : 1
    shoutedAt = now
    if (shouts < 3) {
      say(t(by === 'hand' ? `tree.shout.${shouts}` : `tree.shout.deaf.${shouts}`), 3500)
      around.stir(0, 9, by === 'hand' ? 10 : 16)
      return
    }
    shouts = 0
    host.found('lights')
    if (host.still()) {
      around.light(() => 0)
      wait.after(700, () => around.light(null))
      say(t('tree.shout.lit'))
      return
    }
    const began = now
    const from = lowestOf(around.size()) + 0.04
    let was = from
    frame = requestAnimationFrame(function rise(at) {
      const ms = at - began
      // Out all at once but softly, and then from the lowest branch up.
      const up = from - (from - 0.08) * Math.max(0, Math.min(1, (ms - DARK_MS) / RISE_MS)) ** 1.6
      around.light(b => (ms < DARK_MS ? 1 - ms / DARK_MS : Math.max(0, Math.min(1.35, (b.y - up) * 16))))
      if (up < was) around.stir(up, was, 30)
      was = up
      if (ms < DARK_MS + RISE_MS + 500) frame = requestAnimationFrame(rise)
      else {
        frame = 0
        around.light(null)
        say(t('tree.shout.lit'))
      }
    })
  }

  /** Whether a bulb of the garland is under the hand. */
  function bulbAt(x: number, y: number, reach: number): boolean {
    if (!garlandHangs(host.tree())) return false
    return garlandAt(around.size()).bulbs.some(b => {
      const p = spot(b.x, b.y)
      return Math.hypot(p.x - x, p.y - y) < reach
    })
  }

  // ---------------------------------------------------------------- nobody moves

  /** The night is hers: she sleeps by the tree until somebody is loud. */
  const night = (): boolean => new Date().getHours() < 5
  function doze(on: boolean): void {
    asleep = on
    frog.classList.toggle('asleep', on)
  }

  /** Looks at the clock from the last move on, until there is nothing more to wait for. */
  function pause(): void {
    waits = true
    wait.after(2000, () => {
      const quiet = performance.now() - active
      if (shown && !document.hidden && !view.classList.contains('hush')) {
        if (!asleep && night() && quiet > DOZES_MS) doze(true)
        if (asleep && !talked && quiet > TALKS_MS) {
          talked = true
          say(t(`tree.sleep.${1 + Math.floor(Math.random() * 3)}`), 6000)
          host.found('sleep')
        }
        if (!fell && quiet > COMET_MS) comet()
      }
      waits = false
      if (quiet < COMET_MS + 4000) pause()
    })
  }

  /** Once in an evening, and only for who waited. */
  function comet(): void {
    fell = true
    const el = make('i', 'tree-comet', { 'aria-hidden': 'true' }, { animationend: () => el.remove() })
    scene.append(el)
    wait.after(500, () => say(t('tree.comet')))
    host.found('comet')
  }

  const stir = () => {
    active = performance.now()
    if (!waits) pause()
  }

  // ---------------------------------------------------------------- the hand and the keys

  const down = (e: PointerEvent) => {
    if (e.button || !(e.target instanceof Element) || e.target.closest('button, .tree-story')) return
    const r = scene.getBoundingClientRect()
    const [x, y] = [e.clientX - r.left, e.clientY - r.top]
    if (!window.fogged() && bulbAt(x, y, e.pointerType === 'mouse' ? 13 : 20)) shout('hand')
    else window.press(e, x, y)
  }
  scene.addEventListener('pointerdown', down)
  const events = ['pointermove', 'pointerdown'] as const
  for (const name of events) view.addEventListener(name, stir)
  frog.addEventListener('click', () => {
    if (asleep) {
      doze(false)
      say(t('tree.sleep.woken'))
    } else if (logged(host.tree()).length) around.log()
    else say(t('tree.log.none'))
  })
  pause()

  return {
    key(e: KeyboardEvent): boolean {
      stir()
      if (window.key(e)) return true
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return false
      typed = (typed + e.key.toLowerCase()).slice(-12)
      if (words.some(word => typed.endsWith(word))) {
        typed = ''
        shout('word')
      } else if (typed.endsWith(t('tree.breath.word'))) {
        typed = ''
        window.breathe()
      }
      return false
    },
    show(on: boolean): void {
      shown = on
      stir()
      if (!on) window.clear()
    },
    destroy(): void {
      cancelAnimationFrame(frame)
      wait.clear()
      window.destroy()
      scene.removeEventListener('pointerdown', down)
      for (const name of events) view.removeEventListener(name, stir)
    },
  }
}
