// The record of a move to the other agent under way (#1117, `board switch`): one file per card key
// in <state>/switches, created exclusively (one move of a card at a time), rewritten at each phase,
// removed when the move is done or undone. A record whose process is gone is a move cut short: the
// web board finishes or undoes it (services/session-switch.ts recoverSwitches).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { StepIds } from '../core/agy-steps.ts'
import { SWITCH_PHASES, type SwitchAgent, type SwitchPhase } from '../core/session-switch.ts'
import type { AgyWriteResult } from './agy-conversation.ts'
import { createFile, readJson, replaceFile } from './json-store.ts'
import { switchesDir } from './paths.ts'
import type { ClaudeWritten } from './session-switch-files.ts'

/** One side of a move: the agent, its native session (the card's key on that side) and Claude's profile. */
export interface MoveSide {
  agent: SwitchAgent
  session: string
  profile?: string
  /** Claude's profile folder. */
  dir?: string
}

export interface MoveRecord {
  /**
   * 2: a sleeper's move (slept, #1181). A board from before such moves reads only 1, so it takes the
   * record for one it does not know and leaves it, instead of finishing it as a running session's.
   * One a build in between wrote is a 1 with `slept`, and still reads.
   */
  v: 1 | 2
  /** The process that runs the move. */
  pid: number
  at: number
  phase: SwitchPhase
  /** The session that asked for it. */
  by?: string
  /** The card's key before the move. */
  key: string
  name: string
  /** The pane the target starts in; '' while a sleeper with no pane has none yet (slept). */
  pane: string
  cwd: string
  /** The pane's label before the move, given back at its end; null: it had none. */
  label: string | null
  /** The session log (adapters/session-log-store.ts) the move reads and writes. */
  log: string
  source: MoveSide
  /** The target's session id is chosen before anything is written, so a write cut short can be found. */
  target: MoveSide & {
    /** What its line names: the model asked for, or the one a session goes back to in Claude Code (#1178). */
    model?: string
    /** What its card keeps as asked for (modelWant): `model` as asked, or what the card's last Claude Code session was started with. */
    want?: string
    ids?: StepIds
  }
  /** When the target's line was about to be typed (phase starting). */
  typedAt?: number
  /** How far the log has read the source, once it stopped. */
  sourceUpTo?: string | null
  /** The target's files, once written, and the watermark of the last thing they hold. */
  written?: { claude?: ClaudeWritten; agy?: AgyWriteResult; upTo: string | null }
  /**
   * Why the web board keeps a move cut short as it is (an i18n key, `detail` its {why}), since when:
   * said once, not at every look.
   */
  kept?: { why: string; at: number; detail?: string }
  /**
   * herdr's terminal in the pane when the move began: herdr gives a pane's id out again, never a
   * terminal's, so a pane id that names another terminal is no longer the move's.
   */
  terminal?: string
  /**
   * The system's stamp of when the move's process started (adapters/port-owner.ts processStamp),
   * compared as text: another process under the same pid since has another. None when the system did
   * not say; a number (a record from before) counts as none.
   */
  started?: string
  /** When a look found no process running the move: never taken for a move under way again. */
  ended?: number
  /**
   * How `board switch --give-up` names the move where it works: on a node a master claimed, the
   * node's session as the master knows it (@<node>:<key>), on that master.
   */
  giveUpAt?: { key: string; master?: string }
  /**
   * The source was asleep when the move began (#1129): it is moved without being woken. `hold`: the
   * key wake holds it under, its pane or, where wake closed its pane, its session id; `opened`: the
   * move opened `pane` as a new tab for the target, as a wake would.
   */
  slept?: { hold: string; opened?: true }
}

export { switchesDir }

/** A card key of any shape (a session id, pane-<id>, a name with spaces or %) as a record's file. */
const recordFile = (key: string): string =>
  join(switchesDir(), `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`)

/**
 * Whether a move of the card is under way or was cut short (its record is there and reads): the
 * board's own writers leave its pane alone meanwhile. One look at a folder on a board that never
 * moved one. A record that does not read names no move, so it holds no card back: give-up removes
 * it (moveRecordUnreadable).
 */
export const switchUnderWay = (key: string): boolean => existsSync(switchesDir()) && readMoveRecord(key) !== null

const isRecord = (v: unknown): v is MoveRecord => {
  const r = v as MoveRecord | null
  return (
    typeof r === 'object' &&
    r !== null &&
    (r.v === 1 || r.v === 2) &&
    typeof r.key === 'string' &&
    typeof r.pane === 'string' &&
    typeof r.log === 'string' &&
    typeof r.pid === 'number' &&
    (SWITCH_PHASES as readonly string[]).includes(r.phase) &&
    typeof r.source?.session === 'string' &&
    typeof r.target?.session === 'string'
  )
}

