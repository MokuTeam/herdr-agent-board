import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readCard } from '../adapters/cards.ts'
import type { BoardDb } from '../adapters/db.ts'
import { isRecord, renameWithRetry, updateJson } from '../adapters/json-store.ts'
import { stateDir } from '../adapters/paths.ts'
import { addEntry, listEntries } from '../adapters/schedule-store.ts'
import { entriesAfter, getThread, hasDoingThread, listThreads, threadsRev } from '../adapters/work-thread-store.ts'
import { CODEX_AGENT } from '../core/codex.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { EVENT_FROM, isOpen, isSession } from '../core/work-threads.ts'
import {
  type ContinuationAgent,
  type ContinuationTurn,
  claimedAgyTurn,
  continuationForPrompt,
  isContinuationForTurn,
  isNoWait,
  isUnsent,
  pairedContinuationStart,
  reserveContinuation,
  supersedeContinuations,
} from './thread-continuation.ts'
import { withThreadsDb } from './work-threads.ts'

type Turn = { since: number; at: number; continuation?: ContinuationTurn }
type State = { turn?: Turn; cursor: number; sent: string[]; pairedStart?: number }
const isState = (v: unknown): v is State =>
  isRecord(v) &&
  typeof v.cursor === 'number' &&
  Array.isArray(v.sent) &&
  v.sent.every(id => typeof id === 'string') &&
  (v.turn === undefined || (isRecord(v.turn) && typeof v.turn.since === 'number' && typeof v.turn.at === 'number'))

const turnsDir = () => join(stateDir(), 'thread-turns')
const turnFile = (assignee: string) => join(turnsDir(), `${createHash('sha256').update(assignee).digest('hex')}.json`)

/**
 * A session's turn file under another key (#1118: its card moved there), when it has one and the
 * other key has none; true when it moved. Moves happen between turns, so no turn holds it.
 */
export function moveThreadTurn(from: string, to: string): boolean {
  const src = turnFile(from)
  const dst = turnFile(to)
  if (!existsSync(src) || existsSync(dst)) return false
  renameWithRetry(src, dst)
  return true
}

/** Whether a session has a turn file. */
export const hasThreadTurn = (key: string): boolean => existsSync(turnFile(key))

function openSent(db: BoardDb, sent: readonly string[]): string[] {
  return sent.filter(id => {
    const head = getThread(db, id)
    return head && isOpen(head.status)
  })
}

/**
 * What began a Claude Code turn nobody typed (#1397): a `notice` (a background task, a Monitor, the board's lines
 * on threads) or an `event`, Code Mode's background output.
 */
export type Unprompted = 'notice' | 'event'

/**
 * Use the local entry sequence so a report in the same millisecond still counts. `nativePrompt`: a
 * local Codex or Claude Code turn's prompt, which is a continuation's own or fresh input. An `unprompted`
 * turn is no fresh input: the continuation not typed yet stays.
 */
export function beginThreadTurn(
  assignee: string,
  at = Date.now(),
  nativePrompt?: string,
  pairedMarker?: string,
  unprompted?: Unprompted,
): void {
  withThreadsDb(false, db => {
    if (!db) return
    const receipt = pairedMarker === undefined ? undefined : pairedContinuationStart(db, assignee, pairedMarker)
    if (!hasDoingThread(db, assignee)) return
    // Code Mode's output begins a turn for `--continue` only: to every other thread it is none, as before #1397.
    if (
      unprompted === 'event' &&
      !listThreads(db, { status: 'doing', assignee }).some(head => head.continueLocal === CLAUDE_AGENT)
    )
      return
    mkdirSync(turnsDir(), { recursive: true })
    updateJson(
      turnFile(assignee),
      state => {
        if ((state?.turn?.at ?? 0) >= at || (state?.pairedStart ?? 0) >= at) return undefined
        const continuation =
          receipt ??
          (pairedMarker?.startsWith('agy') ? claimedAgyTurn(db, assignee) : undefined) ??
          (nativePrompt === undefined ? undefined : continuationForPrompt(db, assignee, nativePrompt))
        if (!unprompted && (nativePrompt !== undefined || pairedMarker !== undefined) && !continuation)
          supersedeContinuations(
            db,
            assignee,
            pairedMarker === undefined ? at : Date.now(),
            pairedMarker?.startsWith('agy'),
          )
        return {
          sent: openSent(db, state?.sent ?? []),
          cursor: state?.cursor ?? 0,
          turn: { since: threadsRev(db), at, ...(continuation && { continuation }) },
          ...(pairedMarker !== undefined && { pairedStart: at }),
        }
      },
      isState,
    )
  })
}

