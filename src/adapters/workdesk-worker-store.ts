import type { BoardDb } from './db.ts'

export type WorkerRound = { task_id: number; assignment_id: string; revision: number }
export type RemoteRosterEdit = { device: string; claimedSid: string; check(): WorkerRound | null }

const roundsSchema = `
  CREATE TABLE IF NOT EXISTS workdesk_worker_rounds (
    worker_sid TEXT PRIMARY KEY, task_id INTEGER NOT NULL, assignment_id TEXT NOT NULL, revision INTEGER NOT NULL
  ) STRICT;
`

const schema = `
  CREATE TABLE IF NOT EXISTS workdesk_workers (
    worker_sid TEXT PRIMARY KEY,
    master_sid TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workdesk_workers_master ON workdesk_workers(master_sid);
  CREATE TABLE IF NOT EXISTS workdesk_worker_coverage (master_sid TEXT PRIMARY KEY) STRICT;
`

export function workerRoster(db: BoardDb, master: string): string[] | null {
  if (!db.db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workdesk_worker_coverage'").get())
    return null
  // Read the attestation and its associations in the same statement, including an empty roster.
  const rows = db.db
    .query<{ worker_sid: string | null }, [string]>(
      'SELECT w.worker_sid FROM workdesk_worker_coverage c LEFT JOIN workdesk_workers w ON w.master_sid=c.master_sid WHERE c.master_sid=?',
    )
    .all(master)
  return rows.length ? rows.flatMap(row => row.worker_sid ?? []) : null
}

export function workerRounds(db: BoardDb, master: string): (WorkerRound & { worker_sid: string })[] {
  if (!db.db.query("SELECT 1 FROM sqlite_schema WHERE name='workdesk_worker_rounds'").get()) return []
  return db.db
    .query<WorkerRound & { worker_sid: string }, [string]>(`
    SELECT r.* FROM workdesk_worker_rounds r JOIN workdesk_workers w USING (worker_sid) WHERE w.master_sid=?
  `)
    .all(master)
}

export type WorkerChange = { op: 'link' | 'unlink'; worker: string } | { op: 'complete' | 'incomplete' }

export function changeWorkerRoster(db: BoardDb, master: string, change: WorkerChange, remote?: RemoteRosterEdit): void {
  db.write('workdesk workers', ({ db: sql, journal }) => {
    const round = remote?.check()
    sql.exec(schema)
    if (remote) sql.exec(roundsSchema)
    switch (change.op) {
      case 'link': {
        if (remote) {
          const prior = sql
            .query<{ master_sid: string }, [string]>('SELECT master_sid FROM workdesk_workers WHERE worker_sid=?')
            .get(change.worker)
          if (prior && prior.master_sid !== master) throw new Error('Worker already belongs to another roster')
        }
        sql
          .query(
            'INSERT INTO workdesk_workers VALUES (?, ?) ON CONFLICT(worker_sid) DO UPDATE SET master_sid=excluded.master_sid',
          )
          .run(change.worker, master)
        if (remote) {
          sql.query('DELETE FROM workdesk_worker_rounds WHERE worker_sid=?').run(change.worker)
          if (round)
            sql
              .query('INSERT INTO workdesk_worker_rounds VALUES (?,?,?,?)')
              .run(change.worker, round.task_id, round.assignment_id, round.revision)
        }
        break
      }
      case 'unlink': {
        const removed = sql
          .query('DELETE FROM workdesk_workers WHERE worker_sid=? AND master_sid=?')
          .run(change.worker, master)
        if (remote && removed.changes)
          sql.query('DELETE FROM workdesk_worker_rounds WHERE worker_sid=?').run(change.worker)
        break
      }
      case 'complete':
        sql.query('INSERT OR IGNORE INTO workdesk_worker_coverage VALUES (?)').run(master)
        break
      case 'incomplete':
        sql.query('DELETE FROM workdesk_worker_coverage WHERE master_sid=?').run(master)
        break
    }
    if (remote)
      journal({
        store: 'workdesk workers',
        op: change.op,
        ref: master,
        after: { device: remote.device, claimedSid: remote.claimedSid, ...change, ...(round && { round }) },
      })
  })
}
