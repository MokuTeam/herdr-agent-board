// The owner's reactions to messages of the sessions' threads (core/message-reactions.ts):
// message-reactions.json in the state folder, by session, the newest 2000 of the last 180 days. Only a
// reaction set or taken off writes it, and a message that told the session of some.
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Said } from '../core/message-front.ts'
import { isKeptReaction, type KeptReaction, type MessageReaction, withReaction } from '../core/message-reactions.ts'
import { readJson, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'

export const messageReactionsFile = (): string => join(stateDir(), 'message-reactions.json')

const KEEP = 2000
const KEEP_MS = 180 * 86_400_000

const isList = (v: unknown): v is unknown[] => Array.isArray(v)
/** One entry that is not a reaction does not cost the others. */
const kept = (list: unknown[] | null): KeptReaction[] => (list ?? []).filter(isKeptReaction)

const shown = ({ session: _, ...reaction }: KeptReaction): MessageReaction => reaction

/** The ones on messages of `session`, in the order they were set. */
export const sessionReactions = (session: string): MessageReaction[] =>
  kept(readJson(messageReactionsFile(), isList))
    .filter(r => r.session === session)
    .map(shown)

/** A reaction set on a message, or taken off it; the session's after that. */
export function setReaction(
  session: string,
  { said, emoji, remove }: { said: Said; emoji: string; remove: boolean },
  now = Date.now(),
): MessageReaction[] {
  mkdirSync(stateDir(), { recursive: true })
  let after: readonly KeptReaction[] = []
  updateJson(
    messageReactionsFile(),
    list => {
      const fresh = kept(list).filter(r => now - r.set < KEEP_MS)
      after = withReaction(fresh, { session, said, emoji, remove }, { id: randomUUID(), now }).slice(-KEEP)
      return [...after]
    },
    isList,
  )
  return after.filter(r => r.session === session).map(shown)
}

/** The session was told of `ids`, with a message it has. One that cannot be written is told again with the next. */
export function reactionsTold(
  session: string,
  ids: readonly string[],
  log: (text: string) => void = () => {},
  now = Date.now(),
): void {
  if (!ids.length) return
  try {
    updateJson(
      messageReactionsFile(),
      list =>
        kept(list).map(r =>
          r.session === session && r.told === undefined && ids.includes(r.id) ? { ...r, told: now } : r,
        ),
      isList,
    )
  } catch (err) {
    log(`reactions: ${err instanceof Error ? err.message : String(err)}`)
  }
}
