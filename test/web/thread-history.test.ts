// The sheet's conversation as it is read back (web/src/models/thread-history.ts), over a transcript
// that grows meanwhile, read as the board reads it: the detail's window moves on, older pages come
// in above it, and what is drawn is the conversation read whole, with nothing missing unsaid and
// nothing twice.
import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionThread } from '../../src/adapters/claude-home.ts'
import { readOlderTurns } from '../../src/adapters/older-turns.ts'
import { isMessage } from '../../src/core/thread-pages.ts'
import { type ConversationTurn, parseConversation } from '../../src/core/transcript.ts'
import {
  follow,
  hasPlaces,
  KEPT_MESSAGES,
  MOST_MESSAGES,
  type ReadThread,
  type ThreadGap,
  withPage,
} from '../../web/src/models/thread-history.ts'
import { longSession, picture, rounds } from '../support/long-transcript.ts'
import { call, jsonl, type Line, result, said, user } from '../support/queue-fixtures.ts'

const dir = mkdtempSync(join(tmpdir(), 'board-history-'))
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

const OPTS = { compactions: true }
let files = 0
/** A session's transcript, and what its sheet reads of it. */
function session(lines: readonly Line[]) {
  const path = join(dir, `s${++files}.jsonl`)
  let text = jsonl([...lines])
  writeFileSync(path, text)
  return {
    add(more: readonly Line[]) {
      text += jsonl([...more])
      appendFileSync(path, jsonl([...more]))
    },
    detail: (window = 60) => readSessionThread(path, window, {}, { ...OPTS, places: true }),
    page: (before: number) => readOlderTurns(path, before, OPTS),
    whole: () => parseConversation(text.split('\n'), Number.POSITIVE_INFINITY, OPTS),
  }
}
type Session = ReturnType<typeof session>

const UP = false // the reader is up in the conversation
const FOOT = true

const gaps = (t: ReadThread | null) => (t?.turns ?? []).flatMap(m => (m.role === 'gap' ? [m.before] : []))
const turns = (t: ReadThread | null) =>
  (t?.turns ?? []).filter((m): m is Exclude<ConversationTurn | ThreadGap, ThreadGap> => m.role !== 'gap')
const open = (s: Session): ReadThread => {
  const t = follow(null, s.detail(), FOOT)
  if (!t) throw new Error('no places')
  return t
}
async function back(s: Session, t: ReadThread, before = gaps(t).at(-1) ?? 0): Promise<ReadThread> {
  return withPage(t, before, await s.page(before))
}
async function toStart(s: Session, t: ReadThread): Promise<ReadThread> {
  let now = t
  for (let n = 0; gaps(now).length; n++) {
    if (n > 500) throw new Error('no end')
    now = await back(s, now)
  }
  return now
}

