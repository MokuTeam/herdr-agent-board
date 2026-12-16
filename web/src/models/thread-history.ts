// The open session's conversation as far back as it was read: the detail's window, which moves on
// with each refresh, and the older pages read above it (GET /api/session/<key>?before=), joined by
// where their turns are in the transcript (src/core/thread-pages.ts). What falls out of the window
// stays while the reader is up in the conversation; nothing is shown twice, and where turns are
// missing (its start not read yet, a window that moved on by more than it holds) there is a gap,
// which loads as it comes near (hooks/useThreadHistory.ts). Pure.
import {
  isMessage,
  lineStart,
  type OlderPage,
  pageStart,
  type ThreadHistory,
  type TurnPlace,
} from '../../../src/core/thread-pages.ts'
import type { ConversationTurn } from '../../../src/core/transcript.ts'

/** Turns not read yet; they end at the offset `before`. */
export interface ThreadGap {
  role: 'gap'
  before: number
}

interface PlacedTurn extends TurnPlace {
  turn: ConversationTurn
}

/** Turns with nothing missing between them. */
interface Piece {
  turns: readonly PlacedTurn[]
  /** Where what comes before them ends; null when they begin with the conversation. */
  before: number | null
  /** Known up to this offset. */
  to: number
}

export interface ReadThread {
  /** The transcript the offsets are of. */
  file: string
  /** Oldest first; the last holds the detail's window. */
  pieces: readonly Piece[]
  /** An older page was read. */
  back: boolean
  /** What to draw, oldest first. */
  turns: readonly (ConversationTurn | ThreadGap)[]
  /** Where each turn drawn is. */
  placeOf: ReadonlyMap<ConversationTurn, number>
}

/** With the reader at the foot, more messages than this above it are let go, down to KEPT_MESSAGES. */
export const MOST_MESSAGES = 240
export const KEPT_MESSAGES = 120

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isOffset = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** `places` and `before` as an answer has them for `count` turns. */
export function hasPlaces(v: unknown, count: number): v is Pick<OlderPage, 'places' | 'before'> {
  if (!isRecord(v) || !Array.isArray(v.places) || v.places.length !== count) return false
  if (v.before !== null && !isOffset(v.before)) return false
  return v.places.every(
    (p: unknown) => isRecord(p) && isOffset(p.pos) && (p.once === undefined || typeof p.once === 'string'),
  )
}

const isHistory = (v: unknown, count: number): v is ThreadHistory =>
  isRecord(v) && typeof v.file === 'string' && hasPlaces(v, count)

const from = (p: Piece): number => p.before ?? 0

const pieceOf = (turns: readonly ConversationTurn[], places: readonly TurnPlace[]): PlacedTurn[] =>
  turns.map((turn, i) => ({ turn, ...(places[i] ?? { pos: 0 }) }))

const isOpenCall = ({ turn }: PlacedTurn): boolean => turn.role === 'tool' && !turn.done

/**
 * A call an older page found no result for is over: its session went on. It does not show as still
 * running, nor its question as still waiting.
 */
const settled = (p: PlacedTurn): PlacedTurn =>
  p.turn.role === 'tool' && !p.turn.done ? { ...p, turn: { ...p.turn, done: true } } : p

/**
 * What stays of a piece once newer turns begin at `start`. A call that was still running goes with
 * what follows it: its result came since, and is read with it again.
 */
function cutAt(p: Piece, start: number): Piece[] {
  const to = Math.min(p.to, start, p.turns.find(isOpenCall)?.pos ?? start)
  const turns = p.turns.filter(t => t.pos < to)
  return turns.length ? [{ ...p, to, turns }] : []
}

