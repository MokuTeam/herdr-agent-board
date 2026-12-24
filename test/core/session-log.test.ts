// The session log's events (#1115, core/session-log.ts): ids derived from the native record, one
// event per line with a check of what is read, and the model's view of a log.
import { describe, expect, test } from 'bun:test'
import {
  blobName,
  eventId,
  eventLine,
  isSessionEvent,
  leave,
  modelView,
  type Origin,
  readEventLines,
  type SessionEvent,
} from '../../src/core/session-log.ts'

const AT = '2026-12-04T10:00:00.000Z'
const origin = (ref: string, session = 's1', provider = 'claude'): Origin => ({ provider, session, ref })
const user = (ref: string, text: string): SessionEvent => ({
  id: eventId(origin(ref)),
  at: AT,
  origin: origin(ref),
  kind: 'user',
  parts: [{ type: 'text', text }],
})
const summary = (ref: string, upTo?: string): SessionEvent => ({
  id: eventId(origin(ref)),
  at: AT,
  origin: origin(ref),
  kind: 'summary',
  text: `summary ${ref}`,
  ...(upTo !== undefined && { upTo }),
})
const PNG = blobName(new Uint8Array([1, 2, 3]))

describe('ids', () => {
  test('the provider, the native session and the record; #n for the next events of one record', () => {
    expect(eventId(origin('u-1'))).toBe('claude:s1:u-1')
    expect(eventId(origin('12', 'c-9', 'agy'), 2)).toBe('agy:c-9:12#2')
    expect(blobName(new Uint8Array([1, 2, 3]))).toMatch(/^[0-9a-f]{64}$/)
  })

  test('counts of what was left out add up by kind', () => {
    const left: Record<string, number> = {}
    leave(left, 'attachment:date')
    leave(left, 'attachment:date')
    leave(left, 'thinking', 3)
    expect(left).toEqual({ 'attachment:date': 2, thinking: 3 })
  })
})

describe('lines', () => {
  const events: SessionEvent[] = [
    user('u1', 'Привет, 50% done'),
    {
      id: 'claude:s1:a1',
      at: AT,
      origin: origin('a1'),
      kind: 'assistant',
      model: 'm',
      text: 'Reading.',
      calls: [
        { id: 'toolu_1', name: 'Read', input: { path: 'C:\\Work\\a b.txt' } },
        { id: 'toolu_2', name: 'Bash', input: null },
      ],
    },
    {
      id: 'claude:s1:r1',
      at: AT,
      origin: origin('r1'),
      kind: 'tool_result',
      call: 'toolu_1',
      parts: [
        { type: 'text', text: 'ok' },
        { type: 'image', mime: 'image/png', blob: PNG },
      ],
    },
    {
      id: 'claude:s1:r1#1',
      at: AT,
      origin: origin('r1'),
      kind: 'tool_result',
      call: 'toolu_2',
      parts: [],
      error: true,
    },
    summary('c1', 'claude:s1:a1'),
    { id: 'agy:c-9:7', at: AT, origin: origin('7', 'c-9', 'agy'), kind: 'note', text: 'skill body', source: 'skill' },
  ]

  test('an event per line, read back the same', () => {
    const text = `${events.map(eventLine).join('\n')}\n`
    expect(text.split('\n').length).toBe(events.length + 1)
    expect(readEventLines(text)).toEqual({ events, bad: 0 })
  })

  test('a line cut short, not JSON or not an event is counted and skipped; empty lines are not counted', () => {
    const good = eventLine(events[0] as SessionEvent)
    const text = ['', good, 'not json', '{"id":"x"}', '', good.slice(0, 30)].join('\n')
    expect(readEventLines(text)).toEqual({ events: [events[0] as SessionEvent], bad: 3 })
  })

  test('an event is checked: its id from its origin, its fields of the right types', () => {
    const base = events[0] as SessionEvent
    const bad: unknown[] = [
      null,
      [],
      { ...base, id: 'claude:s1:other' },
      { ...base, id: 'claude:s1:u1#0' },
      { ...base, id: 'claude:s1:u1#x' },
      { ...base, at: 'yesterday' },
      { ...base, origin: { provider: 'a:b', session: 's1', ref: 'u1' } },
      { ...base, origin: { provider: 'claude', session: '', ref: 'u1' } },
      { ...base, kind: 'thinking' },
      { ...base, parts: [{ type: 'text' }] },
      { ...base, parts: [{ type: 'image', mime: 'image/png', blob: 'abc' }] },
      { ...base, parts: [{ type: 'text', text: 'x', lost: { name: 'a.png' } }] },
      { ...base, parts: [{ type: 'text', text: 'x', lost: 'gone' }] },
      { ...base, parts: 'text' },
      { ...events[1], calls: [{ id: '', name: 'x', input: 1 }] },
      { ...events[1], calls: [{ id: 'a', name: 'x' }] },
      // JSON leaves an undefined input out: the line would read back as no event.
      { ...events[1], calls: [{ id: 'a', name: 'x', input: undefined }] },
      { ...events[1], model: 3 },
      { ...events[2], call: '' },
      { ...events[2], error: 'yes' },
      { ...events[4], upTo: '' },
      { ...events[5], source: undefined },
    ]
    for (const v of bad) expect(isSessionEvent(v)).toBe(false)
    for (const e of events) expect(isSessionEvent(e)).toBe(true)
    expect(isSessionEvent({ ...base, id: 'claude:s1:u1#12' })).toBe(true)
    // A key of a later version is kept, not refused.
    expect(isSessionEvent({ ...base, extra: 1 })).toBe(true)
  })
})

