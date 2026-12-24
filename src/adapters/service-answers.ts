// What a service may answer (#1402, services/service-answers.ts). `asks`: the questions asked while
// some service held the answer grant and not marked --board-only, by their decision or thread entry
// id, with when. An id not here is answered on the board only: every question from before the grant,
// and every one this file lost. `done`: what services answered, so a repeat writes nothing again.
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
 * A question just asked, without --board-only: services may answer it. Nothing is written while no
 * service holds the grant. Returns whether one does, so the asker can be told.
 */
export function noteAsk(ids: readonly (string | undefined)[], boardOnly: boolean, now: number): boolean {
  if (!anyAnswerGrant()) return false
  if (!boardOnly)
    change(s => {
      for (const id of ids) if (id) s.asks[id] = now
    })
  return true
}

/** When the question was asked, if a service may answer it. */
export const askedForServices = (id: string): number | null => read().asks[id] ?? null

export const answerHash = (text: string): string => createHash('sha256').update(text).digest('base64url')
export const serviceAnswer = (id: string): ServiceAnswer | null => read().done[id] ?? null
export const noteAnswer = (id: string, answer: ServiceAnswer): void =>
  change(s => {
    s.done[id] = answer
  })