/** `pieces` with `piece` in its place: what it covers is taken from it, as the newer reading. */
function put(pieces: readonly Piece[], piece: Piece): Piece[] {
  const start = from(piece)
  const older = pieces.filter(p => from(p) < start).flatMap(p => cutAt(p, start))
  const newer = pieces.filter(p => from(p) >= piece.to)
  const out: Piece[] = []
  for (const next of [...older, piece, ...newer]) {
    const last = out.at(-1)
    if (last && from(next) <= last.to)
      out[out.length - 1] = { before: last.before, to: next.to, turns: [...last.turns, ...next.turns] }
    else out.push(next)
  }
  return out
}

/** The thread of `pieces`, with what is drawn of them. */
function drawn(file: string, pieces: readonly Piece[], back: boolean): ReadThread {
  const turns: (ConversationTurn | ThreadGap)[] = []
  const placeOf = new Map<ConversationTurn, number>()
  const once = new Set<string>()
  for (const piece of pieces) {
    if (piece.before !== null) turns.push({ role: 'gap', before: piece.before })
    for (const t of piece.turns) {
      // A message queued into a turn and sent again, its copies read apart: shown where it came first.
      if (t.once) {
        if (once.has(t.once)) continue
        once.add(t.once)
      }
      turns.push(t.turn)
      placeOf.set(t.turn, t.pos)
    }
  }
  return { file, pieces, back, turns, placeOf }
}

/** The newest KEPT_MESSAGES messages of `pieces` once they hold over MOST_MESSAGES, and the turns between them. */
function trimmed(pieces: readonly Piece[]): readonly Piece[] {
  const count = (p: Piece) => p.turns.filter(t => isMessage(t.turn)).length
  if (pieces.reduce((n, p) => n + count(p), 0) <= MOST_MESSAGES) return pieces
  const out: Piece[] = []
  let left = KEPT_MESSAGES
  for (const piece of [...pieces].reverse()) {
    const turns = piece.turns.map(t => t.turn)
    const cut = pageStart(turns, left)
    if (cut < 0) {
      out.unshift(piece)
      left -= count(piece)
      continue
    }
    const i = lineStart(piece.turns, cut)
    const before = piece.turns[i]?.pos ?? from(piece)
    out.unshift(i > 0 ? { ...piece, turns: piece.turns.slice(i), before } : piece)
    break
  }
  return out
}

/**
 * The thread once the detail came in: its window in place of what was known of those turns, what it
 * left behind kept above it. With the reader at the foot (`foot`) only once they read back, and not
 * without end. Null when the detail does not say where its turns are (another agent's session, a
 * board of an older version): its conversation is shown as it came.
 */
export function follow(
  thread: ReadThread | null,
  detail: { conversation: readonly ConversationTurn[]; history?: unknown },
  foot: boolean,
): ReadThread | null {
  const { conversation, history } = detail
  if (!isHistory(history, conversation.length)) return null
  const turns = pieceOf(conversation, history.places)
  const start = history.before ?? 0
  const live: Piece = { turns, before: history.before, to: Math.max(start, (turns.at(-1)?.pos ?? -1) + 1) }
  // Nothing to keep; or another transcript, or one cut short: what was read is of neither.
  const known = thread?.file === history.file && (thread.pieces.at(-1)?.to ?? 0) <= live.to ? thread : null
  if (!known || (foot && !known.back)) return drawn(history.file, [live], false)
  const pieces = put(known.pieces, { ...live, to: Number.POSITIVE_INFINITY })
  // What is after its last turn is not known yet.
  const last = pieces.at(-1)
  if (last) pieces[pieces.length - 1] = { ...last, to: live.to }
  return drawn(history.file, foot ? trimmed(pieces) : pieces, known.back)
}

/** The thread with the page read before `before`; as it was when nothing ends there any more. */
export function withPage(thread: ReadThread, before: number, page: OlderPage): ReadThread {
  if (!thread.pieces.some(p => p.before === before)) return thread
  const turns = pieceOf(page.conversation, page.places).map(settled)
  return drawn(thread.file, put(thread.pieces, { turns, before: page.before, to: before }), true)
}
