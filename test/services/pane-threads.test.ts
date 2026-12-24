// A thread handed to a pane, as `spawn-agent` prints it, before the session there has an id (#1446,
// services/pane-threads.ts): it follows to the session that starts in that terminal and to no other, and
// whoever handed it over hears once when none does.
import { beforeEach, describe, expect, test } from 'bun:test'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { listEntries, removeEntry, updateEntry } from '../../src/adapters/schedule-store.ts'
import { entriesOf, getThread, watchesOf } from '../../src/adapters/work-thread-store.ts'
import { CODEX_DELIVERY_UNKNOWN, type ScheduleEntry, targetOf } from '../../src/core/schedule-rules.ts'
import type { Item } from '../../src/core/types.ts'
import {
  handedParty,
  itemInPane,
  itemParty,
  type Party,
  type SessionParty,
  type ThreadHead,
} from '../../src/core/work-threads.ts'
import { paneThreadTick } from '../../src/services/pane-threads.ts'
import {
  lineMissed,
  newThread,
  type PostInput,
  postEntry,
  setFields,
  type ThreadsCtx,
  watch,
} from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const CFG = { agents: true, gapSec: 60, share: true, verify: null }
const MIN = 60_000
const MORE = '. More: board thread changes'
const session = (key: string, name: string): SessionParty => ({ kind: 'session', key, name })
const lead = session('11111111-1111-4111-8111-111111111111', 'lead')
const cleo = session('33333333-3333-4333-8333-333333333333', 'клео 100%')
const NEW = '22222222-2222-4222-8222-222222222222'
const OTHER = '44444444-4444-4444-8444-444444444444'
const owner: Party = { kind: 'owner' }

let db: BoardDb
let now = 0
let tick: ReturnType<typeof paneThreadTick>
beforeEach(() => {
  isolatedHome()
  db = openDb({ create: true }) as BoardDb
  now = Date.parse('2026-12-17T10:00:00Z')
  tick = paneThreadTick()
})

const by = (actor: Party): ThreadsCtx => {
  now += 1000
  return { db, cfg: CFG, actor, now }
}
const live = (h: ThreadHead): ThreadHead => getThread(db, h.id) as ThreadHead
const give = (to: Party, from: Party = lead, title = 'Map the prices'): ThreadHead =>
  newThread(by(from), { lane: 'atlas', title, to }).head
const post = (actor: Party, h: ThreadHead, input: PostInput) => postEntry(by(actor), live(h), input)
const pending = (key: string) => listEntries().filter(e => e.key === key)
const lines = (key: string): string[] => pending(key).map(e => e.text)
/** The scheduler's patience with the lines of `key` is over. */
const giveUp = (key: string): void => {
  for (const e of pending(key)) lineMissed(removeEntry(e.id, 'missed') as ScheduleEntry, CFG)
}

const item = (over: Partial<Item>): Item => ({ name: '', session: null, sleeping: false, ...over }) as Item
/** The agent in the pane before herdr gives it an id, and the session it is then. */
const AT = { pane: 'w5:pNZ', terminal: 't-1' }
const starting = (prefix = '', over: Partial<Item> = {}): Item => item({ key: `${prefix}pane-w5:pNZ`, ...AT, ...over })
const started = (prefix = '', over: Partial<Item> = {}): Item =>
  item({ key: `${prefix}${NEW}`, session: NEW, name: 'mapper', ...AT, ...over })
/** Whoever hands work out, on the board. */
const on = (p: SessionParty): Item => item({ key: p.key, session: p.key, name: p.name, agent: 'claude' })
const refresh = (items: Item[] | null, over: { online?: (d: string) => boolean; waitMin?: number } = {}): number =>
  tick({ db, cfg: CFG, items, now, waitMin: 240, online: () => true, ...over })

