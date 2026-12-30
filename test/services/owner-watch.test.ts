// `board thread watch --owner` (#434, services/owner-watch.ts): what the web board tells a session
// that watches everything waiting on the owner, after a refresh. The database and the schedule in a
// temp state folder; the board's items and cards given as a refresh collected them.
import { expect, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { writeCard } from '../../src/adapters/cards.ts'
import { openDb } from '../../src/adapters/db.ts'
import { addEntry, listEntries, removeEntry, updateEntry } from '../../src/adapters/schedule-store.ts'
import { followOpenThreads } from '../../src/adapters/work-thread-store.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import type { DeviceView } from '../../src/core/nodes.ts'
import { promptOf } from '../../src/core/schedule-rules.ts'
import type { Card, Item } from '../../src/core/types.ts'
import type { Party, SessionParty } from '../../src/core/work-threads.ts'
import { type ThreadCmdContext, threadCmd } from '../../src/entrypoints/thread-cli.ts'
import { collect } from '../../src/services/board.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { createNodeAggregate } from '../../src/services/nodes/aggregate.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import {
  forgetOwnerWatch,
  type OwnerWatchCtx,
  ownerWatchFile,
  tellOwnerWatchers,
} from '../../src/services/owner-watch.ts'
import type { EventSchedule } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const NOW = Date.parse('2026-11-18T10:00:00Z')
const day: SessionParty = { kind: 'session', key: 'dddddddd-0000-4000-8000-00000000000d', name: 'day' }
const anna: Party = { kind: 'session', key: 'aaaaaaaa-0000-4000-8000-00000000000a', name: 'anna' }
const ben: Party = { kind: 'session', key: 'pane-wP:p2', name: 'ben' }

const item = (p: Party, over: Partial<Item> = {}): Item =>
  ({
    key: p.kind === 'session' ? p.key : '',
    session: p.kind === 'session' ? p.key : null,
    name: p.kind === 'session' ? p.name : '',
    attention: '',
    ...over,
  }) as Item

function setUp(nodes?: OwnerWatchCtx['nodes']) {
  isolatedHome()
  const cards = new Map<string, Card>()
  let items: Item[] = [item(day, { day: true }), item(anna), item(ben)]
  const run = async (actor: Party, args: string[], over: Partial<ThreadCmdContext> = {}) => {
    const out: string[] = []
    const code = await threadCmd(args, {
      cfg: { threads: true, port: 12422 },
      actor,
      lane: 'atlas',
      findSession: async () => null,
      setAsk: () => {},
      out: l => out.push(l),
      err: l => out.push(l),
      now: NOW,
      ...over,
    })
    return { code, out: out.join('\n') }
  }
  const tick = (
    now = NOW,
    over: { actionOnly?: string[]; stale?: boolean; schedule?: EventSchedule; resolveKey?: (k: string) => string } = {},
  ) => {
    const db = openDb({ create: true })
    assert.ok(db)
    try {
      return tellOwnerWatchers({
        db,
        cfg: { gapSec: 60, ...(over.actionOnly && { actionOnly: over.actionOnly }) },
        items: over.stale ? null : items,
        ...(nodes && { nodes }),
        cards: () => cards,
        now,
        ...(over.schedule && { schedule: over.schedule }),
        ...(over.resolveKey && { resolveKey: over.resolveKey }),
      })
    } finally {
      db.close()
    }
  }
  const ask = (p: Party, q: string) => {
    const key = p.kind === 'session' ? p.key : ''
    if (q) cards.set(key, { key, ask: q } as Card)
    else cards.delete(key)
    items = items.map(i => (i.key === key ? { ...i, attention: q ? 'ask' : '', ...(q ? { question: q } : {}) } : i))
  }
  return { run, tick, ask, setItems: (f: (i: Item[]) => Item[]) => (items = f(items)) }
}

const lines = (key: string) => listEntries().filter(e => e.key === key && e.by === 'asks')
const deliver = (key: string): void => {
  for (const e of lines(key)) removeEntry(e.id)
}

function laptop() {
  const link = { online: true, stale: false, items: [] as Partial<Item>[] | null, removed: false, on: true }
  const payload = () => (link.items ? { stale: link.stale, items: link.items } : null)
  const view = (): DeviceView => ({
    id: 'laptop',
    title: 'Laptop',
    kind: 'direct',
    link: { state: link.online ? 'online' : 'offline', since: NOW, heardAt: NOW },
    status: null,
    sameCommit: null,
    payloadAt: NOW,
  })
  const ctx = setUp({ part: () => aggregate.part(), payload })
  const aggregate = createNodeAggregate({
    cfg: {
      ...DEFAULT_CONFIG,
      nodes: { id: 'master', devices: { laptop: { link: { kind: 'direct', url: 'http://127.0.0.1:9' } } } },
    },
    links: {
      on: () => link.on,
      view: () => ({ devices: link.removed ? [] : [view()], problems: [] }),
      link: () => ({ view, payload }) as unknown as Link,
      onChange: () => () => {},
    },
    log: () => {},
    onChange: () => {},
  })
  onTestFinished(() => aggregate.close())
  return { link, ...ctx }
}

test('only a node sends the hidden ask and an explicit clear while working (#1344)', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const key = 'aaaaaaaa-0000-4000-8000-00000000000a'
  const pane = { pane_id: 'p1', agent: 'claude', agent_session: { value: key }, agent_status: 'working' }
  box.state({ 'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } } })
  const cfg = { ...DEFAULT_CONFIG, wake: false, wakeUrl: null }
  const node = defaultDeps({ ...cfg, node: { id: 'laptop' } })
  writeCard(key, { ask: 'Ship it?' })
  expect((await collect(defaultDeps(cfg)))[0]).not.toHaveProperty('nodeAsk')
  expect((await collect(node))[0]).toMatchObject({ attention: '', question: '', nodeAsk: 'Ship it?' })
  writeCard(key, { ask: '' })
  expect((await collect(node))[0]?.nodeAsk).toBe('')
})

test('a laptop ask reaches the day session by display name and stays open while working (#1344)', async () => {
  const { link, run, tick } = laptop()
  const watcher: Party = { kind: 'session', key: '@laptop:day', name: 'day' }
  await run(watcher, ['watch', '--owner'])
  tick()
  const card = { key: 'aaaaaaaa-0000-4000-8000-00000000000a', name: 'Atlas-master', autoName: 'aaaaaaaa' }
  const open = { ...card, attention: 'ask' as const, question: 'Ship it?' }
  link.items = [open, { key: 'day', name: 'day', attention: 'ask', question: 'My own ask' }]
  assert.deepEqual(tick(), [watcher.key])
  const [line] = lines(watcher.key)
  assert.ok(line)
  expect(promptOf(line, NOW)).toBe('[board reminder from asks] Atlas-master asks the owner: Ship it?')
  deliver(watcher.key)
  link.items = [{ ...card, status: 'working', nodeAsk: 'Ship it?' }]
  assert.deepEqual(tick(), [])
  link.items = [open]
  assert.deepEqual(tick(), [])
  link.items = [{ ...card, status: 'working', nodeAsk: 'Ship v2?' }]
  tick()
  expect(lines(watcher.key)[0]?.text).toBe('Atlas-master asks the owner: Ship v2?')
  deliver(watcher.key)
  link.items = [{ ...card, status: 'working', nodeAsk: '' }]
  tick()
  expect(lines(watcher.key)[0]?.text).toBe('Atlas-master: settled')
})

test('offline and stale copies say nothing, local asks continue, and an older node can return quietly (#1344)', async () => {
  const { link, run, tick, ask } = laptop()
  const key = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  const card = { key: 'pane-wP:p2', name: 'Проверка 50%', cwd: 'C:\\Work Space\\Тест %' }
  const open = { ...card, status: 'idle' as const, attention: 'ask' as const, question: 'Continue?' }
  link.items = [open]
  tick()
  expect(lines(key)[0]?.text).toBe('Проверка 50% asks the owner: Continue?')
  deliver(key)
  link.online = false
  link.items = []
  assert.deepEqual(tick(), [])
  forgetOwnerWatch()
  link.online = true
  link.stale = true
  link.items = [{ ...open, question: 'Stale copy' }]
  ask(ben, 'Local?')
  tick()
  expect(lines(key)[0]?.text).toBe('ben asks the owner: Local?')
  deliver(key)
  link.stale = false
  // Online again, but the new link has no payload yet. The aggregate still has the stale copy.
  link.items = null
  assert.deepEqual(tick(), [])
  link.items = [{ ...card, status: 'working' }]
  assert.deepEqual(tick(), [])
  link.items = [open]
  assert.deepEqual(tick(), [])
  link.items = [{ ...card, status: 'idle' }]
  tick()
  expect(lines(key)[0]?.text).toBe('Проверка 50%: settled')
})

test('removing a node or switching nodes off drops only the remote ask with the same bare key (#1344)', async () => {
  const { link, run, tick, ask } = laptop()
  const key = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  link.items = [{ key: 'pane-wP:p2', name: 'Remote', attention: 'ask', question: 'Remote?' }]
  ask(ben, 'Local?')
  tick()
  expect(lines(key)[0]?.text).toBe('ben asks the owner: Local? · Remote asks the owner: Remote?')
  deliver(key)
  link.removed = true
  tick()
  expect(lines(key)[0]?.text).toBe('Remote: settled')
  deliver(key)
  link.removed = false
  tick()
  expect(lines(key)[0]?.text).toBe('Remote asks the owner: Remote?')
  deliver(key)
  link.on = false
  tick()
  expect(lines(key)[0]?.text).toBe('Remote: settled')
})

test('no owner watch: an ask by any session schedules nothing and writes no file', async () => {
  const { run, tick, ask } = setUp()
  await run(day, ['watch', '--mine'])
  ask(anna, 'Ship the import to prod?')
  assert.deepEqual(tick(), [])
  assert.deepEqual(lines(day.kind === 'session' ? day.key : ''), [])
  assert.equal(existsSync(ownerWatchFile()), false)
})

test("a card's ask by another session: one line; the same ask again nothing; cleared, it is settled", async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  assert.equal((await run(day, ['watch', '--owner'])).out, 'ok · what waits on the owner · watched')
  ask(ben, 'Old question from before the watch')
  // The first look starts from what waits now: no line for what was there before.
  assert.deepEqual(tick(), [])
  ask(anna, 'Ship the import to prod?')
  assert.deepEqual(tick(NOW + 1000), [dayKey])
  const [first] = lines(dayKey)
  assert.ok(first)
  assert.equal(first.text, 'anna asks the owner: Ship the import to prod?')
  assert.equal(first.noWake, true)
  assert.equal(promptOf(first, NOW + 1000), '[board reminder from asks] anna asks the owner: Ship the import to prod?')
  deliver(dayKey)
  // The same ask set again, and refreshes with nothing new: nothing.
  ask(anna, 'Ship the import to prod?')
  assert.deepEqual(tick(NOW + 2000), [])
  assert.deepEqual(tick(NOW + 3000), [])
  assert.deepEqual(lines(dayKey), [])
  // The owner answered: the ask cleared. Told once more, no sooner than the gap after the last line.
  ask(anna, '')
  assert.deepEqual(tick(NOW + 4000), [dayKey])
  const [settled] = lines(dayKey)
  assert.equal(settled?.text, 'anna: settled')
  assert.equal(settled?.next, NOW + 1000 + 60_000)
})

test('a burst before the line goes out is one line; asked and settled meanwhile is none', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Which mapping?')
  tick(NOW + 1000)
  ask(ben, 'Restart the worker?')
  tick(NOW + 2000)
  ask(anna, 'Which mapping, v2 or v3?')
  tick(NOW + 3000)
  const pending = lines(dayKey)
  assert.equal(pending.length, 1)
  assert.equal(
    pending[0]?.text,
    'anna asks the owner: Which mapping, v2 or v3? · ben asks the owner: Restart the worker?',
  )
  // Both settled before it went out: nothing is left to say.
  ask(anna, '')
  ask(ben, '')
  tick(NOW + 4000)
  assert.deepEqual(lines(dayKey), [])
})

