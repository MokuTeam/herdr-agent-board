// Read what Antigravity CLI (`agy`) records about a session:
//   - `<root>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
//   - `<root>/conversation_summaries.db` (titles, workspace paths, subagent children, history)
// Reads are bounded and cached by mtime and size; a missing or unreadable file or database
// degrades gracefully so the card and live terminal remain available. The databases are read through
// agy-db.ts, which leaves nothing in agy's folder.
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAgySession, parseAgyConversation, parseAgyTail } from '../core/agy.ts'
import { decodeParentReferenceCascadeId } from '../core/agy-fork.ts'
import {
  type AgyStepRow,
  agyStepError,
  decodeStep,
  hasAgy16Error,
  readStep,
  STEP,
  STEP_COLUMNS,
  STEP_STATUS,
} from '../core/agy-steps.ts'
import type { RunningBgTask } from '../core/bg-task.ts'
import { agyFooterTasks, agyQuotaReset } from '../core/dialogs/agy-dialogs.ts'
import { type Helper, type HelperDetail, type Helpers, publicHelper } from '../core/helpers.ts'
import { sameDir } from '../core/launch/names.ts'
import { withoutPasteTags } from '../core/paste-tags.ts'
import type { ConversationTurn } from '../core/transcript.ts'
import type { TranscriptInfo } from '../core/types.ts'
import { readAgyDb } from './agy-db.ts'
import { type HistoryHit, type HistoryResult, readTail, type SessionThread } from './claude-home.ts'
import { herdrText } from './herdr.ts'

export interface AgyHome {
  readonly root: string
  transcriptPath(session: string | null): string | null
  conversationDbPath(session: string | null): string | null
  userInputAt(session: string, digest: string, since?: number, until?: number): number | undefined
  /** In picker mode only a final 1.6.0 quota error in this turn counts, even before a Stop hook. */
  turnOutcome(session: string, startStep: number, mode?: 'picker'): AgyTurnOutcome | undefined
  hasConversation(session: string | null): boolean
  transcriptInfo(session: string | null): TranscriptInfo | null
  sessionThread(session: string, limit?: number, opts?: { textOnly?: boolean }): SessionThread
  sessionTitle(session: string | null): string
  /** Real native conversation title (`row.title` only, excluding prompt `preview`), for spawnName fallback (#1248). */
  sessionNativeTitle(session: string | null): string
  sessionCwd(session: string | null): string
  /** Source conversation UUID from `parent_references` when this conversation is a fork, else null. */
  forkParent(session: string | null): string | null
  /**
   * Walk `parent_conversation_id` to the root conversation (handles herdr reporting a subagent UUID, #650).
   * `fresh`, here and below: as the database is now, for an action. Without it the answer can be up to
   * COPY_EVERY_MS old, which will do for a card.
   */
  rootSession(session: string | null, fresh?: boolean): string | null
  /** Whether any descendant subagent of `session` is currently running (not killed). */
  hasRunningSubagent(session: string | null, fresh?: boolean): boolean
  /** Whether any non-daemon background task of `session` is still running, as its database is now. */
  hasRunningBgTask(session: string | null): boolean
  sessionHelpers(session: string | null): Helpers
  helperDetail(session: string | null, helperId: string): HelperDetail<ConversationTurn> | null
  searchHistory(cwd: string, query: string | null, excludeSession?: string | null): Promise<HistoryResult>
}

type AgyTurnOutcome = { kind: 'quota'; at: number | null; resetMs: number | null } | { kind: 'success' }

interface SummaryRow {
  conversation_id: string
  title: string
  preview: string
  step_count: number
  last_modified_time: string
  workspace_uris: string
  status: string
  agent_name: string
  parent_conversation_id: string
  killed: number
}

