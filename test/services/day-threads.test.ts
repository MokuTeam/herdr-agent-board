// A MokuPilot day's open threads follow it to its next conversation (#1358, services/day-watches.ts,
// services/work-threads.ts carryWatches): the assignee of a thread the day handed out hears what the
// new conversation writes there, and the new conversation hears of the threads the day holds. Run by
// the web board's tick, for a Claude and a Codex day, here (its day folder) and on another device
// (what its node's card says). The feed keeps who wrote what.
import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { dayPredecessors } from '../../src/adapters/mokupilot-day.ts'
import { listEntries, removeEntry, updateEntry } from '../../src/adapters/schedule-store.ts'
import { appendEntry, entriesOf, getThread, mineIds, watchesOf } from '../../src/adapters/work-thread-store.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { nodePart } from '../../src/core/node-items.ts'
import { MAX_PER_SESSION } from '../../src/core/schedule-rules.ts'
import type { Item } from '../../src/core/types.ts'
import { isSession, type SessionParty, type ThreadHead } from '../../src/core/work-threads.ts'
import { dayWatchTick } from '../../src/services/day-watches.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { CONTINUATION_KIND, recoverContinuations } from '../../src/services/thread-continuation.ts'
import { beginThreadTurn, stopThreadTurn } from '../../src/services/thread-stop.ts'
import { shareThread } from '../../src/services/work-share.ts'
import {
  confirmClose,
  keepOpen,
  newThread,
  type PostInput,
  postEntry,
  setFields,
  type ThreadsCtx,
  unwatch,
} from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const session = (key: string, name: string): SessionParty => ({ kind: 'session', key, name })
const START = Date.parse('2026-12-17T10:00:00Z')
const VERIFY = { model: null, lanes: [], brief: null, profile: null, limitMin: 30, max: 2 }
const CFG = { agents: true, gapSec: 60, share: true, cases: true as const, verify: VERIFY }
const owner = { kind: 'owner' } as const
const lead = session('11111111-1111-4111-8111-111111111111', 'lead')
const ben = session('22222222-2222-4222-8222-222222222222', 'ben')
const cleo = session('pane-wP:p2', 'клео 100%')
const dan = session('44444444-4444-4444-8444-444444444444', 'dan')
/** The day's conversations, one after the other. */
const CLAUDE = ['a1', 'a2', 'a3'].map(n => `dddddddd-0000-4000-8000-0000000000${n}`)
const CODEX = ['a1', 'a2', 'a3'].map(n => `01a279f4-3909-7e70-bc61-aea44d7687${n}`)
const [one, two, three] = CLAUDE.map((key, i) => session(key, `work-c${i}`)) as [
  SessionParty,
  SessionParty,
  SessionParty,
]
const MORE = '. More: board thread changes'

let db: BoardDb
let now = START
let tick: ReturnType<typeof dayWatchTick>
beforeEach(() => {
  isolatedHome()
  db = openDb({ create: true }) as BoardDb
  now = START
  tick = dayWatchTick()
})

/** Each write a second after the one before. */
const by = (actor: ThreadsCtx['actor'], over: Partial<ThreadsCtx> = {}): ThreadsCtx => {
  now += 1000
  return { db, cfg: CFG, actor, now, ...over }
}
const live = (h: ThreadHead): ThreadHead => getThread(db, h.id) as ThreadHead
const give = (from: SessionParty, to: SessionParty, title = 'Map the prices'): ThreadHead =>
  newThread(by(from), { lane: 'atlas', title, to }).head
const post = (actor: ThreadsCtx['actor'], h: ThreadHead, input: PostInput) => postEntry(by(actor), live(h), input)
const pending = (s: SessionParty) => listEntries().filter(e => e.key === s.key && String(e.by).startsWith('threads'))
const lines = (s: SessionParty): string[] => pending(s).map(e => e.text)
const deliver = (...all: SessionParty[]): void => {
  for (const s of all) for (const e of pending(s)) removeEntry(e.id)
}
const card = (s: SessionParty, over: Partial<Item> = {}): Item =>
  ({ key: s.key, session: s.key, name: s.name, attention: '', ...over }) as Item
/** The board's refresh once the day goes on as `to` after `from`. */
const goOn = (to: SessionParty, from: SessionParty[], others: Item[] = []): number =>
  tick({ db, cfg: CFG, items: [card(to, { day: true }), ...others], now, predecessors: () => from.map(s => s.key) })

interface Day {
  /** The day's conversations as the board's threads name them. */
  as: SessionParty[]
  /** The board's refresh with the `n`th conversation running. */
  runs(n: number): number
}

