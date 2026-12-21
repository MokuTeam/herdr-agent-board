// What a thread's assignee hears (#1314): that the thread was handed to it, once, then what its
// creator and the owner write in it. Its own entries, other sessions' and the board's stay silent to
// it, and a watch set with `board thread watch` hears what it always heard.
import { beforeEach, describe, expect, test } from 'bun:test'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { appendEntry, getThread } from '../../src/adapters/work-thread-store.ts'
import {
  type DigestItem,
  digestLine,
  NOTIFY_BY,
  type Party,
  type ThreadHead,
  type WatchWhat,
} from '../../src/core/work-threads.ts'
import {
  changesFor,
  newThread,
  type PostInput,
  postEntry,
  setFields,
  type ThreadsCtx,
  watch,
} from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

type Session = Extract<Party, { kind: 'session' }>
const session = (key: string, name: string): Session => ({ kind: 'session', key, name })

const START = Date.parse('2026-12-17T10:00:00Z')
const CFG = { agents: true, gapSec: 60, share: true, verify: null }
const owner: Party = { kind: 'owner' }
const lead = session('11111111-1111-4111-8111-111111111111', 'lead')
const ben = session('22222222-2222-4222-8222-222222222222', 'ben')
const cleo = session('pane-wP:p2', 'клео 100%')
const MORE = '. More: board thread changes'

let db: BoardDb
let now = START
beforeEach(() => {
  isolatedHome()
  db = openDb({ create: true }) as BoardDb
  now = START
})

/** Each write a second after the one before. */
const by = (actor: Party, over: Partial<ThreadsCtx> = {}): ThreadsCtx => {
  now += 1000
  return { db, cfg: CFG, actor, now, ...over }
}
const live = (h: ThreadHead): ThreadHead => getThread(db, h.id) as ThreadHead
const give = (to: Session, from: Party = lead, title = 'Map the prices'): ThreadHead =>
  newThread(by(from), { lane: 'atlas', title, to }).head
const post = (actor: Party, h: ThreadHead, input: PostInput) => postEntry(by(actor), live(h), input)
const assign = (actor: Party, h: ThreadHead, assignee: Party | null) => setFields(by(actor), live(h), { assignee })
const pending = (s: Session) => listEntries().filter(e => e.key === s.key && e.by === 'threads')
const lines = (s: Session): string[] => pending(s).map(e => e.text)
/** The scheduler typed it in: its entry goes. */
const deliver = (s: Session): void => {
  for (const e of pending(s)) removeEntry(e.id)
}
const explicit = (s: Session, target: string, what: WatchWhat): void => {
  watch(by(s), { session: s, target, what, idle: false, wake: false })
}

