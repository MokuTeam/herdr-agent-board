// The rekey request a `/clear` leaves (claude-clear.ts writes it). Apart, as cards.ts reads it and
// must reach neither herdr nor a process (the Team router imports cards.ts).
import { join } from 'node:path'
import { UUID_RE } from '../core/call-start.ts'
import { isRecord, readJson } from './json-store.ts'
import { stateDir } from './paths.ts'

export type ClaudeClearMove = { from: string; to: string; profile: string; at: number }

export const movesDir = (): string => join(stateDir(), 'claude-clear', 'ready')
export const movePath = (to: string): string => join(movesDir(), `${to}.json`)
export const existsText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
export const isSid = (v: unknown): v is string => existsText(v) && UUID_RE.test(v)
export const isMove = (v: unknown): v is ClaudeClearMove =>
  isRecord(v) &&
  isSid(v.from) &&
  isSid(v.to) &&
  v.from !== v.to &&
  existsText(v.profile) &&
  typeof v.at === 'number' &&
  Number.isFinite(v.at)

export function readClearMove(to: string): ClaudeClearMove | null {
  const move = isSid(to) ? readJson(movePath(to), isMove) : null
  return move?.to === to ? move : null
}
