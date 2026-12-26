import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { readCard } from '../adapters/cards.ts'
import type { BoardDb, Tx } from '../adapters/db.ts'
import { addEntry, listEntries, removeEntry } from '../adapters/schedule-store.ts'
import { appendEntry, entriesOf, getThread, pairedContinuationThreads } from '../adapters/work-thread-store.ts'
import { AGY_AGENT, isAgySession } from '../core/agy.ts'
import { CODEX_AGENT, CONTINUATION_HEADER, codexUserEcho, isCodexSession } from '../core/codex.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { parseNodeKey } from '../core/node-key.ts'
import type { ScheduleEntry } from '../core/schedule-rules.ts'
import { EVENT_FROM, isSession, type ThreadEntry, type ThreadHead } from '../core/work-threads.ts'
import type { Deps } from './deps.ts'
import { withThreadsDb } from './work-threads.ts'

export const CONTINUATION_KIND = 'thread-continuation'
export const CONTINUATION_NOTICE = 'thread-continuation-notice'
const OWNER_PARTY = { kind: 'owner' } as const
const MAX_CHAIN = 20
export const CONTINUATION_TIMEOUT_MS = 30_000
// shortcut: recovery scans the recent rollout tail, enlarge or index it if 2 MiB can accrue within a restart window.
const MAX_RECEIPT_BYTES = 2 << 20

type Phase = 'pending' | 'queued' | 'dispatching' | 'started' | 'missed' | 'cancelled'
export type ContinuationAgent = typeof CODEX_AGENT | typeof AGY_AGENT | typeof CLAUDE_AGENT
type Run = {
  agent: ContinuationAgent
  input_claimed: number
  thread: string
  rev: number
  sid: string
  device: string | null
  checkpoint: string
  created_at: number
  reserved_at: number | null
  depth: number
  phase: Phase
  prompt: string | null
  notice: string | null
}

type Ref = { thread: string; rev: number }
const keyOf = (run: Run): string => (run.device ? `@${run.device}:${run.sid}` : run.sid)
const identity = (key: string) => {
  const at = parseNodeKey(key)
  return { sid: at?.key ?? key, device: at?.device ?? null }
}
const refOf = (entry: ScheduleEntry): Ref | null =>
  entry.kind === CONTINUATION_KIND && typeof entry.thread === 'string' && typeof entry.stateRev === 'number'
    ? { thread: entry.thread, rev: entry.stateRev }
    : null

const sameRun = (entry: ScheduleEntry, run: Ref): boolean => {
  const ref = refOf(entry)
  return ref?.thread === run.thread && ref.rev === run.rev
}

export type ContinuationTurn = Ref

export function continuationForPrompt(db: BoardDb, sid: string, prompt: string): ContinuationTurn | undefined {
  if (!prompt.startsWith(CONTINUATION_HEADER) || db.newer) return
  const run = db.db
    .query('SELECT * FROM thread_continuations WHERE device IS NULL AND sid = ? AND prompt = ?')
    .get(sid, prompt) as Run | null
  if (!run) return
  // Claude Code has no transcript receipt to recover from: its UserPromptSubmit is the receipt.
  if (
    run.agent === CLAUDE_AGENT &&
    run.phase === 'dispatching' &&
    Date.now() - (run.reserved_at ?? run.created_at) < CONTINUATION_TIMEOUT_MS
  )
    phase(db, run, 'started')
  return { thread: run.thread, rev: run.rev }
}

