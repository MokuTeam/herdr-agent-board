// What the web board's refresh asks of board.db (#1463, adapters/db.ts sinceWritten): asked once while
// nobody writes, and what another process wrote is there at the very next refresh. The board keeps one
// connection for its life; every `board` command writes through its own. And what a refresh or a post
// writes never goes by a file as it was before another process wrote it: folder-records.ts has the
// board take its watcher's word for what is shown alone.
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allCards, readCard, shownCards, writeCard } from '../../src/adapters/cards.ts'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { folderTouched } from '../../src/adapters/folder-records.ts'
import { cardsDir, scheduleDir } from '../../src/adapters/paths.ts'
import { addEntry, listEntries } from '../../src/adapters/schedule-store.ts'
import { getThread } from '../../src/adapters/work-thread-store.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { nodeKey } from '../../src/core/nodes.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { Card, Item } from '../../src/core/types.ts'
import type { Party, SessionParty, ThreadHead } from '../../src/core/work-threads.ts'
import { collect } from '../../src/services/board.ts'
import {
  askDecision,
  closeCardDecision,
  decisionsPayload,
  markAnswering,
  NODE_SETTLE_MS,
} from '../../src/services/decisions.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { tellOwnerWatchers } from '../../src/services/owner-watch.ts'
import { paneThreadTick } from '../../src/services/pane-threads.ts'
import {
  askOwner,
  keepThreadsDb,
  newThread,
  postEntry,
  threadsLine,
  watch,
  withThreadsDb,
} from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const CFG = { agents: true, gapSec: 60, share: true, verify: null }
const session = (key: string, name: string): SessionParty => ({ kind: 'session', key, name })
const day = session('dddddddd-0000-4000-8000-00000000000d', 'day')
const anna = session('aaaaaaaa-0000-4000-8000-00000000000a', 'anna')
const NEW = '22222222-2222-4222-8222-222222222222'
const pane: Party = { kind: 'session', key: 'pane-w5:pNZ', name: 'w5:pNZ', terminal: 't-1' }
const item = (p: SessionParty, over: Partial<Item> = {}): Item =>
  ({ key: p.key, session: p.key, name: p.name, attention: '', agent: 'claude', ...over }) as Item

