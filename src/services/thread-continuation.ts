import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { readCard } from '../adapters/cards.ts'
import type { BoardDb } from '../adapters/db.ts'
import { addEntry, listEntries, removeEntry } from '../adapters/schedule-store.ts'
import { appendEntry, getThread } from '../adapters/work-thread-store.ts'
import { codexUserEcho, isCodexSession } from '../core/codex.ts'
import { parseNodeKey } from '../core/node-key.ts'
import type { ScheduleEntry } from '../core/schedule-rules.ts'
import { isSession, type ThreadEntry, type ThreadHead } from '../core/work-threads.ts'
import type { Deps } from './deps.ts'
import { withThreadsDb } from './work-threads.ts'

export const CONTINUATION_KIND = 'thread-continuation'
export const CONTINUATION_NOTICE = 'thread-continuation-notice'
const OWNER_PARTY = { kind: 'owner' } as const
const CONTINUATION_PROMPT = /^\[board reminder from [^\]\n]+; thread continuation\] /
const TIMEOUT_MS = 30_000
// shortcut: recovery scans the recent rollout tail, enlarge or index it if 2 MiB can accrue within a restart window.
const MAX_RECEIPT_BYTES = 2 << 20

type Phase = 'pending' | 'queued' | 'dispatching' | 'started' | 'missed' | 'cancelled'
type Run = {
  thread: string
  rev: number
  sid: string
  checkpoint: string
  created_at: number
  phase: Phase
  prompt: string | null
  notice: string | null
}

type Ref = { thread: string; rev: number }
const refOf = (entry: ScheduleEntry): Ref | null =>
  entry.kind === CONTINUATION_KIND && typeof entry.thread === 'string' && typeof entry.stateRev === 'number'
    ? { thread: entry.thread, rev: entry.stateRev }
    : null

const sameRun = (entry: ScheduleEntry, run: Ref): boolean => {
  const ref = refOf(entry)
  return ref?.thread === run.thread && ref.rev === run.rev
}

export const isContinuationPrompt = (prompt: unknown): boolean =>
  typeof prompt === 'string' && CONTINUATION_PROMPT.test(prompt)

export function continuationPrompt(entry: ScheduleEntry): string {
  return `[board reminder from ${(entry.from?.name || 'owner').replaceAll(']', ')')}; thread continuation] ${entry.text}`
}

function allowed(head: ThreadHead | null, sid: string): head is ThreadHead {
  return (
    !!head &&
    head.scope === 'local' &&
    head.continueLocal === true &&
    head.status === 'doing' &&
    (head.createdBy.kind === 'owner' || (head.createdBy.kind === 'session' && !parseNodeKey(head.createdBy.key))) &&
    !head.proposed &&
    !head.verify?.run &&
    isSession(head.assignee, sid) &&
    !/^\s*OWNER_STOP\b/m.test(head.state?.text ?? '')
  )
}

/** A fresh native input already took the holder forward, even if that turn later hits an unjournaled limit. */
export function supersedeContinuations(db: BoardDb, sid: string, at: number): void {
  if (db.newer) return
  db.db
    .query(`
    UPDATE thread_continuations SET phase = 'cancelled'
    WHERE sid = ? AND created_at <= ? AND phase IN ('pending', 'queued')
  `)
    .run(sid, at)
}

/** Same revision remains consumed when Stop repeats, even if its scheduler file already went away. */
export function reserveContinuation(db: BoardDb, head: ThreadHead, written: ThreadEntry, sid: string): boolean {
  if (!isCodexSession(sid) || !allowed(head, sid) || !written.set?.state || !isSession(written.author, sid))
    return false
  return (
    db.db
      .query(`
    INSERT INTO thread_continuations (thread, rev, sid, checkpoint, created_at, phase)
    VALUES (?, ?, ?, ?, ?, 'pending')
    ON CONFLICT(thread) DO UPDATE SET rev = excluded.rev, sid = excluded.sid, checkpoint = excluded.checkpoint,
      created_at = excluded.created_at, phase = 'pending', prompt = NULL
    WHERE excluded.rev > thread_continuations.rev
      AND thread_continuations.phase IN ('started', 'missed', 'cancelled') AND thread_continuations.notice IS NULL
  `)
      .run(head.id, written.n, sid, written.set.state, Date.now()).changes > 0
  )
}