/** A paired node reports the exact native prompt occurrence via its authenticated start uplink. */
export function pairedContinuationStart(db: BoardDb, key: string, marker: string): ContinuationTurn | undefined {
  const { sid, device } = identity(key)
  const agent = marker.startsWith('agy:')
    ? AGY_AGENT
    : marker.startsWith('codex:')
      ? CODEX_AGENT
      : marker.startsWith('claude:')
        ? CLAUDE_AGENT
        : null
  if (!device || !agent || db.newer) return
  const runs = db.db
    .query('SELECT * FROM thread_continuations WHERE device = ? AND sid = ? AND agent = ? AND prompt IS NOT NULL')
    .all(device, sid, agent) as Run[]
  const [, digest] = marker.split(':')
  const run = runs.find(r => r.prompt && createHash('sha256').update(r.prompt).digest('hex') === digest)
  if (!run || (agent === AGY_AGENT && (!run.input_claimed || run.reserved_at === null))) return
  if (run.phase === 'dispatching' && Date.now() - (run.reserved_at ?? run.created_at) < CONTINUATION_TIMEOUT_MS)
    phase(db, run, 'started')
  // An exact late receipt still belongs to this run. Its Stop must not create a fresh chain.
  return { thread: run.thread, rev: run.rev }
}

/** A new agy turn without a hook receipt may still be the claimed input. Bind its Stop to that
 * reservation without counting it as started. Recovery alone can prove delivery in this case. */
export function claimedAgyTurn(db: BoardDb, key: string): ContinuationTurn | undefined {
  const { sid, device } = identity(key)
  if (!device || db.newer) return
  const rows = db.db
    .query(
      "SELECT thread, rev FROM thread_continuations WHERE device = ? AND sid = ? AND agent = 'agy' AND phase = 'dispatching' AND input_claimed = 1 LIMIT 2",
    )
    .all(device, sid) as ContinuationTurn[]
  return rows.length === 1 ? rows[0] : undefined
}

export function continuationPrompt(entry: ScheduleEntry): string {
  const author = (entry.from?.name || 'owner').replace(/\s+/g, ' ').trim() || 'owner'
  const occurrence = parseNodeKey(entry.key) ? ` Delivery ${randomUUID()}.` : ''
  return `${CONTINUATION_HEADER} ${entry.text} Authorized by ${author}.${occurrence}`
}

export const isContinuationForTurn = (entry: ScheduleEntry, turn?: ContinuationTurn): boolean =>
  !!turn && sameRun(entry, turn)

/**
 * A pending thread line that holds only an assignee's news (#1314): the hand-over, what the creator and
 * the owner write. Not something the session waits for, as an answer or a sub-thread's done is.
 */
export const isThreadNews = (entry: ScheduleEntry): boolean => entry.by === 'threads' && entry.threadsOnlyNews === true

/**
 * A pending entry the session is not waiting on: news as above, and the board's own request to put
 * it to sleep, which `board sleep --self` queues before the turn's Stop runs. One somebody else asked
 * for holds a continuation, which stays (#1397, services/actions.ts continuationHeld).
 */
export const isNoWait = (entry: ScheduleEntry): boolean => isThreadNews(entry) || entry.kind === 'sleep'

/** What a thread's --continue holds for each agent: Codex's is the plain one. */
const optInOf = (agent: ContinuationAgent) => (agent === CODEX_AGENT ? true : agent)

export const continuationAgentOf = (head: ThreadHead): ContinuationAgent =>
  head.continueLocal === AGY_AGENT ? AGY_AGENT : head.continueLocal === CLAUDE_AGENT ? CLAUDE_AGENT : CODEX_AGENT

function allowed(head: ThreadHead | null, sid: string, agent: ContinuationAgent): head is ThreadHead {
  return (
    !!head &&
    head.scope === 'local' &&
    head.continueLocal === optInOf(agent) &&
    head.status === 'doing' &&
    (head.createdBy.kind === 'owner' ||
      (head.createdBy.kind === 'session' && (!!parseNodeKey(sid) || !parseNodeKey(head.createdBy.key)))) &&
    !head.proposed &&
    !head.verify?.run &&
    isSession(head.assignee, sid) &&
    !/^\s*OWNER_STOP\b/m.test(head.state?.text ?? '')
  )
}