describe('read back while the session goes on', () => {
  test('opened, it is the detail’s window under one gap; read to the start, it is the whole conversation', async () => {
    const s = session(rounds(0, 80))
    const opened = open(s)
    expect(gaps(opened)).toEqual([s.detail().history?.before as number])
    expect(turns(opened)).toEqual(s.detail().conversation)
    expect(turns(await toStart(s, opened))).toEqual(s.whole())
  })

  test('the window moves on under the pages read: nothing missing, nothing twice', async () => {
    const s = session(rounds(0, 60))
    let t = await back(s, await back(s, open(s)))
    for (let n = 60; n < 75; n++) {
      s.add(rounds(n, n + 1))
      t = follow(t, s.detail(), n % 2 ? UP : FOOT) as ReadThread
      // The one gap is the start not read yet: what left the window is still there.
      expect(gaps(t)).toHaveLength(1)
      const all = s.whole()
      expect(turns(t)).toEqual(all.slice(all.length - turns(t).length))
      if (n % 5 === 0) t = await back(s, t)
    }
    expect(turns(await toStart(s, t))).toEqual(s.whole())
  })

  test('up in the window with nothing read back yet, what leaves it stays too; at the foot it goes, as ever', () => {
    const s = session(rounds(0, 60))
    const opened = open(s)
    s.add(rounds(60, 61))
    const up = follow(opened, s.detail(), UP) as ReadThread
    expect(turns(up).length).toBeGreaterThan(60)
    expect(gaps(up)).toEqual(gaps(opened))
    const all = s.whole()
    expect(turns(up)).toEqual(all.slice(all.length - turns(up).length))
    expect(turns(follow(up, s.detail(), FOOT))).toEqual(s.detail().conversation)
  })

  test('a window that moved on by more than it holds leaves a gap, which its pages close', async () => {
    const s = session(rounds(0, 60))
    let t = await back(s, open(s))
    const read = turns(t)
    s.add(rounds(60, 90))
    t = follow(t, s.detail(), UP) as ReadThread
    expect(gaps(t)).toHaveLength(2)
    // What was being read is as it was, above the gap.
    expect(turns(t).slice(0, read.length)).toEqual(read)
    let pages = 0
    while (gaps(t).length > 1) {
      t = await back(s, t)
      pages++
    }
    expect(pages).toBeGreaterThan(1)
    const all = s.whole()
    expect(turns(t)).toEqual(all.slice(all.length - turns(t).length))
    expect(turns(await toStart(s, t))).toEqual(all)
  })

  test('copies of one message read apart show once, where it first came', async () => {
    const copies = (n: number) => rounds(n, n + 1)
    // Round 30 writes a notice and a message twice; here pictures of 3 MB come between the copies.
    const at = copies(30)
    const second = at.findIndex(l => l.type === 'user' && l.isMeta === true)
    const s = session([
      ...rounds(0, 30),
      ...at.slice(0, second),
      call(1900, 'big', 'Screenshot', {}),
      picture(1901, 'big', 3 << 20),
      ...at.slice(second),
      ...rounds(31, 33),
    ])
    const opened = open(s)
    const note = (t: ReadThread) => turns(t).filter(m => m.role === 'peer' && m.text === 'Note 30').length
    expect(note(opened)).toBe(1)
    const all = await toStart(s, opened)
    expect(note(all)).toBe(1)
    expect(turns(all)).toEqual(s.whole())
  })

  test('a question answered after the window left it behind is read again with its answer', async () => {
    const question = 'Left or right?'
    const ask = { questions: [{ question, header: 'Way', options: [{ label: 'Left' }, { label: 'Right' }] }] }
    const s = session([...rounds(0, 60), said(3600, 'One question:'), call(3601, 'q', 'AskUserQuestion', ask)])
    let t = await back(s, open(s))
    const asked = () => turns(t).find(m => m.role === 'tool' && m.id === 'q')
    expect(asked()).toMatchObject({ done: false, answers: null })
    const read = turns(t).slice(0, -1)
    // Answered from the phone, and the session went on for longer than a window while this page slept.
    s.add([{ ...result(3700, 'q'), toolUseResult: { answers: { [question]: 'Right' } } }, ...rounds(62, 75)])
    t = follow(t, s.detail(), UP) as ReadThread
    expect(turns(t).slice(0, read.length)).toEqual(read)
    expect(gaps(t)).toHaveLength(2)
    while (gaps(t).length > 1) t = await back(s, t)
    expect(asked()).toMatchObject({ done: true, answers: ['Right'] })
    expect(turns(await toStart(s, t))).toEqual(s.whole())
  })

  test('a call that never got a result is over once the window left it, not running', async () => {
    const s = session([user(0, 'go'), call(1, 'lost', 'Bash', { command: 'sleep 1' }), ...rounds(1, 2)])
    const opened = open(s)
    const lost = (t: ReadThread) => turns(t).find(m => m.role === 'tool') as { done: boolean }
    expect(lost(opened).done).toBe(false)
    for (let n = 2; n < 9; n++) s.add(rounds(n, n + 1))
    const t = await toStart(s, follow(opened, s.detail(), UP) as ReadThread)
    expect(lost(t).done).toBe(true)
    expect(turns(t)).toHaveLength(s.whole().length)
    // The newest, in the window, runs.
    s.add([call(900, 'now', 'Bash', { command: 'sleep 2' })])
    expect(turns(open(s)).at(-1)).toMatchObject({ role: 'tool', done: false })
  })

  test('at the foot of a thread read far back, the oldest are let go and can be read again', async () => {
    const s = session(rounds(0, 160))
    let t = await toStart(s, open(s))
    s.add(rounds(160, 161))
    t = follow(t, s.detail(), UP) as ReadThread
    expect(turns(t)).toEqual(s.whole())
    t = follow(t, s.detail(), FOOT) as ReadThread
    expect(turns(t).filter(isMessage)).toHaveLength(KEPT_MESSAGES)
    expect(gaps(t)).toHaveLength(1)
    const all = s.whole()
    expect(turns(t)).toEqual(all.slice(all.length - turns(t).length))
    expect(turns(await toStart(s, t))).toEqual(all)
    expect(MOST_MESSAGES).toBeGreaterThan(KEPT_MESSAGES)
  })
})

