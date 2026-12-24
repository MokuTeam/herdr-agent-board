// The session logs on disk (#1115, adapters/session-log-store.ts): events added once, blobs checked
// against their names, head.json changed under its lock, every file private.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionLogsDir } from '../../src/adapters/paths.ts'
import {
  appendSessionLog,
  mendSessionLog,
  putSessionBlobs,
  readSessionBlob,
  readSessionHead,
  readSessionLog,
  sessionLogDir,
  updateSessionHead,
} from '../../src/adapters/session-log-store.ts'
import { blobName, eventId, type Part, type SessionEvent } from '../../src/core/session-log.ts'

const saved = process.env.LOCALAPPDATA
let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'board-session-log-'))
  process.env.LOCALAPPDATA = root
})
afterEach(() => {
  if (saved === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = saved
  rmSync(root, { recursive: true, force: true })
})

const user = (ref: string, text: string): SessionEvent => {
  const origin = { provider: 'claude', session: 's1', ref }
  return { id: eventId(origin), at: '2026-12-04T10:00:00.000Z', origin, kind: 'user', parts: [{ type: 'text', text }] }
}
const mode = (path: string) => statSync(path).mode & 0o777
const posix = process.platform !== 'win32'

describe('events', () => {
  test('added at the end, each id once, read back in order', () => {
    expect(readSessionLog('log-1')).toEqual({ events: [], bad: 0 })
    expect(appendSessionLog('log-1', [user('1', 'Привет'), user('2', '50% done')])).toBe(2)
    // An import read again adds only what is new, a repeat within one call once.
    expect(appendSessionLog('log-1', [user('2', '50% done'), user('3', 'c'), user('3', 'c')])).toBe(1)
    expect(appendSessionLog('log-1', [])).toBe(0)
    const { events, bad } = readSessionLog('log-1')
    expect(bad).toBe(0)
    expect(events.map(e => e.id)).toEqual(['claude:s1:1', 'claude:s1:2', 'claude:s1:3'])
    const file = join(sessionLogsDir(), 'log-1', 'events.jsonl')
    expect(readFileSync(file, 'utf8').split('\n')).toHaveLength(4)
    // Nothing is left of the temp file.
    expect(readdirSync(join(sessionLogsDir(), 'log-1')).sort()).toEqual(['events.jsonl'])
    if (posix) {
      expect(mode(file)).toBe(0o600)
      expect(mode(join(sessionLogsDir(), 'log-1'))).toBe(0o700)
    }
  })

  test('what is not an event is refused before anything is written', () => {
    const bad = { ...user('1', 'a'), id: 'claude:s1:other' }
    expect(() => appendSessionLog('log-1', [user('0', 'ok'), bad])).toThrow(/not a session event/)
    expect(existsSync(join(sessionLogsDir(), 'log-1', 'events.jsonl'))).toBe(false)
  })

  test('an event whose line would not read back as itself is refused before anything is written', () => {
    const origin = { provider: 'claude', session: 's1', ref: 'a' }
    const call = (input: unknown): SessionEvent => ({
      id: eventId(origin),
      at: '2026-12-04T10:00:00.000Z',
      origin,
      kind: 'assistant',
      text: '',
      calls: [{ id: 't1', name: 'X', input }],
    })
    // JSON leaves out an undefined input (the line would read back as no event) and turns NaN into null.
    for (const input of [undefined, { n: Number.NaN }, [undefined]])
      expect(() => appendSessionLog('log-1', [user('0', 'ok'), call(input)])).toThrow(/reads it back/)
    expect(existsSync(join(sessionLogsDir(), 'log-1', 'events.jsonl'))).toBe(false)
    // A key that is undefined reads back as no key: the same event.
    const loose: SessionEvent = { ...call({ a: 1 }) }
    if (loose.kind === 'assistant') loose.model = undefined as unknown as string
    expect('model' in loose).toBe(true)
    expect(appendSessionLog('log-1', [loose])).toBe(1)
    expect(readSessionLog('log-1')).toEqual({ events: [call({ a: 1 })], bad: 0 })
  })

  test('a last line cut short is counted on read, and the next event starts on a line of its own', () => {
    appendSessionLog('log-1', [user('1', 'a')])
    const file = join(sessionLogsDir(), 'log-1', 'events.jsonl')
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"id":"claude:s1:2","at"`)
    expect(readSessionLog('log-1').bad).toBe(1)
    expect(appendSessionLog('log-1', [user('3', 'c')])).toBe(1)
    const { events, bad } = readSessionLog('log-1')
    expect(events.map(e => e.id)).toEqual(['claude:s1:1', 'claude:s1:3'])
    expect(bad).toBe(1)
  })

  test('a record read again gives its images where the log holds a note of a lost one, and changes nothing else (#1491)', () => {
    const image = (n: number): Part => ({ type: 'image', mime: 'image/png', blob: String(n).repeat(64) })
    const lost = (why: string): Part => ({ type: 'text', text: `[lost: ${why}]`, lost: { name: 'a.png', why } })
    const say = (text: string): Part => ({ type: 'text', text })
    const shown = (ref: string, ...parts: Part[]): SessionEvent => ({ ...user(ref, ''), kind: 'user', parts })
    appendSessionLog('log-1', [
      user('1', 'a'),
      shown('2', say('b'), lost('unread'), image(2)),
      shown('3', lost('gone')),
    ])
    const file = join(sessionLogsDir(), 'log-1', 'events.jsonl')
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"id":"claude:s1:4","at"\n`)
    const before = readFileSync(file, 'utf8').split('\n')
    // Of 2 the first image is there now and the second, in the log already, no more; 9 is no event of the log.
    mendSessionLog('log-1', [user('1', 'other'), shown('2', say('b'), image(1), lost('gone')), user('9', 'new')])
    const { events, bad } = readSessionLog('log-1')
    expect(events).toEqual([user('1', 'a'), shown('2', say('b'), image(1), image(2)), shown('3', lost('gone'))])
    expect(bad).toBe(1)
    const after = readFileSync(file, 'utf8').split('\n')
    expect(after.filter((line, i) => line !== before[i])).toHaveLength(1)
    expect(after).toHaveLength(before.length)
    if (posix) expect(mode(file)).toBe(0o600)
  })

  test('a summary read again gets what stood ahead of it once, and keeps the rest of its line (#1502)', () => {
    const origin = { provider: 'claude', session: 's1', ref: 's' }
    const base = { id: eventId(origin), at: '2026-12-04T10:00:00.000Z', origin, kind: 'summary' as const }
    const shown = (text: string): SessionEvent => ({ ...user('s', text), id: eventId(origin, 1) })
    const held: SessionEvent = { ...base, text: 'We did a.', upTo: 'claude:s1:1' }
    appendSessionLog('log-1', [user('1', 'a'), held, user('2', 'b')])
    mendSessionLog('log-1', [{ ...base, text: 'other', before: [shown('first')] }])
    const mended = [user('1', 'a'), { ...held, before: [shown('first')] }, user('2', 'b')]
    expect(readSessionLog('log-1')).toEqual({ events: mended, bad: 0 })
    mendSessionLog('log-1', [{ ...base, text: 'other', before: [shown('second')] }])
    expect(readSessionLog('log-1').events).toEqual(mended)
    // One that would not read back changes nothing.
    appendSessionLog('log-2', [held])
    const broken = { ...user('9', 'x'), id: 'none' }
    expect(() => mendSessionLog('log-2', [{ ...base, text: '', before: [broken] }])).toThrow(/not a session event/)
    expect(readSessionLog('log-2').events).toEqual([held])
  })

  test("a log id is the board's own: no path in it", () => {
    for (const id of ['', '../x', 'a/b', 'a\\b', 'C:x', 'x'.repeat(129)]) expect(() => sessionLogDir(id)).toThrow()
    expect(sessionLogDir('ab_C-9')).toBe(join(sessionLogsDir(), 'ab_C-9'))
  })
})