/** What a card takes of a conversation's database, all of it in one read. */
interface CardFacts {
  /** The conversation the database is of. */
  cascade: string
  /** The data of its last parent reference: a fork has one. */
  parentRef: unknown
  /**
   * The steps not at rest (done, canceled or failed), by index, with their status. RUNNING is at work,
   * verified on live `step_type = 132` background steps; the others can be yet (agy's WAITING, 9).
   */
  unsettled: Map<number, number>
  /** The index of the last step; -1 without one. */
  last: number
  /** The last step when it is an error. */
  error: AgyStepRow | null
  /** The index of the last prompt; -1 without one. */
  input: number
}

function cardFactsOf(db: Database): CardFacts {
  /** The rows; none when the database has no such table or column, as one of an agy the board does not know. */
  const all = <T>(sql: string, ...args: number[]): T[] => {
    try {
      return db.query(sql).all(...args) as T[]
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'SQLITE_ERROR') throw err
      return []
    }
  }
  return {
    cascade: all<{ cascade_id: string }>('SELECT cascade_id FROM trajectory_meta LIMIT 1')[0]?.cascade_id ?? '',
    parentRef: all<{ data: unknown }>('SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1')[0]?.data,
    unsettled: new Map(
      all<{ idx: number; status: number }>(
        'SELECT idx, status FROM steps WHERE status NOT IN (?, ?, ?)',
        STEP_STATUS.DONE,
        STEP_STATUS.CANCELED,
        STEP_STATUS.ERROR,
      ).map(row => [row.idx, row.status]),
    ),
    last: all<{ n: number | null }>('SELECT MAX(idx) AS n FROM steps')[0]?.n ?? -1,
    error:
      all<AgyStepRow>(
        `SELECT ${STEP_COLUMNS.join(', ')} FROM steps WHERE step_type = ? AND idx = (SELECT MAX(idx) FROM steps)`,
        STEP.ERROR_MESSAGE,
      )[0] ?? null,
    input:
      all<{ n: number | null }>('SELECT MAX(idx) AS n FROM steps WHERE step_type = ?', STEP.USER_INPUT)[0]?.n ?? -1,
  }
}

// shortcut: a database agy is writing is copied whole for each read (agy-db.ts), on the server's event loop.
// For a card, which asks every 2 s, one bigger than BIG_DB with its log is copied once in COPY_EVERY_MS (47 MB:
// 6 copies a minute, 35 ms each); copy off the loop when databases grow far past that.
const BIG_DB = 4 << 20
const COPY_EVERY_MS = 10_000

/** A conversation's title, else its preview, without the tags of a paste a move carried from Claude Code (#1179). */
const titleOf = (row: SummaryRow | undefined): string =>
  withoutPasteTags(row?.title || '').trim() || withoutPasteTags(row?.preview || '').trim()

const CARD_WINDOWS = [256 << 10, 2 << 20]
const THREAD_WINDOWS = [2 << 20, 8 << 20]

