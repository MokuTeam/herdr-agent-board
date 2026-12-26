// A thread handed to a pane (#1446). `spawn-agent` prints the pane of the session it started, and until
// herdr gives that session an id its card, and a thread handed to it, go by `pane-<id>`. After each
// refresh the web board looks at the panes the threads name (none: one query): once a session with an id
// runs in the terminal the pane held at the hand-over, what names the pane names that session, the
// threads, the watches and the lines still to be typed, one the scheduler gave up on meanwhile queued
// again. A pane that holds another terminal by now is another session's, and nothing follows into it. A
// card that still goes by the id of the sleeper which had the pane (`unnamed`) says no id yet.
//
// A line nobody took, with no agent in that terminal for EMPTY_MS or one that has no id after WAIT_MS (it
// sits in a dialog): whoever handed the thread over is told once, the owner when that one is not on
// the board. The thread stays as it is, and a session that comes later still gets it. A thread
// handed over with no line (its caller briefs the session itself) says nothing.
//
// shortcut: since when a terminal is empty is kept in memory: a board that restarts counts again.
import { type BoardDb, sinceWritten } from '../adapters/db.ts'
import { listEntries, updateEntry } from '../adapters/schedule-store.ts'
import { entriesOf, heldInPane, markMissed, paneSessions, rekeySession } from '../adapters/work-thread-store.ts'
import { keyName, paneOfKey, parseNodeKey } from '../core/node-key.ts'
import { CODEX_DELIVERY_UNKNOWN, type ScheduleEntry } from '../core/schedule-rules.ts'
import { pickedOn, withoutStretch } from '../core/stuck.ts'
import type { Item } from '../core/types.ts'
import {
  itemInPane,
  itemParty,
  OWNER,
  oneLine,
  sharingOf,
  type ThreadHead,
  type ThreadsConfig,
  WAITING_MAX,
} from '../core/work-threads.ts'
import { fileSchedule, postEntry, tellOne } from './work-threads.ts'

/** How long a terminal is without an agent before no session is expected there. */
const EMPTY_MS = 10 * 60_000
/** How long an agent there may leave the line untaken and have no id. */
const WAIT_MS = 30 * 60_000

type Pane = ReturnType<typeof paneSessions>[number]

export interface PaneThreadsCtx {
  db: BoardDb
  cfg: ThreadsConfig
  /** The board's items as the last refresh collected them, its devices' among them; null when it failed. */
  items: readonly Item[] | null
  now: number
  /** How long the scheduler keeps a line for a session that is not there (scheduleWaitMin). */
  waitMin: number
  /** Whether a device is heard now: while it is not, nothing is known of its panes. */
  online?: (device: string) => boolean
  log?: (line: string) => void
}

/** The web board's tick: called after each refresh; how many fields of threads and watches it moved. */
export function paneThreadTick(): (ctx: PaneThreadsCtx) => number {
  const empty = new Map<string, number>()
  return ctx => {
    const { db, items, now } = ctx
    if (!items) return 0
    const panes = sinceWritten(db, 'pane sessions', () => paneSessions(db))
    const named = new Set(panes.map(idOf))
    for (const id of empty.keys()) if (!named.has(id)) empty.delete(id)
    let moved = 0
    for (const p of panes) {
      const item = itemInPane(items, p.key)
      const here = item?.terminal === p.terminal ? item : undefined
      const device = parseNodeKey(p.key)?.device
      try {
        if (here && paneOfKey(here.key) === null && !here.unnamed) {
          const n = follow(ctx, p, here)
          if (n) ctx.log?.(`pane threads: what ${p.key} was handed goes to ${itemParty(here).name}`)
          moved += n
          continue
        }
        const heardOf = !device || ctx.online?.(device)
        if (here || !heardOf) empty.delete(idOf(p))
        else if (!empty.has(idOf(p))) empty.set(idOf(p), now)
        if (!heardOf) continue
        // Told while the line is still there: the scheduler drops it at the end of its own patience.
        const half = (ctx.waitMin * 60_000) / 2
        const since = empty.get(idOf(p))
        if (!here && (since === undefined || now - since < Math.min(EMPTY_MS, half))) continue
        const heads = heldInPane(db, p.key, p.terminal)
        // One typed into a Codex and not seen there yet was taken: the scheduler settles it (#1151).
        const waits = (e: ScheduleEntry): boolean =>
          e.key === p.key && e.terminal === p.terminal && e.why !== CODEX_DELIVERY_UNKNOWN
        const line = heads.length ? listEntries().find(waits) : undefined
        if (!line || (here && now - (line.at ?? line.next) < Math.min(WAIT_MS, half))) continue
        for (const head of heads) nobodyCame(ctx, items, head, p.key)
      } catch (err) {
        ctx.log?.(`pane threads: ${p.key}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return moved
  }
}

const idOf = (p: Pane): string => `${p.key} ${p.terminal}`

/** What names the pane's session names `to`, which it is; under the database's lock, as every line is written. */
function follow({ db, cfg, now }: PaneThreadsCtx, { key, terminal }: Pane, to: Item): number {
  const { name } = itemParty(to)
  return db.write('board', tx => {
    const lines = () => listEntries().filter(e => e.key === key && e.terminal === terminal)
    // One is being typed there now: at the next refresh, when it is in or waits again.
    if (lines().some(e => e.claim && e.why !== CODEX_DELIVERY_UNKNOWN)) return 0
    // One the scheduler gave up on (lineMissed) is made again; with nothing untold this does nothing.
    tellOne({ db, cfg, actor: OWNER, now }, fileSchedule, key, tx)
    const n = rekeySession(tx, key, to.key, name, terminal)
    for (const e of lines()) updateEntry(e.id, cur => ({ ...waitsAnew(cur), key: to.key, name }))
    return n
  })
}

/** A line for the session that is there now: how long it waited for one to come does not count. */
function waitsAnew({ terminal: _, ...entry }: ScheduleEntry): ScheduleEntry {
  // Typed into a Codex, and only looked for from here on: what it needs for that stays (#1151).
  if (entry.why === CODEX_DELIVERY_UNKNOWN) return entry
  const { why, tried, waited, gone, pendingSince, draftId, draftSince, held, told, ...rest } = withoutStretch(entry)
  return rest
}

/** Whoever handed `head` to the pane hears that no session came, else the owner is asked. */
function nobodyCame(ctx: PaneThreadsCtx, items: readonly Item[], head: ThreadHead, pane: string): void {
  const { db, cfg, now } = ctx
  const by = entriesOf(db, head.id).findLast(e => e.set?.assignee)?.author
  const giver = by?.kind === 'session' ? pickedOn(by, items) : undefined
  const text = `no session started in ${keyName(pane)}, the pane ${head.key} was handed to. Hand it to another one: board thread set ${head.key} --assignee <session>`
  const say = (more: Partial<Parameters<typeof postEntry>[2]>) =>
    postEntry({ db, cfg, actor: OWNER, now }, head, {
      type: 'system',
      text,
      noDirect: true,
      ...(sharingOf(head) && { private: true }),
      ...more,
    })
  const told =
    giver &&
    say({
      notify: [
        { key: giver.key, name: itemParty(giver).name, agent: giver.agent ?? null, ...(giver.day && { day: true }) },
      ],
    })
  // One that waits on the owner already keeps what it asks.
  if (!told || told.notifyFailed)
    say(head.status === 'owner' ? {} : { status: 'owner', waitingOn: oneLine(text, WAITING_MAX) })
  db.write('board', tx => markMissed(tx, head.id))
}