function board() {
  isolatedHome()
  keepThreadsDb(true)
  onTestFinished(() => keepThreadsDb(false))
  let now = Date.parse('2026-12-24T10:00:00Z')
  const items = [item(day), item(anna)]
  const paneTick = paneThreadTick()
  /** The parts of a refresh that ask the database, on the connection the board keeps. */
  const refresh = () => {
    now += 2000
    const cards = new Map([[anna.key, readCard(anna.key) ?? {}]]) as Map<string, Card>
    const decisions = decisionsPayload(items, cards, { now, defaults: true, seen: 0 })
    return withThreadsDb(true, db => {
      if (!db) throw new Error('no database')
      paneTick({ db, cfg: CFG, items, now, waitMin: 240 })
      tellOwnerWatchers({ db, cfg: CFG, items, cards: () => cards, now })
      return { decisions, needsOwner: threadsLine(db).needsOwner }
    })
  }
  /** As a `board` command does it: a connection of its own, open for the one write. */
  const elsewhere = <T>(fn: (db: BoardDb) => T): T => {
    const db = openDb({ create: true }) as BoardDb
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  const by = (db: BoardDb, actor: Party) => {
    now += 1000
    return { db, cfg: CFG, actor, now }
  }
  return { items, refresh, elsewhere, by, now: () => now }
}

test('a refresh with nothing written since the last one reads no thread, watch or decision again', () => {
  const { refresh, elsewhere, by } = board()
  elsewhere(db => {
    watch(by(db, day), { session: day, target: 'owner', what: 'all', idle: false, wake: false })
    const { head } = newThread(by(db, anna), { lane: 'atlas', title: 'Prices' })
    postEntry(by(db, anna), head, { status: 'owner', text: 'which year?', waitingOn: 'which year?' })
  })
  refresh()
  refresh()
  const asked = withThreadsDb(true, db => {
    const spy = spyOn((db as BoardDb).db, 'query')
    refresh()
    const sql = spy.mock.calls.map(([q]) => String(q))
    spy.mockRestore()
    return sql.filter(q => /FROM (threads|thread_watch|decisions|\()/.test(q))
  })
  expect(asked).toEqual([])
})

test('what another process writes is in the next refresh: a thread on the owner, one handed to a pane, a decision', () => {
  const { items, refresh, elsewhere, by, now } = board()
  const told = () => listEntries().filter(e => e.key === day.key && e.by === 'asks')
  elsewhere(db => watch(by(db, day), { session: day, target: 'owner', what: 'all', idle: false, wake: false }))
  refresh()
  expect([refresh().needsOwner, told().length]).toEqual([0, 0])

  const head = elsewhere(db => newThread(by(db, anna), { lane: 'atlas', title: 'Prices' }).head)
  refresh()
  elsewhere(db => postEntry(by(db, anna), head, { status: 'owner', text: 'which year?', waitingOn: 'which year?' }))
  expect(refresh().needsOwner).toBe(1)
  expect(told()[0]?.text).toContain('which year?')
  elsewhere(db => postEntry(by(db, anna), getThread(db, head.id) as ThreadHead, { status: 'doing', text: '2019' }))
  expect(refresh().needsOwner).toBe(0)

  const handed = elsewhere(db => newThread(by(db, anna), { lane: 'atlas', title: 'Map', to: pane }).head)
  items.push(item(session(NEW, 'mapper'), { pane: 'w5:pNZ', terminal: 't-1' }))
  refresh()
  expect(elsewhere(db => getThread(db, handed.id)?.assignee)).toEqual(session(NEW, 'mapper'))

  expect(refresh().decisions.defaulted).toEqual([])
  const question = 'Merge now or later?'
  const spec = { question, options: ['Now', 'Later'], recommend: 1, defaultMs: 3_600_000 }
  const { id } = elsewhere(db =>
    askDecision(db, { key: anna.key, name: 'anna', lane: 'atlas', spec, ask: question, now: now() }),
  )
  expect(refresh().decisions.items.map(d => [d.id, d.question])).toEqual([[id, question]])
  elsewhere(db =>
    closeCardDecision(
      db,
      anna.key,
      { answer: 'Now', answeredBy: 'default', via: 'default', at: now() },
      { id, ask: true },
    ),
  )
  expect(refresh().decisions.defaulted.map(d => [d.id, d.answer])).toEqual([[id, 'Now']])
})

test('a post right after a command’s on the same thread takes in the line the command wrote (#1463)', () => {
  const { elsewhere, by } = board()
  const head = elsewhere(db => {
    const made = newThread(by(db, anna), { lane: 'atlas', title: 'Prices' }).head
    watch(by(db, day), { session: day, target: made.id, what: 'all', idle: false, wake: false })
    return made
  })
  // The web board: its schedule is watched, and it has just written an entry of its own.
  addEntry({ key: anna.key, text: 'first', next: Date.now() + 1e8 })
  listEntries()
  folderTouched(scheduleDir(), 'x.json')
  listEntries()
  Bun.sleepSync(80)
  listEntries()
  addEntry({ key: anna.key, text: 'later', next: Date.now() + 1e8 })
  // `board thread post` in another process, while the board does not get to its watcher.
  const src = (path: string) => JSON.stringify(join(import.meta.dir, '../../src', path))
  const post = `
    import { openDb } from ${src('adapters/db.ts')}
    import { getThread } from ${src('adapters/work-thread-store.ts')}
    import { postEntry } from ${src('services/work-threads.ts')}
    const db = openDb({ create: true })
    const ctx = { db, cfg: ${JSON.stringify(CFG)}, actor: ${JSON.stringify(anna)}, now: Date.now() }
    postEntry(ctx, getThread(db, ${JSON.stringify(head.id)}), { text: 'the first' })`
  const child = Bun.spawnSync([process.execPath, '-e', post], { env: { ...process.env } })
  expect([child.exitCode, child.stderr.toString()]).toEqual([0, ''])
  Bun.sleepSync(100)
  elsewhere(db => postEntry({ ...by(db, anna), now: Date.now() }, head, { text: 'the second' }))
  // What is in the folder, not what the board has of it.
  const lines = readdirSync(scheduleDir())
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(scheduleDir(), name), 'utf8')) as { key: string; text: string })
    .filter(e => e.key === day.key)
  expect(lines.map(e => e.text.split('.')[0])).toEqual(['atlas-1 +2'])
})

