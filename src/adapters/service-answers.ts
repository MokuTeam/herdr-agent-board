// What a service may answer (#1402, services/service-answers.ts). `asks` and `confirms`: the questions
// their author marked --service-ok or --service-confirm while some service held the answer grant, by
// their decision or thread entry id, with when. An id in neither is answered on the board only: an
// unmarked question, and every one this file lost. `done`: what services answered, so a repeat writes nothing again, with the line the
// session has not had yet.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ServiceMark } from '../core/decisions.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { anyAnswerGrant } from './owner-services.ts'
import { stateDir } from './paths.ts'

export interface ServiceAnswer {
  service: string
  hash: string
  at: number
  /** The line its session has not had yet: a repeat of the answer delivers it. */
  pending?: { session: string; name: string; line: string; thread?: string; result?: string }
}

interface Stored {
  asks: Record<string, number>
  confirms?: Record<string, number>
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
      return { asks: last(s.asks), ...(s.confirms && { confirms: last(s.confirms) }), done: last(s.done) }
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

/** The question's mark and when it was asked, if it has one. */
export function markOf(id: string): { mark: ServiceMark; at: number } | null {
  const { asks, confirms } = read()
  // The stricter first: an id in both is a confirmation.
  const confirm = confirms?.[id]
  if (confirm !== undefined) return { mark: 'confirm', at: confirm }
  return asks[id] === undefined ? null : { mark: 'ok', at: asks[id] }
}

export const answerHash = (text: string): string => createHash('sha256').update(text).digest('base64url')
export const serviceAnswer = (id: string): ServiceAnswer | null => read().done[id] ?? null
export const noteAnswer = (id: string, answer: ServiceAnswer): void =>
  change(s => {
    s.done[id] = answer
  })
