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

export interface DraftBook {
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

export function draftBook(storage: DraftStorage): DraftBook {
  const prefix = 'board.draft.'
  return {
    read(session) {
      if (!session) return null
      try {
        const value: unknown = JSON.parse(storage.getItem(prefix + session) ?? 'null')
        return isDraft(value) ? value : null
      } catch {
        return null
      }
    },
    save(session, text) {
      if (!session) return null
      const draft = { text, id: newDraftId() }
      try {
        storage.setItem(prefix + session, JSON.stringify(draft))
      } catch {}
      return draft
    },
    clear(session, expectedId) {
      if (!session) return
      const value = this.read(session)
      if (expectedId && value?.id !== expectedId) return
      try {
        storage.removeItem(prefix + session)
      } catch {}
    },
  }
}
