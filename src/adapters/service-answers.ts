// What a service may answer (#1402, services/service-answers.ts). `asks`: the questions their author
// marked --service-ok while some service held the answer grant, by their decision or thread entry id,
// with when. An id not here is answered on the board only: an unmarked question, and every one this
// file lost. `done`: what services answered, so a repeat writes nothing again, with the line the
// session has not had yet.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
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
  /** The line its session has not had yet: a repeat of the answer delivers it. */
  pending?: { session: string; name: string; line: string; thread?: string; result?: string }
}

interface Stored {
  asks: Record<string, number>
  done: Record<string, ServiceAnswer>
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
      return { asks: last(s.asks), done: last(s.done) }
    },
    stored,
    { mode: 0o600 },
  )
}

/**
 * A question just asked: marked --service-ok, services may answer it. Nothing is written while no
 * service holds the grant. Returns whether one does, so an asker who did not mark it can be told.
 */
export function noteAsk(ids: readonly (string | undefined)[], serviceOk: boolean, now: number): boolean {
  if (!anyAnswerGrant()) return false
  if (serviceOk)
    change(s => {
      for (const id of ids) if (id) s.asks[id] = now
    })
  return true
}

/** When the question was asked, if a service may answer it. */
export const askedForServices = (id: string): number | null => read().asks[id] ?? null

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
export function dropAnswers(service: string, underway: ReadonlySet<string>): DroppedAnswer[] {
  const dropped: DroppedAnswer[] = []
  if (Object.values(read().done).some(d => d.service === service && (d.queued || d.pending)))
    change(s => {
      for (const [id, d] of Object.entries(s.done)) {
        if (d.service !== service || !(d.queued || d.pending) || underway.has(id)) continue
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
