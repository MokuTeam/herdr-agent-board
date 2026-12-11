// How long the owner keeps the password vault unlocked after approving a login fill or save
// (components/secrets/VaultKeep.tsx): one of core/login-fill.ts KEEP_HOURS, 0 for not kept. The
// last one picked is this browser's (localStorage, which may be missing or refuse: a private
// window), shared by the fill and the save, never the board's; without one, not kept.
import { KEEP_HOURS } from '../../../src/core/login-fill.ts'

export type KeepHours = (typeof KEEP_HOURS)[number]

/** Where this browser keeps the hours picked last. */
export const KEEP_KEY = 'board.vaultKeep'

type Store = Pick<Storage, 'getItem' | 'setItem'>

/** The page's localStorage; null where there is none or it refuses. */
function pageStore(): Store | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

const isKeep = (v: number): v is KeepHours => KEEP_HOURS.includes(v as KeepHours)

/** The hours picked last in this browser; 0 (not kept) when none is kept, it is no choice, or it cannot be read. */
export function loadKeep(store: Store | null = pageStore()): KeepHours {
  try {
    const kept = store?.getItem(KEEP_KEY)
    const n = kept ? Number(kept) : 0
    return isKeep(n) ? n : 0
  } catch {
    return 0
  }
}

/** The hours picked, kept for this browser where it can be. */
export function saveKeep(hours: KeepHours, store: Store | null = pageStore()): void {
  try {
    store?.setItem(KEEP_KEY, String(hours))
  } catch {
    // a browser that keeps nothing: the next form starts on "don't keep"
  }
}