const statOf = (file: string) => {
  try {
    return statSync(file, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

/** Parse the first local directory path from `workspace_uris` (JSON array of `file://` URIs). */
function firstWorkspacePath(urisJson: string): string {
  try {
    const parsed: unknown = JSON.parse(urisJson)
    if (!Array.isArray(parsed)) return ''
    for (const entry of parsed) {
      if (typeof entry !== 'string' || !entry) continue
      if (entry.startsWith('file://')) {
        try {
          return fileURLToPath(entry)
        } catch {
          return entry.replace(/^file:\/\//, '')
        }
      }
      return entry
    }
  } catch {}
  return ''
}

function parseTimestamp(value: string): number {
  if (!value) return 0
  // SQLite datetime strings from Go may look like "2026-11-23 12:44:48.836971815+00:00".
  const iso = value.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')
  return Date.parse(iso) || 0
}

export function defaultAgyRoot(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity-cli')
}

/** The end of a transcript as it was last read. */
interface Tail {
  mtimeMs: number
  size: number
  info: TranscriptInfo
  /** Whether `info` has every background task at work, one that started before the window too. */
  whole: boolean
}

export function createAgyHome(root = defaultAgyRoot(), clock = Date.now): AgyHome {
  const tailCache = new Map<string, Tail>()
  /** Each database as it was when it was last read, and when that was; no stamp: the read failed. */
  const lastRead = new Map<string, { stamp: string; at: number }>()
  const factsByDb = new Map<string, CardFacts>()
  /** The tasks of a transcript its database showed at rest, by the database: they stay so. */
  const settledByDb = new Map<string, Set<string>>()
  const summaries = new Map<string, SummaryRow>()
  const childrenByParent = new Map<string, SummaryRow[]>()

  function convDbPath(session: string): string | null {
    const direct = join(root, 'conversations', `${session}.db`)
    if (statOf(direct)?.isFile()) return direct
    const lower = session.toLowerCase()
    if (lower !== session) {
      const low = join(root, 'conversations', `${lower}.db`)
      if (statOf(low)?.isFile()) return low
    }
    return null
  }

  function conversationDbPath(session: string | null): string | null {
    if (!session || !isAgySession(session)) return null
    return convDbPath(session)
  }

  /**
   * What `read` gives of the database at `path`, or undefined when it is as at the last read, or big, at
   * work and read less than COPY_EVERY_MS ago (`fresh`: read all the same). Throws as readAgyDb does; a
   * later call then tries again.
   */
  function readAgain<T extends object>(path: string, fresh: boolean, read: (db: Database) => T): T | undefined {
    const main = statOf(path)
    const wal = statOf(`${path}-wal`)
    const stamp = `${main?.mtimeMs}:${main?.size}|${wal?.mtimeMs}:${wal?.size}`
    const last = lastRead.get(path)
    if (last?.stamp === stamp) return
    const now = clock()
    const big = !!wal?.size && (main?.size ?? 0) + wal.size > BIG_DB
    if (last && big && !fresh && Math.abs(now - last.at) < COPY_EVERY_MS) return
    const entry = { stamp: '', at: now }
    lastRead.set(path, entry)
    const got = readAgyDb(path, read)
    entry.stamp = stamp
    return got
  }

  /** The card's facts of the conversation at `path`; those of the last read when this one fails. */
  function cardFacts(path: string, fresh = false): CardFacts | undefined {
    try {
      const facts = readAgain(path, fresh, cardFactsOf)
      if (facts) factsByDb.set(path, facts)
    } catch {}
    return factsByDb.get(path)
  }

  function userInputAt(session: string, digest: string, since = 0, until = Infinity): number | undefined {
    const path = conversationDbPath(session)
    if (!path || rootSession(session, true) !== session) return
    try {
      const rows = readAgyDb(path, db => {
        const meta = db.query('SELECT cascade_id FROM trajectory_meta LIMIT 1').get() as { cascade_id: string } | null
        if (meta?.cascade_id?.toLowerCase() !== session.toLowerCase()) return []
        // shortcut: scan the last 32 user inputs; index by digest if a recovery window can contain more.
        return db
          .query(`SELECT ${STEP_COLUMNS.join(', ')} FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT 32`)
          .all(STEP.USER_INPUT) as AgyStepRow[]
      })
      for (const row of rows) {
        const { at, content } = readStep(decodeStep(row))
        if (
          at !== null &&
          at >= since &&
          at < until &&
          content.kind === 'user' &&
          createHash('sha256').update(content.text).digest('hex') === digest
        )
          return at
      }
    } catch {
      return
    }
  }

  /**
   * The last step of the turn from `startStep` on that is an answer or an error; for the picker, which can
   * stay open without a completion, the conversation's last step when it is an error.
   */
  function outcomeStep(path: string, session: string, startStep: number, mode?: 'picker'): AgyStepRow | null {
    const own = (cascade: string | undefined) => cascade?.toLowerCase() === session.toLowerCase()
    if (mode === 'picker') {
      const facts = cardFacts(path)
      return own(facts?.cascade) && facts?.error && facts.error.idx >= startStep && facts.input < startStep
        ? facts.error
        : null
    }
    return readAgyDb(path, db => {
      const meta = db.query('SELECT cascade_id FROM trajectory_meta LIMIT 1').get() as { cascade_id: string } | null
      if (!own(meta?.cascade_id)) return null
      return db
        .query(`SELECT ${STEP_COLUMNS.join(', ')} FROM steps
          WHERE idx >= ? AND step_type IN (${STEP.PLANNER_RESPONSE}, ${STEP.ERROR_MESSAGE})
            AND NOT EXISTS (SELECT 1 FROM steps WHERE idx >= ? AND step_type = ?)
          ORDER BY idx DESC LIMIT 1`)
        .get(startStep, startStep, STEP.USER_INPUT) as AgyStepRow | null
    })
  }

  function turnOutcome(session: string, startStep: number, mode?: 'picker'): AgyTurnOutcome | undefined {
    const path = conversationDbPath(session)
    if (!path) return
    try {
      const row = outcomeStep(path, session, startStep, mode)
      if (!row || row.status !== STEP_STATUS.DONE) return
      const step = decodeStep(row)
      const view = readStep(step)
      if (view.content.kind === 'planner' && view.content.text.trim() && !view.content.calls.length)
        return { kind: 'success' }

      // 1.6.0 inserts system messages after PreInvocation and can run tools before exhausting quota.
      // The query above fences the turn at the next user input. Keep the 1.5 banner path as it was.
      if ((mode === 'picker' || row.idx !== startStep) && !hasAgy16Error(step)) return
      const error = agyStepError(step)
      if (
        /ResourceExhausted|RESOURCE_EXHAUSTED/i.test(error) &&
        error.includes('Individual quota reached. Please upgrade your subscription to increase your limits.')
      )
        return { kind: 'quota', at: view.at, resetMs: agyQuotaReset(error) }
    } catch {
      return
    }
  }

  function forkParent(session: string | null): string | null {
    if (!session || !isAgySession(session)) return null
    const dbPath = convDbPath(session)
    if (!dbPath) return null
    // The row is there from the start of a fork, so a parent once read stays, and a conversation without
    // one is not copied just to ask again: a read for the rest of the card tells, or agy closing it.
    const known = factsByDb.get(dbPath)
    const facts = known && (known.parentRef || statOf(`${dbPath}-wal`)?.size) ? known : cardFacts(dbPath)
    if (!(facts?.parentRef instanceof Uint8Array)) return null
    try {
      const parent = decodeParentReferenceCascadeId(facts.parentRef)
      return parent && parent.toLowerCase() !== session.toLowerCase() ? parent : null
    } catch {
      return null
    }
  }

  /**
   * Cross-check running transcript background tasks against the steps at work in
   * `conversations/<id>.db`. Fails closed: drops tasks whose step is missing, lacks a valid
   * `stepIndex` or has any other status, and all of them when the database was never read.
   *
   * The transcript says when a task starts and nearly always when it ends, so for a card the database is
   * read for a task it does not have yet, and then once in COPY_EVERY_MS at most while one is at work,
   * whatever its size. A task found at rest is not asked about again (`fresh`: all of them are).
   */
  function liveBgTasks(dbPath: string | null, tasks: readonly RunningBgTask[], fresh: boolean): Set<RunningBgTask> {
    if (!dbPath) return new Set()
    const keyOf = (t: RunningBgTask) => `${t.id} ${t.startedAt}`
    const settled = fresh ? undefined : settledByDb.get(dbPath)
    const asked = tasks.flatMap(task =>
      typeof task.stepIndex === 'number' && !settled?.has(keyOf(task)) ? [{ task, idx: task.stepIndex }] : [],
    )
    if (!asked.length) return new Set()
    const known = factsByDb.get(dbPath)
    const last = lastRead.get(dbPath)
    const due =
      !known || !last?.stamp || Math.abs(clock() - last.at) >= COPY_EVERY_MS || asked.some(t => t.idx > known.last)
    const facts = fresh || due ? cardFacts(dbPath, fresh) : known
    if (!facts) return new Set()
    if (facts !== known) {
      const rest = asked.filter(t => t.idx <= facts.last && !facts.unsettled.has(t.idx)).map(t => keyOf(t.task))
      settledByDb.set(dbPath, new Set([...tasks.map(keyOf).filter(key => settled?.has(key)), ...rest]))
    }
    return new Set(asked.filter(t => facts.unsettled.get(t.idx) === STEP_STATUS.RUNNING).map(t => t.task))
  }

  function transcriptFile(session: string): string {
    return join(root, 'brain', session, '.system_generated', 'logs', 'transcript.jsonl')
  }

  function transcriptPath(session: string | null): string | null {
    if (!session || !isAgySession(session)) return null
    const file = transcriptFile(session)
    if (statOf(file)?.isFile()) return file
    const lower = session.toLowerCase()
    if (lower !== session) {
      const lowFile = transcriptFile(lower)
      if (statOf(lowFile)?.isFile()) return lowFile
    }
    return null
  }

  function hasConversation(session: string | null): boolean {
    if (!session || !isAgySession(session)) return false
    if (transcriptPath(session)) return true
    if (statOf(join(root, 'conversations', `${session}.db`))?.isFile()) return true
    const lower = session.toLowerCase()
    return lower !== session && statOf(join(root, 'conversations', `${lower}.db`))?.isFile() === true
  }

  /** Reload `conversation_summaries.db` into memory only when the DB or its WAL file changes (readAgain). */
  function refreshSummaries(fresh = false): void {
    const dbPath = join(root, 'conversation_summaries.db')
    if (!statOf(dbPath)?.isFile()) {
      lastRead.delete(dbPath)
      summaries.clear()
      childrenByParent.clear()
      return
    }
    try {
      const rows = readAgain(
        dbPath,
        fresh,
        db =>
          db
            .query(
              `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                  status, agent_name, parent_conversation_id, killed
             FROM conversation_summaries`,
            )
            .all() as SummaryRow[],
      )
      if (!rows) return
      summaries.clear()
      childrenByParent.clear()
      for (const row of rows) {
        const id = row.conversation_id.toLowerCase()
        summaries.set(id, row)
        const parent = (row.parent_conversation_id ?? '').trim().toLowerCase()
        if (parent) {
          const list = childrenByParent.get(parent) ?? []
          list.push(row)
          childrenByParent.set(parent, list)
        }
      }
    } catch {
      // Written all the while, migrating, or unexpected schema: keep the previous cache or empty map.
    }
  }

  function summaryOf(session: string | null): SummaryRow | undefined {
    if (!session || !isAgySession(session)) return undefined
    refreshSummaries()
    return summaries.get(session.toLowerCase())
  }

  function sessionTitle(session: string | null): string {
    return titleOf(summaryOf(session))
  }

  function sessionNativeTitle(session: string | null): string {
    return withoutPasteTags(summaryOf(session)?.title || '').trim()
  }

  function sessionCwd(session: string | null): string {
    const row = summaryOf(session)
    return row ? firstWorkspacePath(row.workspace_uris) : ''
  }

  function rootSession(session: string | null, fresh = false): string | null {
    if (!session || !isAgySession(session)) return null
    refreshSummaries(fresh)
    let cur = summaries.get(session.toLowerCase())
    if (!cur) return session
    const seen = new Set<string>([cur.conversation_id.toLowerCase()])
    while (cur.parent_conversation_id) {
      const rawParent = cur.parent_conversation_id.trim()
      if (!rawParent || !isAgySession(rawParent)) break
      const parentId = rawParent.toLowerCase()
      if (seen.has(parentId)) break
      seen.add(parentId)
      const parent = summaries.get(parentId)
      if (!parent) return rawParent
      cur = parent
    }
    return cur.conversation_id
  }

  function hasRunningSubagent(session: string | null, fresh = false): boolean {
    if (!session || !isAgySession(session)) return false
    refreshSummaries(fresh)
    const rootId = session.toLowerCase()
    const seen = new Set<string>([rootId])
    const queue = [...(childrenByParent.get(rootId) ?? [])]
    while (queue.length) {
      const row = queue.shift() as SummaryRow
      const id = row.conversation_id.toLowerCase()
      if (seen.has(id)) continue
      seen.add(id)
      if (!row.killed && row.status === 'CASCADE_RUN_STATUS_RUNNING') return true
      const kids = childrenByParent.get(id)
      if (kids?.length) queue.push(...kids)
    }
    return false
  }

  function readTailInfo(file: string, st: { mtimeMs: number; size: number }): Tail {
    const hit = tailCache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit
    // The same transcript, longer: what the last read gave is known, and each window takes in all that is new.
    const last = hit && st.size >= hit.size ? hit : undefined
    const grown = last ? st.size - last.size : 0
    let info: TranscriptInfo = {}
    let whole = false
    for (const window of CARD_WINDOWS) {
      const bytes = window + grown
      info = parseAgyTail(readTail(file, st.size, bytes).split('\n'), last?.info)
      whole = bytes >= st.size
      if ((info.prompt && info.lastText) || whole) break
    }
    info.activity = st.mtimeMs
    const tail = { mtimeMs: st.mtimeMs, size: st.size, info, whole: whole || !!last?.whole }
    tailCache.set(file, tail)
    return tail
  }

  /**
   * The card's tail of a conversation. The first look at a long transcript reads its end only, where a task
   * that started long before is not. So when the database has a step at work then, the transcript is read
   * from its start, once: from there on its tasks are known (readTailInfo).
   */
  function tailWithTasks(file: string, st: { mtimeMs: number; size: number }, dbPath: string | null, fresh: boolean) {
    const tail = readTailInfo(file, st)
    const facts = tail.whole || !dbPath ? undefined : cardFacts(dbPath, fresh)
    if (facts) {
      // shortcut: read and parsed in one go on the event loop (the longest of 383 real ones is 7 MB, most are
      // under 1 MB); read it in parts when they grow far past that.
      if (facts.unsettled.size) {
        const all = parseAgyTail(readTail(file, st.size, st.size).split('\n'))
        tail.info = { ...all, activity: st.mtimeMs }
      }
      tail.whole = true
    }
    return tail.info
  }

  const transcriptInfo = (session: string | null): TranscriptInfo | null => infoOf(session, false)

  function infoOf(session: string | null, fresh: boolean): TranscriptInfo | null {
    if (!session || !isAgySession(session)) return null
    const file = transcriptFile(session)
    const st = statOf(file)
    const title = sessionTitle(session)
    if (!st?.isFile()) {
      if (!title) return null
      const row = summaryOf(session)
      const activity = row ? parseTimestamp(row.last_modified_time) : 0
      return {
        title,
        prompt: '',
        lastText: '',
        question: '',
        replied: false,
        tool: null,
        ...(activity && { activity }),
      }
    }
    try {
      const dbPath = convDbPath(session)
      const info = tailWithTasks(file, st, dbPath, fresh)
      let next = info
      if (info.bgTasks?.length || info.daemonBgTasks?.length) {
        const { bgTasks = [], daemonBgTasks = [], ...rest } = info
        const live = liveBgTasks(dbPath, [...bgTasks, ...daemonBgTasks], fresh)
        const liveBg = bgTasks.filter(t => live.has(t))
        const liveDaemon = daemonBgTasks.filter(t => live.has(t))
        next = {
          ...rest,
          ...(liveBg.length > 0 && { bgTasks: liveBg }),
          ...(liveDaemon.length > 0 && { daemonBgTasks: liveDaemon }),
        }
      }
      return title && !next.title ? { ...next, title } : next
    } catch {
      return null
    }
  }

  function hasRunningBgTask(session: string | null): boolean {
    return (infoOf(session, true)?.bgTasks?.length ?? 0) > 0
  }

  function sessionThread(session: string, limit = 40, opts?: { textOnly?: boolean }): SessionThread {
    if (!session || !isAgySession(session)) return { conversation: [], queued: [] }
    const file = transcriptFile(session)
    const st = statOf(file)
    if (!st?.isFile()) return { conversation: [], queued: [] }
    const textOnly = opts?.textOnly === true
    const need = textOnly ? limit : limit / 3
    try {
      let conversation = parseAgyConversation([], limit, textOnly)
      for (const bytes of THREAD_WINDOWS) {
        conversation = parseAgyConversation(readTail(file, st.size, bytes).split('\n'), limit, textOnly)
        const count = textOnly ? conversation.length : conversation.filter(t => t.role !== 'tool').length
        if (count >= need || bytes >= st.size) break
      }
      return { conversation, queued: [] }
    } catch {
      return { conversation: [], queued: [] }
    }
  }

  function sessionHelpers(session: string | null): Helpers {
    if (!session || !isAgySession(session)) return { helpers: [], workflows: [] }
    refreshSummaries()
    const kids = childrenByParent.get(session.toLowerCase()) ?? []
    if (!kids.length) return { helpers: [], workflows: [] }
    const helpers: Helper[] = kids.map(row => {
      const path = transcriptFile(row.conversation_id)
      const st = statOf(path)
      const tail = st?.isFile() ? readTailInfo(path, st).info : null
      const status = row.killed ? 'stopped' : row.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'running' : 'done'
      const activity = st?.mtimeMs ?? parseTimestamp(row.last_modified_time)
      return {
        id: row.conversation_id,
        kind: 'agent',
        type: row.agent_name || 'subagent',
        name: row.agent_name || '',
        description: titleOf(row),
        color: '',
        model: tail?.model ?? '',
        background: true,
        parent: null,
        toolUseId: null,
        workflow: null,
        phase: '',
        status,
        startedAt: activity || null,
        endedAt: activity || null,
        activity,
        prompt: tail?.prompt ?? '',
        from: '',
        now:
          status === 'running' && tail?.tool
            ? { name: tail.tool.name, label: tail.tool.label ?? tail.tool.name, detail: tail.tool.detail ?? '' }
            : null,
        after: '',
        waiting: 0,
        tokens: tail?.context ?? null,
        result: status === 'done' ? (tail?.lastText ?? '') : '',
        path: st?.isFile() ? path : '',
      }
    })
    helpers.sort((a, b) => b.activity - a.activity)
    return { helpers, workflows: [] }
  }

  function helperDetail(session: string | null, helperId: string): HelperDetail<ConversationTurn> | null {
    const { helpers } = sessionHelpers(session)
    const h = helpers.find(x => x.id.toLowerCase() === helperId.toLowerCase())
    if (!h) return null
    const conversation = h.path ? sessionThread(h.id, 80).conversation : []
    const tools = conversation.filter(t => t.role === 'tool').length
    return {
      helper: { ...publicHelper(h), tools, prompt: h.prompt },
      workflow: null,
      conversation,
    }
  }

  async function searchHistory(
    cwd: string,
    query: string | null,
    excludeSession?: string | null,
  ): Promise<HistoryResult> {
    const needle = String(query ?? '')
      .trim()
      .toLowerCase()
    if (!needle) return { results: [] }
    refreshSummaries()
    const exclude = (excludeSession ?? '').toLowerCase()
    const results: HistoryHit[] = []
    let scanned = 0
    const ordered = [...summaries.values()].sort(
      (a, b) => parseTimestamp(b.last_modified_time) - parseTimestamp(a.last_modified_time),
    )
    for (const row of ordered) {
      if (results.length >= 40) break
      if (row.conversation_id.toLowerCase() === exclude) continue
      if (row.parent_conversation_id) continue
      const rowCwd = firstWorkspacePath(row.workspace_uris)
      if (cwd && rowCwd && !sameDir(cwd, rowCwd)) continue
      scanned++
      const { conversation } = sessionThread(row.conversation_id, 60)
      for (const turn of conversation) {
        if (turn.role !== 'user' && turn.role !== 'assistant') continue
        const idx = turn.text.toLowerCase().indexOf(needle)
        if (idx < 0) continue
        const from = Math.max(0, idx - 80)
        const excerpt = turn.text
          .slice(from, Math.min(turn.text.length, idx + needle.length + 120))
          .replace(/\s+/g, ' ')
          .trim()
        results.push({
          session: row.conversation_id,
          role: turn.role,
          text: turn.text.slice(0, 400),
          excerpt,
          date: row.last_modified_time || null,
          source: 'agy',
          byteOffset: 0,
          title: titleOf(row),
        })
        if (results.length >= 40) break
      }
    }
    return { results, scanned }
  }

  return {
    root,
    transcriptPath,
    conversationDbPath,
    userInputAt,
    turnOutcome,
    hasConversation,
    transcriptInfo,
    sessionThread,
    sessionTitle,
    sessionNativeTitle,
    sessionCwd,
    forkParent,
    rootSession,
    hasRunningSubagent,
    hasRunningBgTask,
    sessionHelpers,
    helperDetail,
    searchHistory,
  }
}

export interface AgyFooterTracker {
  check(pane: string, terminal: string, now?: number): Promise<number | null>
  /**
   * Synchronous read of cached footer task count; refreshes stale entries in the background without blocking collect().
   * `changedAt`: when the pane's transcript last changed (ms). A footer read well after that with no task
   * on it is not read again until the transcript changes; without it, every pollMs.
   */
  peek(pane: string, terminal: string, now?: number, onChange?: () => void, changedAt?: number | null): number | null
}

/** A pane the board has not asked about for this many polls is gone: its footer is forgotten. */
const KEPT_POLLS = 20

/**
 * Throttled per-pane tracker for Antigravity CLI's footer task indicator (`N task(s)`), falling
 * back only for the running count when a non-daemon task is visible on screen without a transcript entry.
 */
export function createAgyFooterTracker(
  readScreen: (pane: string) => Promise<string | null> = pane =>
    herdrText(['agent', 'read', pane, '--source', 'recent', '--lines', '12', '--ansi'], 3_000).catch(() => null),
  pollMs = 15_000,
): AgyFooterTracker {
  /** `seen`: whether the screen had a footer to read; `asked`: when the board last asked. */
  const cache = new Map<string, { at: number; count: number; seen: boolean; asked: number }>()
  const inFlight = new Set<string>()
  async function check(pane: string, terminal: string, now = Date.now()): Promise<number | null> {
    const key = `${pane}|${terminal}`
    const hit = cache.get(key)
    if (hit && now - hit.at < pollMs) return hit.count > 0 ? hit.count : null
    const screen = await readScreen(pane).catch(() => null)
    const raw = screen === null ? null : agyFooterTasks(screen)
    const count = raw !== null && raw > 0 ? raw : 0
    for (const [k, entry] of cache) if (now - entry.asked > KEPT_POLLS * pollMs) cache.delete(k)
    cache.set(key, { at: now, count, seen: raw !== null, asked: now })
    return count > 0 ? count : null
  }
  return {
    check,
    peek(pane, terminal, now = Date.now(), onChange, changedAt) {
      const key = `${pane}|${terminal}`
      const hit = cache.get(key)
      if (hit) hit.asked = now
      const prevCount = hit?.count ?? 0
      const settled = hit?.seen && !hit.count && !!changedAt && hit.at - changedAt >= pollMs
      if ((!hit || (now - hit.at >= pollMs && !settled)) && !inFlight.has(key)) {
        inFlight.add(key)
        void check(pane, terminal, now).then(
          res => {
            inFlight.delete(key)
            if ((res ?? 0) !== prevCount) onChange?.()
          },
          () => {
            inFlight.delete(key)
          },
        )
      }
      return hit && hit.count > 0 ? hit.count : null
    },
  }
}