function current(db: BoardDb, run: Run, entries: ScheduleEntry[]): ThreadHead | null {
  const head = getThread(db, run.thread)
  const card = readCard(run.sid)
  if (
    !allowed(head, run.sid) ||
    head.state?.text !== run.checkpoint ||
    card?.wait ||
    card?.ask ||
    entries.some(e => e.key === run.sid && !sameRun(e, run))
  )
    return null
  const later = db.db
    .query(`
    SELECT 1 FROM thread_entries WHERE thread = ? AND n > ? AND (
      json_type(fields, '$.state') IS NOT NULL OR json_type(fields, '$.assignee') IS NOT NULL
      OR json_extract(fields, '$.continueLocal') = 0
      OR json_extract(fields, '$.status') IN ('waiting', 'owner', 'done', 'dropped')
    ) LIMIT 1
  `)
    .get(run.thread, run.rev)
  return later ? null : head
}

function phase(db: Pick<BoardDb, 'db'>, run: Run, to: Phase, prompt: string | null = run.prompt) {
  return (
    db.db
      .query(`
    UPDATE thread_continuations SET phase = ?, prompt = ?, created_at = ?
    WHERE thread = ? AND rev = ? AND phase = ?
  `)
      .run(to, prompt, Date.now(), run.thread, run.rev, run.phase).changes > 0
  )
}

