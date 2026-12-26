// Wake's files in the board's state folder: the session file (`wake-sessions.json`, the last Claude
// session seen in each pane, core/wake/sessions.ts), when wake last looked (`wake-look.json`),
// wake's status (`wake-status.json`, core/wake/status.ts) and wake's log (`wake.log`). The session
// file has one writer, the wake process: it saves it atomically, and sets a file that does not read
// as sessions aside instead of overwriting it (a copy of it, when only some entries do not read).
// The board only peeks at it. The sleepers' files of pi and agy beside it are kept the same way.
// Each save keeps the file it replaces as `<file>.good` (#1234): a file that does not read (the
// zeros a crash left, a disk error, a bad copy) is set aside and wake starts from that copy, with
// none only when the copy does not read either; wake-status.json names the file set aside.
// The status file is written atomically too, its unknown fields kept. The log is rotated to
// `wake.log.1` past 2 MB. Wake's start holds `wake-start.lock` while it runs, so two starts never
// open two panes. The takeover of the separate herdr-wake plugin leaves its marker
// (`wake-takeover.json`: when, and what it did), so it runs once at wake's first start. Paths are
// computed at call time, as paths.ts does.
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { asSavedBoard } from '../core/board-pane.ts'
import { type AgySleepers, asAgySleepers } from '../core/wake/agy.ts'
import { asPiSleepers, type PiSleepers } from '../core/wake/pi.ts'
import { asWakeSessions, type WakeSessions } from '../core/wake/sessions.ts'
import { asWakeStatus, type WakeStatusFile } from '../core/wake/status.ts'
import type { Switched, SwitchSummary } from '../core/wake/view.ts'
import { isRecord, lockBusy, readJson, renameWithRetry, replaceFile, updateJson, withLock } from './json-store.ts'
import { boardFile, stateDir } from './paths.ts'

export const wakeSessionsFile = (): string => join(stateDir(), 'wake-sessions.json')
/** The pi sessions asleep (#178), beside the session file; one writer, the wake process, as it. */
export const wakePiFile = (): string => join(stateDir(), 'wake-pi.json')
/** The Antigravity (`agy`) sessions asleep (#631), beside the session file; one writer, the wake process. */
export const wakeCodexFile = (): string => join(stateDir(), 'wake-codex.json')

export const wakeAgyFile = (): string => join(stateDir(), 'wake-agy.json')
/** The sessions wake is to forget (#1172), there only while it has some: the board adds them, wake takes them off. */
export const wakeForgetFile = (): string => join(stateDir(), 'wake-forget.json')
export const wakeLogFile = (): string => join(stateDir(), 'wake.log')
export const wakeStatusFile = (): string => join(stateDir(), 'wake-status.json')
export const wakeStartLockFile = (): string => join(stateDir(), 'wake-start.lock')
export const wakeTakeoverFile = (): string => join(stateDir(), 'wake-takeover.json')

/** Past this size the log becomes `wake.log.1` before the next line. */
const LOG_MAX_BYTES = 2_000_000
/** The log's tail is read back from its end this many bytes at a time. */
const TAIL_CHUNK = 64 * 1024

const errorCode = (err: unknown): unknown => (err && typeof err === 'object' && 'code' in err ? err.code : undefined)
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The file's text, a BOM taken off (Windows PowerShell writes one); null when there is no file. Other errors are thrown. */
function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null
    throw err
  }
}

/** The text as JSON; undefined (which JSON never gives) when it is not JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `<file>.broken-<ms>`, a name no earlier copy has. */
function brokenName(file: string): string {
  for (let ms = Date.now(); ; ms++) {
    const name = `${file}.broken-${ms}`
    if (!existsSync(name)) return name
  }
}

/** The last good copy of one of wake's session files (#1234). */
const goodName = (file: string): string => `${file}.good`

/**
 * The file as it is, kept as its good copy before a save replaces it: a second name for the same
 * data (a hard link), so a save costs no second write or fsync, and the file is never missing. Only
 * a file that reads (a JSON object) is kept: damage never goes over a good copy. Best effort: a copy
 * that cannot be made never stops the save.
 */
