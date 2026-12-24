// New Year's midnight by the local clock (#1415): one quiet firework over the floor, once, in a tab
// that is in view and where nobody types, and a line from the frog. The page only keeps the time; the
// firework is a script of its own (viewers/midnight.ts), asked for when it is due.
import { type RefObject, useEffect } from 'react'
import { useLatest } from '../hooks/useLatest.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { reducedMotion } from '../models/spring.ts'
import { storage } from '../state/storage.ts'
import type { mount as midnightMount } from '../viewers/midnight.ts'
import { loadViewer } from './files/viewers.ts'

/** The year whose first minutes have been celebrated in this browser. */
export const MIDNIGHT_KEY = 'board.midnight'
/** So long after midnight it still counts: the tab was not in view, or a window was open over the floor. */
export const LATE_MS = 60 * 60_000
/** So long after the last key somebody still types. */
const TYPING_MS = 6_000
const AGAIN_MS = 3_000
/** A timer does not take the whole year. */
const LONGEST_MS = 86_400_000

/** How long from `now` to the next New Year's midnight; 0 while the last one still counts. */
export function toMidnight(now: number): number {
  const year = new Date(now).getFullYear()
  return now - new Date(year, 0, 1).getTime() < LATE_MS ? 0 : new Date(year + 1, 0, 1).getTime() - now
}

/** A window over the board; the closed ones wait in a hidden layer. */
const windowOpen = () => [...document.querySelectorAll('[aria-modal="true"]')].some(w => !w.closest('[hidden]'))

export function useMidnight(at: RefObject<HTMLElement | null>): void {
  const t = useT()
  const latest = useLatest(t)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let show: { destroy(): void } | null = null
    let gone = false
    let typed = Number.NEGATIVE_INFINITY
    const key = () => {
      typed = performance.now()
    }
    const wait = (ms: number) => {
      timer = setTimeout(look, Math.min(ms, LONGEST_MS))
    }
    const look = () => {
      const now = Date.now()
      const left = toMidnight(now)
      const year = String(new Date(now).getFullYear())
      const done = !left && storage.read(MIDNIGHT_KEY) === year
      // Somebody may be in the middle of a word when it strikes.
      if (left <= TYPING_MS && !done) window.addEventListener('keydown', key, { capture: true, passive: true })
      else window.removeEventListener('keydown', key, { capture: true })
      if (done) return wait(LATE_MS)
      if (left) return wait(left > TYPING_MS ? left - TYPING_MS : left)
      if (document.hidden || performance.now() - typed < TYPING_MS || windowOpen()) return wait(AGAIN_MS)
      // Claimed before it starts: of two windows only one has it.
      storage.set(MIDNIGHT_KEY, year)
      wait(LATE_MS)
      loadViewer<{ mount: typeof midnightMount }>('midnight').then(
        ({ mount }) => {
          if (gone) return
          show = mount({
            by: document.querySelector('.snow-frog') ?? at.current,
            line: latest.current('tree.midnight', { old: Number(year) - 1, next: Number(year) }),
            still: reducedMotion.matches,
          })
        },
        () => {},
      )
    }
    look()
    return () => {
      gone = true
      clearTimeout(timer)
      window.removeEventListener('keydown', key, { capture: true })
      show?.destroy()
    }
  }, [at, latest])
}