describe('blobs', () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
  const sha = blobName(png)

  test('saved under the sha256 of their bytes, read back checked', () => {
    putSessionBlobs('log-1', new Map([[sha, png]]))
    putSessionBlobs('log-1', new Map([[sha, png]]))
    expect(readSessionBlob('log-1', sha)).toEqual(png)
    const file = join(sessionLogsDir(), 'log-1', 'blobs', sha)
    if (posix) expect(mode(file)).toBe(0o600)
    expect(readdirSync(join(sessionLogsDir(), 'log-1', 'blobs'))).toEqual([sha])
    // Bytes that no longer fit their name are not given back.
    writeFileSync(file, 'changed')
    expect(readSessionBlob('log-1', sha)).toBeNull()
    expect(readSessionBlob('log-1', '0'.repeat(64))).toBeNull()
  })

  test('a name that does not fit its bytes is refused', () => {
    expect(() => putSessionBlobs('log-1', new Map([['0'.repeat(64), png]]))).toThrow(/does not fit/)
    expect(() => putSessionBlobs('log-1', new Map([['../x', png]]))).toThrow()
  })
})

describe('head', () => {
  test('changed under its lock, read back; none until there is one', () => {
    expect(readSessionHead('log-1')).toBeNull()
    const head = { head: { provider: 'claude', session: 's2' }, marks: { 'claude:s1': 'u9', 'agy:c-1': '12:ab' } }
    expect(updateSessionHead('log-1', () => head)).toEqual(head)
    const next = updateSessionHead('log-1', cur =>
      cur ? { ...cur, marks: { ...cur.marks, 'claude:s2': 'u3' } } : undefined,
    )
    expect(next?.marks).toEqual({ 'claude:s1': 'u9', 'agy:c-1': '12:ab', 'claude:s2': 'u3' })
    // undefined leaves it as it is.
    expect(updateSessionHead('log-1', () => undefined)).toBeUndefined()
    expect(readSessionHead('log-1')?.head.session).toBe('s2')
    expect(readSessionHead('log-1')?.marks['claude:s2']).toBe('u3')
    const file = join(sessionLogsDir(), 'log-1', 'head.json')
    if (posix) expect(mode(file)).toBe(0o600)
  })

  test('a head that is there but cannot be read is an error, never none: its marks are not written over', () => {
    updateSessionHead('log-1', () => ({ head: { provider: 'claude', session: 's2' }, marks: { 'claude:s1': 'u9' } }))
    const file = join(sessionLogsDir(), 'log-1', 'head.json')
    for (const text of ['', '{"head":', JSON.stringify({ head: { provider: 'claude' }, marks: {} })]) {
      writeFileSync(file, text)
      expect(() => readSessionHead('log-1')).toThrow(/cannot be read/)
      let called = false
      const fresh = { head: { provider: 'agy', session: 'c1' }, marks: {} }
      expect(() =>
        updateSessionHead('log-1', () => {
          called = true
          return fresh
        }),
      ).toThrow(/cannot be read/)
      expect(called).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(text)
    }
    // Nothing is left of the lock: the next change goes through.
    writeFileSync(file, JSON.stringify({ head: { provider: 'claude', session: 's2' }, marks: {} }))
    expect(updateSessionHead('log-1', cur => cur ?? undefined)?.head.session).toBe('s2')
  })
})