/** A fresh native input disarms older unsent checkpoints, without locking the usual prompt path. */
export function supersedeContinuations(db: BoardDb, sid: string, at: number, agy = false): void {
  if (db.newer) return
  const target = identity(sid)
  const phases = agy
    ? "agent = 'agy' AND (phase IN ('pending', 'queued') OR (phase = 'dispatching' AND input_claimed = 0))"
    : "phase IN ('pending', 'queued')"
  const pending = `sid = ? AND device IS ? AND created_at <= ? AND ${phases}`
  const args = [target.sid, target.device, at] as const
  if (!db.db.query(`SELECT 1 FROM thread_continuations WHERE ${pending} LIMIT 1`).get(...args)) return
  db.write('thread-continuation', tx => {
    tx.db.query(`UPDATE thread_continuations SET phase = 'cancelled' WHERE ${pending}`).run(...args)
  })
}

/** Somebody else wrote in the thread after the checkpoint `rev`: the creator, the owner, not the board itself. */
const othersWrote = (db: Pick<BoardDb, 'db'>, thread: string, rev: number, sid: string): boolean =>
  entriesOf(db, thread, { since: rev }).some(e => e.type !== 'system' && !isSession(e.author, sid))

function nextDepth(
  db: Pick<BoardDb, 'db'>,
  thread: string,
  rev: number,
  sid: string,
  agent: ContinuationAgent,
  from?: ContinuationTurn,
): number {
  const run = db.db.query('SELECT * FROM thread_continuations WHERE thread = ?').get(thread) as Run | null
  if (
    from &&
    (from.thread !== thread ||
      !run ||
      keyOf(run) !== sid ||
      run.rev !== from.rev ||
      (run.phase !== 'started' && (run.device !== null || run.phase !== 'dispatching')))
  )
    return 0
  // Claude Code starts turns by itself (a background task reporting back): the checkpoint of one takes the
  // place of a continuation not typed yet (#1397).
  const own = agent === CLAUDE_AGENT && run?.agent === agent && keyOf(run) === sid
  const over = own ? run.phase !== 'dispatching' : ['started', 'missed', 'cancelled'].includes(run?.phase ?? '')
  if (run && (rev <= run.rev || run.notice !== null || (!from && !over))) return 0
  // Such turns would count the chain from 1 again. Its count goes on until someone else writes in the thread. One
  // that was never typed (no `prompt`) does not count, but one past the limit, which was said then.
  if (own) {
    if (othersWrote(db, thread, run.rev, sid)) return 1
    return run.prompt === null && run.depth <= MAX_CHAIN ? run.depth : run.depth + 1
  }
  return from && run ? run.depth + 1 : 1
}

/** A matching native Stop proves the parent started even if the scheduler has yet to reconcile that receipt. */
export function reserveContinuation(
  db: BoardDb,
  head: ThreadHead,
  written: ThreadEntry,
  sid: string,
  from?: ContinuationTurn,
  agent: ContinuationAgent = CODEX_AGENT,
): boolean {
  const checkpoint = written.set?.state
  const target = identity(sid)
  if (
    db.newer ||
    !(agent === AGY_AGENT ? target.device && isAgySession(target.sid) : isCodexSession(target.sid)) ||
    !allowed(head, sid, agent) ||
    !checkpoint ||
    !isSession(written.author, sid) ||
    !nextDepth(db, head.id, written.n, sid, agent, from)
  )
    return false
  return db.write('thread-continuation', tx => {
    const live = getThread(db, head.id)
    if (!allowed(live, sid, agent) || live.state?.text !== checkpoint) return false
    const newerState = tx.db
      .query(
        "SELECT 1 FROM thread_entries WHERE thread = ? AND n > ? AND json_type(fields, '$.state') IS NOT NULL LIMIT 1",
      )
      .get(head.id, written.n)
    if (newerState) return false
    const depth = nextDepth(tx, head.id, written.n, sid, agent, from)
    if (!depth) return false
    const capped = depth > MAX_CHAIN
    // Its own turns go on past the limit: said once, not at every checkpoint until somebody writes (#1397).
    const said = depth > MAX_CHAIN + 1
    const now = Date.now()
    // A session has one not typed yet, its newest checkpoint's (#1397): Claude Code's own turns can save another thread's.
    if (agent === CLAUDE_AGENT && !capped)
      tx.db
        .query(
          "UPDATE thread_continuations SET phase = 'cancelled' WHERE sid = ? AND device IS ? AND thread <> ? AND phase IN ('pending', 'queued')",
        )
        .run(target.sid, target.device, head.id)
    tx.db
      .query(`
      INSERT INTO thread_continuations (thread, rev, sid, device, checkpoint, created_at, depth, phase, agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread) DO UPDATE SET rev = excluded.rev, sid = excluded.sid, device = excluded.device, checkpoint = excluded.checkpoint,
        created_at = excluded.created_at, depth = excluded.depth, phase = excluded.phase, agent = excluded.agent, prompt = NULL, reserved_at = NULL, input_claimed = 0
    `)
      .run(
        head.id,
        written.n,
        target.sid,
        target.device,
        checkpoint,
        now,
        Math.min(depth, MAX_CHAIN + 1),
        capped ? 'cancelled' : 'pending',
        agent,
      )
    if (capped && !said)
      recordNotice(
        tx,
        live,
        sid,
        written.n,
        `${live.key} reached ${MAX_CHAIN} consecutive continuations. Review the saved checkpoint before continuing.`,
        now,
      )
    return true
  })
}

