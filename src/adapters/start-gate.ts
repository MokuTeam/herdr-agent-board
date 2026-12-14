// The start gate's tickets (core/start-gate.ts, #1207): a file each in one folder of the board's
// state, shared by the wake process, the board and spawn-agent, so a wake and a start wait in one
// queue. A ticket is written when one asks, marked with its turn when it gets one, and removed when
// it lets go or gives up; one whose process is gone, or that held its turn past the lease, is removed
// by whoever looks next. The folder's lock (json-store.ts withLock) keeps two from taking the last
// turn at once; one that finds it held looks again at its next poll. A folder that cannot be written
// holds no one back: the start goes on as before.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  liveTickets,
  START_WAIT_MAX_SEC,
  type StartKind,
  type StartRule,
  type StartTicket,
  type StartWait,
  sameWait,
  startTurn,
  waitOf,
  waitWords,
} from '../core/start-gate.ts'
import { isRecord, lockBusy, renameWithRetry, syncFolder, withLock, writeSynced } from './json-store.ts'
import { pause } from './pacing.ts'
import { stateDir } from './paths.ts'
import { isAlive } from './process.ts'

export const startGateDir = (): string => join(stateDir(), 'starts')

/** How often one that waits looks again. */
const POLL_MS = 1000
/**
 * How long a look waits for the folder's lock, blocking: a holder keeps it for a few file reads.
 * One held longer (a holder killed in it, until json-store takes it over) costs that look, not more.
 */
const LOCK_MS = 250
/** A ticket's temporary file older than this was left by a process that died writing it. */
const STALE_TMP_MS = 60_000

/** What a start that waited is refused with when its caller gave up on it (a dismissed launch). */
export const START_CANCELLED = 'cancelled while waiting for a turn'

function ticketOf(v: unknown): StartTicket | null {
  if (!isRecord(v)) return null
  const { id, kind, name, session, pid, at, since } = v
  if (typeof id !== 'string' || (kind !== 'wake' && kind !== 'spawn') || typeof name !== 'string') return null
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || typeof at !== 'number') return null
  const wait = waitOf(v.wait)
  return {
    id,
    kind,
    name,
    ...(typeof session === 'string' && session && { session }),
    pid,
    at,
    ...(typeof since === 'number' && { since }),
    ...(wait && { wait }),
  }
}

/** A ticket written whole: to a file of its own first, handed to the disk, then renamed over its place. */
function put(dir: string, t: StartTicket): void {
  const tmp = join(dir, `${t.id}.tmp`)
  const file = join(dir, `${t.id}.json`)
  writeSynced(tmp, JSON.stringify(t))
  renameWithRetry(tmp, file)
  syncFolder(file)
}

/**
 * The tickets in the folder that still count (core/start-gate.ts liveTickets), in the order asked;
 * with `tidy`, the files of those that do not are removed, and temporary files a writer left.
 */
export function readStartTickets(
  dir = startGateDir(),
  o: { now?: number; alive?: (pid: number) => boolean; tidy?: boolean } = {},
): StartTicket[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const now = o.now ?? Date.now()
  const all: StartTicket[] = []
  for (const name of names) {
    if (o.tidy && name.endsWith('.tmp'))
      try {
        if (now - statSync(join(dir, name)).mtimeMs > STALE_TMP_MS) rmSync(join(dir, name), { force: true })
      } catch {}
    if (!name.endsWith('.json')) continue
    try {
      const t = ticketOf(JSON.parse(readFileSync(join(dir, name), 'utf8')))
      if (t && `${t.id}.json` === name) all.push(t)
    } catch {}
  }
  const live = liveTickets(all, now, o.alive ?? isAlive)
  if (o.tidy) {
    const kept = new Set(live.map(t => t.id))
    for (const t of all) if (!kept.has(t.id)) rmSync(join(dir, `${t.id}.json`), { force: true })
  }
  return live
}

export type StartTake = { ok: true; release(): void } | { ok: false; error: string }

