// The owner's reactions to messages of a session's thread: kept by the board, shown under the message,
// and told to the session with the owner's next message from the page (core/message-front.ts), never at
// once: that would start its work, or wake it. Pure; the page has it too.
import { excerpt, quotes, REACTED_CHARS, type Reacted, type Said, type SaidRole, saidWords } from './message-front.ts'
import { validEmoji } from './team-reactions.ts'

/** A reaction as the page has it. */
export interface MessageReaction extends Said {
  id: string
  emoji: string
  /** When it was set. */
  set: number
  /** When the session was told of it; none until then. */
  told?: number
}

/** The same in the board's file, with its session. */
export interface KeptReaction extends MessageReaction {
  session: string
}

/** How many messages with reactions one message tells of; the rest go with the next. */
export const TOLD_AT_ONCE = 8
/** The most reactions one message has. */
export const MOST_ON_MESSAGE = 12

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isRole = (v: unknown): v is SaidRole => v === 'user' || v === 'assistant'

export function isReaction(v: unknown): v is MessageReaction {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return (
    isText(r.id, 64) &&
    isRole(r.role) &&
    isTime(r.at) &&
    typeof r.text === 'string' &&
    validEmoji(r.emoji) &&
    isTime(r.set) &&
    (r.told === undefined || isTime(r.told))
  )
}

export const isKeptReaction = (v: unknown): v is KeptReaction =>
  isReaction(v) && isText((v as unknown as Record<string, unknown>).session, 1000)

/** The message as a reaction names it. */
export const reactedTo = (turn: { role: SaidRole; at: number; text: string }): Said => ({
  role: turn.role,
  at: turn.at,
  text: excerpt(saidWords(turn.role, turn.text), REACTED_CHARS),
})

/** The message a page's request names; null when it is not one. */
export function saidOf(v: unknown): Said | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const { role, at, text } = v as Record<string, unknown>
  return isRole(role) && isTime(at) && at > 0 && typeof text === 'string'
    ? { role, at, text: excerpt(text, REACTED_CHARS) }
    : null
}

const sameMessage = (a: Said, b: Said): boolean => a.role === b.role && a.at === b.at && a.text === b.text

/** `list` with `emoji` on the message, or taken off it. The same list: nothing to change. */
export function withReaction(
  list: readonly KeptReaction[],
  { session, said, emoji, remove }: { session: string; said: Said; emoji: string; remove: boolean },
  { id, now }: { id: string; now: number },
): readonly KeptReaction[] {
  const on = list.filter(r => r.session === session && sameMessage(r, said))
  const same = on.find(r => r.emoji === emoji)
  if (remove) return same ? list.filter(r => r !== same) : list
  if (same || on.length >= MOST_ON_MESSAGE) return list
  return [...list, { id, session, ...said, emoji, set: now }]
}

/** The ones on one message of the thread. */
export const reactionsOn = (
  list: readonly MessageReaction[],
  turn: { role: string; at: number; text: string },
): MessageReaction[] => {
  const { role } = turn
  return isRole(role) ? list.filter(r => r.role === role && r.at === turn.at && quotes(r.text, role, turn.text)) : []
}

/**
 * What the next message tells of: the ones the session was not told of and no message on its way
 * carries (`carried`), by message, the oldest first; their ids, for the board to mark them told.
 */
export function toTell(
  list: readonly MessageReaction[],
  carried: ReadonlySet<string> = new Set(),
): { reacted: Reacted[]; ids: string[] } {
  const messages: { said: Said; emojis: string[]; ids: string[] }[] = []
  for (const r of [...list].sort((a, b) => a.set - b.set)) {
    if (r.told !== undefined || carried.has(r.id)) continue
    let of = messages.find(m => sameMessage(m.said, r))
    if (!of) {
      if (messages.length >= TOLD_AT_ONCE) continue
      of = { said: { role: r.role, at: r.at, text: r.text }, emojis: [], ids: [] }
      messages.push(of)
    }
    of.emojis.push(r.emoji)
    of.ids.push(r.id)
  }
  return { reacted: messages.map(m => ({ ...m.said, emojis: m.emojis })), ids: messages.flatMap(m => m.ids) }
}