describe.each([
  ['here', ''],
  ['on another device', '@laptop:'],
])('a pane %s', (_where, prefix) => {
  const pane = (over: Partial<Item> = {}) => itemParty(starting(prefix, over))
  const key = `${prefix}${NEW}`

  test('the thread, its watch and the line follow to the session that starts in that terminal', () => {
    const head = give(pane())
    expect(live(head).assignee).toEqual({ ...session(`${prefix}pane-w5:pNZ`, 'w5:pNZ'), terminal: 't-1' })
    expect(refresh([on(lead)])).toBe(0)
    expect(refresh([on(lead), starting(prefix)])).toBe(0)
    expect(refresh([on(lead), started(prefix)])).toBeGreaterThan(0)
    expect(live(head).assignee).toEqual(session(key, 'mapper'))
    expect(lines(key)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(pending(key)[0]).toMatchObject({ name: 'mapper', noWake: true })
    expect(pending(key)[0]).not.toHaveProperty('terminal')
    // It is the session's from here on: the next note is in the same line, its own words are not news.
    post(session(key, 'mapper'), head, { text: 'on it' })
    post(lead, head, { text: 'start with 2019' })
    expect(lines(key)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(refresh([on(lead), started(prefix)])).toBe(0)
    expect(lines(`${prefix}pane-w5:pNZ`)).toEqual([])
  })

  test('a session in another terminal of the pane gets nothing: no thread, no watch, no line', () => {
    const head = give(pane())
    const items = [on(lead), started(prefix, { terminal: 't-2' })]
    expect(refresh(items)).toBe(0)
    expect(live(head).assignee).toMatchObject({ key: `${prefix}pane-w5:pNZ`, terminal: 't-1' })
    expect(watchesOf(db, key)).toEqual([])
    const [line] = pending(`${prefix}pane-w5:pNZ`)
    if (!line) throw new Error('no line')
    expect(targetOf(line, [starting(prefix, { terminal: 't-2' })], () => 'default')).toEqual({})
    expect(targetOf(line, [starting(prefix)], () => 'default').item?.key).toBe(`${prefix}pane-w5:pNZ`)
  })

  // #1360: the card of whatever starts in the pane a sleeper had goes by the sleeper's id at first.
  const asSleeper = (over: Partial<Item> = {}): Item =>
    started(prefix, { key: `${prefix}${OTHER}`, session: OTHER, name: 'the sleeper', unnamed: true, ...over })

  test('an agent whose card still goes by the id of the sleeper that had the pane: nothing moves to the sleeper', () => {
    const head = give(pane())
    const waiting = live(head)
    now += 9 * MIN
    expect(refresh([on(lead), asSleeper()])).toBe(0)
    expect(live(head)).toEqual(waiting)
    expect(watchesOf(db, `${prefix}${OTHER}`)).toEqual([])
    expect(lines(`${prefix}${OTHER}`)).toEqual([])
    // Somebody is there, so the pane is not empty.
    now += 9 * MIN
    refresh([on(lead), asSleeper()])
    expect(lines(lead.key)).toEqual([])
    // Another session, it turns out.
    refresh([on(lead), started(prefix)])
    expect(live(head).assignee).toEqual(session(key, 'mapper'))
    expect(lines(key)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(lines(`${prefix}${OTHER}`)).toEqual([])
  })

  test('the sleeper itself woke up there: it gets the thread once it is named', () => {
    const head = give(pane())
    refresh([asSleeper()])
    const { unnamed: _, ...woken } = asSleeper()
    refresh([woken])
    expect(live(head).assignee).toEqual(session(`${prefix}${OTHER}`, 'the sleeper'))
  })

  test('handed over while its card goes by the sleeper’s id: by its pane it is the terminal’s, by the sleeper’s name the sleeper', () => {
    const items = [on(lead), asSleeper()]
    const there = itemInPane(items, 'pane-w5:pNZ', prefix ? 'laptop' : undefined) as Item
    const inPane = { ...session(`${prefix}pane-w5:pNZ`, 'w5:pNZ'), terminal: 't-1' }
    for (const word of ['pane-w5:pNZ', 'w5:pNZ', 'pane-W5:PNZ', `${prefix}pane-w5:pNZ`])
      expect(handedParty(there, word)).toEqual(inPane)
    for (const word of ['the sleeper', OTHER, `${prefix}${OTHER}`])
      expect(handedParty(there, word)).toEqual(session(`${prefix}${OTHER}`, 'the sleeper'))
    // One with an id of its own is itself, however it is called.
    expect(handedParty(started(prefix), 'pane-w5:pNZ')).toEqual(session(key, 'mapper'))
  })

  test('a session that starts after the scheduler gave the line up: the thread, and the line made again', () => {
    const head = give(pane())
    now += 240 * MIN
    giveUp(`${prefix}pane-w5:pNZ`)
    expect(listEntries()).toEqual([])
    refresh([on(lead), started(prefix)])
    expect(live(head).assignee).toEqual(session(key, 'mapper'))
    expect(lines(key)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
    expect(pending(key)[0]).not.toHaveProperty('terminal')
    refresh([on(lead), started(prefix)])
    expect(pending(key)).toHaveLength(1)
  })

  test('the line starts its wait anew at the session it goes to', () => {
    give(pane())
    const [line] = pending(`${prefix}pane-w5:pNZ`)
    const waited = {
      why: 'gone',
      tried: now,
      waited: 239 * MIN,
      pendingSince: now,
      gone: 1,
      stuckSince: now,
      stuckFor: 9,
    }
    updateEntry(line?.id, e => ({ ...e, ...waited }))
    refresh([started(prefix)])
    const [moved] = pending(key)
    expect(moved?.id).toBe(line?.id as string)
    for (const field of Object.keys(waited)) expect(moved).not.toHaveProperty(field)
  })

  test('what the session made and watches there follows it too', () => {
    const me = pane({ name: 'mapper' })
    const head = give(cleo, me)
    watch(by(me), { session: me, target: 'lane:tax', what: 'status', idle: false, wake: false })
    post(me, head, { summary: 'my own words' })
    refresh([started(prefix)])
    expect(live(head).createdBy).toEqual(session(key, 'mapper'))
    expect(watchesOf(db, key).map(w => [w.target, w.terminal])).toEqual([
      [head.id, undefined],
      ['lane:tax', undefined],
    ])
    post(cleo, head, { status: 'waiting', waitingOn: 'the sheet' })
    expect(lines(key)).toEqual([`atlas-1 waiting: the sheet${MORE}`])
  })
})

test('a line the session took before it had its id is not said again', () => {
  const head = give(itemParty(starting()))
  for (const e of pending('pane-w5:pNZ')) removeEntry(e.id)
  refresh([on(lead), started()])
  expect(live(head).assignee).toEqual(session(NEW, 'mapper'))
  expect(lines(NEW)).toEqual([])
})

test('a note after the line was given up: one line says both, and the late session gets that one', () => {
  const head = give(itemParty(starting()))
  giveUp('pane-w5:pNZ')
  post(lead, head, { summary: 'start with 2019' })
  expect(lines('pane-w5:pNZ')).toEqual([`atlas-1 (handed to you) doing: start with 2019${MORE}`])
  refresh([on(lead), started()])
  expect(lines(NEW)).toEqual([`atlas-1 (handed to you) doing: start with 2019${MORE}`])
})

test('a line given up for a terminal that lost the pane says nothing to the next one there', () => {
  give(itemParty(starting()))
  const [old] = pending('pane-w5:pNZ')
  const next = give(itemParty(starting('', { terminal: 't-2' })), lead, 'Tax rates')
  for (const e of pending('pane-w5:pNZ')) removeEntry(e.id)
  lineMissed(old as ScheduleEntry, CFG)
  refresh([on(lead), started('', { terminal: 't-2' })])
  expect(live(next).assignee).toEqual(session(NEW, 'mapper'))
  expect(lines(NEW)).toEqual([])
})

test('a line on its way into the pane right now is not moved under the scheduler: at the next refresh', () => {
  const head = give(itemParty(starting()))
  const [line] = pending('pane-w5:pNZ')
  updateEntry(line?.id, e => ({ ...e, claim: { pid: 1, at: now } }))
  expect(refresh([started()])).toBe(0)
  expect(live(head).assignee).toMatchObject({ key: 'pane-w5:pNZ' })
  expect(pending('pane-w5:pNZ')).toHaveLength(1)
  removeEntry(line?.id)
  refresh([started()])
  expect(live(head).assignee).toEqual(session(NEW, 'mapper'))
  expect(lines(NEW)).toEqual([])
})

test('a line typed into a Codex and not seen there yet stays that at the session: never typed again', () => {
  give(itemParty(starting()))
  const [line] = pending('pane-w5:pNZ')
  const typed = { why: CODEX_DELIVERY_UNKNOWN, claim: { pid: 1, at: now }, pendingSince: now, codexTyped: { at: now } }
  updateEntry(line?.id, e => ({ ...e, ...typed }))
  refresh([started('', { agent: 'codex' })])
  expect(pending(NEW)[0]).toMatchObject({ id: line?.id, ...typed })
})

test('a pane of a device whose board does not say its terminals: only a session that goes by the pane', () => {
  const { terminal: _, ...old } = started('@laptop:')
  expect(itemInPane([old as Item], 'pane-w5:pNZ', 'laptop')).toBeUndefined()
  const { terminal: _t, ...fresh } = starting('@laptop:')
  expect(itemInPane([fresh as Item], 'pane-w5:pNZ', 'laptop')?.key).toBe('@laptop:pane-w5:pNZ')
  // This computer's herdr may not say them either: as before.
  const { terminal: _l, ...here } = started()
  expect(itemInPane([here as Item], 'pane-w5:pNZ')?.key).toBe(NEW)
})

describe('nobody comes', () => {
  const handed = () => itemParty(starting())
  const told = `atlas-1: no session started in w5:pNZ, the pane atlas-1 was handed to. Hand it to another one: board thread set atlas-1 --assignee <session>`

  test('no agent in the terminal: whoever handed the thread over hears once, and a late session still gets it', () => {
    const head = give(handed())
    // Another terminal's session in that pane is nobody either.
    const items = [on(lead), started('', { terminal: 't-2' })]
    refresh(items)
    now += 9 * MIN
    refresh(items)
    expect(lines(lead.key)).toEqual([])
    now += MIN
    refresh(items)
    expect(lines(lead.key)).toEqual([told])
    expect(live(head).status).toBe('doing')
    expect(entriesOf(db, head.id).at(-1)).toMatchObject({ type: 'system', author: owner })
    now += 60 * MIN
    refresh(items)
    // The board started again.
    tick = paneThreadTick()
    refresh(items)
    now += 60 * MIN
    refresh(items)
    expect(lines(lead.key)).toEqual([told])
    refresh([on(lead), started()])
    expect(live(head).assignee).toEqual(session(NEW, 'mapper'))
    expect(lines(NEW)).toEqual([`atlas-1 (handed to you) doing: Map the prices${MORE}`])
  })

  test('an agent that sits there with no id and does not take the line: after half an hour', () => {
    give(handed())
    const items = [on(lead), starting()]
    refresh(items)
    now += 28 * MIN
    refresh(items)
    expect(lines(lead.key)).toEqual([])
    now += 2 * MIN
    refresh(items)
    refresh(items)
    expect(lines(lead.key)).toEqual([told])
  })

  test('an agent that never has an id took the line: nobody is told', () => {
    give(handed())
    for (const e of pending('pane-w5:pNZ')) removeEntry(e.id)
    refresh([on(lead), starting()])
    now += 60 * MIN
    refresh([on(lead), starting()])
    refresh([on(lead)])
    now += 60 * MIN
    refresh([on(lead)])
    expect(lines(lead.key)).toEqual([])
  })

  test('told before the scheduler drops the line, however short its patience is', () => {
    give(handed())
    refresh([on(lead)], { waitMin: 8 })
    now += 4 * MIN
    refresh([on(lead)], { waitMin: 8 })
    expect(lines(lead.key)).toEqual([told])
  })

  test.each([
    ['the owner handed it over', owner, [on(lead)]],
    ['whoever handed it over is not on the board any more', lead, []],
  ] as const)('%s: the thread waits on the owner', (_what, from, items) => {
    const head = give(handed(), from)
    refresh([...items])
    now += 10 * MIN
    refresh([...items])
    expect(live(head)).toMatchObject({ status: 'owner', waitingOn: told.replace('atlas-1: ', '') })
    const { rev } = live(head)
    now += 60 * MIN
    refresh([...items])
    expect(live(head).rev).toBe(rev)
  })

  test('a thread that waits on the owner already keeps its question, and says it in the feed', () => {
    const head = give(handed(), owner)
    post(owner, head, { status: 'owner', waitingOn: 'which year?' })
    refresh([])
    now += 10 * MIN
    refresh([])
    expect(live(head)).toMatchObject({ status: 'owner', waitingOn: 'which year?' })
    expect(entriesOf(db, head.id).at(-1)?.text).toContain('no session started in w5:pNZ')
  })

  test('a device that is not heard now is no empty pane: counted from when it is back', () => {
    give(itemParty(starting('@laptop:')))
    refresh([on(lead)], { online: () => false })
    now += 60 * MIN
    refresh([on(lead)], { online: () => false })
    refresh([on(lead)])
    now += 9 * MIN
    refresh([on(lead)])
    expect(lines(lead.key)).toEqual([])
    now += MIN
    refresh([on(lead)])
    expect(lines(lead.key)).toEqual([told])
  })

  test('a thread closed or handed to another one meanwhile, and a refresh that failed: nothing', () => {
    const closed = give(handed())
    const other = give(handed(), lead, 'Tax rates')
    post(owner, closed, { status: 'dropped' })
    setFields(by(lead), live(other), { assignee: cleo })
    refresh([on(lead)])
    now += 60 * MIN
    refresh(null)
    refresh([on(lead)])
    expect(lines(lead.key)).toEqual([`atlas-1 dropped${MORE}`])
  })
})

test('the pane holds another terminal at the next hand-over: only that thread is the new session’s', () => {
  const first = give(itemParty(starting()))
  const second = give(itemParty(starting('', { terminal: 't-2' })), lead, 'Tax rates')
  refresh([on(lead), started('', { terminal: 't-2' })])
  expect(live(first).assignee).toMatchObject({ key: 'pane-w5:pNZ', terminal: 't-1' })
  expect(live(second).assignee).toEqual(session(NEW, 'mapper'))
  expect(watchesOf(db, NEW).map(w => w.target)).toEqual([second.id])
  expect(lines(NEW)).toEqual([`atlas-2 (handed to you) doing: Tax rates${MORE}`])
})

test('the same thread handed to the next terminal of the pane: that session hears it is its work', () => {
  const head = give(itemParty(starting()))
  setFields(by(lead), live(head), { assignee: itemParty(starting('', { terminal: 't-2' })) })
  refresh([on(lead), started('', { terminal: 't-2' })])
  expect(live(head).assignee).toEqual(session(NEW, 'mapper'))
  expect(lines(NEW)).toEqual([`atlas-1 (handed to you): Map the prices${MORE}`])
})

test('a pane whose terminal nobody said (handed over before, or an older node): stays as it was', () => {
  const head = give(session('pane-w5:pNZ', 'pane-w5:'))
  refresh([on(lead), started()])
  now += 60 * MIN
  refresh([on(lead)])
  expect(live(head).assignee).toEqual(session('pane-w5:pNZ', 'pane-w5:'))
  expect(lines(lead.key)).toEqual([])
  expect(lines('pane-w5:pNZ')).toHaveLength(1)
  // Its line goes to whatever goes by that pane, as before.
  const [line] = pending('pane-w5:pNZ')
  expect(line && targetOf(line, [starting('', { terminal: 't-9' })], () => 'default').item?.key).toBe('pane-w5:pNZ')
})

test('a session called by its key alone: its whole pane, or the start of its id, never the device', () => {
  const nameOf = (key: string) => itemParty(item({ key })).name
  expect(nameOf('pane-w12:pABC')).toBe('w12:pABC')
  expect(nameOf('@laptop:pane-w5:pNZ')).toBe('w5:pNZ')
  expect(nameOf(OTHER)).toBe('44444444')
  expect(nameOf(`@laptop:${OTHER}`)).toBe('44444444')
})