function keepGood(file: string): void {
  try {
    const text = readText(file)
    if (text === null || !isRecord(parsed(text))) return
    const good = goodName(file)
    try {
      rmSync(good, { force: true })
      linkSync(file, good)
    } catch {
      replaceFile(good, text) // a file system with no hard links
    }
  } catch {}
}

/** Atomic (json-store.ts replaceFile), the file it replaces kept as its good copy (keepGood). */
function saveKept(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  keepGood(file)
  replaceFile(file, `${JSON.stringify(value, null, 1)}\n`)
}

/**
 * The set-aside file in wake-status.json beside it, for `board doctor`; those since deleted are
 * left out. Nothing when there is no status (the start writes one before wake reads its files): the
 * log has said it.
 */
function noteSetAside(file: string, aside: string, copy: boolean): void {
  try {
    changeWakeStatus(
      status => ({
        ...status,
        setAside: [...(status.setAside ?? []).filter(a => existsSync(a.file)), { file: aside, copy }],
      }),
      join(dirname(file), 'wake-status.json'),
    )
  } catch {}
}

/**
 * One of wake's session files that does not read as `what`: set aside as `<file>.broken-<ms>` (never
 * overwritten), its good copy put in its place and given; null when there is no copy that reads. The
 * file is copied aside and then replaced by a rename, so it is never missing in between, which would
 * read as none. `log` hears it in one line. A file that cannot be set aside, and a copy that cannot
 * be read or put back, are errors.
 */
function setAsideDamaged<T>(
  file: string,
  what: string,
  as: (raw: unknown) => T | null,
  log: (text: string) => void,
): T | null {
  const aside = brokenName(file)
  let value: T | null = null
  try {
    const good = readText(goodName(file))
    value = good === null ? null : as(parsed(good))
    if (good === null || value === null) renameWithRetry(file, aside)
    else {
      copyFileSync(file, aside, constants.COPYFILE_EXCL)
      replaceFile(file, good)
    }
  } catch (err) {
    log(`${file} does not read as ${what} and could not be set aside: ${messageOf(err)}`)
    throw err
  }
  const from = value === null ? 'with none' : 'from its last good copy'
  log(`${file} did not read as ${what}: set aside as ${aside}, wake starts ${from}`)
  noteSetAside(file, aside, value !== null)
  return value
}

/**
 * The wake process's read of its session file. {} when there is none; a file that does not read as
 * sessions is set aside and its last good copy read in its place (setAsideDamaged), {} when there is
 * none that reads.
 * Entries that do not read as sessions (core's narrowing drops them) are left out, and the file as
 * it was is first copied to `<file>.broken-<ms>`, so the next save loses nothing for good; `log`
 * hears which panes and where the copy is. A file that cannot be read at all, set aside or copied
 * is an error: taken for none, the next save would overwrite it.
 */
export function readWakeSessions(file = wakeSessionsFile(), log: (text: string) => void = () => {}): WakeSessions {
  const text = readText(file)
  if (text === null) return {}
  const raw = parsed(text)
  const sessions = asWakeSessions(raw)
  if (!sessions) return setAsideDamaged(file, 'sessions', asWakeSessions, log) ?? {}
  const panes = raw && typeof raw === 'object' ? Object.keys(raw) : []
  const dropped = panes.filter(pane => !Object.hasOwn(sessions, pane))
  if (dropped.length === 0) return sessions
  const panesSaid = dropped.join(', ')
  const copy = brokenName(file)
  try {
    copyFileSync(file, copy, constants.COPYFILE_EXCL)
  } catch (err) {
    log(`${file}: ${panesSaid} do not read as sessions, and the file could not be copied aside: ${messageOf(err)}`)
    throw err
  }
  log(`${file}: ${panesSaid} did not read as sessions and are left out; the file as it was is kept as ${copy}`)
  return sessions
}

