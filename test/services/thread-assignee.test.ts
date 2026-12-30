// What a thread's assignee hears (#1314): that the thread was handed to it, once, then what its
// creator and the owner write in it. Its own entries, other sessions' and the board's stay silent to
// it, and a watch set with `board thread watch` hears what it always heard.
import { beforeEach, describe, expect, test } from 'bun:test'
import { type BoardDb, openDb, type Tx } from '../../src/adapters/db.ts'
import { MIGRATIONS } from '../../src/adapters/db-schema.ts'
import { addEntry, listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import {
  appendEntry,
  createThread,
  cursorOf,
  entriesOf,
  getThread,
  rekeySession,
} from '../../src/adapters/work-thread-store.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import {
  type DigestItem,
  digestLine,
  EVENT_FROM,
  NOTIFY_BY,
  type Party,
  type ThreadHead,
  type WatchWhat,
} from '../../src/core/work-threads.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { scheduleFollows } from '../../src/services/session-switch.ts'
import { CONTINUATION_KIND, isThreadNews, recoverContinuations } from '../../src/services/thread-continuation.ts'
import { beginThreadTurn, stopThreadTurn } from '../../src/services/thread-stop.ts'
import {
  answerAsk,
  askOwner,
  changesFor,
  keepOpen,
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
const VERIFY = { ...CFG, verify: { model: null, lanes: [], brief: null, profile: null, limitMin: 30, max: 2 } }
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
    const { head } = newThread(by(lead, { cfg: VERIFY }), {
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
    const notify = [{ key: ben.key, name: ben.name, agent: 'claude' }]
    const { head } = newThread(by(lead, { cfg: VERIFY }), {
      lane: 'atlas',
      title: 'Map the prices',
      to: ben,
      verify: true,
      accept: ['every row mapped', 'a report'],
      notify,
    })
    postEntry(by(lead, { cfg: VERIFY }), live(head), { text: 'two more checks', accept: ['totals', 'taxes'], notify })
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

describe('silent when it was written, silent for good', () => {
  // The same with and without an event pending, which is made anew from where it began.
  const other = (pendingLine: boolean): string => {
    if (!pendingLine) return ''
    give(ben, lead, 'Tax rates')
    return 'atlas-2 (handed to you) doing: Tax rates · '
  }

  test.each([false, true])('a thread that comes back to it (a line pending: %p)', pendingLine => {
    const head = give(ben)
    deliver(ben)
    assign(lead, head, cleo)
    const line = other(pendingLine)
    post(lead, head, { text: 'for cleo: start with 2019' })
    post(lead, head, { summary: 'half of it mapped' })
    post(cleo, head, { text: 'on it' })
    setFields(by(lead), live(head), { title: 'Map the 2019 prices' })
    assign(ben, head, ben)
    expect(lines(ben)).toEqual(line ? [line.replace(' · ', MORE)] : [])
    post(lead, head, { text: 'good, go on from row 40' })
    expect(lines(ben)).toEqual([`${line}atlas-1 +1${MORE}`])
  })

  test.each([false, true])('a thread whose creator changes (a line pending: %p)', pendingLine => {
    const head = give(ben)
    deliver(ben)
    const line = other(pendingLine)
    post(cleo, head, { text: 'by the way' })
    post(cleo, head, { summary: 'half of it mapped' })
    db.write('test', tx => rekeySession(tx, lead.key, cleo.key))
    post(cleo, head, { text: 'yours is the second sheet' })
    expect(lines(ben)).toEqual([`${line}atlas-1 +1${MORE}`])
  })

  test('a note in a pending line stays there when its creator moves to another device', () => {
    const head = give(ben)
    deliver(ben)
    post(lead, head, { text: 'start with 2019' })
    db.write('test', tx => rekeySession(tx, lead.key, `@laptop:${lead.key}`))
    give(ben, cleo, 'Tax rates')
    expect(lines(ben)).toEqual([`atlas-2 (handed to you) doing: Tax rates · atlas-1 +1${MORE}`])
  })

  test("a lane's watcher still hears of a thread moved into it, as before", () => {
    explicit(cleo, 'lane:atlas', 'status')
    const { head } = newThread(by(lead), { lane: 'tax', title: 'Tax rates' })
    const { head: here } = newThread(by(cleo), { lane: 'atlas', title: 'Map the prices' })
    post(lead, here, { text: 'a note' })
    expect(lines(cleo)).toEqual([])
    setFields(by(lead), live(head), { lane: 'atlas' })
    expect(lines(cleo)).toEqual([`${live(head).key} next${MORE}`])
  })
})

describe('the update of a board that ran before this', () => {
  const STEP = MIGRATIONS.findIndex(m => m.sql.includes('ADD COLUMN given'))
  /** The file as that board left it: its tables, and what `fill` writes there. */
  const older = (fill: (tx: Tx) => void): void => {
    db.close()
    isolatedHome()
    const old = openDb({ steps: MIGRATIONS.slice(0, STEP) }) as BoardDb
    old.write('test', fill)
    old.close()
    db = openDb() as BoardDb
  }
  /** Its `new --to ben`: ben's watch, and the cursor of its first one, begin after the hand-over. */
  const gave = (tx: Tx, title: string): ThreadHead => {
    const { head, entry } = createThread(tx, {
      lane: 'atlas',
      title,
      status: 'doing',
      author: lead,
      at: START,
      assignee: ben,
    })
    tx.db
      .query("INSERT INTO thread_watch (session, target, what, name, at, since) VALUES (?, ?, 'answers', ?, ?, ?)")
      .run(ben.key, head.id, ben.name, START, entry.seq)
    tx.db
      .query('INSERT INTO thread_cursor (session, seq, at, asked) VALUES (?, ?, 0, ?) ON CONFLICT DO NOTHING')
      .run(ben.key, entry.seq, entry.seq)
    return head
  }
  const wrote = (tx: Tx, h: ThreadHead, author: Party, over: object) =>
    appendEntry(tx, h.id, { at: START, author, type: 'note', ...over }).entry

  test('its old notes and closed threads are no news; board thread changes still lists them', () => {
    let open: ThreadHead | undefined
    older(tx => {
      for (const title of ['Part 1', 'Part 2', 'Part 3']) {
        const h = gave(tx, title)
        wrote(tx, h, lead, { text: 'start with 2019' })
        wrote(tx, h, lead, { set: { status: 'done', summary: 'closed' } })
      }
      open = gave(tx, 'Part 4')
      wrote(tx, open, lead, { text: 'the last one' })
    })
    expect(lines(ben)).toEqual([])
    post(lead, open as ThreadHead, { text: 'new instructions' })
    expect(lines(ben)).toEqual([`atlas-4 +1${MORE}`])
    expect(changesFor(by(ben), ben.key).changes.map(c => [c.head.key, c.entries])).toEqual(
      expect.arrayContaining([
        ['atlas-1', 2],
        ['atlas-2', 2],
        ['atlas-3', 2],
        ['atlas-4', 2],
      ]),
    )
  })

  test('a line pending through it is told once, with the new news and none of the old', () => {
    let answered: ThreadHead | undefined
    let open: ThreadHead | undefined
    older(tx => {
      const closed = gave(tx, 'Part 1')
      wrote(tx, closed, lead, { set: { status: 'done', summary: 'closed' } })
      answered = gave(tx, 'Part 2')
      open = gave(tx, 'Part 3')
      wrote(tx, answered, lead, { text: 'before the question' })
      wrote(tx, answered, ben, { type: 'ask', text: 'Which year?', set: { status: 'owner', waitingOn: 'Which year?' } })
      const answer = wrote(tx, answered, owner, { type: 'answer', text: '2019', set: { status: 'doing' } })
      const began = cursorIn(tx)
      addEntry({
        key: ben.key,
        text: `atlas-2 doing${MORE}`,
        at: START,
        next: START,
        by: 'threads',
        from: { ...EVENT_FROM },
        noWake: true,
        threadsSince: began,
        threadsSeq: answer.seq,
      })
      tx.db.query('UPDATE thread_cursor SET seq = ?, at = ? WHERE session = ?').run(answer.seq, START, ben.key)
      wrote(tx, open, lead, { text: 'after the line, before the update' })
    })
    expect(lines(ben)).toEqual([`atlas-2 doing${MORE}`])
    expect(pending(ben).map(isThreadNews)).toEqual([false])
    post(cleo, open as ThreadHead, { text: 'by the way' })
    expect(lines(ben)).toEqual([`atlas-2 doing${MORE}`])
    post(lead, open as ThreadHead, { text: 'new instructions' })
    expect(lines(ben)).toEqual([`atlas-2 doing · atlas-3 +1${MORE}`])
    deliver(ben)
    post(lead, answered as ThreadHead, { text: 'and 2020' })
    expect(lines(ben)).toEqual([`atlas-2 +1${MORE}`])
  })
  const cursorIn = (tx: Tx): number =>
    (tx.db.query('SELECT seq FROM thread_cursor WHERE session = ?').get(ben.key) as { seq: number }).seq

  test('both marks start at the newest entry, `asked` stays', () => {
    let first = 0
    let newest = 0
    older(tx => {
      const h = gave(tx, 'Part 1')
      first = cursorIn(tx)
      newest = wrote(tx, h, lead, { text: 'start with 2019' }).seq
    })
    expect(newest).toBeGreaterThan(first)
    expect(cursorOf(db, ben.key)).toEqual({ seq: newest, at: 0, asked: first, given: newest })
  })
})

describe('what a session waits for', () => {
  const started = (): ThreadHead => {
    const { head } = newThread(by(lead, { cfg: VERIFY }), { lane: 'atlas', title: 'Tax rates', to: ben, verify: true })
    deliver(ben)
    postEntry(by(ben, { cfg: VERIFY }), live(head), { status: 'done', summary: 'all of them' })
    return head
  }
  const failed = (head: ThreadHead) =>
    postEntry(by(session('dan-1', 'dan'), { cfg: VERIFY }), live(head), {
      text: 'two rows are missing',
      status: 'doing',
      set: { verdict: 'fail' },
    })
  const sentBack: [string, (h: ThreadHead) => void, string][] = [
    [
      'a failed verification',
      failed,
      'atlas-1 verification failed: two rows are missing. Reasons: board thread show atlas-1',
    ],
    [
      'its done kept open by the owner',
      h => keepOpen(by(owner, { cfg: VERIFY }), live(h)),
      'atlas-1 kept open by the owner: your done is back with you',
    ],
  ]

  test.each(sentBack)('%s reaches the session by the key it has by then (#1362)', (_what, write, line) => {
    for (const to of [session('pane-wP:p9', 'бен 100%'), session(`@laptop:${ben.key}`, 'ben')]) {
      isolatedHome()
      db = openDb({ create: true }) as BoardDb
      const head = started()
      db.write('test', tx => rekeySession(tx, ben.key, to.key, to.name))
      write(head)
      expect(lines(to)).toEqual([line + MORE])
      expect(lines(ben)).toEqual([])
      expect(entriesOf(db, head.id).at(-1)?.set?.back).toEqual(to)
    }
  })

  test.each(sentBack)(
    '%s, not delivered yet when the session moves: a later note keeps it (#1365)',
    (_what, write, line) => {
      const head = started()
      write(head)
      for (const to of [session('pane-wP:p9', 'бен 100%'), session(`@laptop:${ben.key}`, 'ben')]) {
        const from = live(head).assignee as Session
        db.write('test', tx => rekeySession(tx, from.key, to.key, to.name))
        scheduleFollows(from.key, to.key)
        expect(lines(to)).toEqual([line + MORE])
        post(lead, head, { text: 'the second sheet too' })
        expect(lines(to)).toEqual([line + MORE])
        expect(lines(from)).toEqual([])
      }
      // Delivered, it is said: the next note is only that.
      const last = live(head).assignee as Session
      deliver(last)
      post(lead, head, { text: 'and the third' })
      expect(lines(last)).toEqual([`atlas-1 +1${MORE}`])
    },
  )

  test.each(sentBack)('%s after a move there and back: as if it never moved', (_what, write, line) => {
    const head = started()
    db.write('test', tx => rekeySession(tx, ben.key, `@laptop:${ben.key}`))
    db.write('test', tx => rekeySession(tx, `@laptop:${ben.key}`, ben.key))
    write(head)
    expect(lines(ben)).toEqual([line + MORE])
    expect(entriesOf(db, head.id).at(-1)?.set).not.toHaveProperty('back')
  })

  /** What puts a line in ben's schedule; `h` is a thread it holds. */
  const news: [string, (h: ThreadHead) => void][] = [
    ['the hand-over', () => give(ben, lead, 'Tax rates')],
    ["the creator's note", h => post(lead, h, { text: 'start with 2019' })],
    [
      "the creator's summary and the owner's link",
      h => {
        post(lead, h, { summary: 'only 2019' })
        post(owner, h, { links: ['https://example.com/sheet'] })
      },
    ],
  ]
  const waits: [string, (h: ThreadHead) => void][] = [
    [
      "a sub-thread's done",
      h => {
        const child = newThread(by(ben), { lane: 'atlas', title: 'Read the sheet', to: cleo, parent: live(h) }).head
        post(cleo, child, { status: 'done', summary: 'read' })
      },
    ],
    [
      'an answer',
      h => {
        askOwner(by(ben), live(h), 'Which year?')
        answerAsk(by(owner), live(h), '2019')
      },
    ],
    ['a failed verification', () => failed(started())],
    ['its done kept open by the owner', () => keepOpen(by(owner, { cfg: VERIFY }), live(started()))],
    ["the owner's post", h => post(owner, h, { text: 'check row 5', directOwner: true })],
    [
      'a status it watches',
      () => {
        const { head } = newThread(by(lead), { lane: 'atlas', title: 'Tax rates' })
        explicit(ben, head.id, 'status')
        post(lead, head, { status: 'waiting', waitingOn: 'CI' })
      },
    ],
    [
      "the creator's note, then an answer",
      h => {
        post(lead, h, { text: 'start with 2019' })
        askOwner(by(ben), live(h), 'Which year?')
        answerAsk(by(owner), live(h), '2019')
      },
    ],
    [
      'a failed verification the line has no room to spell out',
      () => {
        const head = started()
        const more = ['a', 'b', 'c'].map(title => give(ben, lead, title))
        deliver(ben)
        for (const m of more) post(lead, m, { status: 'waiting', waitingOn: 'CI' })
        post(lead, head, { text: 'start with 2019' })
        const text = lines(ben)
        expect(pending(ben).map(isThreadNews)).toEqual([true])
        failed(head)
        expect(lines(ben)).toEqual(text)
      },
    ],
  ]
  const kinds = [...news.map(k => [...k, false] as const), ...waits.map(k => [...k, true] as const)]

  /** Two threads ben works on: one to go on by itself from its saved state, one it does not report on. */
  const working = () => {
    const cfg = { ...CFG, cases: true as const }
    const on = {
      lane: 'atlas',
      title: 'Map the prices',
      to: ben,
      continueLocal: true,
      continuationAgent: 'codex',
    } as const
    const going = newThread(by(lead, { cfg }), on).head
    const held = give(ben, lead, 'Currencies')
    deliver(ben)
    const save = () => postEntry(by(ben, { cfg }), live(going), { state: 'row 40 of 90' })
    return { held, save }
  }
  const notices = () => listEntries().filter(e => e.by === 'thread-stop' && e.key === lead.key)
  const continuations = () => listEntries().filter(e => e.kind === CONTINUATION_KIND)

  test.each(kinds)(
    '%s in a pending line: the notice and the continuation wait for it or not',
    (_what, write, waiting) => {
      const { held, save } = working()
      write(held)
      expect(pending(ben).map(isThreadNews)).toEqual([!waiting])
      beginThreadTurn(ben.key)
      save()
      stopThreadTurn(ben.key, undefined, true)
      recoverContinuations(defaultDeps(DEFAULT_CONFIG), listEntries(), Date.now())
      expect([notices().length > 0, continuations().length]).toEqual(waiting ? [false, 0] : [true, 1])
    },
  )

  test.each(kinds)(
    '%s after the turn ended: a continuation not queued yet waits for it or not',
    (_what, write, waiting) => {
      const { held, save } = working()
      beginThreadTurn(ben.key)
      save()
      stopThreadTurn(ben.key, undefined, true)
      write(held)
      recoverContinuations(defaultDeps(DEFAULT_CONFIG), listEntries(), Date.now())
      expect(continuations()).toHaveLength(waiting ? 0 : 1)
    },
  )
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

test('#1775 one final event for a bare alias, its resolved address and the creator watch', () => {
  const h = give(ben)
  const alias = session(`@mac:${lead.key}`, 'lead on node')
  const cfg = { ...CFG, actionOnly: [alias.key] }
  const resolveKey = (key: string) => (key === lead.key ? alias.key : key)
  postEntry(by(ben, { cfg, resolveKey }), live(h), { status: 'done', notify: [lead, alias] })
  expect(listEntries().filter(e => e.key === alias.key)).toHaveLength(1)
  expect(listEntries().filter(e => e.key === lead.key)).toHaveLength(0)
})

test('#1775 an owner answer goes through the asker route without a second watch turn', () => {
  const h = give(ben)
  deliver(ben)
  explicit(cleo, h.id, 'all')
  const cfg = { ...CFG, actionOnly: [lead.key, ben.key, cleo.key] }
  askOwner(by(ben, { cfg }), live(h), 'decide')
  const answer = answerAsk(by(owner, { cfg }), live(h), 'yes')
  expect(answer.asker?.key).toBe(ben.key)
  expect(listEntries()).toHaveLength(0)
})

test('#1775 pending explicit schedule survives receipts, independent actions stay separate', () => {
  const h = give(ben)
  deliver(ben)
  const cfg = { ...CFG, actionOnly: [lead.key] }
  const reminder = addEntry({ key: lead.key, text: 'scheduled', next: START + 1000 })
  const write = (input: PostInput) => postEntry(by(ben, { cfg }), live(h), input)
  write({ status: 'waiting', text: 'ordinary wait' })
  write({ text: 'receipt', notify: [lead] })
  expect(listEntries().map(e => e.id)).toEqual([reminder.id])
  for (const text of ['first', 'second']) write({ action: true, notify: [lead, lead], text })
  expect(listEntries().filter(e => e.key === lead.key && e.by === NOTIFY_BY)).toHaveLength(2)
  expect(listEntries().some(e => e.id === reminder.id)).toBe(true)
})
