import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, updateJson } from '../adapters/json-store.ts'
import { stateDir } from '../adapters/paths.ts'
import { addEntry } from '../adapters/schedule-store.ts'
import { entriesAfter, listThreads, threadsRev } from '../adapters/work-thread-store.ts'
import { isSession } from '../core/work-threads.ts'
import { withThreadsDb } from './work-threads.ts'

type Turn = { assignee: string; since: number; queued?: string[] }
const isTurn = (value: unknown): value is Turn =>
  isRecord(value) &&
  typeof value.assignee === 'string' &&
  typeof value.since === 'number' &&
  (value.queued === undefined || (Array.isArray(value.queued) && value.queued.every(id => typeof id === 'string')))

const turnsDir = () => join(stateDir(), 'thread-turns')
const turnFile = (sid: string) => join(turnsDir(), `${createHash('sha256').update(sid).digest('hex')}.json`)

/** Use the local entry sequence so a report in the same millisecond still counts. */
export function beginThreadTurn(sid: string, assignee: string): void {
  mkdirSync(turnsDir(), { recursive: true })
  updateJson(turnFile(sid), () => ({ assignee, since: withThreadsDb(false, db => (db ? threadsRev(db) : 0)) }), isTurn)
}

export function stopThreadTurn(sid: string, assignee: string): void {
  const file = turnFile(sid)
  if (!existsSync(file)) return
  updateJson(
    file,
    turn => {
      if (turn?.assignee !== assignee) return

      // The turn file lock serializes duplicate Stop calls even after the scheduler takes the reminder.
      const queued = new Set(turn.queued)
      let retry = false
      withThreadsDb(false, db => {
        if (!db) return
        const reported = new Set(
          entriesAfter(db, turn.since)
            .filter(entry => entry.type !== 'system' && isSession(entry.author, assignee))
            .map(entry => entry.thread),
        )
        const now = Date.now()
        for (const head of listThreads(db, { status: 'doing' })) {
          const holder = head.createdBy
          if (
            !isSession(head.assignee, assignee) ||
            holder.kind !== 'session' ||
            holder.key === assignee ||
            reported.has(head.id) ||
            queued.has(head.id)
          )
            continue
          // shortcut: a process killed between enqueue and saving the turn can repeat a reminder;
          // use an outbox in the same store if crash-safe delivery becomes necessary.
          try {
            addEntry({
              key: holder.key,
              name: holder.name,
              text: `${head.key}: the assignee stopped without posting a thread update.`,
              at: now,
              next: now,
              idle: true,
              by: 'thread-stop',
              from: { key: 'thread-stop', name: 'thread stop' },
            })
            queued.add(head.id)
          } catch {
            retry = true
          }
        }
      })
      return retry ? { ...turn, queued: [...queued] } : null
    },
    isTurn,
  )
}