/**
 * The wake process's read of its pi sleepers (#178), as readWakeSessions reads the session file:
 * {} when there is none; a file that does not read as sleepers is set aside, its good copy read in
 * its place, and one whose entries do not all read is copied aside first, `log` hearing it; one that
 * cannot be read or set aside is an error.
 */
export function readPiSleepers(file = wakePiFile(), log: (text: string) => void = () => {}): PiSleepers {
  const text = readText(file)
  if (text === null) return {}
  const raw = parsed(text)
  const sleepers = asPiSleepers(raw)
  if (!sleepers) return setAsideDamaged(file, 'pi sleepers', asPiSleepers, log) ?? {}
  const keys = raw && typeof raw === 'object' ? Object.keys(raw) : []
  const dropped = keys.filter(key => !Object.hasOwn(sleepers, key))
  if (dropped.length === 0) return sleepers
  const copy = brokenName(file)
  try {
    copyFileSync(file, copy, constants.COPYFILE_EXCL)
  } catch (err) {
    log(
      `${file}: ${dropped.join(', ')} do not read as pi sleepers, and the file could not be copied aside: ${messageOf(err)}`,
    )
    throw err
  }
  log(
    `${file}: ${dropped.join(', ')} did not read as pi sleepers and are left out; the file as it was is kept as ${copy}`,
  )
  return sleepers
}

/** The board's and `board resume --pi`'s read of the pi sleepers: {} for a missing or broken file; never writes. */
export function peekPiSleepers(file = wakePiFile()): PiSleepers {
  try {
    return asPiSleepers(parsed(readText(file) ?? '{}')) ?? {}
  } catch {
    return {}
  }
}

/** Atomic, as saveWakeSessions. */
export function savePiSleepers(sleepers: PiSleepers, file = wakePiFile()): void {
  saveKept(file, sleepers)
}

/**
 * The wake process's read of its Antigravity (`agy`) sleepers (#631), as readPiSleepers reads pi's:
 * {} when there is none; a broken file is set aside for its good copy, partial drops are copied
 * aside first.
 */
export function readAgySleepers(file = wakeAgyFile(), log: (text: string) => void = () => {}): AgySleepers {
  const text = readText(file)
  if (text === null) return {}
  const raw = parsed(text)
  const sleepers = asAgySleepers(raw)
  if (!sleepers) return setAsideDamaged(file, 'agy sleepers', asAgySleepers, log) ?? {}
  const keys = raw && typeof raw === 'object' ? Object.keys(raw) : []
  const dropped = keys.filter(key => !Object.hasOwn(sleepers, key))
  if (dropped.length === 0) return sleepers
  const copy = brokenName(file)
  try {
    copyFileSync(file, copy, constants.COPYFILE_EXCL)
  } catch (err) {
    log(
      `${file}: ${dropped.join(', ')} do not read as agy sleepers, and the file could not be copied aside: ${messageOf(err)}`,
    )
    throw err
  }
  log(
    `${file}: ${dropped.join(', ')} did not read as agy sleepers and are left out; the file as it was is kept as ${copy}`,
  )
  return sleepers
}

/** The board's and `board resume --agy`'s read of the agy sleepers: {} for a missing or broken file; never writes. */
export function peekAgySleepers(file = wakeAgyFile()): AgySleepers {
  try {
    return asAgySleepers(parsed(readText(file) ?? '{}')) ?? {}
  } catch {
    return {}
  }
}

/** Atomic, as saveWakeSessions. */
export function saveAgySleepers(sleepers: AgySleepers, file = wakeAgyFile()): void {
  saveKept(file, sleepers)
}

/**
 * The board's read of wake's session file: {} for a missing or broken one; never renames, copies, writes
 * or logs. The sessions wake has still to forget (wake-forget.json beside it) are left out: while wake is
 * off or does not answer, the board lists and wakes from here, and a moved one is not its to wake (#681).
 */
