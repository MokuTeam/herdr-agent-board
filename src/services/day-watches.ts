// A MokuPilot day's thread watches and open threads follow it to its next conversation (#403,
// #1358). A day that starts a new conversation (a new day, or MokuPilot rotating a long one) has a
// new session id, and threads name sessions by it. After each refresh the web board looks at the
// day's card: when its session is not the one it saw last, it reads the earlier conversations, that
// day's and every earlier agent day's, from MokuPilot's day folders (adapters/mokupilot-day.ts
// dayPredecessors) and moves what they watched, made and hold to it (services/work-threads.ts
// carryWatches). The owner's own terminal day takes nothing over. A day on another device is
// followed the same way, by the earlier conversations its node's card names (`dayFrom`): its day
// folder is there. No day card on the board: nothing is read or written. An earlier conversation
// that is still a card of its own (a session that runs on, not the day's) keeps what it has.
// A day folder that does not name the card's session yet, or a carry that failed, is looked at
// again on the next refreshes, TRIES of them at most; the first failure is logged.

import type { BoardDb } from '../adapters/db.ts'
import { dayPredecessors } from '../adapters/mokupilot-day.ts'
import type { Item } from '../core/types.ts'
import type { ThreadsConfig } from '../core/work-threads.ts'
import { carryWatches, type EventSchedule } from './work-threads.ts'

export interface DayWatchCtx {
  db: BoardDb | null
  cfg: ThreadsConfig
  /** The board's items as the last refresh collected them, its devices' among them; null when it failed. */
  items: readonly Item[] | null
  now: number
  /** The tests' day folder and schedule. */
  predecessors?: (session: string) => string[] | null
  schedule?: EventSchedule
  log?: (line: string) => void
}

/** How many refreshes a day's card is looked at again for, about a minute at the default 2 s. */
export const TRIES = 30

/** The web board's tick: called after each refresh; how many watches and fields of threads it moved. */
export function dayWatchTick(): (ctx: DayWatchCtx) => number {
  // One day runs on a device: '' is this one.
  const devices = new Map<string, ReturnType<typeof deviceDay>>()
  return ctx => {
    let moved = 0
    for (const day of ctx.items ?? []) {
      if (!day.day || !day.session) continue
      const device = day.device ?? ''
      const follow = devices.get(device) ?? deviceDay()
      devices.set(device, follow)
      moved += follow(ctx, ctx.items ?? [], day)
    }
    return moved
  }
}

/** One device's day, followed from conversation to conversation. */
function deviceDay(): (ctx: DayWatchCtx, items: readonly Item[], day: Item) => number {
  let seen = ''
  let trying = { key: '', n: 0 }
  return (ctx, items, day) => {
    // A node of an older version does not say what its day follows on from.
    if (day.key === seen || (day.device && !day.dayFrom)) return 0
    if (trying.key !== day.key) trying = { key: day.key, n: 0 }
    if (++trying.n >= TRIES) seen = day.key
    if (!ctx.db) return 0
    const log = ctx.log ?? (() => {})
    try {
      const live = new Set(items.filter(i => i !== day).flatMap(i => [i.key, i.session ?? '']))
      const found = day.device ? day.dayFrom : (ctx.predecessors ?? dayPredecessors)(day.key)
      if (!found) return 0
      seen = day.key
      const from = found.filter(s => !live.has(s))
      if (!from.length) return 0
      const name = day.name || day.key.slice(0, 8)
      const to = { kind: 'session' as const, key: day.key, name }
      const moved = carryWatches(
        { db: ctx.db, cfg: ctx.cfg, actor: to, now: ctx.now, ...(ctx.schedule && { schedule: ctx.schedule }) },
        to,
        from,
      )
      if (moved) log(`day watches: ${moved} watches and thread names moved to ${name}`)
      return moved
    } catch (err) {
      seen = trying.n >= TRIES ? day.key : ''
      if (trying.n === 1) log(`day watches: ${err instanceof Error ? err.message : String(err)}`)
      return 0
    }
  }
}