/**
 * Whether a pending entry of its session leaves a Claude Code continuation as it is (#1397): the board's own line on
 * another thread, which starts a turn nobody typed, or another thread's continuation that is over or of an older
 * checkpoint.
 */
function leavesClaude(db: BoardDb, run: Run, entry: ScheduleEntry): boolean {
  if (run.agent !== CLAUDE_AGENT) return false
  const ref = refOf(entry)
  if (!ref) return entry.from?.key === EVENT_FROM.key
  const other = db.db
    .query('SELECT phase, created_at FROM thread_continuations WHERE thread = ? AND rev = ?')
    .get(ref.thread, ref.rev) as Pick<Run, 'phase' | 'created_at'> | null
  if (other?.phase === 'dispatching') return false
  return !other || !['pending', 'queued'].includes(other.phase) || other.created_at < run.created_at
}

function current(db: BoardDb, run: Run, entries: ScheduleEntry[]): ThreadHead | null {
  const head = getThread(db, run.thread)
  const key = keyOf(run)
  const card = run.device ? null : readCard(key)
  if (
    !allowed(head, key, run.agent) ||
    head.state?.text !== run.checkpoint ||
    card?.wait ||
    card?.ask ||
    entries.some(
      e =>
        e.key === key &&
        !isNoWait(e) &&
        !leavesClaude(db, run, e) &&
        !(refOf(e)?.thread === run.thread && Number(e.stateRev) <= run.rev),
    )
  )
    return null
  // The line that tells a Claude Code session of it starts a turn nobody typed, so the word itself disarms (#1397).
  if (run.agent === CLAUDE_AGENT && othersWrote(db, run.thread, run.rev, key)) return null
  const later = db.db
    .query(`
    SELECT 1 FROM thread_entries WHERE thread = ? AND n > ? AND (
      json_type(fields, '$.state') IS NOT NULL OR json_type(fields, '$.assignee') IS NOT NULL
      OR json_extract(fields, '$.continueLocal') IN (0, 'agy')
      OR json_extract(fields, '$.status') IN ('waiting', 'owner', 'done', 'dropped')
    ) LIMIT 1
  `)
    .get(run.thread, run.rev)
  return later ? null : head
}

/** The paired node claims the input after wake and the screen guard, while consent is still live. */
export function claimAgyInput(key: string, digest: string): boolean {
  const { sid, device } = identity(key)
  if (!device) return false
  return (
    withThreadsDb(false, db => {
      if (!db || db.newer) return false
      return db.db
        .transaction(() => {
          const runs = db.db
            .query(
              "SELECT * FROM thread_continuations WHERE device = ? AND sid = ? AND agent = 'agy' AND phase = 'dispatching' AND input_claimed = 0",
            )
            .all(device, sid) as Run[]
          const run = runs.find(r => r.prompt && createHash('sha256').update(r.prompt).digest('hex') === digest)
          if (
            !run ||
            run.reserved_at === null ||
            Date.now() >= run.reserved_at + CONTINUATION_TIMEOUT_MS ||
            !current(db, run, listEntries())
          )
            return false
          return (
            db.db
              .query(
                'UPDATE thread_continuations SET input_claimed = 1 WHERE thread = ? AND rev = ? AND input_claimed = 0',
              )
              .run(run.thread, run.rev).changes === 1
          )
        })
        .immediate()
    }) ?? false
  )
}