export function peekWakeSessions(file = wakeSessionsFile()): WakeSessions {
  try {
    const sessions = asWakeSessions(parsed(readText(file) ?? '{}')) ?? {}
    const asked = peekWakeForget(join(dirname(file), 'wake-forget.json'))
    if (!asked.size) return sessions
    return Object.fromEntries(
      Object.entries(sessions).filter(([, s]) => !isToForget(asked, s.session, s.slept_at ?? s.seen_at)),
    )
  } catch {
    return {}
  }
}

/**
 * A moved sleeper's old session wake did not forget when it was asked (#1172), or one moved to another
 * device (#681), written down with the time: wake drops it at its next look or start, and before it
 * lists or wakes a sleeper. Throws when it cannot be written.
 */
export function askWakeToForget(session: string, at: number, file = wakeForgetFile()): void {
  mkdirSync(dirname(file), { recursive: true })
  updateJson(file, asked => ({ ...asked, [session.toLowerCase()]: at }), isRecord)
}

/** What wake is to forget: each session (lower case) and when it was written down; none for no file or a broken one. */
export function peekWakeForget(file = wakeForgetFile()): Map<string, number> {
  const asked = readJson(file, isRecord) ?? {}
  return new Map(Object.entries(asked).filter((e): e is [string, number] => typeof e[1] === 'number'))
}

/**
 * Whether what wake keeps of `session`, asleep or last seen at `at`, is what it is to forget: not
 * once the session went to sleep again later, its owner having resumed it.
 */
export const isToForget = (asked: ReadonlyMap<string, number>, session: string, at: number): boolean =>
  at <= (asked.get(session.toLowerCase()) ?? Number.NEGATIVE_INFINITY)

/** Forgotten: taken off the file, but for one written down again since; the last one takes the file with it. */
export function wakeForgot(done: ReadonlyMap<string, number>, file = wakeForgetFile()): void {
  updateJson(
    file,
    asked => {
      const left = Object.entries(asked ?? {}).filter(([session, at]) => done.get(session) !== at)
      return left.length ? Object.fromEntries(left) : null
    },
    isRecord,
  )
}

/** When wake last looked, as saved beside its session file (#1209); null when not known. */
export function readWakeLook(file: string): number | null {
  try {
    const raw = parsed(readText(file) ?? '')
    return isRecord(raw) && isCount(raw.at) ? raw.at : null
  } catch {
    return null
  }
}

/**
 * Atomic, but not waited on to the disk: it is written on every look, and losing it in a crash costs
 * a look time the next look writes again. Throws when it cannot be written.
 */
export function writeWakeLook(at: number, file: string): void {
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, `${JSON.stringify({ at })}\n`, undefined, undefined, false)
}

/** Wake's status file (core/wake/status.ts) as it is: null when there is none or it does not read as one. */
export function readWakeStatus(file = wakeStatusFile()): WakeStatusFile | null {
  try {
    return asWakeStatus(parsed(readText(file) ?? ''))
  } catch {
    return null
  }
}

const STATUS_FIELDS = ['state', 'at', 'pane', 'pid', 'error', 'crashes', 'retryAt', 'port']

/**
 * `fn` under the status file's lock: the supervisor, wake's start and the wake process each read the
 * file and write it back whole, so without one Telegram's state could bring an older record back over
 * `running`. A lock still held after its wait (its holder killed in it) holds no record back.
 */
function statusLocked(file: string, fn: () => void): void {
  mkdirSync(dirname(file), { recursive: true })
  try {
    withLock(file, fn)
  } catch (err) {
    if (!lockBusy(err)) throw err
    fn()
  }
}

/**
 * Atomic (json-store.ts replaceFile): the status as given, with the fields of the file on disk this
 * code does not know kept (a newer board's). Throws when it cannot be written.
 */
export function writeWakeStatus(status: WakeStatusFile, file = wakeStatusFile()): void {
  statusLocked(file, () => putWakeStatus(status, file))
}

/** The status on disk made what `change` gives for it, nothing written between the two; no status there, or null: left as it is. */
export function changeWakeStatus(
  change: (now: WakeStatusFile) => WakeStatusFile | null,
  file = wakeStatusFile(),
): void {
  statusLocked(file, () => {
    const now = readWakeStatus(file)
    const next = now && change(now)
    if (next) putWakeStatus(next, file)
  })
}

