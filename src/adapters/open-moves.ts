// The moves between devices whose end is not known yet (#1529, services/nodes/move-device.ts): one
// file per move in <state>/open-moves, written before the source is asked to pack the session and
// removed once both boards have answered, so a master that restarts in between settles them all the
// same. Each holds the session's pack, the texts of its reminders too: only its owner reads it.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type MovePack, movePackOf } from '../core/move-device.ts'
import { isRecord, readJson, replaceFile } from './json-store.ts'

export interface OpenMove {
  v: 1
  /** The master's id of the move. */
  move: string
  source: string
  target: string
  session: string
  /** As the target was given it; null until the source has answered with it, when the move can only be off. */
  pack: MovePack | null
  /**
   * off: it does not run on the target (not asked to yet, or `why`), and the source may have its session
   * back. asked: the target was told to start it, and whether it came up is not known. runs: it did.
   * finish: this board's own records follow it there; `settled` and `finished` say what is left, either first.
   */
  state: 'off' | 'asked' | 'runs' | 'finish'
  /** Why it is off, for the owner. */
  why?: string
  /** How often a source before #1482 was asked by the session. */
  tries?: number
  /** How often its source could not wake the session again. */
  wakes?: number
  /** The target notes which schedule entries it has put in, so it can be asked again until it has them all (#1541). */
  once?: true
  /** The target keeps how the start ended by the move's id, so it is waited for until that says (#1582). */
  ends?: true
  /** Its start there, once known; `launch` '' when the session was seen there: nothing to wait for. */
  there?: { cwd: string; launch: string }
  /** The source's card says that the target has not answered. */
  told?: true
  /** The target's board keeps nothing by a move's id (before #1529): only the session, up there, tells. */
  byCard?: true
  /** The target has its schedule entries, or they stay where they were: not asked again. */
  settled?: boolean
  /** Those of its schedule entries that were cancelled at the source before it was finished (#1582). */
  cancelled?: string[]
  /** The source has answered that it is finished, or that it keeps the session: not asked again. */
  finished?: true
}

export interface OpenMoves {
  all(): OpenMove[]
  has(move: string): boolean
  save(rec: OpenMove): void
  drop(move: string): void
  /** The moves being settled in this process, by their id. */
  settling: Set<string>
}

const STATES: ReadonlySet<unknown> = new Set<OpenMove['state']>(['asked', 'runs', 'finish', 'off'])
const ID = /^[0-9a-f-]{36}$/

const isOpenMove = (v: unknown): v is OpenMove =>
  isRecord(v) &&
  v.v === 1 &&
  typeof v.move === 'string' &&
  ID.test(v.move) &&
  typeof v.source === 'string' &&
  typeof v.target === 'string' &&
  typeof v.session === 'string' &&
  STATES.has(v.state) &&
  (v.pack === null ? v.state === 'off' : !('field' in movePackOf(v.pack)))

/** Those of the folder `dir`, read once; without one, kept in memory only. */
export function createOpenMoves(dir?: string): OpenMoves {
  const moves = new Map<string, OpenMove>()
  const fileOf = (move: string): string => join(dir ?? '', `${move}.json`)
  let names: string[] = []
  try {
    if (dir) names = readdirSync(dir)
  } catch {} // no folder: no move was ever left open
  for (const name of names) {
    const rec = name.endsWith('.json') ? readJson(join(dir ?? '', name), isOpenMove) : null
    if (rec) moves.set(rec.move, rec)
  }
  return {
    all: () => [...moves.values()],
    has: move => moves.has(move),
    save(rec) {
      if (dir) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        replaceFile(fileOf(rec.move), JSON.stringify(rec), undefined, 0o600)
      }
      moves.set(rec.move, rec)
    },
    drop(move) {
      moves.delete(move)
      if (dir) rmSync(fileOf(move), { force: true })
    },
    settling: new Set(),
  }
}