describe('the model view', () => {
  const ids = (events: SessionEvent[]) => events.map(e => e.id)

  test('without a summary: every event', () => {
    const log = [user('1', 'a'), user('2', 'b')]
    expect(modelView(log)).toEqual(log)
  })

  test('the last summary, then every event after its upTo: the preserved ones and those after it', () => {
    const log = [user('1', 'a'), user('2', 'b'), user('3', 'kept'), summary('s', 'claude:s1:2'), user('4', 'after')]
    expect(ids(modelView(log))).toEqual(['claude:s1:s', 'claude:s1:3', 'claude:s1:4'])
  })

  test('what the harness showed ahead of the last summary leads the view; an event of it that is none is refused (#1502)', () => {
    const shown = { ...user('s', 'first task'), id: 'claude:s1:s#1' }
    const s = { ...summary('s', 'claude:s1:1'), before: [shown] } as SessionEvent
    const log = [user('1', 'a'), user('2', 'kept'), s, user('3', 'after')]
    expect(ids(modelView(log))).toEqual(['claude:s1:s#1', 'claude:s1:s', 'claude:s1:2', 'claude:s1:3'])
    expect(ids(modelView([...log, summary('t')]))).toEqual(['claude:s1:t'])
    expect(readEventLines(eventLine(s))).toEqual({ events: [s], bad: 0 })
    expect(isSessionEvent({ ...s, before: [{ ...shown, id: 'claude:s1:9' }] })).toBe(false)
    expect(isSessionEvent({ ...s, before: shown })).toBe(false)
  })

  test('a summary without upTo, or with one not in the log, covers every event before it', () => {
    for (const s of [summary('s'), summary('s', 'claude:s1:gone')]) {
      const log = [user('1', 'a'), s, user('2', 'b')]
      expect(ids(modelView(log))).toEqual(['claude:s1:s', 'claude:s1:2'])
    }
  })

  test('a second compaction: its summary leads, the first one is covered', () => {
    const log = [
      user('1', 'a'),
      summary('s1', 'claude:s1:1'),
      user('2', 'b'),
      user('3', 'c'),
      summary('s2', 'claude:s1:2'),
      user('4', 'd'),
    ]
    expect(ids(modelView(log))).toEqual(['claude:s1:s2', 'claude:s1:3', 'claude:s1:4'])
  })
})
