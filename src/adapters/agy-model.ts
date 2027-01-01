// The model each Antigravity conversation is on (core/agy-model.ts), a small file for each: written by
// the status line when it changes, read by the board and by `board resume --agy`, gone with the
// session's archive record.
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type AgyModel, asAgyModel } from '../core/agy-model.ts'
import { replaceFile } from './json-store.ts'
import { plainName } from './key-files.ts'
import { stateDir } from './paths.ts'

const fileOf = (session: string): string => join(stateDir(), 'agy-models', plainName(session.toLowerCase()))

export function readAgyModel(session: string): AgyModel | null {
  try {
    return asAgyModel(JSON.parse(readFileSync(fileOf(session), 'utf8')))
  } catch {
    return null
  }
}

/** Writes only what changed: agy runs its status line many times a minute. */
export function saveAgyModel(session: string, model: AgyModel): void {
  if (JSON.stringify(readAgyModel(session)) === JSON.stringify(model)) return
  const file = fileOf(session)
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, JSON.stringify(model), undefined, undefined, false)
}

export function removeAgyModel(session: string): void {
  try {
    unlinkSync(fileOf(session))
  } catch {}
}