function phase(db: Pick<BoardDb, 'db'>, run: Run, to: Phase, prompt: string | null = run.prompt) {
  return (
    db.db
      .query(`
    UPDATE thread_continuations SET phase = ?, prompt = ?, reserved_at = ?
    WHERE thread = ? AND rev = ? AND phase = ?
  `)
      .run(
        to,
        prompt,
        to === 'dispatching' ? Date.now() : to === 'queued' ? null : run.reserved_at,
        run.thread,
        run.rev,
        run.phase,
      ).changes > 0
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
        if (startedAt >= (run.reserved_at ?? run.created_at) && codexUserEcho(line, prompt)) return true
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
export function recoverContinuations(
  deps: Deps,
  entries: ScheduleEntry[],
  now: number,
  pairedIdentityChanged?: (key: string, agent: ContinuationAgent) => boolean,
  agyReceipt?: (key: string, digest: string) => Promise<boolean | undefined>,
): void {
  withThreadsDb(false, db => {
    if (!db || db.newer) return
    if (pairedIdentityChanged) {
      for (const head of pairedContinuationThreads(db)) {
        const key = head.assignee?.kind === 'session' ? head.assignee.key : ''
        const agent = continuationAgentOf(head)
        if (!parseNodeKey(key) || !pairedIdentityChanged(key, agent)) continue
        db.write('thread-continuation', tx => {
          const live = getThread(db, head.id)
          if (live?.continueLocal !== head.continueLocal || !isSession(live?.assignee, key)) return
          appendEntry(tx, head.id, {
            at: now,
            author: OWNER_PARTY,
            type: 'system',
            private: true,
            text: `Continuation disabled because the paired ${agent === AGY_AGENT ? 'Antigravity' : agent === CLAUDE_AGENT ? 'Claude Code' : 'Codex'} identity changed.`,
            set: { continueLocal: false },
          })
        })
      }
    }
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
                key: keyOf(run),
                thread: run.thread,
                stateRev: run.rev,
                text: `${head.key} checkpoint rev ${run.rev}. Read board thread ${run.device ? 'show --json' : 'brief'} ${head.key} and continue from its saved state.`,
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
        if (!run.device && nativeStart(deps, run)) phase(db, run, 'started')
        else if (now - (run.reserved_at ?? run.created_at) >= CONTINUATION_TIMEOUT_MS) {
          if (run.agent === AGY_AGENT && run.input_claimed && agyReceipt && run.prompt && run.reserved_at !== null)
            reconcileAgy(run, agyReceipt, now)
          else missed(db, run, now)
        }
      } else if (run.notice) {
        queueMissedNotice(db, run, entries, now)
      } else if (!entries.some(e => sameRun(e, run))) {
        phase(db, run, 'cancelled')
      }
    }
  })
}

const reconciling = new Set<string>()

function reconcileAgy(run: Run, lookup: NonNullable<Parameters<typeof recoverContinuations>[4]>, now: number): void {
  if (!run.prompt || run.reserved_at === null || reconciling.has(run.thread)) return
  reconciling.add(run.thread)
  const digest = createHash('sha256').update(run.prompt).digest('hex')
  // The persisted prompt includes a unique delivery UUID. Its exact digest identifies this
  // occurrence without comparing the master's reservation time to the node's SQLite clock.
  void lookup(keyOf(run), digest)
    .catch(() => undefined)
    .then(found => {
      if (found === undefined && now - (run.reserved_at ?? now) < 2 * CONTINUATION_TIMEOUT_MS) return
      withThreadsDb(false, db => {
        if (!db || db.newer) return
        if (found) phase(db, run, 'started')
        else missed(db, run, now)
      })
    })
    .finally(() => reconciling.delete(run.thread))
    .catch(() => {}) // A later scheduler tick can reconcile if the Board DB could not be opened.
}