test("its own card is never told; a thread set to the owner by a session it does not watch is, its lane's is not", async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  await run(day, ['watch', '--lane', 'beta'])
  tick()
  ask(day, 'Should I end the day?')
  assert.deepEqual(tick(NOW + 1000), [])
  assert.equal((await run(anna, ['new', '--lane', 'atlas', 'Import mapping'])).code, 0)
  assert.equal((await run(anna, ['ask', 'atlas-1', '--', 'Which mapping, v2 or v3?'])).code, 0)
  assert.equal((await run(ben, ['new', '--lane', 'beta', 'Worker restart'])).code, 0)
  assert.equal((await run(ben, ['ask', 'beta-1', '--', 'Restart it now?'])).code, 0)
  assert.deepEqual(tick(NOW + 2000), [dayKey])
  expect(lines(dayKey).map(e => e.text)).toEqual(['atlas-1 asks the owner: Which mapping, v2 or v3?'])
})

test("another session's watches, on the thread or on the owner too, take nothing from its own line (#1450)", async () => {
  const { run, tick } = setUp()
  await run(day, ['watch', '--owner'])
  await run(ben, ['watch', '--owner'])
  await run(ben, ['watch', '--lane', 'atlas'])
  tick()
  await run(anna, ['new', '--lane', 'atlas', 'Import mapping'])
  await run(anna, ['ask', 'atlas-1', '--', 'Which mapping, v2 or v3?'])
  // ben hears of the lane's threads as it is: only the day session is told here.
  assert.deepEqual(tick(NOW + 1000), [day.key])
  expect(lines(day.key).map(e => e.text)).toEqual(['atlas-1 asks the owner: Which mapping, v2 or v3?'])
})

