// The bridge's store (#384, design 3.2): one SQLite file in the state directory, WAL. Nothing here
// reads a clock: every write is told the time, so tests keep their own. Message text lives in
// `messages` for KEEP_DAYS at most and KEEP_PER_THREAD per thread (prune); the log never has it.
import { Database } from 'bun:sqlite'
import type { FileRef } from '../../src/core/team.ts'
import type { HandedFile, Location } from './protocol.ts'

/** The host assistant's hub topic, whichever topic that is: a thread bound nowhere else is read there. */
export const INBOX: Location = 'host:inbox'

export const KEEP_DAYS = 7
export const KEEP_PER_THREAD = 200
const DAY = 24 * 3600_000

export type PinStatus = 'trusted' | 'changed'
export interface Pin {
  name: string
  peer: string
  status: PinStatus
  /** A changed pin: the key the hub shows under that name now. */
  seen: string | null
  at: number
}

export interface Thread {
  /** The board's form: `<peer>/<id>` in a pair, `team/<id>` for the team. */
  key: string
  scope: string
  id: string
  title: string | null
  /** A channel's members (peer ids), as the first copy named them. */
  members: string[] | null
  /** Who started it: a peer id, or `self` for the bridge. */
  by: string
  createdAt: number
  /** Where its messages go; null for the inbox. */
  location: Location | null
  /** The run of agent messages in a row (design 5.4), and whether the owner heard of its pause. */
  run: number
  pauseTold: boolean
  /** The newest message in it that was handed to a location. */
  lastAt: number
}

/** `fetching`: its file is still on the hub (#389); it is routed once that is settled. */
export type MessageState = 'batched' | 'delivered' | 'read' | 'dropped' | 'held' | 'sent' | 'fetching'

/** A message's file and what came of it: `path` when its bytes are here, `why` when they never will be. */
export interface MessageFile {
  /** In: how to fetch and open it. */
  ref?: FileRef
  /** Unknown until its metadata is opened. */
  name?: string
  size?: number
  path?: string
  why?: string
}
export interface StoredMessage {
  id: string
  thread: string
  dir: 'in' | 'out'
  /** The sender (in) or the recipient (out). */
  peer: string
  name: string
  via: string | null
  agent: string | null
  text: string
  replyTo: string | null
  ts: string
  at: number
  state: MessageState
  location: Location | null
  file?: MessageFile
}

/** `uploading`: it waits for its file to be on the hub, and is not sent before (#389). */
export type OutState = 'uploading' | 'queued' | 'delivered' | 'acked' | 'expired' | 'refused'
export interface OutItem {
  id: string
  to: string
  env: string
  state: OutState
  at: number
}

/** What a peer was last told about this assistant's places, and how that message fared. */
export interface Directory {
  peer: string
  /** `directoryMark` of the list in message `id`. */
  mark: string
  id: string
  state: 'sent' | 'queued' | 'acked' | 'expired'
  at: number
  /** How many times in a row the peer let one expire (a board without agent directories does). */
  misses: number
}

/** A sealed file on its way to the hub, and the message in the outbox that waits for it. */
export interface UploadRow {
  blob: string
  msg: string
  to: string
  hash: string
  /** The sealed bytes. */
  path: string
}

/** A trusted peer's box key: the first one it showed; a different one later is `changed` until the peer is trusted again. */
export interface BoxPin {
  key: string
  status: 'trusted' | 'changed'
}

export type JobKind = 'deliver' | 'schedule' | 'notice'
/** Something for the module, sent until it confirms. */
export interface Job {
  id: string
  kind: JobKind
  location: Location
  trigger: 0 | 1
  text: string
  /** deliver: not before (the wake gap); schedule: the time the row is due. */
  due: number
  createdAt: number
  confirmedAt: number | null
  /** The files `text` names by their path. */
  files?: HandedFile[]
  /** The message a deliver job brings, so a thread that moves takes it along. */
  message?: string | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pins (name TEXT PRIMARY KEY, peer TEXT NOT NULL, status TEXT NOT NULL, seen TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS threads (key TEXT PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, title TEXT, members TEXT,
  by TEXT NOT NULL, created_at INTEGER NOT NULL, location TEXT, run INTEGER NOT NULL DEFAULT 0,
  pause_told INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, thread TEXT NOT NULL, dir TEXT NOT NULL, peer TEXT NOT NULL,
  name TEXT NOT NULL, via TEXT, agent TEXT, text TEXT NOT NULL, reply_to TEXT, ts TEXT NOT NULL, at INTEGER NOT NULL,
  state TEXT NOT NULL, location TEXT);
CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread, at);
CREATE INDEX IF NOT EXISTS messages_state ON messages (state, location);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, to_peer TEXT NOT NULL, env TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, location TEXT NOT NULL, trigger INTEGER NOT NULL,
  text TEXT NOT NULL, due INTEGER NOT NULL, created_at INTEGER NOT NULL, confirmed_at INTEGER, message TEXT);
