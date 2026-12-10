// The native files of a move to the other agent (#1117, `board switch`): a source read a line at a
// time (a session file can be hundreds of megabytes, never held as one string), the Claude Code
// session file written for a target, whether the target was used since it was written (Claude Code
// added a record of the conversation to it, agy a step), and what removes it again. agy's conversation itself is written and removed
// by adapters/agy-conversation.ts.
import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { projectFolderName } from '../core/resume.ts'
import { type AgyWriteResult, readAgyStepRows } from './agy-conversation.ts'
import { resolveAgyExecutable } from './agy-fork.ts'

const CHUNK = 1 << 20

/** The lines of a file, read a megabyte at a time; the last one also when the file does not end in a line break. */
export function* linesOf(path: string): Generator<string> {
  const fd = openSync(path, 'r')
  const buf = Buffer.allocUnsafe(CHUNK)
  const decoder = new TextDecoder()
  let rest = ''
  try {
    for (;;) {
      const got = readSync(fd, buf, 0, CHUNK, null)
      if (!got) break
      const parts = (rest + decoder.decode(buf.subarray(0, got), { stream: true })).split('\n')
      rest = parts.pop() ?? ''
      yield* parts
    }
    rest += decoder.decode()
    if (rest) yield rest
  } finally {
    closeSync(fd)
  }
}

/** Where Claude Code keeps a session's file: <profile folder>/projects/<the folder's name>/<session>.jsonl. */
export const claudeSessionFile = (profileDir: string, cwd: string, session: string): string =>
  join(profileDir, 'projects', projectFolderName(cwd), `${session}.jsonl`)

/** A Claude Code session file a move wrote, as its record keeps it: where, and how many lines. */
export interface ClaudeWritten {
  file: string
  lines: number
}

/**
 * Writes a new session file: created exclusively (never over a file that is there), 0600, its
 * folder made 0700 when missing; then read back line by line and compared. One that does not read
 * back as written is removed again.
 */
export function writeClaudeSession(
  file: string,
  lines: readonly string[],
): { ok: true; written: ClaudeWritten } | { ok: false; error: string } {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', { flag: 'wx', mode: 0o600 })
  } catch (err) {
    const code = (err as { code?: unknown }).code
    return { ok: false, error: code === 'EEXIST' ? `${file} is there already` : messageOf(err) }
  }
  let n = 0
  let same = true
  try {
    for (const line of linesOf(file)) if (line !== lines[n++]) same = false
  } catch (err) {
    same = false
    rmSync(file, { force: true })
    return { ok: false, error: `${file} could not be read back: ${messageOf(err)}` }
  }
  if (!same || n !== lines.length) {
    rmSync(file, { force: true })
    return { ok: false, error: `${file} did not read back as it was written` }
  }
  return { ok: true, written: { file, lines: lines.length } }
}

/**
 * Whether Claude Code added a record of the conversation to a file a move wrote, after the lines
 * written. It adds its own bookkeeping to a session it only resumed and left (Claude Code 2.1.330,
 * resumed and left with /exit without a prompt: on resume data-flow-incomplete, session-owner,
 * atis-latch, tools-used and derived-from, on exit cost-state, mode, permission-mode and cost-state;
 * ai-title, repl-mode and file-history-snapshot seen too). None of those has a uuid, and none is a
 * record of the conversation. So that no turn is lost, a line after the written ones counts as used
 * unless it is plainly bookkeeping: it parses as an object and carries no uuid. A line that does not
 * parse, or any line with a uuid, is the user's.
 */
export function claudeTargetUsed(w: ClaudeWritten): boolean {
  if (!existsSync(w.file)) return false
  let n = 0
  for (const line of linesOf(w.file)) if (line.trim() && ++n > w.lines && !bookkeeping(line)) return true
  return false
}

/** A line Claude Code keeps for itself (claudeTargetUsed): an object with no uuid. */
function bookkeeping(line: string): boolean {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === 'object' && v !== null && !Array.isArray(v) && !('uuid' in v)
  } catch {
    return false
  }
}

/** Removes a file a move wrote; one Claude Code added a record to stays (what it added is the user's), and says so. */
export function removeClaudeSession(w: ClaudeWritten): { ok: true } | { ok: false; error: string } {
  if (!existsSync(w.file)) return { ok: true }
  if (claudeTargetUsed(w)) return { ok: false, error: `${w.file} holds what Claude Code added: kept` }
  rmSync(w.file, { force: true })
  return { ok: true }
}

/**
 * Whether agy opened a conversation a move wrote: it holds steps past the ones written. A database
 * that does not read counts as used: what nobody can look into is not cleaned.
 */
export function agyTargetUsed(written: AgyWriteResult): boolean {
  if (!written.ok || !existsSync(written.dbPath)) return false
  try {
    return readAgyStepRows(written.dbPath, written.steps).length > 0
  } catch {
    return true
  }
}

/** The files of a conversation a move wrote, removed whatever they hold: the last resort when agy's own clean fails. */
export function dropAgyFiles(written: AgyWriteResult): void {
  if (!written.ok) return
  for (const p of [written.dbPath, `${written.dbPath}-wal`, `${written.dbPath}-shm`, written.brainDir])
    rmSync(p, { recursive: true, force: true })
}

/** The conversation database agy wrote last under `root`, for the gate's fingerprint on a move to agy; null when there is none. */
export function newestAgyDb(root: string): string | null {
  const dir = join(root, 'conversations')
  let best: { path: string; at: number } | null = null
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  for (const name of names) {
    if (!name.endsWith('.db') || name.startsWith('.')) continue
    const path = join(dir, name)
    const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs
    if (at !== undefined && (!best || at > best.at)) best = { path, at }
  }
  return best?.path ?? null
}

/** How long agy's own clean of a conversation may take. */
const CLEAN_MS = 60_000

/**
 * `agy conversations clean --yes <id>` with the program `launch.agy` names (its first word): agy
 * removing a conversation it opened, with what it keeps of it elsewhere. A .cmd or .ps1 on Windows
 * goes through its shell, as the version probe does (adapters/agy-fork.ts).
 */
export function cleanAgyConversation(
  program: readonly string[],
  id: string,
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const exe = resolveAgyExecutable(program[0] ?? 'agy', { env, platform })
  if (!exe) return Promise.resolve({ ok: false, error: 'agy is not on PATH' })
  const args = ['conversations', 'clean', '--yes', id]
  const argv =
    platform === 'win32' && /\.(cmd|bat)$/i.test(exe)
      ? [env.ComSpec || 'cmd.exe', '/d', '/s', '/c', exe, ...args]
      : platform === 'win32' && /\.ps1$/i.test(exe)
        ? ['powershell', '-NoProfile', '-File', exe, ...args]
        : [exe, ...args]
  return new Promise(resolve => {
    let out = ''
    const child = spawn(argv[0] as string, argv.slice(1), { env, windowsHide: true, timeout: CLEAN_MS })
    child.stdout?.on('data', d => {
      out += String(d)
    })
    child.stderr?.on('data', d => {
      out += String(d)
    })
    child.on('error', err => resolve({ ok: false, error: messageOf(err) }))
    child.on('close', code =>
      resolve(
        code === 0
          ? { ok: true }
          : { ok: false, error: `agy conversations clean exited with ${code}: ${out.trim().slice(0, 300)}` },
      ),
    )
  })
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
