// The native files of a move to the other agent (#1117, adapters/session-switch-files.ts): a source
// read a line at a time, the target's Claude Code file written and read back, and whether Claude
// Code or agy added to a target since it was written. Every file here is in a temp folder.
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { expect, onTestFinished, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { newAgyIds, readAgyStepRows, writeAgyConversation } from '../../src/adapters/agy-conversation.ts'
import {
  agyTargetUsed,
  claudeSessionFile,
  claudeTargetUsed,
  cleanAgyConversation,
  dropAgyFiles,
  linesOf,
  newestAgyDb,
  removeClaudeSession,
  writeClaudeSession,
} from '../../src/adapters/session-switch-files.ts'
import { STEP_COLUMNS } from '../../src/core/agy-steps.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { SessionEvent } from '../../src/core/session-log.ts'
import { renderAgy } from '../../src/core/session-log-agy.ts'
import { exitBookkeeping, otherBookkeeping, resumeBookkeeping } from '../support/claude-bookkeeping.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const PROJECT = process.platform === 'win32' ? 'C:\\Work\\Проект x 50%' : '/work/Проект x 50%'

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-switch-files-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('linesOf: lines across megabyte chunks, a character cut between two chunks, a last line without a break', () => {
  const dir = temp()
  const file = join(dir, 'a.jsonl')
  // The first line ends one byte into a two-byte character at the first chunk's end.
  const first = `${'x'.repeat((1 << 20) - 1)}ж`
  const lines = [first, '{"type":"user","text":"Проект 50%"}', '', 'last']
  writeFileSync(file, lines.join('\n'))
  expect([...linesOf(file)]).toEqual(lines)
  writeFileSync(file, 'one\ntwo\n')
  expect([...linesOf(file)]).toEqual(['one', 'two'])
  writeFileSync(file, '')
  expect([...linesOf(file)]).toEqual([])
})

test('the target file: where Claude Code looks for it, written once (0600), read back; never over a file that is there', () => {
  const dir = temp()
  const file = claudeSessionFile(join(dir, '.claude-work'), PROJECT, SID)
  expect(file).toBe(join(dir, '.claude-work', 'projects', projectFolderName(PROJECT), `${SID}.jsonl`))
  const lines = ['{"type":"board-session-log"}', '{"type":"user","uuid":"u1"}', '{"type":"assistant","uuid":"a1"}']
  expect(writeClaudeSession(file, lines)).toEqual({ ok: true, written: { file, lines: 3 } })
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  expect([...linesOf(file)]).toEqual(lines)
  const again = writeClaudeSession(file, ['{}'])
  expect(again).toEqual({ ok: false, error: `${file} is there already` })
  expect([...linesOf(file)]).toEqual(lines)
})

test('a Claude target is used once Claude Code added a record of the conversation; then it is kept, else removed', () => {
  const dir = temp()
  const file = claudeSessionFile(dir, PROJECT, SID)
  const w = writeClaudeSession(file, ['{"a":1}', '{"a":2}'])
  if (!w.ok) throw new Error(w.error)
  expect(claudeTargetUsed(w.written)).toBe(false)
  appendFileSync(file, '\n')
  expect(claudeTargetUsed(w.written)).toBe(false)
  appendFileSync(file, '{"type":"user","uuid":"new"}\n')
  expect(claudeTargetUsed(w.written)).toBe(true)
  expect(removeClaudeSession(w.written)).toEqual({ ok: false, error: `${file} holds what Claude Code added: kept` })
  expect(existsSync(file)).toBe(true)

  const file2 = claudeSessionFile(dir, PROJECT, '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d')
  const w2 = writeClaudeSession(file2, ['{"a":1}'])
  if (!w2.ok) throw new Error(w2.error)
  expect(removeClaudeSession(w2.written)).toEqual({ ok: true })
  expect(existsSync(file2)).toBe(false)
  // Gone already: nothing to do.
  expect(removeClaudeSession(w2.written)).toEqual({ ok: true })
  expect(claudeTargetUsed(w2.written)).toBe(false)
})

test("Claude Code's own bookkeeping on a resume and an exit: not used, the file goes; a record of the conversation or a line that does not parse: used, kept", () => {
  const dir = temp()
  let n = 0
  /** Whether a target the move wrote, then given `added`, reads as used, is removed, and is there after. */
  const after = (added: string[]): [boolean, boolean, boolean] => {
    const session = `6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c${String(++n).padStart(2, '0')}`
    const file = claudeSessionFile(dir, PROJECT, session)
    const w = writeClaudeSession(file, ['{"type":"user","uuid":"u1"}', '{"type":"assistant","uuid":"a1"}'])
    if (!w.ok) throw new Error(w.error)
    appendFileSync(file, `${added.join('\n')}\n`)
    return [claudeTargetUsed(w.written), removeClaudeSession(w.written).ok, existsSync(file)]
  }
  const own = [...resumeBookkeeping(SID), ...exitBookkeeping(SID)]
  expect(after(own)).toEqual([false, true, false])
  expect(after([...own, ...otherBookkeeping(SID)])).toEqual([false, true, false])
  // A turn after them: the user's.
  const turn = JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: 'hi' } })
  expect(after([...own, turn])).toEqual([true, false, true])
  // What does not parse, a parsed line that is not an object, or one with a uuid of any value: the user's.
  expect(after([...own, '{"type":"user","uuid":"u2","mess'])).toEqual([true, false, true])
  expect(after(['[1]'])).toEqual([true, false, true])
  expect(after(['{"type":"x","uuid":null}'])).toEqual([true, false, true])
})

