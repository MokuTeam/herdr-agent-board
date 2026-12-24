// The ledger of agent starts (#815, core/spawn-limits.ts): spawns.json in the board's state folder,
// written under its lock by spawn-agent itself, so starts from several sessions at once each see the
// others. No file: no session has started one; the owner's starts are never written.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { kept, type SpawnEntry, type SpawnParty, type SpawnTrail } from '../core/spawn-limits.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'

export interface SpawnLedger {
  entries: SpawnEntry[]
}

export const spawnLedgerFile = (): string => join(stateDir(), 'spawns.json')

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512
const isParty = (v: unknown): v is SpawnParty =>
  isRecord(v) && (v.session === undefined || str(v.session)) && (v.pane === undefined || str(v.pane))
const isEntry = (v: unknown): v is SpawnEntry =>
  isRecord(v) &&
  str(v.id) &&
  typeof v.at === 'number' &&
  Number.isFinite(v.at) &&
  isParty(v.by) &&
  typeof v.name === 'string' &&
  (v.child === undefined || isParty(v.child)) &&
  (v.failed === undefined || v.failed === true) &&
  (v.depth === undefined || (typeof v.depth === 'number' && Number.isInteger(v.depth) && v.depth > 0))

/** The ledger as it is on disk; an entry that is not one is left out. */
const isLedger = (v: unknown): v is SpawnLedger => isRecord(v) && Array.isArray(v.entries)
const entriesOf = (l: SpawnLedger | null): SpawnEntry[] => (l ? l.entries.filter(isEntry) : [])

/** The entries on record (none without a file). */
export function readSpawns(file = spawnLedgerFile()): SpawnEntry[] {
  return entriesOf(readJson(file, isLedger))
}

/**
 * Under the ledger's lock: `decide` gets the entries younger than a week and says whether the
 * start may go; a start that may is written, without its session yet. Returns what `decide` said
 * and the new entry's id (null when it was refused).
 */
export function reserveSpawn<V extends { ok: boolean }>(
  by: SpawnParty,
  name: string,
  now: number,
  decide: (entries: SpawnEntry[]) => V,
  file = spawnLedgerFile(),
): { verdict: V; id: string | null } {
  mkdirSync(join(file, '..'), { recursive: true })
  let verdict: V | undefined
  let id: string | null = null
  updateJson(
    file,
    (cur: SpawnLedger | null): SpawnLedger | undefined => {
      const entries = kept(entriesOf(cur), now)
      verdict = decide(entries)
      if (!verdict.ok) return undefined
      id = randomUUID()
      return { entries: [...entries, { id, at: now, by, name: name.slice(0, 200) }] }
    },
    isLedger,
  )
  return { verdict: verdict as V, id }
}

/**
 * Changes the entries under the ledger's lock: `fn` returns them changed, or undefined to leave
 * the file as it is. No file: nothing to change, and none is made.
 */
export function changeSpawns(fn: (entries: SpawnEntry[]) => SpawnEntry[] | undefined, file = spawnLedgerFile()): void {
  if (!existsSync(file)) return
  updateJson(
    file,
    (cur: SpawnLedger | null): SpawnLedger | undefined => {
      if (!cur) return undefined
      const entries = fn(entriesOf(cur))
      return entries && { ...cur, entries }
    },
    isLedger,
  )
}

/**
 * The session a start became on this computer, told by the board that ran it (#829): its caller's
 * entry says it, however long the start waited in the queue. A start from another machine has no entry
 * here: it gets one, which counts on from the depth it came with.
 */
export function linkSpawn(
  trail: SpawnTrail,
  name: string,
  child: SpawnParty,
  now = Date.now(),
  file = spawnLedgerFile(),
): void {
  mkdirSync(join(file, '..'), { recursive: true })
  updateJson(
    file,
    (cur: SpawnLedger | null): SpawnLedger => {
      const entries = kept(entriesOf(cur), now)
      if (entries.some(e => e.id === trail.id))
        return {
          entries: entries.map(e => {
            if (e.id !== trail.id) return e
            const { failed: _, ...start } = e
            return { ...start, child: { ...e.child, ...child } }
          }),
        }
      const { id, depth, root } = trail
      // `by` has no session of its own: here it is nobody's caller, not even back on the root's machine.
      return { entries: [...entries, { id, at: now, by: { pane: root }, name: name.slice(0, 200), child, depth }] }
    },
    isLedger,
  )
}

/**
 * What became of a start written by reserveSpawn: the session it is (`{}` when the start did not
 * say), or null when it did not start, which takes the entry out; 'failed' when a board has it and may
 * still finish it (SpawnEntry.failed). What the board that ran it said already (linkSpawn) stays: its
 * pane is the one here. So does the whole entry once that board saw the session in its pane: its
 * launcher failed, the session runs on (#1561).
 */
export function settleSpawn(id: string, child: SpawnParty | null | 'failed', file = spawnLedgerFile()): void {
  updateJson(
    file,
    (cur: SpawnLedger | null): SpawnLedger | undefined => {
      const entries = entriesOf(cur)
      if (!entries.some(e => e.id === id)) return undefined
      return {
        entries: entries.flatMap((e): SpawnEntry[] => {
          if (e.id !== id) return [e]
          if (child === null) return []
          const { failed: _, child: had, ...start } = e
          if (child === 'failed' && had?.pane && had.session) return [e]
          return [child === 'failed' ? { ...start, failed: true } : { ...start, child: { ...child, ...had } }]
        }),
      }
    },
    isLedger,
  )
}
