// What the owner put into the page and has not sent yet, which a reload would throw away (#451):
// while there is any, the page does not reload by itself for a new version of the board
// (api/useBoard.ts). Two ways in: a holder that knows its own (hooks/useHoldReload.ts: files, a
// message not sent, a recording, a draft kept only in the page), and any field typed into, while it
// is on show with something in it.

const holds = new Set<object>()

/** Holds the page's own reload until the returned function is called. */
export function holdReload(): () => void {
  const hold = {}
  holds.add(hold)
  return () => void holds.delete(hold)
}

type Field = HTMLInputElement | HTMLTextAreaElement
const typed = new Set<Field>()

/** Nothing typed: a search, a switch, a file (its holder knows it). */
const NOT_TYPED = /^(search|checkbox|radio|file|range|color)$/
/**
 * Kept without the page: the message box (models/drafts.ts), and what goes to a pane or a browser key
 * by key. A field that holds the page itself, only until it is saved (SheetCard.tsx), says so.
 */
const KEPT = '#message, [data-own-keys], [data-own-hold]'
/** A window or a panel that is closed; the ones that keep a draft while closed hold it themselves. */
const CLOSED = '[hidden], [aria-hidden="true"]'

/** Remembers the fields typed into; returns what ends it. */
export function watchTyping(page: Document): () => void {
  const onInput = (e: Event) => {
    const field = e.target as Field | null
    if (!field || !/^(INPUT|TEXTAREA)$/.test(field.tagName) || NOT_TYPED.test(field.type) || field.matches(KEPT)) return
    for (const f of typed) if (!f.isConnected) typed.delete(f)
    typed.add(field)
  }
  page.addEventListener('input', onInput, true)
  return () => {
    page.removeEventListener('input', onInput, true)
    typed.clear()
  }
}

/**
 * Whether a reload now would throw away something the owner has not sent.
 * shortcut: a settings field typed into and saved counts too until its panel closes, have the
 * settings say what they saved when that keeps pages waiting.
 */
export function unsent(): boolean {
  return holds.size > 0 || [...typed].some(f => f.isConnected && f.value.trim() !== '' && !f.closest(CLOSED))
}
