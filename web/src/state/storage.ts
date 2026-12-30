import { deviceId, remotePage } from '../models/remote-page.ts'
// The page's own settings in localStorage, which may be missing or refuse (a private window):
// a read falls back, a write is dropped.
export const storage = {
  /** The value saved under `key`, else null. */
  read(key: string): string | null {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  get(key: string, fallback: string): string {
    return storage.read(key) ?? fallback
  },
  remove(key: string): void {
    try {
      localStorage.removeItem(key)
    } catch {}
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(key, value)
    } catch {}
  },
}

// The local page belongs to its browser profile. A paired page uses the
// device from hello, and the owner's domain has its own browser origin.
export function laneStorageKey(key: string) {
  return remotePage() ? `${key}:${deviceId() ?? 'owner'}` : key
}
