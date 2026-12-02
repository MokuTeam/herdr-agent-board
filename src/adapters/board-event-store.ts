import { join } from 'node:path'
import type { ThreadHead } from '../core/work-threads.ts'
import type { WorkdeskEvent } from '../core/workdesk-events.ts'
import { type BoardDb, openDb, type Tx } from './db.ts'
import { MIGRATIONS } from './db-schema.ts'
import { stateDir } from './paths.ts'

export type SessionObservation = {
  sid: string
  pane: string
  terminal: string
  phase: 'running' | 'free' | 'dialog' | 'owner' | 'unknown' | 'exited'
}

export type WorkerReminderBinding = { sid: string; master: string; thread: string; key: string }
export type WorkerReminderObservation = WorkerReminderBinding & {
  phase: 'running' | 'free' | 'sleeping'
}
export type WorkerReminder = WorkerReminderBinding & { id: number; reason: 'free' | 'sleeping' }

type WakeTarget = Pick<SessionObservation, 'sid' | 'pane' | 'terminal'>
type WakeRetry = WakeTarget & { through: number }

export type StageObservation = {
  taskId: number
  assignmentId: string
  revision: number
  stage: string
  startedAt: number
}

type BoardEventType =
  | 'session.dialog'
  | 'session.free'
  | 'session.owner'
  | 'session.exited'
  | 'task.submitted'
  | 'task.stage_overdue'
  | 'service.unavailable'
  | 'service.recovered'
  | 'thread.changed'

type ThreadChange = {
  thread_id: string
  key: string
  ref: string | null
  rev: number
  changed: Partial<Pick<ThreadHead, 'status' | 'summary'> & { state: NonNullable<ThreadHead['state']> | null }>
  at: number
}
type Metadata = Partial<ThreadChange> & {
  session_id?: string
  board_task_id?: number
  source_event_id?: number
  stage_started_at?: number
  service?: string
}
type EventRow = { id: number; type: BoardEventType; created_at: number; metadata: string }
export type BoardEvent = Omit<EventRow, 'metadata'> & Metadata
const EVENT_BATCH = 100
const KEEP_ACKNOWLEDGED = 10_000
const STALE_STAGE = 90 * 60_000
const WAKE_INTERVAL = 60_000
const HEALTH_INTERVAL = 600_000

const EVENT_MIGRATIONS = [
  ...MIGRATIONS.slice(0, 1),
  {
    version: 2,
    store: 'board-events',
    sql: `
      CREATE TABLE IF NOT EXISTS board_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, created_at INTEGER NOT NULL,
        metadata TEXT NOT NULL, decision INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS board_events_decision ON board_events(id) WHERE decision = 1;
      CREATE TABLE IF NOT EXISTS board_event_submissions (
        assignment_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (assignment_id, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS board_event_overdue (
        assignment_id TEXT NOT NULL, revision INTEGER NOT NULL, stage TEXT NOT NULL, started_at INTEGER NOT NULL,
        PRIMARY KEY (assignment_id, revision, stage, started_at)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS board_event_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS board_event_sessions (
        sid TEXT PRIMARY KEY, pane TEXT NOT NULL, terminal TEXT NOT NULL, phase TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS board_event_stages (
        task_id INTEGER PRIMARY KEY, assignment_id TEXT NOT NULL, revision INTEGER NOT NULL,
        stage TEXT NOT NULL, started_at INTEGER NOT NULL, emitted INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `,
  },
  {
    version: 3,
    store: 'board-events',
    sql: `
      CREATE TABLE workdesk_worker_phases (
        sid TEXT PRIMARY KEY, master TEXT NOT NULL, thread TEXT NOT NULL, key TEXT NOT NULL,
        phase TEXT NOT NULL, settled INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE workdesk_worker_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL, master TEXT NOT NULL,
        thread TEXT NOT NULL, key TEXT NOT NULL, reason TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `,
  },
]

/** A separate database so restoring Board content leaves transport and wake receipts intact. */
export const openBoardEventDb = (create = true) =>
  openDb({ path: join(stateDir(), 'board-events.db'), steps: EVENT_MIGRATIONS, create })

