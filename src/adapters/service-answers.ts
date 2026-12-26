// What a service may answer (#1402, services/service-answers.ts). `asks` and `confirms`: the questions
// their author marked --service-ok or --service-confirm while some service held the answer grant, by
// their decision or thread entry id, with when. An id in neither is answered on the board only: an
// unmarked question, and every one this file lost. `done`: what services answered, so a repeat writes nothing again, with the line the
// session has not had yet.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ServiceMark } from '../core/decisions.ts'
import { type AskGrant, askGrantOf } from '../core/owner-grants.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { anyAnswerGrant } from './owner-services.ts'
import { stateDir } from './paths.ts'

export interface ServiceAnswer {
  service: string
  hash: string
  at: number
  /** The question's options then: a repeat by number reads them, when the question is gone. */
  options?: string[]
  /** Its question was closed where the session runs before the line was typed: it never is. */
  lost?: true
  /** The thread it answered. */
  thread?: string
  /** The schedule entry its line waits in, to take it back with the grant. */
  queued?: string
  /**
   * A confirmation (#1647): the session it was asked by, and that session's result then. It holds only
   * there, only for a short time, and is noted once typed.
   */
  confirm?: { session: string; result: string; thread?: string }
  sent?: true
  /**
   * A confirmation a board said may be typed: the mark of that run of the board, while the try is under
   * way; 0 once it ended with nobody knowing whether the line arrived. Gone where it is known that
   * nothing was typed. A number is an earlier version's process number: of no run that is going.
   */
  tried?: string | number
  /** The line its session has not had yet: a repeat of the answer delivers it. */
  pending?: { session: string; name: string; line: string; thread?: string; result?: string }
}

interface Stored {
  asks: Record<string, number>
  confirms?: Record<string, number>
  done: Record<string, ServiceAnswer>
  /** The grant a thread's question named (#1668), by its entry id. */
  grants?: Record<string, AskGrant>
}

// shortcut: the newest 2000 of each are kept, raise it if questions stay open past 2000 later ones
const KEPT = 2000

const file = () => join(stateDir(), 'service-answers.json')
const stored = (v: unknown): v is Stored => isRecord(v) && isRecord(v.asks) && isRecord(v.done)
const read = (): Stored => readJson(file(), stored) ?? { asks: {}, done: {} }
const last = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(o).slice(-KEPT))

function change(fn: (s: Stored) => void): void {
  mkdirSync(stateDir(), { recursive: true })
  updateJson(
    file(),
    current => {
      const s = current ?? { asks: {}, done: {} }
      fn(s)
      return {
        asks: last(s.asks),
        ...(s.confirms && { confirms: last(s.confirms) }),
        done: last(s.done),
        ...(s.grants && { grants: last(s.grants) }),
      }
    },
    stored,
    { mode: 0o600 },
  )
}

/**
 * A question just asked: marked, services may answer it. Nothing is written while no service holds
 * the grant. Returns whether one does, so an asker who did not mark it can be told.
 */
export function noteAsk(ids: readonly (string | undefined)[], mark: ServiceMark | undefined, now: number): boolean {
  if (!anyAnswerGrant()) return false
  if (mark)
    change(s => {
      if (mark === 'confirm') s.confirms ??= {}
      const into = mark === 'confirm' ? (s.confirms as Record<string, number>) : s.asks
      for (const id of ids) if (id) into[id] = now
    })
  return true
}

export function noteGrant(entry: string, grant: AskGrant): void {
  change(s => {
    s.grants ??= {}
    s.grants[entry] = grant
  })
}

/** The grants threads' questions named, by entry id. */
export function askedGrants(): (entry: string) => AskGrant | null {
  const grants = read().grants
  return entry => askGrantOf(grants?.[entry])
}

/** The question's mark and when it was asked, if it has one. */
export function markOf(id: string): { mark: ServiceMark; at: number } | null {
  const { asks, confirms } = read()
  // The stricter first: an id in both is a confirmation.
  const confirm = confirms?.[id]
  if (confirm !== undefined) return { mark: 'confirm', at: confirm }
  return asks[id] === undefined ? null : { mark: 'ok', at: asks[id] }
}

/** An answer's question, and the schedule entry its line waited in. */
export interface DroppedAnswer {
  id: string
  queued?: string
  at: number
}

/**
 * What this service answered and its session has not had yet: the lines no longer go. `underway`:
 * being typed right now, left to the send, whose last look says no.
 */
export function dropAnswers(service: string, underway: ReadonlySet<string>, confirms = false): DroppedAnswer[] {
  const dropped: DroppedAnswer[] = []
  if (Object.values(read().done).some(d => d.service === service && (d.queued || d.pending)))
    change(s => {
      for (const [id, d] of Object.entries(s.done)) {
        if (d.service !== service || !(d.queued || d.pending) || d.sent || underway.has(id) || (confirms && !d.confirm))
          continue
        dropped.push({ id, at: d.at, ...(d.queued && { queued: d.queued }) })
        delete d.queued
        delete d.pending
      }
    })
  return dropped
}

export const answerHash = (text: string): string => createHash('sha256').update(text).digest('base64url')
export const serviceAnswer = (id: string): ServiceAnswer | null => read().done[id] ?? null
export const noteAnswer = (id: string, answer: ServiceAnswer): void =>
  change(s => {
    s.done[id] = answer
  })

/**
 * The confirmations that wait in the schedule, or did when the board last looked, and those a board was
 * stopped in the middle of typing: nothing else looks at them again.
 */
export const waitingConfirms = (): { id: string; queued: string; session: string }[] =>
  Object.entries(read().done).flatMap(([id, d]) =>
    d.confirm && !d.sent && !d.lost && (d.queued || (d.pending && d.tried !== undefined))
      ? [{ id, queued: d.queued ?? '', session: d.confirm.session }]
      : [],
  )
