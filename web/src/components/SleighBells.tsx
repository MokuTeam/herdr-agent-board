// Distant sleigh bells (#1091), a New Year easter egg. Renders nothing. At random times, a few
// minutes apart, one jingle plays very quietly, if all of these hold: the switch is on, the person
// has touched the page (a browser keeps a page silent until then, so there is nothing to try and
// no error to catch), this tab is the one in view, and no tab rang lately (the last time is in
// localStorage, shared by the tabs).
import { useEffect, useState } from 'react'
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

/**
 * Persist the Sleigh bells switch for this browser. `preview`: turning it on also plays one jingle
 * (the click lets the page make sound), which is the way to try it without waiting.
 */
export function setBellsEnabled(enabled: boolean, preview = false): void {
  storage.set(BELLS_KEY, enabled ? '1' : '0')
  bellsRev.set(bellsRev.get() + 1)
  if (enabled && preview) previewJingle()
}

function previewJingle(): void {
  const Ctor = audioCtor()
  if (!Ctor) return
  try {
    const ctx = new Ctor()
    void ctx.resume().then(
      () => {
        if (playJingle(ctx)) setTimeout(() => void ctx.close().catch(() => {}), 6000)
      },
      () => {},
    )
  } catch {}
}

function audioCtor(): AudioCtor | undefined {
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext
}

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

type AudioCtor = typeof AudioContext

/** Plays one jingle on `ctx`; false when the browser still keeps the page silent. */
export function playJingle(ctx: AudioContext, rand: () => number = Math.random): boolean {
  if (ctx.state !== 'running') return false
  const samples = renderJingle(planJingle(rand), ctx.sampleRate)
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate)
  buffer.copyToChannel(samples, 0)
  const src = ctx.createBufferSource()
  src.buffer = buffer
  src.connect(ctx.destination)
  src.start()
  return true
}

export function SleighBells() {
  const on = useBellsEnabled()
  const [touched, setTouched] = useState(false)

  useEffect(() => {
    if (!on || touched) return
    const hear = () => setTouched(true)
    const opts = { once: true, passive: true } as const
    window.addEventListener('pointerdown', hear, opts)
    window.addEventListener('keydown', hear, opts)
    return () => {
      window.removeEventListener('pointerdown', hear)
      window.removeEventListener('keydown', hear)
    }
  }, [on, touched])

  useEffect(() => {
    if (!on || !touched) return
    const Ctor = audioCtor()
    if (!Ctor) return
    let ctx: AudioContext | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      timer = setTimeout(ring, nextWaitMs(Math.random()))
    }
    const ring = () => {
      const raw = storage.read(BELLS_LAST_KEY)
      if (document.visibilityState === 'visible' && mayRing(raw === null ? null : Number(raw), Date.now())) {
        try {
          ctx ??= new Ctor()
          void ctx.resume().then(
            () => {
              // The key is written when the sound starts, so a tab that is kept silent does not hold the others back.
              if (ctx && playJingle(ctx)) storage.set(BELLS_LAST_KEY, String(Date.now()))
            },
            () => {},
          )
        } catch {}
      }
      schedule()
    }
    schedule()
    return () => {
      clearTimeout(timer)
      void ctx?.close().catch(() => {})
    }
  }, [on, touched])

  return null
}
