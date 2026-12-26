// The key in the stand of the tree (#1495): wound up, it lets a light go round, and what hangs there rings as
// the light passes (models/chime.ts). It sounds only for who has wound it, stops while it is held, and is
// over with its spring. The tune can be saved as a sound file, made here and sent nowhere.
import { winterOf } from '../../../../src/core/winter.ts'
import {
  ECHO,
  FULL,
  LAST,
  LAST_S,
  LOUD,
  RATE,
  record,
  render,
  rungOf,
  STEPS,
  type Strike,
  speedOf,
  strikesAt,
  wav,
} from '../../models/chime.ts'
import { isDone, QUESTS, treeDay } from '../../models/tree.ts'
import { halfOf, stoutOf } from '../../models/tree-size.ts'
import { button, make } from './dom.ts'
import { type TreeHost, type TreePlace, timers } from './host.ts'

interface Around {
  host: TreeHost
  view: HTMLElement
  scene: HTMLElement
  place(): TreePlace
  /** What hangs there rings: it lights up and feels it. */
  ring(id: string, ms: number): void
  say(text: string, ms?: number): void
}

/** Pulled so far it is one turn, px; and a click or Enter gives so many. */
const PULL = 130
const CLICK = 2
/** From the row in the list: enough for the whole of it. */
const ROW = 4
const WINDS_MS = 700
/** After the last chord nothing is heard any more, ms. */
const TAILS_MS = 6_000