function putWakeStatus(status: WakeStatusFile, file: string): void {
  let kept: Record<string, unknown> = {}
  try {
    const raw = parsed(readText(file) ?? '')
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      kept = Object.fromEntries(Object.entries(raw).filter(([key]) => !STATUS_FIELDS.includes(key)))
  } catch {}
  replaceFile(file, `${JSON.stringify({ ...kept, ...status }, null, 1)}\n`)
}

/**
 * The takeover's marker: when it ran, what it did line by line, and what it took over (the summary,
 * the launcher note and the key bindings, as Switch over… answers them). `unseen`: it ran at wake's
 * first start, which nobody asked for, and the panel has not shown it yet; the panel and board
 * doctor say what it did until then.
 */
export interface WakeTakeover {
  at: number
  did: string[]
  summary?: SwitchSummary
  launcher?: { old: string; now: string } | null
  bindings?: { key: string; old: string; now: string }[]
  unseen?: boolean
}

const isPair = (v: unknown): v is { old: string; now: string } =>
  isRecord(v) && typeof v.old === 'string' && typeof v.now === 'string'
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A summary as the marker has it; null when it does not read as one. */
function asSummary(v: unknown): SwitchSummary | null {
  if (!isRecord(v) || (v.reaper !== 'on' && v.reaper !== 'off') || typeof v.telegram !== 'boolean') return null
  if (!isCount(v.minutes) || !isCount(v.excluded) || !isCount(v.asleep)) return null
  return { reaper: v.reaper, minutes: v.minutes, excluded: v.excluded, telegram: v.telegram, asleep: v.asleep }
}

/** The takeover's marker; null when there is none or it does not read as one (its other fields only when of their type). */
export function readWakeTakeover(file = wakeTakeoverFile()): WakeTakeover | null {
  try {
    const v = parsed(readText(file) ?? '')
    if (!isRecord(v)) return null
    const { at, did, launcher, bindings, unseen } = v
    if (typeof at !== 'number' || !Number.isFinite(at) || !Array.isArray(did)) return null
    const summary = asSummary(v.summary)
    return {
      at,
      did: did.filter((line): line is string => typeof line === 'string'),
      ...(summary && { summary }),
      ...((launcher === null || isPair(launcher)) && { launcher }),
      ...(Array.isArray(bindings) && {
        bindings: bindings.filter(
          (b): b is { key: string; old: string; now: string } => isRecord(b) && typeof b.key === 'string' && isPair(b),
        ),
      }),
      ...(unseen === true && { unseen }),
    }
  } catch {
    return null
  }
}

/** Atomic (json-store.ts replaceFile). Throws when it cannot be written. */
export function writeWakeTakeover(marker: WakeTakeover, file = wakeTakeoverFile()): void {
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, `${JSON.stringify(marker, null, 1)}\n`)
}

/**
 * What the takeover at wake's first start took over, while the panel has not shown it (the
 * marker's `unseen`): its lines, summary, launcher note and key bindings; null otherwise.
 */
export function unseenWakeTakeover(file = wakeTakeoverFile()): Switched | null {
  const m = readWakeTakeover(file)
  if (!m?.unseen || !m.summary) return null
  return { did: m.did, summary: m.summary, launcher: m.launcher ?? null, bindings: m.bindings ?? [] }
}

/** The panel showed what the first start's takeover did: `unseen` taken off the marker, its other fields kept. Throws when it cannot be written. */
export function wakeTakeoverSeen(file = wakeTakeoverFile()): void {
  const v = parsed(readText(file) ?? '')
  if (!isRecord(v) || v.unseen === undefined) return
  const { unseen: _seen, ...rest } = v
  replaceFile(file, `${JSON.stringify(rest, null, 1)}\n`)
}