function missed(db: BoardDb, run: Run, now: number): void {
  db.write(JSON.stringify(OWNER_PARTY), tx => {
    if (!phase(tx, run, 'missed')) return
    const head = getThread(db, run.thread)
    if (!head) return
    const creator = head.createdBy.kind === 'session' ? head.createdBy.name : 'Owner'
    const text = `${creator}: no native start for ${head.key} checkpoint rev ${run.rev}.`
    recordNotice(tx, head, keyOf(run), run.rev, text, now)
  })
}

function recordNotice(tx: Tx, head: ThreadHead, sid: string, rev: number, text: string, at: number): void {
  appendEntry(tx, head.id, { at, author: OWNER_PARTY, type: 'system', private: true, text })
  if (head.createdBy.kind === 'session' && head.createdBy.key !== sid)
    tx.db.query('UPDATE thread_continuations SET notice = ? WHERE thread = ? AND rev = ?').run(text, head.id, rev)
}

function queueMissedNotice(db: BoardDb, run: Run, entries: ScheduleEntry[], now: number): void {
  db.db
    .transaction(() => {
      const row = db.db
        .query('SELECT notice FROM thread_continuations WHERE thread = ? AND rev = ?')
        .get(run.thread, run.rev) as Pick<Run, 'notice'> | null
      if (!row?.notice) return
      const creator = getThread(db, run.thread)?.createdBy
      if (creator?.kind === 'session' && (run.device || !parseNodeKey(creator.key))) {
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
    if (run && keyOf(run) === entry.key) return action(db, run)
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

export const continuationAgent = (entry: ScheduleEntry): ContinuationAgent | undefined =>
  withRun(entry, (_db, run) => run.agent)

export function settleContinuation(entry: ScheduleEntry, result: 'retry' | 'cancelled' | 'missed'): void {
  withRun(entry, (db, run) => {
    if (result === 'cancelled' && run.phase === 'queued') phase(db, run, 'cancelled')
    if (result === 'missed' && run.phase === 'queued') missed(db, run, Date.now())
    if (run.phase === 'dispatching' && result === 'retry') phase(db, run, 'queued', null)
  })
}

/**
 * A Claude Code continuation nobody has typed (#1397): held, disarmed, or behind a later checkpoint's, its entry
 * there until the scheduler looks again. The turn a background task starts meanwhile does not wait for it.
 */
export function isUnsent(entry: ScheduleEntry): boolean {
  const ref = refOf(entry)
  if (!ref) return false
  return (
    withThreadsDb(false, db => {
      if (!db || db.newer) return false
      const run = db.db.query('SELECT * FROM thread_continuations WHERE thread = ?').get(ref.thread) as Run | null
      return (
        run?.agent === CLAUDE_AGENT &&
        keyOf(run) === entry.key &&
        (run.rev !== ref.rev || ['pending', 'queued', 'cancelled'].includes(run.phase))
      )
    }) ?? false
  )
}

/**
 * This board put a node's session to sleep because somebody asked (#1397): what was ready for it does not wake it. A
 * node of a version before says nothing of that when it is asked to type. The sleep stands whatever comes of this.
 */
export function cancelForSleep(key: string): void {
  try {
    withThreadsDb(false, db => {
      if (db) supersedeContinuations(db, key, Date.now())
    })
  } catch {}
}

/** Dispatching entries belong to receipt recovery and must never re-enter the send path. */
export function retireContinuation(entry: ScheduleEntry): boolean {
  const phase = withRun(entry, (_db, run) => run.phase)
  if (phase === 'queued') return false
  if (phase === 'pending' || phase === 'dispatching') return true
  removeEntry(entry.id)
  return true
}
