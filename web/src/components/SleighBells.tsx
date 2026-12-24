// Distant sleigh bells (#1091), a New Year easter egg. Renders nothing. At random times, a few
// minutes apart, one jingle plays very quietly, if all of these hold: the switch is on, the audio
// context was made and resumed inside a click or key press and is running (a browser keeps a page
// silent until then, so a ring never waits on a resume that might come later and pile up), this
// tab is in view, and no tab rang lately (the last time is in localStorage, shared by the tabs,
// and is claimed before the sound starts, in the same task as it is read).
import { useEffect } from 'react'
import {
  BELLS_KEY,
  BELLS_LAST_KEY,
  mayRing,
  nextWaitMs,
  planJingle,
  renderJingle,
  resolveBellsEnabled,
} from '../models/bells.ts'
import { storage } from '../state/storage.ts'
import { Store, useStore } from '../state/store.ts'

const bellsRev = new Store(0)

/** Reactive switch: the saved choice, else on in winter. */
export function useBellsEnabled(): boolean {
  useStore(bellsRev)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === BELLS_KEY) bellsRev.set(bellsRev.get() + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  return resolveBellsEnabled(storage.read(BELLS_KEY))
}

let previewCtx: AudioContext | null = null

function stopPreview(): void {
  const c = previewCtx
  previewCtx = null
  void c?.close().catch(() => {})
}

/**
 * Persist the Sleigh bells switch for this browser. `preview`: turning it on also plays one jingle
 * (the click lets the page make sound), which is the way to try it without waiting; turning it off
 * stops one still playing.
 */
export function setBellsEnabled(enabled: boolean, preview = false): void {
  storage.set(BELLS_KEY, enabled ? '1' : '0')
  bellsRev.set(bellsRev.get() + 1)
  stopPreview()
  if (enabled && preview) previewJingle()
}

function previewJingle(): void {
  const Ctor = audioCtor()
  if (!Ctor) return
  try {
    const ctx = new Ctor()
    previewCtx = ctx
    const drop = () => {
      if (previewCtx === ctx) previewCtx = null
      void ctx.close().catch(() => {})
    }
    void ctx.resume().then(() => {
      if (previewCtx === ctx) playJingle(ctx, Math.random, drop)
      else drop()
    }, drop)
  } catch {
    stopPreview()
  }
}

function audioCtor(): AudioCtor | undefined {
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext
}

type AudioCtor = typeof AudioContext
const PLAY_RATE = 22_050

/** Plays one jingle on `ctx` and calls `onEnd` when it has played out; false when the context is not running. */
export function playJingle(ctx: AudioContext, rand: () => number = Math.random, onEnd?: () => void): boolean {
  if (ctx.state !== 'running') {
    onEnd?.()
    return false
  }
  // Rendered at 22 kHz (the bells' highest partial is under 10 kHz): a quarter of the time on the page's thread; the context resamples.
  const samples = renderJingle(planJingle(rand), PLAY_RATE)
  const buffer = ctx.createBuffer(1, samples.length, PLAY_RATE)
  buffer.copyToChannel(samples, 0)
  const src = ctx.createBufferSource()
  src.buffer = buffer
  src.connect(ctx.destination)
  if (onEnd) src.onended = onEnd
  src.start()
  return true
}

let ringNow: (() => void) | null = null
/** One jingle for an occasion (#1415), when the bells are on, may sound and the tab is in view. */
export const ringBells = (): void => ringNow?.()

export function SleighBells() {
  const on = useBellsEnabled()

  useEffect(() => {
    if (!on) return
    const Ctor = audioCtor()
    if (!Ctor) return
    let ctx: AudioContext | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    // A click or key press makes the context and asks it to resume; the first one that leaves it
    // running ends the listening. Esc or a scroll is no gesture the browser counts: it stays
    // suspended, and the next press tries again.
    const unlock = () => {
      try {
        ctx ??= new Ctor()
        if (ctx.state === 'running') return stopListening()
        void ctx.resume().then(
          () => ctx?.state === 'running' && stopListening(),
          () => {},
        )
      } catch {}
    }
    const events = ['pointerup', 'keydown'] as const
    const stopListening = () => {
      for (const e of events) window.removeEventListener(e, unlock)
    }
    for (const e of events) window.addEventListener(e, unlock, { passive: true })
    const ring = () => {
      timer = setTimeout(ring, nextWaitMs(Math.random()))
      const raw = storage.read(BELLS_LAST_KEY)
      if (mayRing(raw === null ? null : Number(raw), Date.now())) play()
    }
    const play = () => {
      if (ctx?.state !== 'running' || document.visibilityState !== 'visible') return
      // Claimed before the sound, in this task: a second window's timer finds the key set.
      storage.set(BELLS_LAST_KEY, String(Date.now()))
      try {
        playJingle(ctx)
      } catch {}
    }
    timer = setTimeout(ring, nextWaitMs(Math.random()))
    ringNow = play
    // shortcut: the context stays running (silent) between rings; suspend it after each jingle if that ever costs someone battery.
    return () => {
      ringNow = null
      clearTimeout(timer)
      stopListening()
      void ctx?.close().catch(() => {})
    }
  }, [on])

  return null
}