describe('the thread handed over', () => {
  test('created with --to: one line, that wakes nobody; the creator hears nothing', () => {
    const made = newThread(by(lead), { lane: 'atlas', title: 'Map the prices', to: cleo })
    expect(made.told).toEqual([cleo.key])
    expect(lines(cleo)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(pending(cleo)[0]).toMatchObject({ noWake: true, next: now })
    expect(lines(lead)).toEqual([])
    deliver(cleo)
    post(ben, made.head, { text: 'a note of another session' })
    expect(lines(cleo)).toEqual([])
  })

  test('its acceptance lines and a first note join that line; board thread changes lists the thread', () => {
    const cfg = { ...CFG, verify: { model: null, lanes: [], brief: null, profile: null, limitMin: 30, max: 2 } }
    const { head } = newThread(by(lead, { cfg }), {
      lane: 'atlas',
      title: 'Map the prices',
      to: ben,
      verify: true,
      accept: ['every row mapped', 'a report'],
    })
    post(lead, head, { text: 'start with 2019' })
    expect(lines(ben)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(changesFor(by(ben), ben.key).changes.map(c => [c.head.key, c.entries])).toEqual([['atlas-1', 4]])
    expect(lines(ben)).toEqual([])
  })

  test.each([
    ['its creator', lead],
    ['the owner', owner],
    ['another session', session('dan-1', 'dan')],
  ] as const)('set --assignee by %s: one line, and none when it is set again', (_who, actor) => {
    const { head } = newThread(by(lead), { lane: 'atlas', title: 'Map the prices' })
    post(lead, head, { text: 'before it had anybody' })
    assign(actor, head, ben)
    expect(lines(ben)).toEqual([`atlas-1 (handed to you): Map the prices${MORE}`])
    deliver(ben)
    assign(actor, head, ben)
    expect(lines(ben)).toEqual([])
  })

  test('taken by the session itself: silent', () => {
    const { head } = newThread(by(lead), { lane: 'atlas', title: 'Map the prices' })
    assign(ben, head, ben)
    expect(lines(ben)).toEqual([])
    post(lead, head, { text: 'good, start with 2019' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
  })

  test('given to another before the line went out: it says so; from then on the first hears no more of it', () => {
    const head = give(ben)
    assign(lead, head, cleo)
    expect(lines(ben)).toEqual([`atlas-1 (handed to someone else) doing: Map the prices${MORE}`])
    expect(lines(cleo)).toEqual([`atlas-1 (handed to you): Map the prices${MORE}`])
    deliver(ben)
    post(lead, head, { status: 'waiting', waitingOn: 'the ERP export' })
    expect(lines(ben)).toEqual([])
  })

  test('dropped before the line went out: only that', () => {
    const head = give(ben)
    post(lead, head, { status: 'dropped', summary: 'not needed' })
    expect(lines(ben)).toEqual([`atlas-1 dropped: not needed${MORE}`])
  })

  test('several threads at once are one line', () => {
    for (const n of [1, 2, 3, 4]) give(ben, lead, `Part ${n}`)
    expect(lines(ben)).toEqual([
      `atlas-1 (handed to you) doing: Part 1 · atlas-2 (handed to you) doing: Part 2 · atlas-3 (handed to you) doing: Part 3 · and 1 more${MORE}`,
    ])
  })

  test('a caller that briefs the session itself: no line, and what is written later is heard', () => {
    const { head } = newThread(by(lead), { lane: 'atlas', title: 'Map the prices' })
    expect(setFields(by(lead), head, { assignee: ben, briefed: true }).told).toEqual([])
    expect(newThread(by(owner), { lane: 'atlas', title: 'Tax rates', to: ben, briefed: true }).told).toEqual([])
    expect(listEntries()).toEqual([])
    post(lead, head, { text: 'start with 2019' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
  })

  test('told at once with --notify: no second line of the same write', () => {
    const cfg = { ...CFG, verify: { model: null, lanes: [], brief: null, profile: null, limitMin: 30, max: 2 } }
    const notify = [{ key: ben.key, name: ben.name, agent: 'claude' }]
    const { head } = newThread(by(lead, { cfg }), {
      lane: 'atlas',
      title: 'Map the prices',
      to: ben,
      verify: true,
      accept: ['every row mapped', 'a report'],
      notify,
    })
    postEntry(by(lead, { cfg }), live(head), { text: 'two more checks', accept: ['totals', 'taxes'], notify })
    expect(listEntries().map(e => [e.key, e.by])).toEqual([
      [ben.key, NOTIFY_BY],
      [ben.key, NOTIFY_BY],
    ])
  })
})

describe('what is written there later', () => {
  test("the creator's note, status and file reach it, several as one line; its own entries do not", () => {
    const head = give(ben)
    deliver(ben)
    post(lead, head, { text: 'the 2019 sheet has two header rows' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
    post(lead, head, { links: ['https://example.com/sheet'] })
    expect(lines(ben)).toEqual([`atlas-1 +2${MORE}`])
    deliver(ben)
    post(lead, head, { status: 'waiting', summary: 'back for fixes', waitingOn: 'the right sheet' })
    expect(lines(ben)).toEqual([`atlas-1 waiting: the right sheet${MORE}`])
    deliver(ben)
    post(lead, head, { files: [import.meta.path] })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
    deliver(ben)
    post(ben, head, { status: 'doing', summary: 'on it' })
    post(ben, head, { text: 'half of it done' })
    expect(lines(ben)).toEqual([])
    expect(lines(lead)).toEqual([`atlas-1 doing: on it${MORE}`])
  })

  test("the owner's status reaches it without waking, the owner's note as before: at once, in full", () => {
    const head = give(ben)
    deliver(ben)
    post(owner, head, { status: 'waiting', waitingOn: 'the client', directOwner: true })
    expect(lines(ben)).toEqual([`atlas-1 waiting: the client${MORE}`])
    expect(pending(ben)[0]?.noWake).toBe(true)
    deliver(ben)
    post(owner, head, { text: 'check row 5', directOwner: true })
    expect(lines(ben)).toEqual([`atlas-1 (owner): check row 5${MORE}`])
    expect(pending(ben)[0]?.noWake).toBeUndefined()
  })

  test("another session's entries, housekeeping, the board's own entries and a held done stay silent", () => {
    const head = give(ben)
    deliver(ben)
    post(cleo, head, { text: 'by the way' })
    post(cleo, head, { status: 'waiting', waitingOn: 'CI' })
    setFields(by(lead), live(head), { title: 'Map the 2019 prices', lane: 'atlas-2' })
    db.write('test', tx =>
      appendEntry(tx, head.id, { at: now, author: owner, type: 'system', text: 'not delivered', private: true }),
    )
    post(lead, head, { set: { status: 'done', hold: true } })
    expect(lines(ben)).toEqual([])
  })

  test('a thread it made and holds says nothing new', () => {
    const head = give(ben, ben)
    post(ben, head, { text: 'a note to myself' })
    assign(lead, head, lead)
    deliver(ben)
    assign(lead, head, ben)
    post(lead, head, { text: 'yours again' })
    expect(lines(ben)).toEqual([])
    post(lead, head, { status: 'waiting', waitingOn: 'CI' })
    expect(lines(ben)).toEqual([`atlas-1 waiting: CI${MORE}`])
  })

  test('a thread given before this, its watch begun after the hand-over: the next note is heard', () => {
    const head = give(ben)
    deliver(ben)
    db.write('test', tx => {
      tx.db
        .query('UPDATE thread_watch SET since = (SELECT max(seq) FROM thread_entries) WHERE session = ?')
        .run(ben.key)
    })
    expect(db.db.query('SELECT what FROM thread_watch WHERE session = ?').all(ben.key)).toEqual([{ what: 'answers' }])
    post(lead, head, { text: 'new instructions' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
  })

  test('a creator on another device, and an assignee on one: heard under their own keys', () => {
    const day = session('@laptop:33333333-3333-4333-8333-333333333333', 'day')
    const far = session(`@laptop:${ben.key}`, 'ben')
    const here = give(ben, day)
    expect(lines(ben)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    deliver(ben)
    post(day, here, { status: 'waiting', waitingOn: 'your fixes' })
    expect(lines(ben)).toEqual([`atlas-1 waiting: your fixes${MORE}`])
    // The same native id on the other device is another session.
    post(far, here, { text: 'not the creator' })
    expect(lines(ben)).toEqual([`atlas-1 waiting: your fixes${MORE}`])
    const there = give(far, day, 'Tax rates')
    expect(lines(far)).toEqual([`atlas-2 (handed to you) doing: Tax rates${MORE}`])
    deliver(far)
    post(day, there, { text: 'start with 2019' })
    expect(lines(far)).toEqual([`atlas-2 +1${MORE}`])
  })
})

describe('watches set with board thread watch', () => {
  test("on the thread itself: what it asked for, not the creator's notes; the hand-over still", () => {
    const { head } = newThread(by(lead), { lane: 'atlas', title: 'Map the prices' })
    explicit(ben, head.id, 'status')
    assign(lead, head, ben)
    expect(lines(ben)).toEqual([`atlas-1 (handed to you): Map the prices${MORE}`])
    deliver(ben)
    post(lead, head, { text: 'a note' })
    expect(lines(ben)).toEqual([])
    post(cleo, head, { status: 'waiting', waitingOn: 'CI' })
    expect(lines(ben)).toEqual([`atlas-1 waiting: CI${MORE}`])
  })

  test('of a session that does not hold the thread: status changes only, in the words they had', () => {
    explicit(cleo, 'lane:atlas', 'status')
    const head = give(ben)
    expect(lines(cleo)).toEqual([`atlas-1 doing${MORE}`])
    deliver(cleo)
    post(lead, head, { text: 'a note' })
    assign(lead, head, null)
    expect(lines(cleo)).toEqual([])
  })
})

test("a shared thread handed over: the line leaves its title out, which may be a teammate's words", () => {
  const head = give(ben)
  const item = (over: Partial<ThreadHead>): DigestItem => ({
    head: { ...head, ...over },
    status: false,
    entries: 1,
    local: true,
    handed: 'you',
  })
  expect(digestLine([item({})])).toBe(`atlas-1 (handed to you): Map the prices${MORE}`)
  const scope = { kind: 'peer', peer: 'p', topic: 't', key: 'atlas-1', by: 'p', at: START } as ThreadHead['scope']
  expect(digestLine([item({ scope })])).toBe(`atlas-1 (handed to you)${MORE}`)
})
