// The journal of NetSuite session transfers (#1343, design 2.9): `ns-transfers.jsonl` in the state
// folder, one line per event, append only, on each side its own. It is for the owner: who gave which
// account to whom, when and for how long. Never a cookie value, a JSESSIONID, a `fp`, a blob, a key
// or a code: a line is built field by field from the list below, whatever else the caller holds.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { stateDir, nsTransfersFile } from './paths.ts'
import { renameWithRetry, withLock, writeSynced } from './json-store.ts'

export const NS_TRANSFER_EVENTS = [
  'grant',
  'take_ok',
  'take_no',
  'return',
  'revoke',
  'dead',
  'held',
  'released',
] as const
export type NsTransferEvent = (typeof NS_TRANSFER_EVENTS)[number]

/** How long a line stays. */
export const NS_TRANSFERS_KEEP_DAYS = 90

export interface NsParty {
  peer: string
  name: string
}

export interface NsTransfer {
  /** A's clock (B's for B's journal), ms. */
  at: number
  event: NsTransferEvent
  grant_id: string
  take_id?: string
  giver: NsParty
  taker?: NsParty
  account: string
  user: string
  lease_s?: number
  start?: number
  end?: number
  erased?: string
  reason?: string
  code?: string
}

const party = (p: NsParty): NsParty => ({ peer: p.peer, name: p.name })

/** The line of an entry: the listed fields and no other. */
function lineOf(e: NsTransfer): string {
  const out: NsTransfer = {
    at: e.at,
    event: e.event,
    grant_id: e.grant_id,
    ...(e.take_id !== undefined && { take_id: e.take_id }),
    giver: party(e.giver),
    ...(e.taker && { taker: party(e.taker) }),
    account: e.account,
    user: e.user,
    ...(e.lease_s !== undefined && { lease_s: e.lease_s }),
    ...(e.start !== undefined && { start: e.start }),
    ...(e.end !== undefined && { end: e.end }),
    ...(e.erased !== undefined && { erased: e.erased }),
    ...(e.reason !== undefined && { reason: e.reason }),
    ...(e.code !== undefined && { code: e.code }),
  }
  return `${JSON.stringify(out)}\n`
}

/** Adds lines, under the lock a trim takes too. Throws when the disk refuses. */
export function appendNsTransfers(entries: readonly NsTransfer[]): void {
  if (!entries.length) return
  mkdirSync(stateDir(), { recursive: true })
  const file = nsTransfersFile()
  withLock(file, () => appendFileSync(file, entries.map(lineOf).join(''), { mode: 0o600 }))
}

const readText = (file: string): string => {
  try {
    return readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return ''
    throw err
  }
}

/** The lines that read as entries, oldest first. */
export function readNsTransfers(): NsTransfer[] {
  const out: NsTransfer[] = []
  for (const line of readText(nsTransfersFile()).split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as NsTransfer)
    } catch {
      // A line cut by a power loss: the others are still read.
    }
  }
  return out
}

/**
 * Drops the lines older than `keepDays`; returns how many went. A line that does not read is kept:
 * it cannot be dated, and nothing is thrown away unread.
 */
export function trimNsTransfers(now: number, keepDays = NS_TRANSFERS_KEEP_DAYS): number {
  const file = nsTransfersFile()
  mkdirSync(stateDir(), { recursive: true })
  return withLock(file, () => {
    const lines = readText(file).split('\n').filter(Boolean)
    const cutoff = now - keepDays * 86_400_000
    const kept = lines.filter(line => {
      try {
        const at = (JSON.parse(line) as { at?: unknown }).at
        return typeof at !== 'number' || at >= cutoff
      } catch {
        return true
      }
    })
    const gone = lines.length - kept.length
    if (gone) {
      const tmp = `${file}.${process.pid}.tmp`
      writeSynced(tmp, kept.map(l => `${l}\n`).join(''), 0o600)
      renameWithRetry(tmp, file)
    }
    return gone
  })
}