describe('what does not join', () => {
  test('a page no gap waits for any more changes nothing', async () => {
    const s = session(rounds(0, 60))
    const opened = open(s)
    const before = gaps(opened)[0] as number
    const page = await s.page(before)
    const once = withPage(opened, before, page)
    expect(withPage(once, before, page)).toBe(once)
  })

  test('another transcript, or one that got shorter, starts over with the window', async () => {
    const one = session(rounds(0, 60))
    const two = session(rounds(100, 160))
    const t = await back(one, open(one))
    const other = follow(t, two.detail(), UP) as ReadThread
    expect(turns(other)).toEqual(two.detail().conversation)
    expect(other.back).toBe(false)
    const short = session(rounds(0, 10)).detail()
    const cut = { ...short, history: { ...(short.history as object), file: t.file } }
    expect(turns(follow(t, cut, UP))).toEqual(short.conversation)
  })

  test('a detail that does not say where its turns are is shown as it came: no thread to read back', () => {
    const { conversation, history } = session(rounds(0, 20)).detail()
    expect(follow(null, { conversation }, FOOT)).toBeNull()
    const bad = [null, 7, {}, { ...history, places: [] }, { ...history, before: 'x' }, { ...history, file: 1 }]
    for (const odd of bad) expect(follow(null, { conversation, history: odd }, FOOT)).toBeNull()
    expect(hasPlaces({ places: [{ pos: 1 }], before: null }, 1)).toBe(true)
    expect(hasPlaces({ places: [{ pos: -1 }], before: null }, 1)).toBe(false)
  })

  test('a conversation with nothing before its window has no gap', () => {
    const t = open(session([user(0, 'hi'), call(1, 'a', 'Bash', {}), result(2, 'a'), said(3, 'hello')]))
    expect(gaps(t)).toEqual([])
    expect([...t.placeOf.values()]).toEqual([...t.placeOf.values()].sort((a, b) => a - b))
  })
})

test('a long session reads back to its start in pages, whatever is in it', async () => {
  const path = join(dir, 'long.jsonl')
  const text = longSession(150, { picture: 400_000 })
  writeFileSync(path, text)
  let t = follow(null, readSessionThread(path, 60, {}, { ...OPTS, places: true }), FOOT) as ReadThread
  while (gaps(t).length) {
    const before = gaps(t).at(-1) as number
    t = withPage(t, before, await readOlderTurns(path, before, OPTS))
  }
  expect(turns(t)).toEqual(parseConversation(text.split('\n'), Number.POSITIVE_INFINITY, OPTS))
})