const at = (s: number): string => new Date(Date.parse('2026-12-04T10:00:00.000Z') + s * 1000).toISOString()
const base = (ref: string, s: number) => ({
  id: `claude:${SID}:${ref}`,
  at: at(s),
  origin: { provider: 'claude', session: SID, ref },
})
const LOG: SessionEvent[] = [
  { ...base('u1', 0), kind: 'user', parts: [{ type: 'text', text: 'привет' }] },
  { ...base('a1', 1), kind: 'assistant', text: 'Hello.', calls: [] },
]

test('an agy target is used once agy added a step past those written, or when its database does not read; its files go whatever they hold', () => {
  const root = temp()
  const ids = newAgyIds()
  const w = writeAgyConversation(root, ids, renderAgy(LOG, { ...ids, blob: () => undefined }), { cwd: temp() })
  if (!w.ok) throw new Error(w.error)
  expect(agyTargetUsed(w)).toBe(false)
  const rows = readAgyStepRows(w.dbPath)
  const last = rows.at(-1) as unknown as Record<string, SQLQueryBindings>
  const db = new Database(w.dbPath)
  db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?').join(', ')})`).run(
    ...STEP_COLUMNS.map(c => (c === 'idx' ? Number(last.idx) + 1 : (last[c] ?? null))),
  )
  db.close(false)
  expect(agyTargetUsed(w)).toBe(true)
  expect(agyTargetUsed({ ok: false, error: 'x' })).toBe(false)
  dropAgyFiles(w)
  expect([w.dbPath, w.brainDir].map(existsSync)).toEqual([false, false])
  expect(agyTargetUsed(w)).toBe(false)
  // A database nobody can look into: not said to hold no turns, so agy's clean never runs on it.
  writeFileSync(w.dbPath, 'not a database')
  expect(agyTargetUsed(w)).toBe(true)
})

test('newestAgyDb: the conversation database written last; none without one', () => {
  const root = temp()
  expect(newestAgyDb(root)).toBeNull()
  const write = (id: string, s: number): string => {
    const ids = { ...newAgyIds(), cascade: id }
    const w = writeAgyConversation(root, ids, renderAgy(LOG, { ...ids, blob: () => undefined }), { cwd: root })
    if (!w.ok) throw new Error(w.error)
    utimesSync(w.dbPath, s, s)
    return w.dbPath
  }
  write('3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0', 1_000_000)
  const newer = write('509dfc37-b58e-4851-9988-a8c7befe9f0d', 2_000_000)
  expect(newestAgyDb(root)).toBe(newer)
})

/** `agy` in `bin` that writes its arguments to `log` and exits with `code`. */
function fakeAgy(bin: string, log: string, code: number): void {
  mkdirSync(bin, { recursive: true })
  const script = join(bin, 'fake-agy.ts')
  writeFileSync(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))); console.error('gone?'); process.exit(${code})\n`,
  )
  if (process.platform === 'win32')
    writeFileSync(join(bin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  else {
    writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(join(bin, 'agy'), 0o755)
  }
}

test("cleanAgyConversation: agy's own clean of the id, with launch.agy's program; its failure with what it said", async () => {
  const dir = temp()
  const id = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
  const bin = join(dir, 'bin')
  const log = join(dir, 'args.json')
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` }
  fakeAgy(bin, log, 0)
  expect(await cleanAgyConversation(['agy', '--sandbox'], id, env)).toEqual({ ok: true })
  expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual(['conversations', 'clean', '--yes', id])
  fakeAgy(bin, log, 3)
  expect(await cleanAgyConversation(['agy'], id, env)).toEqual({
    ok: false,
    error: 'agy conversations clean exited with 3: gone?',
  })
  expect(await cleanAgyConversation(['agy'], id, { ...env, PATH: join(dir, 'none') }, 'linux')).toMatchObject({
    ok: false,
  })
})