export function boardEventStore(db: BoardDb) {
  function get(key: string): string | undefined {
    return db.db.query<{ value: string }, [string]>('SELECT value FROM board_event_state WHERE key = ?').get(key)?.value
  }
  function set({ db: sql }: Tx, key: string, value: string | number): void {
    sql
      .query('INSERT INTO board_event_state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, String(value))
  }
  const number = (key: string) => Number(get(key) ?? 0)
  function retryWake(): WakeRetry | null {
    const saved = get('wake_retry')
    return saved ? (JSON.parse(saved) as WakeRetry) : null
  }
  function event({ db: sql, journal }: Tx, type: BoardEventType, at: number, metadata: Metadata, decision = false) {
    const row = sql
      .query('INSERT INTO board_events(type, created_at, metadata, decision) VALUES (?, ?, ?, ?)')
      .run(type, at, JSON.stringify(metadata), Number(decision))
    journal({ store: 'board-events', op: type, ref: String(row.lastInsertRowid) })
  }
  function read(after: number, decision = false): BoardEvent[] {
    return db.db
      .query<EventRow, [number, number]>(`
      SELECT id,type,created_at,metadata FROM board_events WHERE id > ? ${decision ? 'AND decision = 1' : ''}
      ORDER BY id LIMIT ?
    `)
      .all(after, EVENT_BATCH)
      .map(({ metadata, ...row }) => ({ ...row, ...JSON.parse(metadata) }))
  }
  return {
    read,
    publishThreadChanges(content: BoardDb) {
      const rows = content.db
        .query<{ seq: number; at: number; metadata: string }, [number]>(
          'SELECT seq, at, metadata FROM thread_event_outbox ORDER BY seq LIMIT ?',
        )
        .all(EVENT_BATCH)
      const last = rows.at(-1)
      if (!last) return
      const key = 'thread_outbox'
      db.write('board-events', tx => {
        const cursor = number(key)
        if (last.seq <= cursor) return
        for (const row of rows)
          if (row.seq > cursor) event(tx, 'thread.changed', row.at, JSON.parse(row.metadata) as ThreadChange)
        set(tx, key, last.seq)
      })
      // A retry after the feed commit sees the saved cursor and only cleans up the outbox.
      content.write('board-events', tx => tx.db.query('DELETE FROM thread_event_outbox WHERE seq <= ?').run(last.seq))
    },
    replayFloor: () => number('replay_floor'),
    readerCursor: () => number('reader_ack'),
    highWater: () =>
      db.db.query<{ id: number }, []>('SELECT COALESCE(MAX(id),0) AS id FROM board_events').get()?.id ?? 0,
    cursor(source: string) {
      const key = `source:${source}`
      return {
        read: () => number(key),
        commit(value: WorkdeskEvent, publish = true) {
          db.write('board-events', tx => {
            if (value.id <= number(key)) return
            if (publish && value.type === 'task.reported' && value.status === 'done') {
              const first = tx.db
                .query('INSERT OR IGNORE INTO board_event_submissions VALUES (?, ?)')
                .run(value.assignment_id, value.revision)
              if (first.changes)
                event(
                  tx,
                  'task.submitted',
                  value.created_at,
                  { board_task_id: value.board_task_id, source_event_id: value.id },
                  true,
                )
            }
            set(tx, key, value.id)
          })
        },
        reset() {
          db.write('board-events', tx => set(tx, key, 0))
        },
      }
    },
    health(service: string, healthy: boolean, at: number) {
      const key = `health:${service}`
      const value = healthy ? 'up' : 'down'
      if (get(key) === value) return
      db.write('board-events', tx => {
        const last = get(key)
        if (last === value) return
        set(tx, key, value)
        const incident = `${key}:incident`
        if (!healthy && (!get(incident) || at - number(incident) >= HEALTH_INTERVAL)) {
          set(tx, incident, at)
          event(tx, 'service.unavailable', at, { service }, true)
        } else if (healthy && last === 'down') {
          event(tx, 'service.recovered', at, { service })
        }
      })
    },
    sessions(current: readonly SessionObservation[], departed: ReadonlySet<string>, at: number) {
      const rows = () => db.db.query<SessionObservation, []>('SELECT * FROM board_event_sessions').all()
      const bySid = new Map(current.map(item => [item.sid, item]))
      const changed = (old: SessionObservation | undefined, item: SessionObservation): boolean =>
        !old || old.phase !== item.phase || old.pane !== item.pane || old.terminal !== item.terminal
      const differences = (previous: SessionObservation[]) => {
        const before = new Map(previous.map(item => [item.sid, item]))
        return [
          ...current.filter(item => item.phase !== 'unknown' && changed(before.get(item.sid), item)),
          ...previous
            .filter(item => item.phase !== 'exited' && !bySid.has(item.sid) && departed.has(item.sid))
            .map(item => ({ ...item, phase: 'exited' as const })),
        ]
      }
      if (!differences(rows()).length) return
      db.write('board-events', tx => {
        const previous = rows()
        const before = new Map(previous.map(item => [item.sid, item]))
        for (const item of differences(previous)) {
          const old = before.get(item.sid)
          tx.db
            .query(`INSERT INTO board_event_sessions VALUES (?, ?, ?, ?) ON CONFLICT(sid)
            DO UPDATE SET pane=excluded.pane,terminal=excluded.terminal,phase=excluded.phase`)
            .run(item.sid, item.pane, item.terminal, item.phase)
          if (old?.phase === item.phase || item.phase === 'unknown') continue
          const metadata = { session_id: item.sid }
          if (item.phase === 'dialog') event(tx, 'session.dialog', at, metadata, true)
          if (item.phase === 'owner') event(tx, 'session.owner', at, metadata)
          if (item.phase === 'exited') event(tx, 'session.exited', at, metadata)
          if (item.phase === 'free' && old && old.phase !== 'unknown' && old.phase !== 'exited')
            event(tx, 'session.free', at, metadata)
        }
      })
    },
    workerTransitions(current: readonly WorkerReminderObservation[]) {
      const find = db.db.query<WorkerReminderObservation & { settled: number }, [string]>(
        'SELECT * FROM workdesk_worker_phases WHERE sid = ?',
      )
      const same = (old: WorkerReminderBinding | null, item: WorkerReminderBinding) =>
        old?.master === item.master && old.thread === item.thread && old.key === item.key
      if (
        !current.some(item => {
          const old = find.get(item.sid)
          return !same(old, item) || old?.phase !== item.phase
        })
      )
        return
      db.write('Workdesk worker transitions', ({ db: sql }) => {
        for (const item of current) {
          const { sid, master, thread, key, phase } = item
          const saved = find.get(sid)
          const old = same(saved, item) ? saved : null
          if (old?.phase === phase) continue
          const remind = old && !old.settled && (phase === 'sleeping' || (phase === 'free' && old.phase === 'running'))
          const settled = phase !== 'running' && !!(remind || old?.settled)
          sql
            .query(`INSERT INTO workdesk_worker_phases VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(sid) DO UPDATE SET master=excluded.master,thread=excluded.thread,
            key=excluded.key,phase=excluded.phase,settled=excluded.settled`)
            .run(sid, master, thread, key, phase, Number(settled))
          if (remind)
            sql
              .query('INSERT INTO workdesk_worker_reminders (sid, master, thread, key, reason) VALUES (?, ?, ?, ?, ?)')
              .run(sid, master, thread, key, phase)
        }
      })
    },
    pendingWorkerReminders(): WorkerReminder[] {
      return db.db
        .query<WorkerReminder, []>(
          'SELECT id, sid, master, thread, key, reason FROM workdesk_worker_reminders WHERE reserved = 0 ORDER BY id',
        )
        .all()
    },
    reserveWorkerReminder(id: number): boolean {
      // Consume the attempt before prompting. An interrupted send has an uncertain outcome.
      return db.write(
        'Workdesk worker reminder',
        ({ db: sql }) =>
          !!sql.query('UPDATE workdesk_worker_reminders SET reserved = 1 WHERE id = ? AND reserved = 0').run(id)
            .changes,
      )
    },
    finishWorkerReminder(id: number, retry = false) {
      db.write('Workdesk worker reminder', ({ db: sql }) => {
        if (retry) sql.query('UPDATE workdesk_worker_reminders SET reserved = 0 WHERE id = ?').run(id)
        else sql.query('DELETE FROM workdesk_worker_reminders WHERE id = ?').run(id)
      })
    },
    trackedSessions: () =>
      db.db.query<SessionObservation, []>("SELECT * FROM board_event_sessions WHERE phase != 'exited'").all(),
    stages(snapshot: readonly StageObservation[]) {
      db.write('board-events', ({ db: sql }) => {
        const active = new Set(snapshot.map(row => row.taskId))
        const old = sql.query<{ task_id: number }, []>('SELECT task_id FROM board_event_stages').all()
        const remove = sql.query('DELETE FROM board_event_stages WHERE task_id = ?')
        for (const row of old) if (!active.has(row.task_id)) remove.run(row.task_id)
        const upsert = sql.query(`INSERT INTO board_event_stages(task_id,assignment_id,revision,stage,started_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET assignment_id=excluded.assignment_id,
          revision=excluded.revision,stage=excluded.stage,started_at=excluded.started_at,emitted=0
          WHERE assignment_id != excluded.assignment_id OR revision != excluded.revision OR
                stage != excluded.stage OR started_at != excluded.started_at`)
        for (const row of snapshot) upsert.run(row.taskId, row.assignmentId, row.revision, row.stage, row.startedAt)
      })
    },
    nextStageAt(): number | null {
      const oldest = db.db
        .query<{ at: number | null }, []>('SELECT MIN(started_at) AS at FROM board_event_stages WHERE emitted=0')
        .get()?.at
      return oldest == null ? null : oldest + STALE_STAGE
    },
    expireStages(at: number) {
      db.write('board-events', tx => {
        const due = tx.db
          .query<
            { task_id: number; assignment_id: string; revision: number; stage: string; started_at: number },
            [number]
          >(
            `UPDATE board_event_stages SET emitted=1 WHERE emitted=0 AND started_at <= ?
             RETURNING task_id,assignment_id,revision,stage,started_at`,
          )
          .all(at - STALE_STAGE)
        const mark = tx.db.query('INSERT OR IGNORE INTO board_event_overdue VALUES (?, ?, ?, ?)')
        for (const row of due) {
          if (mark.run(row.assignment_id, row.revision, row.stage, row.started_at).changes)
            event(tx, 'task.stage_overdue', at, { board_task_id: row.task_id, stage_started_at: row.started_at }, true)
        }
      })
    },
    pendingWake(at: number): BoardEvent[] {
      if (at < number('wake_at') + WAKE_INTERVAL) return []
      const retry = retryWake()
      const rows = read(number('wake_cursor'), true)
      return retry ? rows.filter(row => row.id <= retry.through) : rows
    },
    reserveWake(rows: readonly BoardEvent[], at: number, target: WakeTarget): number | null {
      const first = rows[0]
      const last = rows.at(-1)
      if (!first || !last) return null
      // A crash during dispatch has an uncertain outcome. Consume the attempt before
      // calling herdr and leave the event available in the feed.
      return db.write('board-events', tx => {
        const previous = number('wake_cursor')
        if (first.id <= previous || at < number('wake_at') + WAKE_INTERVAL) return null
        const retry = retryWake()
        if (retry && retry.through !== last.id) return null
        set(tx, 'wake_cursor', last.id)
        set(tx, 'wake_at', at)
        if (retry) {
          set(tx, 'wake_retry', '')
          if (retry.sid !== target.sid || retry.pane !== target.pane || retry.terminal !== target.terminal) return null
        }
        return previous
      })
    },
    deferWake(id: number, previous: number, at: number, target: WakeTarget): void {
      db.write('board-events', tx => {
        if (number('wake_cursor') !== id || number('wake_at') !== at) return
        set(tx, 'wake_cursor', previous)
        set(
          tx,
          'wake_retry',
          JSON.stringify({
            through: id,
            sid: target.sid,
            pane: target.pane,
            terminal: target.terminal,
          }),
        )
      })
    },
    ack(id: number, wakeEnabled = false): boolean {
      return db.write('board-events', tx => {
        const high =
          tx.db.query<{ id: number }, []>('SELECT COALESCE(MAX(id),0) AS id FROM board_events').get()?.id ?? 0
        if (id > high) return false
        set(tx, 'reader_ack', Math.max(number('reader_ack'), id))
        const acknowledged = Math.max(0, number('reader_ack') - KEEP_ACKNOWLEDGED)
        const wake =
          wakeEnabled || retryWake()
            ? tx.db
                .query<{ id: number | null }, [number]>(
                  'SELECT MIN(id) AS id FROM board_events WHERE decision = 1 AND id > ?',
                )
                .get(number('wake_cursor'))?.id
            : null
        const keepFrom = wake == null ? acknowledged : Math.min(acknowledged, wake - 1)
        if (keepFrom > number('replay_floor')) {
          tx.db.query('DELETE FROM board_events WHERE id <= ?').run(keepFrom)
          set(tx, 'replay_floor', keepFrom)
        }
        return true
      })
    },
  }
}