test("a thread it was told of that the day's move makes its own: settled only when it is (#1358)", async () => {
  const { run, tick } = setUp()
  const before = { kind: 'session', key: 'dddddddd-0000-4000-8000-00000000000c', name: 'day before' } as const
  await run(day, ['watch', '--owner'])
  tick()
  await run(before, ['new', '--lane', 'atlas', 'Import mapping'])
  await run(anna, ['post', 'atlas-1', '--status', 'owner', '--waiting', 'v2 or v3'])
  assert.deepEqual(tick(NOW + 1000), [day.key])
  const said = lines(day.key).map(e => e.text)
  const db = openDb({ create: true })
  assert.ok(db)
  try {
    expect(db.write('test', tx => followOpenThreads(tx, before.key, day))).toBe(1)
  } finally {
    db.close()
  }
  // The line that waits stays; one that went out is not followed by "settled".
  assert.deepEqual(tick(NOW + 2000), [])
  expect(lines(day.key).map(e => e.text)).toEqual(said)
  deliver(day.key)
  assert.deepEqual(tick(NOW + 3000), [])
  await run(anna, ['post', 'atlas-1', '--status', 'doing'])
  assert.deepEqual(tick(NOW + 4000), [day.key])
  expect(lines(day.key).map(e => e.text)).toEqual(['atlas-1: settled'])
})