export function hasThreadWait(assignee: string, from?: ContinuationTurn): boolean {
  const card = readCard(assignee)
  return !!(
    card?.wait ||
    card?.ask ||
    listEntries().some(
      entry => entry.key === assignee && !isNoWait(entry) && !isContinuationForTurn(entry, from) && !isUnsent(entry),
    )
  )
}

/** A lifecycle fallback supplies the transcript error timestamp to avoid consuming a newer turn. */
export function stopThreadTurn(
  assignee: string,
  failedAt?: number,
  native: boolean | ContinuationAgent = false,
  remoteWaiting = false,
): boolean {
  return withThreadsDb(false, db => {
    if (!db || !hasDoingThread(db, assignee)) return false
    const file = turnFile(assignee)
    if (!existsSync(file)) return false
    let scheduled = false
    updateJson(
      file,
      state => {
        const turn = state?.turn
        if (!state || !turn || (failedAt !== undefined && failedAt < turn.at)) return

        // The turn file lock also serializes Stop with the lost-access fallback.
        const sent = new Set(openSent(db, state.sent))
        let cursor = state.cursor
        const eligible: {
          head: ReturnType<typeof listThreads>[number]
          checkpoint: ReturnType<typeof entriesAfter>[number]
        }[] = []
        let retry = db.db.transaction(() => {
          let retry = false
          const reported = new Set<string>()
          const checkpoints = new Map<string, ReturnType<typeof entriesAfter>[number]>()
          const since = sent.size ? Math.min(turn.since, cursor) : turn.since
          cursor = threadsRev(db)
          for (const entry of entriesAfter(db, since, cursor)) {
            if (entry.type === 'system' || !isSession(entry.author, assignee)) continue
            sent.delete(entry.thread)
            if (entry.seq > turn.since) {
              reported.add(entry.thread)
              if (native && entry.set?.state) checkpoints.set(entry.thread, entry)
            }
          }
          if (remoteWaiting || hasThreadWait(assignee, turn.continuation)) return false

          const now = Date.now()
          for (const head of listThreads(db, { status: 'doing', assignee })) {
            const checkpoint = checkpoints.get(head.id)
            if (checkpoint && checkpoint.at === head.state?.at) eligible.push({ head, checkpoint })
            const holder = head.createdBy
            if (
              holder.kind !== 'session' ||
              holder.key === assignee ||
              head.proposed?.verify ||
              head.verify?.run ||
              reported.has(head.id) ||
              sent.has(head.id)
            )
              continue
            // shortcut: a process killed between enqueue and saving the turn can repeat a reminder.
            // Use an outbox in the same store if crash-safe delivery becomes necessary.
            try {
              addEntry({
                key: holder.key,
                name: holder.name,
                text: `${head.key} still doing, no report this turn.`,
                at: now,
                next: now,
                idle: true,
                noWake: true,
                by: 'thread-stop',
                from: { ...EVENT_FROM },
              })
              sent.add(head.id)
              scheduled = true
            } catch {
              retry = true
            }
          }
          return retry
        })()
        if (eligible.length && !hasThreadWait(assignee, turn.continuation)) {
          // The newest checkpoint's (#1397): the thread somebody wrote in last can be another one.
          if (native === CLAUDE_AGENT) eligible.sort((a, b) => b.checkpoint.seq - a.checkpoint.seq)
          try {
            for (const { head, checkpoint } of eligible) {
              if (
                reserveContinuation(
                  db,
                  head,
                  checkpoint,
                  assignee,
                  turn.continuation,
                  native === true ? CODEX_AGENT : native || undefined,
                )
              ) {
                scheduled = true
                break
              }
            }
          } catch {
            retry = true
          }
        }
        return sent.size || retry || state.pairedStart
          ? {
              sent: [...sent],
              cursor,
              ...(retry && { turn }),
              ...(state.pairedStart && { pairedStart: state.pairedStart }),
            }
          : null
      },
      isState,
    )
    return scheduled
  })
}