CREATE INDEX IF NOT EXISTS jobs_open ON jobs (confirmed_at, due);
CREATE TABLE IF NOT EXISTS refusals (peer TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS told (what TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS directories (peer TEXT PRIMARY KEY, mark TEXT NOT NULL, id TEXT NOT NULL,
  state TEXT NOT NULL, at INTEGER NOT NULL, misses INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS uploads (blob TEXT PRIMARY KEY, msg TEXT NOT NULL, to_peer TEXT NOT NULL, hash TEXT NOT NULL, path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS boxes (peer TEXT PRIMARY KEY, key TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS arrivals (message TEXT NOT NULL, location TEXT NOT NULL, PRIMARY KEY (message, location));
`
/** Columns newer than their table: added to a store made before them. */
const ADDED = [
  { table: 'messages', column: 'file' },
  { table: 'jobs', column: 'files' },
  { table: 'jobs', column: 'message' },
]

type Row = Record<string, string | number | null>

const toThread = (r: Row): Thread => ({
  key: String(r.key),
  scope: String(r.scope),
  id: String(r.id),
  title: r.title === null ? null : String(r.title),
  members: typeof r.members === 'string' ? (JSON.parse(r.members) as string[]) : null,
  by: String(r.by),
  createdAt: Number(r.created_at),
  location: r.location === null ? null : (String(r.location) as Location),
  run: Number(r.run),
  pauseTold: Number(r.pause_told) === 1,
  lastAt: Number(r.last_at),
})

const toMessage = (r: Row): StoredMessage => ({
  id: String(r.id),
  thread: String(r.thread),
  dir: r.dir === 'out' ? 'out' : 'in',
  peer: String(r.peer),
  name: String(r.name),
  via: r.via === null ? null : String(r.via),
  agent: r.agent === null ? null : String(r.agent),
  text: String(r.text),
  replyTo: r.reply_to === null ? null : String(r.reply_to),
  ts: String(r.ts),
  at: Number(r.at),
  state: String(r.state) as MessageState,
  location: r.location === null ? null : (String(r.location) as Location),
  ...(typeof r.file === 'string' ? { file: JSON.parse(r.file) as MessageFile } : {}),
})

const toJob = (r: Row): Job => ({
  id: String(r.id),
  kind: String(r.kind) as JobKind,
  location: String(r.location) as Location,
  trigger: Number(r.trigger) === 1 ? 1 : 0,
  text: String(r.text),
  due: Number(r.due),
  createdAt: Number(r.created_at),
  confirmedAt: r.confirmed_at === null ? null : Number(r.confirmed_at),
  ...(typeof r.files === 'string' ? { files: JSON.parse(r.files) as HandedFile[] } : {}),
  message: r.message == null ? null : String(r.message),
})

const toDirectory = (r: Row): Directory => ({
  peer: String(r.peer),
  mark: String(r.mark),
  id: String(r.id),
  state: String(r.state) as Directory['state'],
  at: Number(r.at),
  misses: Number(r.misses),
})

export type Store = ReturnType<typeof openStore>

export function openStore(path: string) {
  const db = new Database(path, { create: true, strict: true })
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA secure_delete = ON')
  const columns = (table: string): string[] =>
    (db.query(`PRAGMA table_info(${table})`).all() as Row[]).map(c => String(c.name))
  db.transaction(() => {
    // A store of before `arrivals`: what it handed over counts as having come where it is now.
    const older = columns('messages').length > 0 && columns('arrivals').length === 0
    db.exec(SCHEMA)
    if (older)
      db.exec(
        `INSERT INTO arrivals (message, location) SELECT id, location FROM messages
         WHERE dir = 'in' AND location IS NOT NULL AND state IN ('delivered', 'read', 'batched')`,
      )
    for (const { table, column } of ADDED)
      if (!columns(table).includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
  })()

  const all = (sql: string, ...args: (string | number | null)[]): Row[] => db.query(sql).all(...args) as Row[]
  const one = (sql: string, ...args: (string | number | null)[]): Row | null =>
    (db.query(sql).get(...args) as Row | null) ?? null
  const run = (sql: string, ...args: (string | number | null)[]): number => db.query(sql).run(...args).changes
  const arrive = (message: string, location: Location): void =>
    void run('INSERT OR IGNORE INTO arrivals (message, location) VALUES (?, ?)', message, location)

  return {
    close: () => db.close(),

    // ---- pins
    pins: (): Pin[] =>
      all('SELECT * FROM pins ORDER BY name').map(r => ({
        name: String(r.name),
        peer: String(r.peer),
        status: r.status === 'changed' ? 'changed' : 'trusted',
        seen: r.seen === null ? null : String(r.seen),
        at: Number(r.at),
      })),
    pin: (name: string, peer: string, at: number): void => {
      run(
        `INSERT INTO pins (name, peer, status, seen, at) VALUES (?, ?, 'trusted', NULL, ?)
         ON CONFLICT(name) DO UPDATE SET peer = excluded.peer, status = 'trusted', seen = NULL, at = excluded.at`,
        name,
        peer,
        at,
      )
    },
    markChanged: (name: string, seen: string, at: number): boolean =>
      run(
        `UPDATE pins SET status = 'changed', seen = ?, at = ? WHERE name = ? AND (status = 'trusted' OR seen IS NOT ?)`,
        seen,
        at,
        name,
        seen,
      ) > 0,
    unpin: (name: string): void => void run('DELETE FROM pins WHERE name = ?', name),

    // ---- threads
    thread: (key: string): Thread | null => {
      const r = one('SELECT * FROM threads WHERE key = ?', key)
      return r ? toThread(r) : null
    },
    threads: (): Thread[] => all('SELECT * FROM threads ORDER BY last_at DESC').map(toThread),
    addThread: (t: Omit<Thread, 'run' | 'pauseTold' | 'lastAt'>): boolean =>
      run(
        `INSERT OR IGNORE INTO threads (key, scope, id, title, members, by, created_at, location) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        t.key,
        t.scope,
        t.id,
        t.title,
        t.members ? JSON.stringify(t.members) : null,
        t.by,
        t.createdAt,
        t.location,
      ) > 0,
    setRun: (key: string, n: number, pauseTold: boolean): void =>
      void run('UPDATE threads SET run = ?, pause_told = ? WHERE key = ?', n, pauseTold ? 1 : 0, key),
    touchThread: (key: string, at: number): void =>
      void run('UPDATE threads SET last_at = MAX(last_at, ?) WHERE key = ?', at, key),
    /**
     * Moves a thread and what is kept of it, so its unread messages are read at the new place. A
     * delivery the module was not given yet (its id is not in `gone`) goes along, and so came there.
     */
    bind: (key: string, location: Location, gone: ReadonlySet<string> = new Set()): void =>
      db.transaction(() => {
        const waiting = all(
          `SELECT j.* FROM jobs j JOIN messages m ON m.id = j.message
           WHERE j.kind = 'deliver' AND j.confirmed_at IS NULL AND m.thread = ?`,
          key,
        ).map(toJob)
        for (const j of waiting) {
          if (gone.has(j.id) || !j.message || j.location === location) continue
          run('UPDATE jobs SET location = ? WHERE id = ?', location, j.id)
          run('DELETE FROM arrivals WHERE message = ? AND location = ?', j.message, j.location)
          arrive(j.message, location)
        }
        run('UPDATE threads SET location = ? WHERE key = ?', location === INBOX ? null : location, key)
        run(
          `UPDATE messages SET location = ? WHERE thread = ? AND dir = 'in' AND state IN ('held', 'fetching', 'batched', 'delivered', 'read')`,
          location,
          key,
        )
      })(),
    /** Every place something is kept for. */
    locations: (): Location[] =>
      all(
        `SELECT location FROM threads WHERE location IS NOT NULL
         UNION SELECT location FROM messages WHERE location IS NOT NULL
         UNION SELECT location FROM jobs WHERE confirmed_at IS NULL`,
      ).map(r => String(r.location) as Location),
    /** All that is kept for one place is for another now: the place got its real name. */
    relocate: (from: Location, to: Location): void =>
      db.transaction(() => {
        run('UPDATE threads SET location = ? WHERE location = ?', to === INBOX ? null : to, from)
        run('UPDATE messages SET location = ? WHERE location = ?', to, from)
        run('UPDATE jobs SET location = ? WHERE location = ?', to, from)
        run('UPDATE OR REPLACE arrivals SET location = ? WHERE location = ?', to, from)
      })(),
    /** How many messages of a thread wait for a read. */
    waiting: (key: string): number =>
      Number(one(`SELECT COUNT(*) AS n FROM messages WHERE thread = ? AND state = 'batched'`, key)?.n ?? 0),

    // ---- messages
    hasMessage: (id: string): boolean => one('SELECT 1 AS x FROM messages WHERE id = ?', id) !== null,
    message: (id: string): StoredMessage | null => {
      const r = one('SELECT * FROM messages WHERE id = ?', id)
      return r ? toMessage(r) : null
    },
    addMessage: (m: StoredMessage): boolean =>
      run(
        `INSERT OR IGNORE INTO messages (id, thread, dir, peer, name, via, agent, text, reply_to, ts, at, state, location, file)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.id,
        m.thread,
        m.dir,
        m.peer,
        m.name,
        m.via,
        m.agent,
        m.text,
        m.replyTo,
        m.ts,
        m.at,
        m.state,
        m.location,
        m.file ? JSON.stringify(m.file) : null,
      ) > 0,
    setState: (id: string, state: MessageState): void =>
      void run('UPDATE messages SET state = ? WHERE id = ?', state, id),
    setFile: (id: string, file: MessageFile): void =>
      void run('UPDATE messages SET file = ? WHERE id = ?', JSON.stringify(file), id),
    /** Messages in one of the states for a location (all locations when null), oldest first. */
    byState: (states: MessageState[], location: Location | null): StoredMessage[] => {
      const marks = states.map(() => '?').join(', ')
      return (
        location === null
          ? all(`SELECT * FROM messages WHERE state IN (${marks}) ORDER BY at, rowid`, ...states)
          : all(
              `SELECT * FROM messages WHERE state IN (${marks}) AND location = ? ORDER BY at, rowid`,
              ...states,
              location,
            )
      ).map(toMessage)
    },
    /** A message whose id starts with `ref` (8 or more characters), when exactly one does. */
    messageByRef: (ref: string): StoredMessage | null => {
      if (!/^[0-9a-f-]{8,36}$/i.test(ref)) return null
      const rows = all('SELECT * FROM messages WHERE id LIKE ? LIMIT 2', `${ref.toLowerCase()}%`)
      return rows.length === 1 && rows[0] ? toMessage(rows[0]) : null
    },
    /** A message was handed to a place (a wake, a batch or a read there). */
    arrive,
    /**
     * The newest inbound message a place got itself (its thread is where a reply without one goes).
     * One that came along with a moved thread was never shown there, so it does not count.
     */
    newestIn: (location: Location): StoredMessage | null => {
      const r = one(
        `SELECT m.* FROM messages m JOIN arrivals a ON a.message = m.id
         WHERE a.location = ? AND m.dir = 'in' AND m.state IN ('delivered', 'read', 'batched')
         ORDER BY m.at DESC, m.rowid DESC LIMIT 1`,
        location,
      )
      return r ? toMessage(r) : null
    },
    /** A thread's last inbound messages, oldest first. */
    lastIn: (key: string, n: number): StoredMessage[] =>
      all(
        `SELECT * FROM messages WHERE thread = ? AND dir = 'in' AND state IN ('delivered', 'read') ORDER BY at DESC, rowid DESC LIMIT ?`,
        key,
        n,
      )
        .map(toMessage)
        .reverse(),
    /** Outbound posts of the last `ms` (for the limits), optionally to one peer or from one location. */
    sentSince: (since: number, filter: { peer?: string; location?: Location; thread?: string } = {}): StoredMessage[] =>
      all(
        `SELECT * FROM messages WHERE dir = 'out' AND at >= ?
           AND (? IS NULL OR peer = ?) AND (? IS NULL OR location = ?) AND (? IS NULL OR thread = ?)`,
        since,
        filter.peer ?? null,
        filter.peer ?? null,
        filter.location ?? null,
        filter.location ?? null,
        filter.thread ?? null,
        filter.thread ?? null,
      ).map(toMessage),
    /** Routed/sent messages of a thread (oldest first: via and receive/send time), for the loop window. */
    threadRunEntries: (thread: string, includeId?: string): { via: string | undefined; ts: number }[] =>
      all(
        `SELECT via, at FROM messages WHERE thread = ? AND (state IN ('batched', 'delivered', 'read', 'sent') OR id = ?) ORDER BY at, rowid`,
        thread,
        includeId ?? '',
      ).map(r => ({ via: r.via === null ? undefined : String(r.via), ts: Number(r.at) })),

    // ---- outbox
    addOut: (o: OutItem): void =>
      void run(
        'INSERT OR IGNORE INTO outbox (id, to_peer, env, state, at) VALUES (?, ?, ?, ?, ?)',
        o.id,
        o.to,
        o.env,
        o.state,
        o.at,
      ),
    out: (id: string): OutItem | null => {
      const r = one('SELECT * FROM outbox WHERE id = ?', id)
      return r
        ? {
            id: String(r.id),
            to: String(r.to_peer),
            env: String(r.env),
            state: String(r.state) as OutState,
            at: Number(r.at),
          }
        : null
    },
    unsettled: (): OutItem[] =>
      all(`SELECT * FROM outbox WHERE state IN ('queued', 'delivered') ORDER BY at, rowid`).map(r => ({
        id: String(r.id),
        to: String(r.to_peer),
        env: String(r.env),
        state: String(r.state) as OutState,
        at: Number(r.at),
      })),
    setOut: (id: string, state: OutState, at: number): void =>
      void run('UPDATE outbox SET state = ?, at = ? WHERE id = ?', state, at, id),

    // ---- files (#389)
    addUpload: (u: UploadRow): void =>
      void run(
        'INSERT INTO uploads (blob, msg, to_peer, hash, path) VALUES (?, ?, ?, ?, ?)',
        u.blob,
        u.msg,
        u.to,
        u.hash,
        u.path,
      ),
    uploads: (): UploadRow[] =>
      all('SELECT * FROM uploads ORDER BY rowid').map(r => ({
        blob: String(r.blob),
        msg: String(r.msg),
        to: String(r.to_peer),
        hash: String(r.hash),
        path: String(r.path),
      })),
    endUpload: (blob: string): void => void run('DELETE FROM uploads WHERE blob = ?', blob),
    box: (peer: string): BoxPin | null => {
      const r = one('SELECT * FROM boxes WHERE peer = ?', peer)
      return r ? { key: String(r.key), status: r.status === 'trusted' ? 'trusted' : 'changed' } : null
    },
    /** Takes a peer's box key: pins the first; true when it is not the pinned one. */
    seeBox: (peer: string, key: string): boolean => {
      run(`INSERT OR IGNORE INTO boxes (peer, key, status) VALUES (?, ?, 'trusted')`, peer, key)
      return (
        run(`UPDATE boxes SET status = 'changed' WHERE peer = ? AND key <> ? AND status = 'trusted'`, peer, key) > 0
      )
    },
    unbox: (peer: string): void => void run('DELETE FROM boxes WHERE peer = ?', peer),

    // ---- jobs for the module
    addJob: (j: Omit<Job, 'confirmedAt'>): boolean =>
      run(
        `INSERT OR IGNORE INTO jobs (id, kind, location, trigger, text, due, created_at, files, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        j.id,
        j.kind,
        j.location,
        j.trigger,
        j.text,
        j.due,
        j.createdAt,
        j.files?.length ? JSON.stringify(j.files) : null,
        j.message ?? null,
      ) > 0,
    openJobs: (): Job[] => all('SELECT * FROM jobs WHERE confirmed_at IS NULL ORDER BY created_at, rowid').map(toJob),
    confirm: (id: string, at: number): boolean =>
      run('UPDATE jobs SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL', at, id) > 0,
    /** The schedule job for a location that is still ahead (due after `now`), if any. */
    pendingSchedule: (location: Location, now: number): Job | null => {
      const r = one(
        `SELECT * FROM jobs WHERE kind = 'schedule' AND location = ? AND due > ? ORDER BY due LIMIT 1`,
        location,
        now,
      )
      return r ? toJob(r) : null
    },
    /** Wakes caused since `since`: deliver jobs with trigger 1 that share a location and a due time are one. */
    wakesSince: (since: number): number =>
      Number(
        one(
          `SELECT COUNT(*) AS n FROM (SELECT DISTINCT location, due FROM jobs WHERE kind = 'deliver' AND trigger = 1 AND created_at >= ?)`,
          since,
        )?.n ?? 0,
      ),
    /** The latest wake job made for a location (its time, for the gap). */
    lastWake: (location: Location): Job | null => {
      const r = one(
        `SELECT * FROM jobs WHERE kind = 'deliver' AND trigger = 1 AND location = ? ORDER BY due DESC LIMIT 1`,
        location,
      )
      return r ? toJob(r) : null
    },

    // ---- the directory each peer was sent
    directory: (peer: string): Directory | null => {
      const r = one('SELECT * FROM directories WHERE peer = ?', peer)
      return r ? toDirectory(r) : null
    },
    directoryById: (id: string): Directory | null => {
      const r = one('SELECT * FROM directories WHERE id = ?', id)
      return r ? toDirectory(r) : null
    },
    setDirectory: (d: Directory): void =>
      void run(
        `INSERT INTO directories (peer, mark, id, state, at, misses) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer) DO UPDATE SET mark = excluded.mark, id = excluded.id, state = excluded.state,
           at = excluded.at, misses = excluded.misses`,
        d.peer,
        d.mark,
        d.id,
        d.state,
        d.at,
        d.misses,
      ),

    // ---- refusals and one-off lines
    refusedAt: (peer: string): number | null => {
      const r = one('SELECT at FROM refusals WHERE peer = ?', peer)
      return r ? Number(r.at) : null
    },
    refused: (peer: string, at: number): void =>
      void run(
        'INSERT INTO refusals (peer, at) VALUES (?, ?) ON CONFLICT(peer) DO UPDATE SET at = excluded.at',
        peer,
        at,
      ),
    /** Whether `what` was told since `since`; marks it told now when not. */
    tellOnce: (what: string, since: number, at: number): boolean => {
      const r = one('SELECT at FROM told WHERE what = ?', what)
      if (r && Number(r.at) >= since) return false
      run('INSERT INTO told (what, at) VALUES (?, ?) ON CONFLICT(what) DO UPDATE SET at = excluded.at', what, at)
      return true
    },

    /** Drops what is past its time: old text, settled outbox rows and confirmed jobs. */
    prune: (now: number): void => {
      const old = now - KEEP_DAYS * DAY
      db.transaction(() => {
        run(`DELETE FROM messages WHERE at < ? AND state NOT IN ('batched', 'held', 'fetching')`, old)
        run(
          `DELETE FROM messages WHERE id IN (
             SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY thread ORDER BY at DESC) AS n FROM messages) WHERE n > ?)`,
          KEEP_PER_THREAD,
        )
        run('DELETE FROM arrivals WHERE message NOT IN (SELECT id FROM messages)')
        run(`DELETE FROM outbox WHERE state IN ('acked', 'expired', 'refused') AND at < ?`, old)
        run('DELETE FROM jobs WHERE confirmed_at IS NOT NULL AND confirmed_at < ?', old)
        run('DELETE FROM told WHERE at < ?', now - 31 * DAY)
      })()
    },
    counts: (): Record<string, number> => {
      const out: Record<string, number> = {}
      for (const r of all('SELECT state, COUNT(*) AS n FROM messages GROUP BY state'))
        out[String(r.state)] = Number(r.n)
      out.threads = Number(one('SELECT COUNT(*) AS n FROM threads')?.n ?? 0)
      out.jobsOpen = Number(one('SELECT COUNT(*) AS n FROM jobs WHERE confirmed_at IS NULL')?.n ?? 0)
      out.outboxOpen = Number(
        one(`SELECT COUNT(*) AS n FROM outbox WHERE state IN ('uploading', 'queued', 'delivered')`)?.n ?? 0,
      )
      return out
    },
  }
}
