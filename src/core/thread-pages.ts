// A Claude session's conversation read a page at a time, from the newest turns back to its start:
// the detail's window and each older page say where in the transcript their turns come from, and
// the next older page ends where the one read before it begins. Pure: the reading is
// adapters/older-turns.ts, the route server/routes/session.ts, the joining web/src/models/thread-history.ts.
//
// The cursor is a byte offset in the session's own transcript, which only grows at its end, so an
// offset keeps naming the same line. `file` says which transcript the offsets are of: asked with
// another one (the session's file moved or was written anew) a page is refused.
import type { ConversationTurn } from './transcript.ts'

/** How many messages (the owner's and the agent's) an older page brings; calls and notices between them come along. */
export const PAGE_MESSAGES = 30

/** Where a turn is in the transcript. */
export interface TurnPlace {
  /** The offset its line begins at; the turns of one line share it. */
  pos: number
  /** The same for two copies of one turn (a message queued into a running turn and sent again): shown once. */
  once?: string
}

/** Where the turns of a conversation are, turn by turn, and where what comes before them is read from. */
export interface TurnPlaces {
  places: TurnPlace[]
  /** The offset an older page ends at; null at the conversation's start. */
  before: number | null
}

/** What a session's detail says for reading back from its window; only a Claude session's has it. */
export interface ThreadHistory extends TurnPlaces {
  file: string
}

/** An older page as `GET /api/session/<key>?before=<offset>&file=<file>` answers it. */
export interface OlderPage extends TurnPlaces {
  conversation: ConversationTurn[]
}

/** The page a request asks for; null when it asks for none (the detail), 'bad' when it is no cursor. */
export function askedPage(params: URLSearchParams): { before: number; file: string } | 'bad' | null {
  const raw = params.get('before')
  if (raw === null) return null
  const before = /^\d{1,15}$/.test(raw) ? Number(raw) : 0
  const file = params.get('file') ?? ''
  return before > 0 && /^[0-9a-f]{12}$/.test(file) ? { before, file } : 'bad'
}

export const isMessage = (turn: ConversationTurn): boolean => turn.role === 'user' || turn.role === 'assistant'

/**
 * About how many messages `lines` hold, without parsing them: enough to know when to stop reading
 * back. A line counted wrong only makes the read a little longer or go on once more.
 */
export function likelyMessages(lines: readonly string[]): number {
  let n = 0
  for (const line of lines) {
    if (line.includes('"type":"assistant"')) {
      if (line.includes('"type":"text"')) n++
    } else if (line.includes('"type":"user"')) {
      if (!line.includes('"tool_use_id"') && !line.includes('"isMeta":true')) n++
    } else if (line.includes('"type":"queued_command"')) n++
  }
  return n
}

/** `index` moved back to the first turn of its line: a page never begins in the middle of one. */
export function lineStart(places: readonly TurnPlace[], index: number): number {
  let i = index
  while (i > 0 && places[i - 1]?.pos === places[i]?.pos) i--
  return i
}

/** Where a page of the last `messages` messages begins, the first of them in it; -1 when there are fewer. */
export function pageStart(turns: readonly ConversationTurn[], messages: number): number {
  let left = messages
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn && isMessage(turn) && --left === 0) return i
  }
  return -1
}