export interface StartGate {
  /**
   * A turn for one start or wake: at once when there is room, else once its turn comes, each new
   * reason it waits said to `onWait`; refused once `waitSec` passed (the caller's own, else the
   * setting's; START_WAIT_MAX_SEC at most), saying why, or once
   * `cancelled` says its caller gave up (START_CANCELLED). `release` lets the next one go (more
   * than once does nothing).
   */
  take(o: {
    kind: StartKind
    name: string
    session?: string
    onWait?(w: StartWait): void
    cancelled?(): boolean
    waitSec?: number
  }): Promise<StartTake>
}

export interface StartGateOptions {
  /** Read at each look: a change of the setting reaches the ones that wait too. */
  rule(): StartRule
  /** The memory guard's reading: free MB and its warn level; null while the guard is off or cannot tell. */
  headroom(): Promise<{ freeMb: number; warnMb: number } | null>
  dir?: string
  now?(): number
  alive?(pid: number): boolean
}

let asked = 0

export function createStartGate(o: StartGateOptions): StartGate {
  const dir = o.dir ?? startGateDir()
  const now = o.now ?? Date.now
  const alive = o.alive ?? isAlive
  return {
    async take({ kind, name, session, onWait, cancelled, waitSec }) {
      const at = now()
      const id = `${at.toString(36).padStart(9, '0')}-${process.pid}-${(asked++).toString(36)}`
      let own: StartTicket = { id, kind, name, ...(session && { session }), pid: process.pid, at }
      let held = true
      const release = (): void => {
        if (!held) return
        held = false
        try {
          rmSync(join(dir, `${id}.json`), { force: true })
        } catch {}
      }
      try {
        mkdirSync(dir, { recursive: true })
        put(dir, own)
      } catch {
        return { ok: true, release }
      }
      // The last reason said: said again only once it is another (sameWait).
      let said: StartWait | null = null
      try {
        for (;;) {
          const rule = o.rule()
          if (cancelled?.()) {
            release()
            return { ok: false, error: START_CANCELLED }
          }
          const room = await o.headroom().catch(() => null)
          // undefined: the lock was held by another all this look; the next one tries again.
          let wait: StartWait | null | undefined
          try {
            wait = withLock(
              join(dir, 'gate'),
              () => {
                let tickets = readStartTickets(dir, { now: now(), alive, tidy: true })
                // Its own file gone (the folder emptied by hand): written again, in its place in the order.
                if (!tickets.some(t => t.id === id)) {
                  put(dir, own)
                  tickets = liveTickets([...tickets, own], now(), alive)
                }
                const w = startTurn(tickets, id, {
                  atOnce: rule.atOnce,
                  freeMb: room?.freeMb ?? null,
                  warnMb: room?.warnMb ?? null,
                })
                if (!w) {
                  const { wait: _was, ...turn } = own
                  put(dir, { ...turn, since: now() })
                } else if (!sameWait(w, own.wait ?? null)) {
                  // Why it waits, for the board to show on the card of a wake asked for there.
                  own = { ...own, wait: w }
                  put(dir, own)
                }
                return w
              },
              LOCK_MS,
            )
          } catch (err) {
            if (!lockBusy(err)) {
              // The folder failed: the start goes on as it did before the gate, its ticket taken away
              // so that it holds back no one behind it.
              release()
              return { ok: true, release }
            }
          }
          if (wait === null) return { ok: true, release }
          if (wait && !sameWait(wait, said)) {
            said = wait
            onWait?.(wait)
          }
          const limit = Math.min(waitSec ?? rule.waitSec, START_WAIT_MAX_SEC)
          if (now() >= at + limit * 1000) {
            release()
            const why = said ? waitWords(said) : 'waiting for a turn: the queue was locked'
            return { ok: false, error: `${why}; gave up after ${limit} s` }
          }
          await pause(POLL_MS)
        }
      } catch (err) {
        // onWait or the setting threw: its ticket goes, or it would hold back everyone behind it.
        release()
        throw err
      }
    },
  }
}