/** A day on this computer: MokuPilot's day folder says what it goes on from. */
function here(provider: 'claude' | 'codex', ids: string[]): Day {
  const root = mkdtempSync(join(tmpdir(), 'board-day-'))
  const at = new Date(START)
  mkdirSync(join(root, dayName(at)))
  const as = ids.map((key, i) => session(key, `work-c${i}`))
  return {
    as,
    runs(n) {
      const state = {
        provider,
        mode: 'agent',
        fork_session: ids[n],
        rotated_from: ids.slice(0, n),
        ended_at: null,
      }
      writeFileSync(join(root, dayName(at), 'state.json'), JSON.stringify(state))
      const items = [card(as[n] as SessionParty, { day: true, agent: provider }), card(ben)]
      return tick({ db, cfg: CFG, items, now, predecessors: s => dayPredecessors(s, { root, now: at }) })
    },
  }
}

/** A day on the laptop: its node's payload, as this board checks it. */
function away(provider: 'claude' | 'codex', ids: string[]): Day {
  return {
    as: ids.map((key, i) => session(`@laptop:${key}`, `work-c${i}`)),
    runs(n) {
      const key = ids[n]
      const raw = { key, session: key, name: `work-c${n}`, agent: provider, day: true, dayFrom: ids.slice(0, n) }
      const items = [card(ben), ...(nodePart({ items: [raw] }, 'laptop')?.items ?? [])]
      const predecessors = (): never => {
        throw new Error('the day folder is on the laptop')
      }
      return tick({ db, cfg: CFG, items, now, predecessors, log: l => expect(l).not.toContain('laptop') })
    },
  }
}