/** The record of the card's move, when one is under way or was cut short. */
export const readMoveRecord = (key: string): MoveRecord | null => readJson(recordFile(key), isRecord)

/**
 * Whether the card's record is there and does not read as one (damaged from outside, or cut short
 * where the file system has no hard links): no move can be finished or undone from it, and no new
 * move of the card starts while it is there.
 */
export const moveRecordUnreadable = (key: string): boolean =>
  existsSync(recordFile(key)) && readMoveRecord(key) === null

/**
 * The records of moves the owner may mean by `word` (the source of a move kept as it is has no card
 * on the board, so give-up finds the move by its record): the one whose card key it is exactly, else
 * those it names by the card's key or either session's id, else by their pane or the card's name,
 * case aside. A pane counts for a record that holds no terminal, or while the pane shows the
 * record's (`shows`, read as the pane guard reads it: herdr gives a pane's id out again). More than
 * one is the caller's to refuse, never to pick from.
 */
export async function findMoveRecords(
  word: string,
  shows: (pane: string, terminal: string) => Promise<boolean>,
): Promise<MoveRecord[]> {
  const exact = word.trim() ? readMoveRecord(word.trim()) : null
  if (exact) return [exact]
  const w = word.trim().toLowerCase()
  if (!w) return []
  const all = listMoveRecords()
  const is = (v: string | undefined): boolean => !!v && v.toLowerCase() === w
  const byId = all.filter(r => [r.key, r.source.session, r.target.session].some(is))
  if (byId.length) return byId
  const out: MoveRecord[] = []
  for (const r of all) if (is(r.name) || (is(r.pane) && (!r.terminal || (await shows(r.pane, r.terminal))))) out.push(r)
  return out
}

/** Every file in the records' folder by its name, with its record (null: it holds none), read one small file at a time. */
export function moveRecordFiles(): { file: string; rec: MoveRecord | null }[] {
  let names: string[]
  try {
    names = readdirSync(switchesDir())
  } catch {
    return []
  }
  return names.filter(n => n.endsWith('.json')).map(n => ({ file: n, rec: readJson(join(switchesDir(), n), isRecord) }))
}

/** Every record there is, read one small file at a time. */
export function listMoveRecords(): MoveRecord[] {
  return moveRecordFiles().flatMap(f => (f.rec ? [f.rec] : []))
}

/** What the card of a move's target will keep as asked for, while the target's first start has no card to read it from. */
export function wantOfMove(session: string): { modelWant: string } | null {
  const want = listMoveRecords().find(r => r.target.session === session)?.target.want
  return want ? { modelWant: want } : null
}

/** Starts the record of a move; false when the card has one already (another move, or one cut short). */
export function createMoveRecord(r: MoveRecord): boolean {
  // Twice at most: the folder an empty drop removed between the two calls is made again.
  for (let i = 0; ; i++) {
    mkdirSync(switchesDir(), { recursive: true, mode: 0o700 })
    try {
      // Whole or not at all: a write cut short leaves no record that does not read.
      return createFile(recordFile(r.key), JSON.stringify(r), 0o600)
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT' || i > 0) throw err
    }
  }
}

/** The record as it is now (a new phase, what was written). */
export const saveMoveRecord = (r: MoveRecord): void =>
  replaceFile(recordFile(r.key), JSON.stringify(r), undefined, 0o600)

/**
 * The record gone, and the folder with it once it is empty: the web board looks at moves cut short
 * while the folder is there, and a board with none pays one look at a folder for it.
 */
export function dropMoveRecord(key: string): void {
  rmSync(recordFile(key), { force: true })
  tidyMoveRecords()
}

/** A temporary file a record's write keeps beside it while it runs (json-store.ts replaceFile, createFile). */
const TEMP = /\.json\.(\d+)\.(?:tmp|new)$/

/**
 * The folder without what a crash left in it, and gone once it is empty. A temporary file whose
 * process is gone is no one's (nor is this process's own: its writes are over when this runs), and
 * would keep the folder, and the web board's look at it, for good.
 * shortcut: a pid the system gave to another process since counts as running, and its file stays
 * until that process ends; a check of the process's start time if that is seen.
 */
export function tidyMoveRecords(): void {
  const dir = switchesDir()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) {
    const pid = Number(TEMP.exec(n)?.[1])
    if (pid && (pid === process.pid || !pidAlive(pid))) rmSync(join(dir, n), { force: true })
  }
  try {
    rmdirSync(dir)
  } catch {}
}

/**
 * Whether the process `pid` runs: a record whose process is gone is a move cut short.
 * shortcut: a pid the system gave to another process since counts as running, and the move waits
 * for the next start; a check of the process's start time if that is seen.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as { code?: unknown }).code === 'EPERM'
  }
}