/** The pane board.json names (the board's own, which wake never closes); null when there is none. */
export function boardPaneNow(file = boardFile()): string | null {
  try {
    return asSavedBoard(parsed(readText(file) ?? ''))?.pane ?? null
  } catch {
    return null
  }
}

interface StartLock {
  pid: number
  at: number
}
const asStartLock = (v: unknown): StartLock | null => {
  const r = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  return r && Number.isInteger(r.pid) && Number(r.pid) > 0 && typeof r.at === 'number' && Number.isFinite(r.at)
    ? { pid: Number(r.pid), at: r.at }
    : null
}

/**
 * Wake's start's lock: `wake-start.lock` beside the status file, made exclusively ('wx') with
 * `{ pid, at }`. Gives the function that removes it (only while it is still this one's; once), or
 * null while another start holds it. A lock is taken over when its process is gone or it is older
 * than `maxAgeMs` (a start ends by its deadline); one that does not read as a lock (being written,
 * say) only once its file is that old. A stale lock is first moved aside under a name of this
 * process's: when what was moved is not what was judged stale (another start took it over meanwhile),
 * it is put back and that start keeps it.
 */
export function takeWakeStartLock(
  o: { pid: number; now: number; maxAgeMs: number; alive: (pid: number) => boolean },
  file = wakeStartLockFile(),
): (() => void) | null {
  mkdirSync(dirname(file), { recursive: true })
  const mine = `${JSON.stringify({ pid: o.pid, at: o.now })}\n`
  for (let tries = 0; tries < 3; tries++) {
    try {
      writeFileSync(file, mine, { flag: 'wx' })
      let held = true
      return () => {
        if (!held) return
        held = false
        try {
          if (readText(file) === mine) rmSync(file, { force: true })
        } catch {}
      }
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err
    }
    const text = readText(file)
    if (text === null) continue
    const lock = asStartLock(parsed(text))
    const fresh = lock
      ? o.alive(lock.pid) && o.now - lock.at < o.maxAgeMs
      : o.now - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < o.maxAgeMs
    if (fresh) return null
    const aside = `${file}.${o.pid}-${tries}`
    try {
      renameSync(file, aside)
    } catch (err) {
      if (errorCode(err) === 'ENOENT') continue
      throw err
    }
    const moved = readText(aside)
    rmSync(aside, { force: true })
    if (moved !== text) {
      try {
        if (moved !== null) writeFileSync(file, moved, { flag: 'wx' })
      } catch {}
      return null
    }
  }
  return null
}

/** Atomic: a temporary file, then a rename; the file replaced is kept as its good copy (saveKept). */
export function saveWakeSessions(sessions: WakeSessions, file = wakeSessionsFile()): void {
  saveKept(file, sessions)
}

/** One line `<ISO time> <text>`; past 2_000_000 bytes the file becomes `wake.log.1` first. Never throws. */
export function wakeLog(text: string, file = wakeLogFile()): void {
  try {
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) renameSync(file, `${file}.1`)
  } catch {}
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${text.replace(/[\r\n]+/g, ' ')}\n`)
  } catch {}
}

/** The log's last `lines` lines, read from its end; '' when there is no log or it cannot be read. */
export function wakeLogTail(lines: number, file = wakeLogFile()): string {
  if (!(lines >= 1)) return ''
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return ''
  }
  try {
    let start = fstatSync(fd).size
    const chunks: Buffer[] = []
    let breaks = 0
    // Back from the end until more line breaks than lines asked for are read (or the whole file),
    // so a first line read from its middle is never among the last ones.
    while (start > 0 && breaks <= lines) {
      const length = Math.min(TAIL_CHUNK, start)
      start -= length
      const chunk = Buffer.alloc(length)
      readSync(fd, chunk, 0, length, start)
      chunks.unshift(chunk)
      for (const byte of chunk) if (byte === 0x0a) breaks++
    }
    const all = Buffer.concat(chunks).toString('utf8').split('\n')
    if (all.at(-1) === '') all.pop()
    return all.slice(-lines).join('\n')
  } catch {
    return ''
  } finally {
    closeSync(fd)
  }
}