function nativeStart(deps: Deps, run: Run): boolean {
  const path = deps.codex.transcriptPath(run.sid)
  const prompt = run.prompt
  if (!path || !prompt) return false
  try {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      const first = Buffer.alloc(Math.min(size, 64 << 10))
      const read = readSync(fd, first, 0, first.length, 0)
      const meta = JSON.parse(first.toString('utf8', 0, read).split('\n', 1)[0] ?? '')
      if (meta.type !== 'session_meta' || meta.payload?.id !== run.sid) return false
      const tail = Buffer.alloc(Math.min(size, MAX_RECEIPT_BYTES))
      const bytes = readSync(fd, tail, 0, tail.length, size - tail.length)
      let startedAt = Number.NaN
      for (const line of tail.toString('utf8', 0, bytes).split('\n').slice(0, -1)) {
        let row: { timestamp?: string; type?: string; payload?: { type?: string } }
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        if (row?.type === 'event_msg') {
          if (row.payload?.type === 'task_started') startedAt = Date.parse(row.timestamp ?? '')
          if (row.payload?.type === 'task_complete') startedAt = Number.NaN
        }
        if (startedAt >= run.created_at && codexUserEcho(line, prompt)) return true
      }
      return false
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/** Scheduler recovery also handles the gap between creating its file and committing 'queued'. */
export function recoverContinuations(deps: Deps, entries: ScheduleEntry[], now: number): void {
  withThreadsDb(false, db => {
    if (!db || db.newer) return
    const runs = db.db
      .query(
        "SELECT * FROM thread_continuations WHERE phase IN ('pending', 'queued', 'dispatching') OR notice IS NOT NULL ORDER BY created_at",
      )
      .all() as Run[]
    for (const run of runs) {
      if (run.phase === 'pending') {
        db.db
          .transaction(() => {
            const live = db.db
              .query('SELECT phase FROM thread_continuations WHERE thread = ? AND rev = ?')
              .get(run.thread, run.rev) as Pick<Run, 'phase'> | null
            if (live?.phase !== 'pending') return
            const liveEntries = listEntries()
            const head = current(db, run, liveEntries)
            if (!head) {
              phase(db, run, 'cancelled')
              return
            }
            let entry = liveEntries.find(e => sameRun(e, run))
            if (!entry) {
              const creator = head.createdBy
              entry = addEntry({
                kind: CONTINUATION_KIND,
                key: run.sid,
                thread: run.thread,
                stateRev: run.rev,
                text: `${head.key} checkpoint rev ${run.rev}. Continue from the saved thread state.`,
                ...(creator.kind === 'session' && { from: { key: creator.key, name: creator.name } }),
                next: now,
                at: now,
                idle: true,
              })
              entries.push(entry)
            }
            phase(db, run, 'queued')
          })
          .immediate()
      } else if (run.phase === 'dispatching') {
        if (nativeStart(deps, run)) phase(db, run, 'started')
        else if (now - run.created_at >= TIMEOUT_MS) missed(db, run, now)
      } else if (run.notice) {
        queueMissedNotice(db, run, entries, now)
      } else if (!entries.some(e => sameRun(e, run))) {
        phase(db, run, 'cancelled')
      }
    }
  })
}

function missed(db: BoardDb, run: Run, now: number): void {
  db.write(JSON.stringify(OWNER_PARTY), tx => {
    if (!phase(tx, run, 'missed')) return
    const head = getThread(db, run.thread)
    if (!head) return
    const creator = head.createdBy.kind === 'session' ? head.createdBy.name : 'Owner'
    const text = `${creator}: no native start for ${head.key} checkpoint rev ${run.rev}.`
    appendEntry(tx, run.thread, {
      at: now,
      author: OWNER_PARTY,
      type: 'system',
      private: true,
      text,
    })
    if (head.createdBy.kind === 'session' && head.createdBy.key !== run.sid)
      tx.db
        .query('UPDATE thread_continuations SET notice = ? WHERE thread = ? AND rev = ?')
        .run(text, run.thread, run.rev)
  })
}

function queueMissedNotice(db: BoardDb, run: Run, entries: ScheduleEntry[], now: number): void {
  db.db
    .transaction(() => {
      const row = db.db
        .query('SELECT notice FROM thread_continuations WHERE thread = ? AND rev = ?')
        .get(run.thread, run.rev) as Pick<Run, 'notice'> | null
      if (!row?.notice) return
      const creator = getThread(db, run.thread)?.createdBy
      if (creator?.kind === 'session' && !parseNodeKey(creator.key)) {
        const queued = listEntries().find(
          e => e.kind === CONTINUATION_NOTICE && e.thread === run.thread && e.stateRev === run.rev,
        )
        const entry =
          queued ??
          addEntry({
            key: creator.key,
            name: creator.name,
            kind: CONTINUATION_NOTICE,
            thread: run.thread,
            stateRev: run.rev,
            text: row.notice,
            next: now,
            at: now,
            idle: true,
            noWake: true,
          })
        if (!entries.some(e => e.id === entry.id)) entries.push(entry)
      }
      db.db.query('UPDATE thread_continuations SET notice = NULL WHERE thread = ? AND rev = ?').run(run.thread, run.rev)
    })
    .immediate()
}

/** A notice cannot dispatch before the transaction that handed it to the scheduler commits. */
export function continuationNoticeReady(entry: ScheduleEntry): boolean {
  if (typeof entry.thread !== 'string' || typeof entry.stateRev !== 'number') return false
  const { thread, stateRev } = entry
  return withThreadsDb(false, db => {
    if (!db || db.newer) return false
    const row = db.db
      .query('SELECT notice FROM thread_continuations WHERE thread = ? AND rev = ?')
      .get(thread, stateRev) as Pick<Run, 'notice'> | null
    return row?.notice == null
  })
}

function withRun<T>(entry: ScheduleEntry, action: (db: BoardDb, run: Run) => T): T | undefined {
  const ref = refOf(entry)
  if (!ref) return
  return withThreadsDb(false, db => {
    if (!db || db.newer) return
    const run = db.db
      .query('SELECT * FROM thread_continuations WHERE thread = ? AND rev = ?')
      .get(ref.thread, ref.rev) as Run | null
    if (run?.sid === entry.key) return action(db, run)
  })
}

/** Guard before wake and again after wake, leaving an uncertain send for native receipt recovery. */
export function continuationReady(entry: ScheduleEntry, entries: ScheduleEntry[], prompt?: string): boolean {
  return (
    withRun(entry, (db, run) =>
      db.db
        .transaction(() => {
          if (
            run.phase !== 'queued' ||
            !db.db
              .query("SELECT 1 FROM thread_continuations WHERE thread = ? AND rev = ? AND phase = 'queued'")
              .get(run.thread, run.rev)
          )
            return false
          if (!current(db, run, entries)) {
            phase(db, run, 'cancelled')
            return false
          }
          return prompt === undefined || phase(db, run, 'dispatching', prompt)
        })
        .immediate(),
    ) ?? false
  )
}

export function settleContinuation(entry: ScheduleEntry, result: 'retry' | 'cancelled' | 'missed'): void {
  withRun(entry, (db, run) => {
    if (result === 'cancelled' && run.phase === 'queued') phase(db, run, 'cancelled')
    if (result === 'missed' && run.phase === 'queued') missed(db, run, Date.now())
    if (run.phase === 'dispatching' && result === 'retry') phase(db, run, 'queued', null)
  })
}

/** Dispatching entries belong to receipt recovery and must never re-enter the send path. */
export function retireContinuation(entry: ScheduleEntry): boolean {
  const phase = withRun(entry, (_db, run) => run.phase)
  if (phase === 'queued') return false
  if (phase === 'pending' || phase === 'dispatching') return true
  removeEntry(entry.id)
  return true
}