export function chime({ host, view, scene, place, ring, say }: Around) {
  const { t } = host
  const wait = timers()
  const shaft = make('i')
  const key = make('button', 'tree-key', { type: 'button', 'aria-label': t('tree.c.key') }, {}, shaft)
  const beam = make('i', 'tree-beam', { 'aria-hidden': 'true' })
  const hall = make('div', 'tree-hall', { 'aria-hidden': 'true' }, {}, beam)
  const tune = button(t('tree.c.save'), 'button tree-snap tree-tune', save)
  let audio: { ctx: AudioContext; into: GainNode } | null = null
  const sounds = new Map<string, AudioBuffer>()

  /** Turns left in the spring, and turns gone since it was last at rest. */
  let left = 0
  let gone = 0
  /** Its own clicks as it is wound. */
  let ticked = 0
  let hand: { id: number; y: number; moved: number } | null = null
  /** Being wound without a hand. */
  let winds: { from: number; to: number; at: number } | null = null
  let frame = 0
  let last = 0
  let shown = true
  /** What was wound up since it last stood still: that much is saved. */
  let wound = 0

  const open = () => treeDay(Date.now()) >= (QUESTS.find(q => q.id === 'chime')?.day ?? 0)

  // ---------------------------------------------------------------- sound

  function hear(): void {
    heardOut = {}
    if (audio) {
      void audio.ctx.resume().catch(() => {})
      return
    }
    if (typeof AudioContext !== 'function') return
    try {
      const ctx = new AudioContext()
      const into = ctx.createGain()
      into.gain.value = LOUD
      const [after, back] = [ctx.createDelay(1), ctx.createGain()]
      after.delayTime.value = ECHO.after
      back.gain.value = ECHO.back
      // Many at once must not crack.
      const soft = ctx.createDynamicsCompressor()
      into.connect(soft)
      into.connect(after)
      after.connect(back)
      back.connect(after)
      back.connect(soft)
      soft.connect(ctx.destination)
      audio = { ctx, into }
      void ctx.resume().catch(() => {})
    } catch {
      // No sound here: it still lights up.
    }
  }

  /** The machine's sound is let go of, with whatever still rings in it; a press makes a new one. */
  function mute(): void {
    void audio?.ctx.close().catch(() => {})
    audio = null
  }

  /** And by itself, once the tails are over, unless it is wound again before. */
  let heardOut = {}
  function fadeOut(): void {
    const mine = heardOut
    wait.after(TAILS_MS, () => {
      if (mine === heardOut) mute()
    })
  }

  function sound({ voice, freq, gain }: Strike, after = 0): void {
    if (audio?.ctx.state !== 'running') return
    const { ctx, into } = audio
    const name = `${voice} ${freq}`
    let buffer = sounds.get(name)
    if (!buffer) {
      const samples = render(voice, freq)
      buffer = ctx.createBuffer(1, samples.length, RATE)
      buffer.copyToChannel(samples, 0)
      sounds.set(name, buffer)
    }
    const [from, loud] = [ctx.createBufferSource(), ctx.createGain()]
    from.buffer = buffer
    loud.gain.value = gain
    from.connect(loud).connect(into)
    from.start(ctx.currentTime + after)
  }

  // ---------------------------------------------------------------- the spring

  function wake(): void {
    if (frame || !shown) return
    last = performance.now()
    frame = requestAnimationFrame(turn)
  }

  function turn(now: number): void {
    frame = 0
    // A frame's own time may lie a little before the moment it was asked for.
    const dt = Math.max(0, Math.min(0.1, (now - last) / 1000))
    last = now
    if (winds) {
      const part = Math.max(0, Math.min(1, (now - winds.at) / WINDS_MS))
      wind(winds.from + (winds.to - winds.from) * (1 - (1 - part) ** 2) - left)
      if (part >= 1) winds = null
    } else if (!hand && left > 0) play(dt)
    draw()
    if (winds || hand || left > 0) wake()
  }

  function wind(by: number): void {
    left = Math.max(0, Math.min(FULL, left + by))
    wound = Math.max(wound, gone + left)
    // It clicks eight times a turn.
    if (Math.floor(left * 8) !== ticked) {
      ticked = Math.floor(left * 8)
      sound({ id: null, voice: 'wood', freq: 1700, gain: 0.07 })
    }
  }

  function play(dt: number): void {
    const speed = speedOf(left)
    const from = Math.ceil(gone * STEPS - 1e-9)
    gone += Math.min(left, speed * dt)
    left = Math.max(0, left - speed * dt)
    ticked = Math.floor(left * 8)
    for (let n = from; n < gone * STEPS - 1e-9; n++)
      for (const strike of strikesAt(rungOf(host.tree()), Math.floor(n / STEPS), n % STEPS)) {
        const after = (strike.late ?? 0) / (speed * STEPS)
        sound(strike, after)
        const { id } = strike
        if (id) wait.after(after * 1000, () => ring(id, 900))
      }
    if (gone >= 1) heard()
    if (left <= 0) end()
  }

  /** Once all of it was heard it is found, also by who closes the window before its spring is down. */
  let first = false
  function heard(): void {
    if (isDone(host.tree(), 'chime')) return
    first = true
    host.change({ op: 'tree-done', id: 'chime', won: [] })
    host.found('chime')
  }

  function end(): void {
    for (const [i, strike] of LAST.entries()) sound(strike, i * LAST_S)
    fadeOut()
    view.classList.remove('plays')
    heard()
    const few = host.tree().hung.length < 5
    say(t(few ? 'tree.c.few' : first ? 'tree.c.first' : `tree.c.after.${1 + Math.floor(Math.random() * 3)}`), 8000)
    first = false
    tune.hidden = false
    saved = wound
    gone = wound = 0
  }
  /** The turns of the tune heard last. */
  let saved = 0

  /** By hand or not, it begins with the same: a sound the page may make, and a dim room. */
  function begin(): void {
    hear()
    say('')
    view.classList.add('plays')
    wake()
  }

  function winding(turns: number): void {
    if (left >= FULL - 0.05) {
      say(t('tree.c.full'))
      return
    }
    begin()
    winds = { from: left, to: Math.min(FULL, left + turns), at: performance.now() }
  }

  // ---------------------------------------------------------------- what one sees

  function draw(): void {
    // Seen from the side a key that turns is wide, thin and wide again.
    const wide = Math.cos((left - Math.floor(left)) * Math.PI * 2)
    shaft.style.transform = `scaleY(${(Math.sign(wide || 1) * Math.max(0.14, Math.abs(wide))).toFixed(3)}) rotate(90deg)`
    const { left: x, w, size } = place()
    const at = (0.5 + ((gone % 1) * 0.94 - 0.47) * 2 * halfOf(size)) * w + x
    beam.style.transform = `translateX(${at.toFixed(1)}px)`
  }

  function lay(): void {
    const { left: x, w, h, foot, size } = place()
    const stout = stoutOf(size)
    key.hidden = !open()
    key.style.setProperty('--size', `${Math.max(46, h * 0.092 * stout).toFixed(1)}px`)
    key.style.transform = `translate(${(x + w * (0.5 + 0.2 * stout)).toFixed(1)}px, ${(foot - h * 0.065 * stout).toFixed(1)}px)`
    hall.style.setProperty('--wide', `${(w * 0.17).toFixed(1)}px`)
    draw()
  }

  key.addEventListener('pointerdown', e => {
    if (e.button || hand) return
    try {
      key.setPointerCapture(e.pointerId)
    } catch {
      // Gone already.
    }
    winds = null
    hand = { id: e.pointerId, y: e.clientY, moved: 0 }
    key.classList.add('held')
    begin()
  })
  key.addEventListener('pointermove', e => {
    if (!hand || e.pointerId !== hand.id) return
    const by = Math.abs(e.clientY - hand.y)
    hand = { ...hand, y: e.clientY, moved: hand.moved + by }
    if (hand.moved < 5) return
    if (left >= FULL && by) say(t('tree.c.full'))
    // Either way winds it: it has a ratchet.
    wind(by / PULL)
  })
  const drop = (e: PointerEvent) => {
    if (!hand || e.pointerId !== hand.id) return
    const pressed = hand.moved < 5 && e.type === 'pointerup'
    hand = null
    key.classList.remove('held')
    if (pressed) winding(CLICK)
    else if (left < 0.02) {
      view.classList.remove('plays')
      fadeOut()
    }
    wake()
  }
  key.addEventListener('pointerup', drop)
  key.addEventListener('pointercancel', drop)
  key.addEventListener('click', e => {
    if (e.detail === 0) winding(CLICK)
  })

  // ---------------------------------------------------------------- to keep

  function save(): void {
    tune.disabled = true
    // A moment for the button to be seen pressed: the samples take one.
    wait.after(30, () => {
      const bytes = wav(record(rungOf(host.tree()), Math.max(2, Math.min(FULL, Math.round(saved || ROW)))))
      const href = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
      make('a', '', { href, download: `${t('tree.c.file')}-${winterOf(Date.now())}.wav` }).click()
      // Not one of `wait`: the window may be closed before, and the tune would stay in memory.
      setTimeout(() => URL.revokeObjectURL(href), 4000)
      tune.disabled = false
      say(t('tree.c.saved'))
    })
  }

  tune.hidden = true
  key.hidden = !open()
  scene.append(hall)
  view.append(key, tune)

  /** Quiet at once, and nothing left in the spring: a task covers the tree, nobody sees it, or the window is gone. */
  function hush(): void {
    cancelAnimationFrame(frame)
    frame = 0
    winds = null
    hand = null
    left = gone = wound = 0
    key.classList.remove('held')
    view.classList.remove('plays')
    mute()
  }
  // Without frames the spring would keep its turns and play them out loud on the way back.
  const away = () => {
    if (document.hidden) hush()
  }
  document.addEventListener('visibilitychange', away)
  window.addEventListener('pagehide', hush)

  return {
    lay,
    wind: () => winding(ROW),
    playing: () => left > 0 || !!winds,
    show(on: boolean): void {
      shown = on
      if (!on) hush()
    },
    destroy(): void {
      hush()
      wait.clear()
      document.removeEventListener('visibilitychange', away)
      window.removeEventListener('pagehide', hush)
      hall.remove()
      key.remove()
      tune.remove()
    },
  }
}