test('unwatch --owner: nothing more is told, and what it was told goes with the file', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  assert.equal(existsSync(ownerWatchFile()), true)
  assert.equal((await run(day, ['unwatch', '--owner'])).out, 'ok · what waits on the owner · not watched')
  ask(anna, 'Ship it?')
  assert.deepEqual(tick(NOW + 1000), [])
  assert.deepEqual(lines(dayKey), [])
  assert.equal(existsSync(ownerWatchFile()), false)
})

test('a refresh that failed compares nothing: no "settled" for every ask, nothing written', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  deliver(dayKey)
  assert.deepEqual(tick(NOW + 2000, { stale: true }), [])
  assert.deepEqual(lines(dayKey), [])
  // Fresh again with the same ask: nothing new either.
  assert.deepEqual(tick(NOW + 3000), [])
})

test('a line the scheduler claimed goes as it is; the next one follows it after the gap', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  const [first] = lines(dayKey)
  assert.ok(first)
  updateEntry(first.id, e => ({ ...e, claim: { by: 'test', at: NOW + 1500 } }))
  ask(ben, 'Restart the worker?')
  assert.deepEqual(tick(NOW + 2000), [dayKey])
  const all = lines(dayKey)
  assert.equal(all.length, 2)
  const second = all.find(e => e.id !== first.id)
  assert.equal(second?.text, 'ben asks the owner: Restart the worker?')
  assert.equal(second?.next, NOW + 1000 + 60_000)
})

test('after a restart of the web board a pending line is replaced from what the session heard before it', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  forgetOwnerWatch()
  ask(anna, '')
  ask(ben, 'Restart the worker?')
  tick(NOW + 2000)
  expect(lines(dayKey).map(e => e.text)).toEqual(['ben asks the owner: Restart the worker?'])
})

