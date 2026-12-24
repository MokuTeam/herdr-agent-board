// The winter's switches in this browser (models/winter-choice.ts), as Settings turns them and the page
// follows them, in another tab too. Every page has these; the scenes they are for come later (parts.ts).
import { useEffect, useState } from 'react'
import {
  ICICLES_KEY,
  PHONE_QUERY,
  resolveIciclesEnabled,
  resolveSnowEnabled,
  resolveSnowLight,
  SNOW_FULL_KEY,
  SNOW_KEY,
} from '../models/winter-choice.ts'
import { storage } from './storage.ts'
import { Store, useStore } from './store.ts'

const snowRev = new Store(0)
const iciclesRev = new Store(0)
const snowFullRev = new Store(0)
/** The full effects were too much for this computer: a scene says so (components/season-engine.ts). */
export const slowFrames = new Store(false)

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
    setReduced(mql.matches)
    const onChange = () => setReduced(mql.matches)
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [])
  return reduced
}

/** Persist the Snow toggle for this browser and notify subscribers immediately. */
export function setSnowEnabled(enabled: boolean): void {
  storage.set(SNOW_KEY, enabled ? '1' : '0')
  snowRev.set(snowRev.get() + 1)
}

/** Reactive snow preference: explicit localStorage choice, else winter default unless reduced motion. */
export function useSnowEnabled(inSeason = false): boolean {
  useStore(snowRev)
  const reducedMotion = useReducedMotion()
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SNOW_KEY) snowRev.set(snowRev.get() + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  const raw = storage.read(SNOW_KEY)
  if (inSeason && raw === null) return !reducedMotion
  return resolveSnowEnabled(raw, { reducedMotion })
}

/** Persist the Icicles toggle for this browser and notify subscribers immediately. */
export function setIciclesEnabled(enabled: boolean): void {
  storage.set(ICICLES_KEY, enabled ? '1' : '0')
  iciclesRev.set(iciclesRev.get() + 1)
}

/** Reactive icicles preference: on by default unless explicitly disabled ('0'). */
export function useIciclesEnabled(): boolean {
  useStore(iciclesRev)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === ICICLES_KEY) iciclesRev.set(iciclesRev.get() + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  return resolveIciclesEnabled(storage.read(ICICLES_KEY))
}

export function phoneNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(PHONE_QUERY).matches
}

/** Save an override for this browser. Null hands the choice back to the phone and frame checks. */
export function setSnowFull(full: boolean | null): void {
  slowFrames.set(false)
  if (full === null) storage.remove(SNOW_FULL_KEY)
  else storage.set(SNOW_FULL_KEY, full ? '1' : '0')
  snowFullRev.set(snowFullRev.get() + 1)
}

/**
 * Reactive: whether the winter is the light one (#1206). The choice in localStorage, else light on a
 * phone and on a computer whose frames stayed slow under the full one.
 */
export function useSnowQuality() {
  useStore(snowFullRev)
  const slow = useStore(slowFrames)
  const [phone, setPhone] = useState(phoneNow)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SNOW_FULL_KEY) snowFullRev.set(snowFullRev.get() + 1)
    }
    window.addEventListener('storage', onStorage)
    const mql = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null
    const onChange = () => setPhone(mql?.matches ?? false)
    onChange()
    mql?.addEventListener?.('change', onChange)
    return () => {
      window.removeEventListener('storage', onStorage)
      mql?.removeEventListener?.('change', onChange)
    }
  }, [])
  const choice = storage.read(SNOW_FULL_KEY)
  const auto = choice !== '0' && choice !== '1'
  return { light: resolveSnowLight(choice, { phone, slow }), auto, phone, byPace: auto && slow && !phone }
}
