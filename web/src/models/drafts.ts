import { draftKey } from './sheet.ts'

// Text drafts belong to a stable Claude session, not to the pane occupying the screen.

/**
 * A new draft id. `crypto.randomUUID` is there only in a secure context: the board opened over
 * plain http on a LAN address (a phone on the tailnet, a proxy) has no such function, and a send
 * that cannot make an id would throw before it reached the server — the box kept the text and
 * nothing said why. The random bytes `crypto` does have there make a UUID v4 all the same.
 */
export function newDraftId(c: Pick<Crypto, 'randomUUID' | 'getRandomValues'> = globalThis.crypto): string {
  if (typeof c.randomUUID === 'function') return c.randomUUID()
  const bytes = new Uint8Array(16)
  c.getRandomValues(bytes)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface Draft {
  text: string
  /** A new one for every save: a send that finishes clears only the draft it sent. */
  id: string
}

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

type Owner = { key: string; device?: string; session: string | null }
export interface DraftBook {
  observe(items: readonly Owner[], complete: boolean): void
  blocked(id: string): boolean
  recover(legacy: string, session: string, unique: boolean): void
  read(session: string | null | undefined): Draft | null
  save(session: string | null | undefined, text: string): Draft | null
  clear(session: string | null | undefined, expectedId?: string | null): void
}

const isDraft = (value: unknown): value is Draft =>
  typeof value === 'object' &&
  value !== null &&
  'text' in value &&
  typeof value.text === 'string' &&
  'id' in value &&
  typeof value.id === 'string'

export function draftBook(storage: DraftStorage, scopeLocal = false): DraftBook {
  const prefix = 'board.draft.'
  const address = (session: string) =>
    scopeLocal && !session.startsWith('@') ? `board.localDraft.${session}` : prefix + session
  const seen = new Map<string, string>()
  const blocked = new Set<string>()
  return {
    // Inspect every incoming snapshot, including ones React may batch away before a chat opens.
    observe(items, complete) {
      for (const item of items) {
        const sid = item.session || item.key
        const owner = complete ? draftKey(item) || '' : ''
        const before = seen.get(sid)
        if (before === '' || owner === before) continue
        try {
          const raw = storage.getItem(prefix + sid)
          if (!raw) {
            seen.set(sid, owner)
            continue
          }
          const old: unknown = JSON.parse(raw)
          if (!isDraft(old)) continue
          const key = `board.draftOwner.${old.id}`
          const prior = storage.getItem(key) ?? before
          const bound = prior === undefined || prior === owner ? owner : ''
          if (!bound) blocked.add(old.id)
          seen.set(sid, bound)
          storage.setItem(key, bound)
        } catch {}
      }
    },
    blocked(id) {
      try {
        return blocked.has(id) || storage.getItem(`board.draftOwner.${id}`) === ''
      } catch {
        return blocked.has(id)
      }
    },
    recover(legacy, session, unique) {
      // Legacy records have no owner metadata. Keep the original even after a successful copy.
      try {
        const raw = storage.getItem(prefix + legacy)
        if (!raw) return
        const old: unknown = JSON.parse(raw)
        if (!isDraft(old) || this.blocked(old.id)) return
        if (scopeLocal && storage.getItem(`board.draftOwner.${old.id}`) !== session) return
        const marker = `board.draftRecovery.${legacy}`
        if (storage.getItem(marker) === old.id) return
        if (unique && storage.getItem(address(session)) === null) storage.setItem(address(session), raw)
        storage.setItem(marker, old.id)
      } catch {}
    },
    read(session) {
      if (!session) return null
      try {
        const value: unknown = JSON.parse(storage.getItem(address(session)) ?? 'null')
        return isDraft(value) && (!scopeLocal || !this.blocked(value.id)) ? value : null
      } catch {
        return null
      }
    },
    save(session, text) {
      if (!session) return null
      const draft = { text, id: newDraftId() }
      try {
        storage.setItem(address(session), JSON.stringify(draft))
      } catch {}
      return draft
    },
    clear(session, expectedId) {
      if (!session) return
      const value = this.read(session)
      if (expectedId && value?.id !== expectedId) return
      try {
        storage.removeItem(address(session))
      } catch {}
    },
  }
}

// localStorage may be missing or refuse (a private window): the draft book's try/catch takes it.
export const drafts = draftBook(
  {
    getItem: key => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: key => localStorage.removeItem(key),
  },
  true,
)