test('a question is not withdrawn on the word of cards read before another process wrote them (#1463)', () => {
  const { elsewhere, by, now } = board()
  const spec = { question: 'Now?', options: ['Now', 'Later'], recommend: 1, defaultMs: 3_600_000 }
  const ask = (key: string, more: Partial<Parameters<typeof askDecision>[1]> = {}) =>
    elsewhere(db => askDecision(db, { key, name: 'x', lane: 'atlas', spec, ask: 'Now?', now: now(), ...more })).id
  const open = (id: string) => elsewhere(db => db.db.query('SELECT answered_at a FROM decisions WHERE id = ?').get(id))
  // Its card not read at all: a day later such a question is one left behind.
  const left = ask(anna.key)
  const later = now() + 86_400_000 + 60_000
  decisionsPayload([], new Map(), { now: later, defaults: true, seen: 0 })
  expect(open(left)).toEqual({ a: null })
  // A thread that went on without an answer, and a node's card that dropped its question: withdrawn,
  // but not while an answer is on its way, which the cards read before it do not say.
  const threadAsk = elsewhere(db => {
    const asked = askOwner(by(db, day), newThread(by(db, day), { lane: 'atlas', title: 'Map' }).head, 'Now?')
    return { id: asked.head.id, key: asked.head.key, ask: asked.entry.id }
  })
  const onThread = ask(day.key, { thread: threadAsk })
  const dev = nodeKey('server-1', NEW)
  const onNode = ask(dev, { device: true })
  elsewhere(db => postEntry(by(db, day), getThread(db, threadAsk.id) as ThreadHead, { status: 'doing', text: 'on' }))
  const at = now() + 2 * NODE_SETTLE_MS
  const before = allCards()
  for (const [key, id] of [
    [day.key, onThread],
    [dev, onNode],
  ] as const)
    expect(markAnswering(key, id, 'button', at)).toBe(true)
  decisionsPayload([item(session(dev, 'worker'))], before, { now: at, defaults: true, seen: 0 })
  expect([open(onThread), open(onNode)]).toEqual([{ a: null }, { a: null }])
  for (const [key, id] of [
    [day.key, onThread],
    [dev, onNode],
  ] as const)
    markAnswering(key, id, null, at)
  decisionsPayload([item(session(dev, 'worker'))], allCards(), { now: at, defaults: true, seen: 0 })
  expect([open(onThread), open(onNode)]).toEqual([{ a: at }, { a: at }])
})

test('a refresh takes a spent pin and a spent move off a card, never one set since it read the cards (#1463)', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const pane = {
    pane_id: 'w1:p1',
    workspace_id: 'w1',
    agent: 'claude',
    agent_session: { value: NEW },
    agent_status: 'working',
    cwd: box.dir,
  }
  box.state({ 'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } } })
  const profileDir = join(box.env.HOME as string, '.claude')
  const dir = join(profileDir, 'projects', projectFolderName(box.dir))
  mkdirSync(dir, { recursive: true })
  const line = { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } }
  writeFileSync(join(dir, `${NEW}.jsonl`), `${JSON.stringify(line)}\n`)
  const deps = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  const had = () => ({ pin: readCard(NEW)?.pin, moved: readCard(NEW)?.moved })

  writeCard(NEW, { profileDir, pin: 'done', pinAt: 5, moved: { to: 'laptop', at: 5 } } as Partial<Card>)
  const before = allCards()
  const newer = { pin: 'idle', moved: { to: 'laptop', at: Date.now() + 60_000 } }
  writeCard(NEW, { ...newer, pinAt: 6 } as Partial<Card>)
  await collect(deps, { cards: () => before })
  expect(had()).toEqual(newer as ReturnType<typeof had>)

  writeCard(NEW, { pinAt: 7, moved: { to: 'laptop', at: 7 } } as Partial<Card>)
  folderTouched(cardsDir(), `${NEW}.json`)
  await collect(deps, { cards: shownCards })
  expect(had()).toEqual({ pin: undefined, moved: undefined })
})
