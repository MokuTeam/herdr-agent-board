import { paneOfKey } from '../core/node-key.ts'
import type { Item } from '../core/types.ts'

// Public correlation ids, never credentials. Keep only the current occupants of temporary panes.
export function panePins() {
  let previous = new Map<string, { identity: string; pin: string }>()
  return (items: readonly Pick<Item, 'key' | 'terminal' | 'codexRun'>[]) => {
    const current = new Map<string, { identity: string; pin: string }>()
    for (const { key, terminal, codexRun } of items) {
      if (!terminal || !paneOfKey(key)) continue
      const identity = JSON.stringify([terminal, codexRun])
      const old = previous.get(key)
      current.set(key, old?.identity === identity ? old : { identity, pin: crypto.randomUUID() })
    }
    previous = current
    return current.size ? Object.fromEntries(Array.from(current, ([key, v]) => [key, v.pin])) : undefined
  }
}