describe('the day goes on in a new conversation', () => {
  test.each([
    ['a Claude day here', () => here('claude', CLAUDE)],
    ['a Codex day here', () => here('codex', CODEX)],
    ['a Claude day on another device', () => away('claude', CLAUDE)],
    ['a Codex day on another device', () => away('codex', CODEX)],
  ] as const)('%s: its threads stay its own, twice over; closed ones and others stay as they are', (_what, start) => {
    const day = start()
    const [first, second, third] = day.as as [SessionParty, SessionParty, SessionParty]
    day.runs(0)
    const out = give(first, ben)
    const held = give(lead, first, 'Tax rates')
    const closed = give(first, ben, 'Currencies')
    post(ben, closed, { status: 'done', summary: 'all of them' })
    const others = give(lead, cleo, 'Units')
    deliver(first, ben, lead, cleo)

    for (const [n, conversation] of [second, third].entries()) {
      expect(day.runs(n + 1)).toBeGreaterThan(0)
      expect([lines(ben), lines(conversation), lines(lead)]).toEqual([[], [], []])
      post(conversation, out, { text: 'start with 2019' })
      expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
      post(lead, held, { text: 'only the reduced ones' })
      expect(lines(conversation)).toEqual([`atlas-2 +1${MORE}`])
      deliver(ben, conversation)
      post(ben, out, { status: n ? 'doing' : 'waiting', summary: `sheet ${n}` })
      expect(lines(conversation)).toEqual([`atlas-1 ${n ? 'doing: sheet 1' : 'waiting'}${MORE}`])
      deliver(conversation)
      // Once: the next refresh finds nothing to move.
      expect(day.runs(n + 1)).toBe(0)
    }

    expect(lines(first)).toEqual([])
    expect([live(out).createdBy, live(out).assignee]).toEqual([third, ben])
    expect([live(held).createdBy, live(held).assignee]).toEqual([lead, third])
    expect([live(closed).createdBy, live(closed).assignee]).toEqual([first, ben])
    expect([live(others).createdBy, live(others).assignee]).toEqual([lead, cleo])
    // Who wrote what, under the conversation it was written in.
    expect(entriesOf(db, out.id).map(e => e.author)).toEqual([first, second, ben, third, ben])
  })

  test("the owner's post on a thread the day holds goes to the new conversation, at once", () => {
    const held = give(lead, one, 'Tax rates')
    deliver(one)
    goOn(two, [one])
    post(owner, held, { text: 'use the 2020 rates', directOwner: true })
    expect(lines(two)).toEqual([`atlas-1 (owner): use the 2020 rates${MORE}`])
    expect(pending(two)[0]?.noWake).toBeUndefined()
  })

  test('a thread whose watch it dropped follows too, and stays unwatched', () => {
    const out = give(one, ben)
    unwatch(by(one), one.key, out.id)
    deliver(ben)
    goOn(two, [one])
    expect(live(out).createdBy).toEqual(two)
    expect(mineIds(db, two.key)).toEqual([out.id])
    post(two, out, { text: 'start with 2019' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
    post(ben, out, { status: 'done', summary: 'all of them' })
    expect(lines(two)).toEqual([])
  })

  test('an earlier conversation that runs on as a card of its own keeps its threads', () => {
    const out = give(one, ben)
    expect(goOn(two, [one], [card(one)])).toBe(0)
    expect(live(out).createdBy).toEqual(one)
  })

  /** MokuPilot's day folders on this computer, and the board's refresh on one of the days. */
  function folders() {
    const root = mkdtempSync(join(tmpdir(), 'board-days-'))
    return {
      put(date: string, state: unknown) {
        mkdirSync(join(root, date), { recursive: true })
        writeFileSync(join(root, date, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state))
      },
      refresh(date: string, s: SessionParty): number {
        const at = { root, now: new Date(`${date}T10:00:00`) }
        const items = [card(s, { day: true }), card(ben)]
        return tick({ db, cfg: CFG, items, now, predecessors: key => dayPredecessors(key, at) })
      },
    }
  }
  const agentDay = (s: SessionParty, over = {}) => ({ provider: 'claude', mode: 'agent', fork_session: s.key, ...over })

  test('days the board missed, a broken folder between them: their threads and watches move all the same', () => {
    const { put, refresh } = folders()
    const out = give(one, ben)
    const held = give(lead, two, 'Tax rates')
    deliver(one, two, ben)
    put('2026-12-14', agentDay(one, { ended_at: 1 }))
    put('2026-12-15', '{ "provider": ')
    put('2026-12-16', agentDay(two, { ended_at: 1 }))
    put('2026-12-17', agentDay(three, { ended_at: null }))
    expect(refresh('2026-12-17', three)).toBeGreaterThan(0)
    expect([live(out).createdBy, live(held).assignee]).toEqual([three, three])
    expect([watchesOf(db, one.key), watchesOf(db, two.key)]).toEqual([[], []])
    post(three, out, { text: 'start with 2019' })
    expect(lines(ben)).toEqual([`atlas-1 +1${MORE}`])
    post(ben, out, { status: 'waiting' })
    expect(lines(three)).toEqual([`atlas-1 waiting${MORE}`])
  })

  test("the owner's terminal day takes no thread and no watch over; the next agent day has them", () => {
    const { put, refresh } = folders()
    const out = give(one, ben)
    const own = give(two, ben, 'Tax rates')
    const [watched, ownWatched] = [watchesOf(db, one.key), watchesOf(db, two.key)]
    expect([watched.length, ownWatched.length]).toEqual([1, 1])
    put('2026-12-15', agentDay(one, { ended_at: 1 }))
    put('2026-12-16', agentDay(two, { mode: 'terminal', ended_at: null }))
    expect(refresh('2026-12-16', two)).toBe(0)
    expect(live(out).createdBy).toEqual(one)
    expect([watchesOf(db, one.key), watchesOf(db, two.key)]).toEqual([watched, ownWatched])

    put('2026-12-16', agentDay(two, { mode: 'terminal', ended_at: 1 }))
    put('2026-12-17', agentDay(three, { ended_at: null }))
    expect(refresh('2026-12-17', three)).toBeGreaterThan(0)
    expect([live(out).createdBy, live(own).createdBy]).toEqual([three, two])
    expect(watchesOf(db, three.key).map(w => w.target)).toEqual([out.id])
    expect([watchesOf(db, one.key), watchesOf(db, two.key)]).toEqual([[], ownWatched])
  })

  test('more missed conversations with a line waiting than a session may have entries: all of them move', () => {
    const missed = Array.from({ length: MAX_PER_SESSION + 1 }, (_, i) => session(`missed-${i}`, `work-m${i}`))
    const threads = missed.map(s => give(s, ben))
    for (const h of threads) post(ben, h, { status: 'waiting' })
    goOn(two, missed)
    expect(threads.filter(h => isSession(live(h).createdBy, two.key))).toHaveLength(missed.length)
    expect(listEntries().filter(e => e.key === two.key)).toHaveLength(missed.length)
  })

  test('a node of an older version says nothing of its day: nothing moves', () => {
    const at = (s: SessionParty) => session(`@laptop:${s.key}`, s.name)
    const out = give(at(one), ben)
    const raw = { key: two.key, session: two.key, name: two.name, day: true }
    const items = nodePart({ items: [raw] }, 'laptop')?.items ?? []
    expect(items).toHaveLength(1)
    expect(tick({ db, cfg: CFG, items, now, predecessors: () => [at(one).key] })).toBe(0)
    expect(live(out).createdBy).toEqual(at(one))
  })

  test('a note the earlier conversation was told of is not told again with a line of the new one', () => {
    const held = give(lead, one, 'Tax rates')
    deliver(one)
    // The new conversation writes and hears before the board sees it.
    const own = give(two, ben)
    post(ben, own, { status: 'waiting', waitingOn: 'the export' })
    post(lead, held, { text: 'only the reduced ones' })
    goOn(two, [one])
    expect(lines(two)).toEqual([`atlas-2 waiting: the export${MORE}`, `atlas-1 +1${MORE}`])
    post(ben, own, { status: 'doing', summary: 'it came' })
    expect(lines(two).sort()).toEqual([`atlas-1 +1${MORE}`, `atlas-2 doing: it came${MORE}`])
  })
})

describe('a held done', () => {
  /** A thread that asks for verification, given by `from` to `to`. */
  const checked = (from: SessionParty, to: SessionParty): ThreadHead =>
    newThread(by(from), { lane: 'atlas', title: 'Map the prices', to, verify: true }).head
  const failed = (h: ThreadHead) =>
    post(dan, h, { text: 'two rows are missing', status: 'doing', set: { verdict: 'fail' } })

  test.each([
    ['a failed verification', failed, 'atlas-1 verification failed: two rows are missing'],
    [
      'its done kept open by the owner',
      (h: ThreadHead) => keepOpen(by(owner), live(h)),
      'atlas-1 kept open by the owner: your done is back with you',
    ],
  ])('%s reaches the conversation the day is in by then, two moves later', (_what, back, line) => {
    const head = checked(lead, one)
    goOn(two, [one])
    post(two, head, { status: 'done', summary: 'all of them' })
    expect(live(head).proposed).toMatchObject({ by: two, verify: true })
    goOn(three, [one, two])
    // The verifier starts in its folder, and the sleep rules keep it awake.
    expect(live(head).proposed).toMatchObject({ by: three, why: 'all of them' })
    deliver(two, three)
    back(head)
    expect(lines(three)[0]).toStartWith(line)
    expect(lines(two)).toEqual([])
    expect(entriesOf(db, head.id).find(e => e.set?.hold)?.author).toEqual(two)
  })

  test('a day that did not move: the entry that sends its done back is what it was', () => {
    const head = checked(lead, one)
    post(one, head, { status: 'done', summary: 'all of them' })
    expect(failed(head).entry.set).toEqual({ verdict: 'fail', status: 'doing' })
  })

  test('the new conversation does not turn off the check of a done the day said before', () => {
    const head = checked(one, ben)
    post(one, head, { status: 'done', summary: 'did it myself' })
    goOn(two, [one])
    expect(() => setFields(by(two), live(head), { verify: false })).toThrow('does not turn verification off')
  })

  /** The verdict on ben's done, left to the day's first conversation (#1189). */
  const leftToDay = (): ThreadHead => {
    const head = checked(one, ben)
    post(ben, head, { status: 'done', summary: 'all of them' })
    deliver(one, ben)
    post(dan, head, {
      text: 'no access to the orders',
      status: 'waiting',
      waitingOn: 'work-c0: no access to the orders',
      set: { verdict: 'unsure' },
      notify: [one],
    })
    return head
  }

  test('a verdict left to the day, read and not settled: each next conversation gets it once, until one settles it', () => {
    const head = leftToDay()
    const asked = lines(one)
    deliver(one)
    goOn(two, [one])
    expect(lines(two)).toEqual(asked)
    expect(pending(two)[0]).toMatchObject({ verdictOf: head.id, idle: true })
    expect(pending(two)[0]?.noWake).toBeUndefined()
    goOn(two, [one])
    expect(lines(two)).toEqual(asked)
    deliver(two)
    goOn(two, [one])
    expect(lines(two)).toEqual([])
    goOn(three, [one, two])
    expect([lines(two), lines(three)]).toEqual([[], asked])
    post(three, head, { status: 'doing', text: 'take the export' })
    expect(lines(three)).toEqual([])
    goOn(session('dddddddd-0000-4000-8000-0000000000a4', 'work-c3'), [one, two, three])
    expect(listEntries().filter(e => e.verdictOf)).toEqual([])
  })

  test('a verdict left to the day (#1189), not delivered when it goes on: the new conversation gets it and settles it', () => {
    const head = leftToDay()
    const [asked = ''] = lines(one)
    expect(asked).toStartWith('atlas-1 waits on work-c0: no access to the orders. Yours to settle: ')
    // The earlier conversation sat at a dialog (#1389): that is not the next one's.
    updateEntry(pending(one)[0]?.id ?? '', e => ({ ...e, stuck: true, stuckSince: 1, stuckFor: 1, stuckWhy: 'dialog' }))
    goOn(two, [one])
    expect([lines(one), lines(two)]).toEqual([[], [asked]])
    expect(pending(two)[0]).not.toHaveProperty('stuck')
    expect(pending(two)[0]?.noWake).toBeUndefined()
    expect(post(two, head, { status: 'done', summary: 'checked them' }).head).toMatchObject({
      status: 'done',
      proposed: null,
    })
  })

  test('two days gone on before a line went out: it goes along both times, and none is left behind', () => {
    const head = leftToDay()
    const asked = lines(one)
    goOn(two, [one])
    // Another line that waits for the day: what a thread it made has come to.
    const other = give(two, ben)
    post(ben, other, { status: 'waiting', waitingOn: 'the export' })
    goOn(three, [one, two])
    const four = session('dddddddd-0000-4000-8000-0000000000a4', 'work-c3')
    goOn(four, [one, two, three])
    expect([lines(one), lines(two), lines(three)]).toEqual([[], [], []])
    expect(lines(four)).toHaveLength(2)
    expect(lines(four)).toContain(asked[0] as string)
    expect(lines(four).join('\n')).toContain('waiting: the export')
    post(four, head, { status: 'done', summary: 'checked them' })
    expect(lines(four)).toHaveLength(1)
  })

  test('a proposed close confirmed after the move: done, with the words it was proposed with', () => {
    const head = give(lead, one)
    post(one, head, { status: 'owner', waitingOn: 'which year' })
    post(one, head, { status: 'done', summary: 'took 2019' })
    goOn(two, [one])
    expect(confirmClose(by(owner), live(head)).head).toMatchObject({ status: 'done', summary: 'took 2019' })
  })
})

describe('a shared thread', () => {
  const ME = `A${'a'.repeat(42)}`
  const PEER = `B${'b'.repeat(42)}`
  const share = (h: ThreadHead) =>
    shareThread({ ...by(owner), me: ME }, live(h), { kind: 'peer', peer: PEER, topic: `${PEER}/${h.id}` })
  const write = (actor: ThreadsCtx['actor'], h: ThreadHead, input: PostInput) =>
    postEntry(by(actor, { me: ME }), live(h), input)

  test("its head is folded from the feed at each entry, a teammate's too: the day still holds it", () => {
    const head = give(lead, one)
    share(head)
    goOn(two, [one])
    write(lead, head, { text: 'start with 2019' })
    expect(live(head).assignee).toEqual(two)
    const peer = { kind: 'peer', peer: PEER, name: 'anna' } as const
    db.write('test', tx => appendEntry(tx, head.id, { at: now, author: peer, type: 'note', text: 'and 2020' }, ME))
    expect(live(head).assignee).toEqual(two)
    // Given to another, or to nobody, it goes there.
    setFields(by(lead, { me: ME }), live(head), { assignee: ben })
    expect(live(head).assignee).toEqual(ben)
    setFields(by(lead, { me: ME }), live(head), { assignee: null })
    expect(live(head).assignee).toBeNull()
  })

  test('shared after the move: the entry that shares it names who holds it now', () => {
    const head = give(lead, one)
    goOn(two, [one])
    expect(share(head).entry.set?.assignee).toEqual(two)
    expect(live(head).assignee).toEqual(two)
  })
})

describe('what goes on by itself', () => {
  test("the day's saved continuation does not start the conversation it left; the notice goes to the new one", () => {
    const codex = CODEX.map((key, i) => session(key, `work-c${i}`)) as [SessionParty, SessionParty, SessionParty]
    const { head } = newThread(by(lead), {
      lane: 'atlas',
      title: 'Map the prices',
      to: codex[0],
      continueLocal: true,
      continuationAgent: 'codex',
    })
    const out = give(codex[0], ben, 'Tax rates')
    deliver(codex[0], ben)
    beginThreadTurn(codex[0].key)
    post(codex[0], head, { state: 'row 40 of 90' })
    stopThreadTurn(codex[0].key, undefined, true)
    goOn(codex[1], [codex[0]])
    recoverContinuations(defaultDeps(DEFAULT_CONFIG), listEntries(), Date.now())
    expect(listEntries().filter(e => e.kind === CONTINUATION_KIND)).toEqual([])
    expect(live(head)).toMatchObject({ assignee: codex[1], continueLocal: true })

    beginThreadTurn(ben.key)
    stopThreadTurn(ben.key)
    expect(
      listEntries()
        .filter(e => e.by === 'thread-stop')
        .map(e => [e.key, e.text]),
    ).toEqual([[codex[1].key, `${live(out).key} still doing, no report this turn.`]])
  })
})