test("one session's full schedule never keeps another from its line", async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  const benKey = (ben as { key: string }).key
  await run(ben, ['watch', '--owner'])
  await run(day, ['watch', '--owner'])
  tick()
  const schedule: EventSchedule = {
    list: () => listEntries(),
    takeBack: id => {
      removeEntry(id)
      return true
    },
    add: fields => {
      if (fields.key === benKey) throw new Error('this session has 30 entries already')
      return addEntry(fields)
    },
  }
  ask(anna, 'Ship it?')
  assert.deepEqual(tick(NOW + 1000, { schedule }), [dayKey])
  assert.equal(lines(dayKey).length, 1)
  // ben is told on a later refresh, once its schedule takes the line.
  assert.deepEqual(tick(NOW + 2000), [benKey])
  expect(lines(benKey).map(e => e.text)).toEqual(['anna asks the owner: Ship it?'])
})

test('--idle and --wake reach the line; unwatch takes back a line that has not gone out', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  assert.equal(
    (await run(day, ['watch', '--owner', '--idle', '--wake'])).out,
    'ok · what waits on the owner · watched · when free · wakes you',
  )
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  const [line] = lines(dayKey)
  assert.equal(line?.idle, true)
  assert.equal(line?.noWake, undefined)
  await run(day, ['unwatch', '--owner'])
  tick(NOW + 2000)
  assert.deepEqual(lines(dayKey), [])
})

test('asked and settled before the line went out does not hold back the next one by a gap', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  ask(anna, '')
  tick(NOW + 2000)
  assert.deepEqual(lines(dayKey), [])
  ask(ben, 'Restart the worker?')
  tick(NOW + 3000)
  assert.equal(lines(dayKey)[0]?.next, NOW + 3000)
})

test('a card that asked and works on still waits: no settled line while it works', async () => {
  const { run, tick, ask, setItems } = setUp()
  const dayKey = (day as { key: string }).key
  const annaKey = (anna as { key: string }).key
  await run(day, ['watch', '--owner'])
  tick()
  ask(anna, 'Ship it?')
  tick(NOW + 1000)
  deliver(dayKey)
  // The board's column hides the ask while the session works (attention ''), the card still has it.
  setItems(items => items.map(i => (i.key === annaKey ? { ...i, attention: '', question: '' } : i)))
  assert.deepEqual(tick(NOW + 2000), [])
})

test('watch --owner takes no thread, lane, --mine or --what beside it', async () => {
  const { run } = setUp()
  for (const extra of [['--mine'], ['--lane', 'atlas'], ['atlas-1'], ['--what', 'all']]) {
    const r = await run(day, ['watch', '--owner', ...extra])
    assert.notEqual(r.code, 0, extra.join(' '))
    assert.match(r.out, /usage: board thread watch --owner/)
  }
})

test('resolveKey schedules owner-watch asks under @<node>:<key> and takes them back on unwatch (#869)', async () => {
  const { run, tick, ask } = setUp()
  const dayKey = (day as { key: string }).key
  const nodeDayKey = `@laptop:${dayKey}`
  const resolveKey = (k: string) => (k === dayKey ? nodeDayKey : k)
  await run(day, ['watch', '--owner'])
  tick(NOW, { resolveKey })
  ask(anna, 'Ship node fix?')
  assert.deepEqual(tick(NOW + 1000, { resolveKey }), [dayKey])
  expect(lines(dayKey)).toEqual([])
  const pending = lines(nodeDayKey)
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.text, 'anna asks the owner: Ship node fix?')

  // Unwatch takes back the entry scheduled under the prefixed key.
  await run(day, ['unwatch', '--owner'])
  tick(NOW + 2000, { resolveKey })
  assert.deepEqual(lines(nodeDayKey), [])
})

test('#1775 routine foreign questions and settlement stay on the board', async () => {
  const { run, tick, ask } = setUp()
  await run(day, ['watch', '--owner', '--wake'])
  const policy = { actionOnly: [day.key] }
  tick(NOW, policy)
  ask(anna, 'question')
  assert.deepEqual(tick(NOW + 1, policy), [])
  ask(anna, '')
  assert.deepEqual(tick(NOW + 2, policy), [])
  assert.deepEqual(lines(day.key), [])
})
