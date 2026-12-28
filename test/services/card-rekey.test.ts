import { expect, onTestFinished, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { updateArchived } from '../../src/adapters/archive-store.ts'
import { addBoardEvent as addCalEvent } from '../../src/adapters/calendar-store.ts'
import { allCards, readCard, writeCard } from '../../src/adapters/cards.ts'
import { configFile, loadConfig } from '../../src/adapters/config-file.ts'
import { dbFile, openDb, type Tx } from '../../src/adapters/db.ts'
import { insertDecision } from '../../src/adapters/decision-store.ts'
import { journalStore, openJournalDb } from '../../src/adapters/journal-store.ts'
import { createFile } from '../../src/adapters/json-store.ts'
import { cardsDir, scheduleDir, stateDir, teamAgentsFile } from '../../src/adapters/paths.ts'
import { addEntry, addWatch, listEntries } from '../../src/adapters/schedule-store.ts'
import { reserveSpawn, settleSpawn } from '../../src/adapters/spawn-ledger.ts'
import {
  addDraft,
  changeAgents,
  changeDirectoryState,
  changeOutbox,
  changeThreads,
  type OutboxItem,
  readDirectoryState,
} from '../../src/adapters/team-store.ts'
import { addEntry as addTimeEntry } from '../../src/adapters/time-store.ts'
import { appendEntry, createThread, moveCursor, putWatch } from '../../src/adapters/work-thread-store.ts'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import { chainOf } from '../../src/core/card-chain.ts'
import type { Move, StateRow } from '../../src/core/journal.ts'
import type { TimeConfig } from '../../src/core/time.ts'
import type { Card, Item } from '../../src/core/types.ts'
import {
  type CardMove,
  type CardRekeyCtx,
  cardRekeyFile,
  finishCardRekey,
  pendingCardRekey,
  rekeyCard,
  rekeyCardBack,
} from '../../src/services/card-rekey.ts'
import { decisionsPayload } from '../../src/services/decisions.ts'
import { createJournal } from '../../src/services/journal.ts'
import { ownerWatchFile, tellOwnerWatchers } from '../../src/services/owner-watch.ts'
import { keepThreadsDb, withThreadsDb } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'
import { dbRows, treeFiles } from '../support/state-dump.ts'

// Keys of every shape a card can have (#1118); the last pair shared one card file before #1123.
const NEW = 'b9c068ec-1111-4222-8333-944455556666'
const SHAPES: [string, string][] = [
  ['0f8fad5b-d9cb-469f-a165-70867728950e', NEW], // a Claude session id
  ['7c1e2a40-93b5-4f0e-8d2a-1b2c3d4e5f60', NEW], // an agy conversation id
  ['pane-w2:p3', NEW],
  ['my card name', NEW],
  ['карточка', NEW],
  ['50% done', NEW],
  ['@server-2:0f8fad5b-d9cb-469f-a165-70867728950e', NEW], // a node's session, @device:id
  ['pane-w2:p3', 'pane-w2_p3'],
]
const OTHER = '11111111-2222-3333-4444-555555555555'
const AT = 1_800_000_000_000

const TIME_CFG: TimeConfig = {
  zone: 'UTC',
  excludeTags: [],
  masterPattern: null,
  billingMasters: [],
  clients: {
    atlas: {
      on: true,
      projects: ['core'],
      retired: [],
      billable: true,
      nonBillable: [],
      systems: [],
      projectSystems: {},
      ref: '',
      zone: null,
      billing: [],
    },
  },
  problems: [],
}

const ctx: CardRekeyCtx = {}
const moveOf = (from: string, to: string): CardMove => ({
  from,
  to,
  source: { provider: 'claude', profile: 'work' },
  target: { provider: 'agy' },
  at: AT,
})
const state = (name: string, at: number): StateRow => ({
  kind: 'work',
  line: name,
  name,
  lane: 'atlas',
  at,
  gone: null,
})
const move = (key: string, at: number): Move => ({ key, kind: 'work', line: 'x', name: 'n', lane: 'atlas', at })
const sha = (key: string): string => createHash('sha256').update(key).digest('hex')
const safe = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, '_')

/**
 * Every store the table of #1118 names, filled with `from`; `hook`: the new key's start hook wrote a
 * card and journal rows; `fromState: false`: journal.db has moves of `from` but no state.
 */
function seed(from: string, to: string, hook: boolean, o: { fromState?: boolean } = {}): void {
  const me = { kind: 'session' as const, key: from, name: 'Anna' }
  const ben = { kind: 'session' as const, key: OTHER, name: 'Ben' }
  const db = openDb({ path: dbFile(), create: true })
  if (!db) throw new Error('no db')
  try {
    db.write('test', tx => {
      const t = createThread(tx, { lane: 'atlas', title: 'Work', status: 'doing', author: me, assignee: me, at: 1 })
      appendEntry(tx, t.head.id, {
        at: 2,
        author: ben,
        type: 'note',
        text: 'x',
        set: { assignee: me, verifier: { key: from, name: 'Anna', at: 2, until: 9 } },
      })
      putWatch(tx, { session: from, name: 'Anna', target: t.head.id, what: 'all', idle: false, wake: true }, 3)
      putWatch(tx, { session: OTHER, name: 'Ben', target: t.head.id, what: 'status', idle: false, wake: false }, 3)
      moveCursor(tx, from, { seq: 1, at: 4, asked: 0 })
    })
    insertDecision(db, { id: 'd1', session: from, name: 'Anna', question: 'Ship?', askedAt: 5 }, 'test')
    addTimeEntry(
      db,
      TIME_CFG,
      { client: 'atlas', project: 'core', description: 'w', start: 0, stop: 60_000, startGiven: true },
      { key: from, name: 'Anna' },
      6,
    )
    addCalEvent(db, { key: from, name: 'Anna' }, { title: 'Standup', start: 10_000, end: 20_000 }, 7)
  } finally {
    db.close()
  }

  addEntry({
    key: from,
    text: 'remind',
    next: AT * 2,
    at: 1,
    from: { key: from, name: 'Anna' },
    ownerPosts: [{ thread: 'th1', key: 'atlas-1', target: { key: from, name: 'Anna' } }],
  })
  addEntry({
    key: OTHER,
    text: 'msg',
    next: AT * 2,
    at: 1,
    from: { key: from, name: 'Anna' },
    replyTo: from,
    replyBy: 'board',
  })
  addWatch({
    key: from,
    text: 'w',
    next: AT * 2,
    probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 1000 },
    from: { key: from, name: 'Anna' },
  })
  const told = { [`card:${from}`]: { who: 'Anna', text: 'q' } }
  writeFileSync(ownerWatchFile(), JSON.stringify({ [from]: { told, at: 1 }, [OTHER]: { told, at: 2 } }))

  changeAgents(s => {
    s.listener = { key: from, name: 'Anna' }
  })
  changeThreads(t => {
    t['p1/general'] = {
      scope: 'p1',
      id: 'general',
      title: null,
      link: null,
      handler: { key: from, name: 'Anna' },
      muted: false,
      by: 'me',
      createdAt: 1,
      lastAt: 1,
    }
  })
  changeDirectoryState(d => {
    d.handles[OTHER] = 'ben'
    d.handles[from] = 'anna'
    d.aliases[from] = 'anna-a'
  })
  addDraft({ id: 'dr1', to: 'p1', text: 'x', createdAt: 1, session: { key: from, name: 'Anna' } }, 10)
  changeOutbox(p => {
    p.p1 = [{ env: {}, msg: {}, state: 'sent', at: 1, session: { key: from, name: 'Anna' } } as unknown as OutboxItem]
  })

  const a = reserveSpawn({ session: from }, 'kid', Date.now(), () => ({ ok: true }))
  if (a.id) settleSpawn(a.id, { session: OTHER })
  const b = reserveSpawn({ session: OTHER }, 'me', Date.now(), () => ({ ok: true }))
  if (b.id) settleSpawn(b.id, { session: from })

  mkdirSync(join(stateDir(), 'thread-turns'), { recursive: true })
  writeFileSync(join(stateDir(), 'thread-turns', `${sha(from)}.json`), '{"cursor":1,"sent":[]}')

  writeCard(from, {
    category: 'atlas',
    name: 'Fix the parser',
    doing: 'reading',
    asking: { id: 'toolu_1', detail: 'Which?', questions: null, at: 3 },
    sessionLog: 'log-1',
    parent: 'pane-w9:p9',
    profile: 'work',
    briefedAt: 2,
    briefV: 4,
  })
  writeCard('child-1', { parent: from, handoffFrom: { key: from, name: 'Anna', agent: 'claude', at: 1 } })
  writeCard(OTHER, { name: 'Ben' })
  if (hook) writeCard(to, { category: 'other', profile: 'agy-main', briefedAt: 9, briefV: 1 })

  updateArchived(
    'arch-1',
    () =>
      ({
        key: 'arch-1',
        session: 'arch-1',
        name: 'Old',
        state: 'archived',
        from: { key: from, name: 'Anna' },
        handoffTo: { key: from, name: 'Anna', agent: 'claude', at: 1 },
        held: [{ id: 'abcdef', key: 'arch-1', text: 't', next: 1, from: { key: from, name: 'Anna' } }],
      }) as unknown as ArchiveRecord,
  )

  const j = openJournalDb(true)
  if (!j) throw new Error('no journal')
  try {
    journalStore(j).record(
      [move(from, 1), move(OTHER, 2), ...(hook ? [move(to, 3)] : [])],
      new Map([
        ...(o.fromState === false ? [] : [[from, state('old', 1)] as const]),
        [OTHER, state('other', 2)],
        ...(hook ? [[to, state('hook', 3)] as const] : []),
      ]),
    )
  } finally {
    j.close()
  }
}

interface Snapshot {
  files: Record<string, string>
  db: Record<string, unknown[]>
  journal: Record<string, unknown[]>
}

function snapshot(root: string): Snapshot {
  const read = (db: ReturnType<typeof openDb>, skip: string[]) => {
    if (!db) return {}
    try {
      return dbRows(db.db, skip)
    } finally {
      db.close()
    }
  }
  return {
    files: treeFiles(root, p => /\.db(-wal|-shm|-journal)?$/.test(p) || p.endsWith('.lock')),
    db: read(openDb({ path: dbFile(), create: false }), ['journal']),
    journal: read(openJournalDb(false), []),
  }
}

/** Where `from` is still found: a file's text or name, a table's rows; the head card's chain aside. */
function leftovers(s: Snapshot, from: string, to: string): string[] {
  const text = JSON.stringify(from).slice(1, -1)
  const out: string[] = []
  for (const [path, content] of Object.entries(s.files)) {
    let body = content
    const card = /(^|\/)cards\//.test(path) ? JSON.parse(content) : null
    if (card?.key === to && card.chain) {
      const { chain, ...rest } = card
      expect(chain[0].session).toBe(from)
      body = JSON.stringify(rest)
    }
    if (body.includes(text)) out.push(path)
    const name = path.split('/').at(-1) ?? ''
    if (name.includes(sha(from)) || (safe(from) !== safe(to) && name === `${safe(from)}.json`)) out.push(`name ${path}`)
  }
  for (const [table, rows] of Object.entries({ ...s.db, ...s.journal }))
    if (JSON.stringify(rows).includes(text)) out.push(`table ${table}`)
  return out
}

/** The state after the way back is the state before: card files as JSON (their fields' order aside), the rest byte for byte. */
function expectSame(after: Snapshot, before: Snapshot): void {
  expect(Object.keys(after.files)).toEqual(Object.keys(before.files))
  for (const [path, content] of Object.entries(before.files)) {
    if (/(^|\/)cards\//.test(path))
      expect([path, JSON.parse(after.files[path] ?? 'null')]).toEqual([path, JSON.parse(content)])
    else expect([path, after.files[path]]).toEqual([path, content])
  }
  expect(after.db).toEqual(before.db)
  expect(after.journal).toEqual(before.journal)
}

test('a move leaves the old key nowhere but in the chain, and the way back brings back the state before', () => {
  for (const [from, to] of SHAPES) {
    const root = isolatedHome()
    seed(from, to, true)
    writeCard(from, { teamMaster: true })
    const before = snapshot(root)
    expect(leftovers(before, from, to).length).toBeGreaterThan(15)

    const r = rekeyCard(ctx, moveOf(from, to))
    expect(r).toMatchObject({ ok: true, from, to })
    expect(pendingCardRekey()).toBeNull()
    const moved = snapshot(root)
    expect([from, leftovers(moved, from, to)]).toEqual([from, []])

    const card = readCard(to)
    expect(card).toMatchObject({
      key: to,
      category: 'atlas',
      name: 'Fix the parser',
      teamMaster: true,
      doing: 'reading',
      sessionLog: 'log-1',
      parent: 'pane-w9:p9',
      asking: { id: '', detail: 'Which?', questions: null, at: 3 },
      updatedAt: AT,
    })
    expect(card?.profile).toBe('agy-main')
    const chain = chainOf(card) ?? []
    expect(chain.map(l => [l.provider, l.session])).toEqual([
      ['claude', from],
      ['agy', to],
    ])
    expect(chain[0]?.card).toMatchObject({ profile: 'work', briefedAt: 2, briefV: 4 })
    expect(chain[0]?.askingId).toBe('toolu_1')
    expect(chain[0]?.card).not.toHaveProperty('sessionLog')

    const back = rekeyCardBack(ctx, to, AT + 1)
    expect(back).toMatchObject({ ok: true, from: to, to: from })
    expectSame(snapshot(root), before)
  }
})

test('two keys whose one card file a version before #1123 wrote: the move, the way back, and a move that version left in it', () => {
  const [a, b] = SHAPES.at(-1) as [string, string]
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as [string, string][]) {
    const root = isolatedHome()
    const shared = join(cardsDir(), 'pane-w2_p3.json')
    mkdirSync(cardsDir(), { recursive: true })
    const card = { key: from, name: 'Anna', category: 'atlas' }
    writeFileSync(shared, JSON.stringify(card))
    expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
    expect([...allCards().keys()]).toEqual([to])
    const moved = readCard(to) as Card
    expect(moved).toMatchObject({ name: 'Anna', category: 'atlas' })
    expect(rekeyCardBack(ctx, to, AT + 1)).toMatchObject({ ok: true })
    expect([...allCards()]).toEqual([[from, card]])

    // That version wrote the moved card into the shared file and stopped before it took the marker away.
    for (const path of Object.keys(treeFiles(root)).filter(p => p.includes('/cards/'))) rmSync(join(root, path))
    writeFileSync(shared, JSON.stringify(moved))
    const done = ['db', 'schedule', 'watches', 'owner-watch', 'team-agents', 'team-threads', 'team-directory']
    done.push('team-drafts', 'team-outbox', 'spawns', 'thread-turns', 'cards', 'archive', 'journal')
    writeFileSync(cardRekeyFile(), JSON.stringify({ ...moveOf(from, to), id: 'm', done }))
    expect(finishCardRekey(ctx)).toMatchObject({ ok: true })
    expect([...allCards()]).toEqual([[to, moved]])
  }
})

test('a move cut short reports what moved; run again it finishes, and the way back still holds', () => {
  const [from, to] = SHAPES[0] as [string, string]
  const root = isolatedHome()
  seed(from, to, true)
  const before = snapshot(root)
  const was = process.env.BOARD_LOCK_TIMEOUT_MS
  process.env.BOARD_LOCK_TIMEOUT_MS = '50'
  onTestFinished(() => {
    if (was === undefined) delete process.env.BOARD_LOCK_TIMEOUT_MS
    else process.env.BOARD_LOCK_TIMEOUT_MS = was
  })
  // Another writer holds team-agents.json's lock.
  mkdirSync(`${teamAgentsFile()}.lock`)
  const r = rekeyCard(ctx, moveOf(from, to))
  expect(r).toMatchObject({ ok: false, why: 'failed', db: 'new', moved: ['db', 'schedule', 'watches', 'owner-watch'] })
  expect(r.ok ? [] : r.left.slice(0, 1)).toEqual(['team-agents'])
  expect(pendingCardRekey()).toMatchObject({ from, to, done: ['db', 'schedule', 'watches', 'owner-watch'] })
  // Another move waits for this one.
  expect(rekeyCard(ctx, moveOf(OTHER, 'pane-w5:p5'))).toMatchObject({ ok: false, why: 'refused' })

  rmdirSync(`${teamAgentsFile()}.lock`)
  const logs: string[] = []
  expect(finishCardRekey({ log: line => logs.push(line) })).toMatchObject({ ok: true })
  expect(logs).toEqual([`card rekey: finished the move of ${from} to ${to}`])
  expect(leftovers(snapshot(root), from, to)).toEqual([])
  expect(finishCardRekey(ctx)).toBeNull()

  expect(rekeyCardBack(ctx, to, AT + 1)).toMatchObject({ ok: true })
  expectSame(snapshot(root), before)
})

test('a new key that holds something of its own refuses the move, and nothing is written', () => {
  const [from, to] = SHAPES[2] as [string, string]
  const root = isolatedHome()
  seed(from, to, true)
  addEntry({ key: to, text: 'early', next: AT * 2 })
  const db = openDb({ path: dbFile(), create: false })
  db?.write('test', tx =>
    putWatch(tx, { session: to, name: 'New', target: 'mine', what: 'all', idle: false, wake: false }, 9),
  )
  db?.close()
  const before = snapshot(root)
  const r = rekeyCard(ctx, moveOf(from, to))
  expect(r).toMatchObject({ ok: false, why: 'refused', db: 'old', moved: [] })
  expect(r.ok ? [] : r.holders).toEqual(['board.db thread_watch.session', 'board.db thread_cursor.session', 'schedule'])
  expect(pendingCardRekey()).toBeNull()
  expectSame(snapshot(root), before)
  expect(rekeyCard(ctx, moveOf(from, from))).toMatchObject({ ok: false, why: 'refused' })
})

test('the way back is refused for a card with no earlier session, or one whose earlier session has its own card', () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  seed(from, to, true)
  expect(rekeyCardBack(ctx, from, AT)).toMatchObject({ ok: false, why: 'refused' })
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
  // The old session woken by hand writes a card of its own: a fork, not the card's past.
  writeCard(from, { name: 'woken' })
  const r = rekeyCardBack(ctx, to, AT + 1)
  expect(r).toMatchObject({ ok: false, why: 'refused' })
  expect(r.ok ? [] : r.holders).toEqual(['card'])
  expect(readCard(from)).toMatchObject({ name: 'woken' })
  expect(chainOf(readCard(to))).not.toBeNull()
})

test("the web board's journal follows the move: its next refresh records no card gone under the old key", () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  writeCard(from, { name: 'Anna' })
  const item = (key: string): Item => ({
    key,
    session: key,
    pane: null,
    workspace: null,
    cwd: '/work',
    status: 'idle',
    name: 'Anna',
    autoName: '',
    category: 'atlas',
    categorySet: true,
    column: 'work',
    attention: '',
  })
  const j = createJournal({
    cfg: { journal: true },
    log: () => {},
    presence: () => null,
    viewers: () => 1,
    now: () => AT,
  })
  onTestFinished(() => j.stop())
  j.observe([item(from)])
  expect(rekeyCard({ journal: j.keys }, moveOf(from, to))).toMatchObject({ ok: true })
  j.observe([item(to)])
  const db = openJournalDb(false)
  if (!db) throw new Error('no journal')
  try {
    const s = journalStore(db)
    expect([...s.states().keys()]).toEqual([to])
    expect(s.movesSince(0).filter(m => m.key === from)).toEqual([])
  } finally {
    db.close()
  }
})

test('a board that never moved a card has no marker to finish', () => {
  isolatedHome()
  expect(finishCardRekey(ctx)).toBeNull()
  expect(existsSync(cardRekeyFile())).toBe(false)
})

/** `name` set to `value` for this test. */
function setEnv(name: string, value: string): void {
  const was = process.env[name]
  process.env[name] = value
  onTestFinished(() => {
    if (was === undefined) delete process.env[name]
    else process.env[name] = was
  })
}

/** The decision row `id` as board.db has it. */
function decisionRow(id: string): unknown {
  const db = openDb({ path: dbFile(), create: false })
  if (!db) throw new Error('no db')
  try {
    return db.db.query('SELECT session, answered_by FROM decisions WHERE id = ?').get(id)
  } finally {
    db.close()
  }
}

test("a move cut short leaves its card's open decision open, and the web board finishes the move on its own", async () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  seed(from, to, true)
  // The card carries the open decision the seed asked.
  writeCard(from, { ask: 'Ship?', askSince: 5, decision: { id: 'd1', options: [] } })
  setEnv('BOARD_LOCK_TIMEOUT_MS', '50')
  setEnv('BOARD_CARD_REKEY_RETRY_MS', '40')
  mkdirSync(`${teamAgentsFile()}.lock`)
  const r = rekeyCard(ctx, moveOf(from, to))
  expect(r).toMatchObject({ ok: false, why: 'failed', db: 'new' })
  expect(r.ok ? undefined : r.retryAt).toBeGreaterThan(Date.now() - 1000)

  // The web board's payload meanwhile: the row is under the new key, the card under the old one.
  const later = Date.now() + 60_000
  decisionsPayload([], allCards(), { now: later, defaults: false, seen: 0 })
  expect(decisionRow('d1')).toEqual({ session: to, answered_by: null })

  rmdirSync(`${teamAgentsFile()}.lock`)
  for (let i = 0; i < 300 && pendingCardRekey(); i++) await Bun.sleep(10)
  expect(pendingCardRekey()).toBeNull()
  expect(readCard(to)).toMatchObject({ ask: 'Ship?', decision: { id: 'd1' } })
  decisionsPayload([], allCards(), { now: later, defaults: false, seen: 0 })
  expect(decisionRow('d1')).toEqual({ session: to, answered_by: null })
})

test('a move begun while a marker is there is refused and leaves the marker as it was', () => {
  const [from, to] = SHAPES[0] as [string, string]
  const root = isolatedHome()
  seed(from, to, true)
  // Another call's marker still being written, and one of another move.
  for (const text of ['{"from":"', JSON.stringify({ id: 'x', from: OTHER, to: 'pane-w5:p5', at: 1, done: [] })]) {
    writeFileSync(cardRekeyFile(), text)
    const before = snapshot(root)
    expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'refused', db: 'old', moved: [] })
    expectSame(snapshot(root), before)
  }
})

test("a refusal inside the board.db transaction takes away its own marker, never another call's", () => {
  const [from, to] = SHAPES[0] as [string, string]
  keepThreadsDb(true)
  onTestFinished(() => keepThreadsDb(false))
  const another = JSON.stringify({ id: 'another', from: OTHER, to: 'pane-w5:p5', at: 1, done: [] })
  for (const other of [null, another]) {
    isolatedHome()
    seed(from, to, true)
    const kept = withThreadsDb(false, db => db)
    if (!kept) throw new Error('no db')
    const write = kept.write.bind(kept)
    // Another writer gets in just before the move's transaction: a watch of the new session's own,
    // and the second time a marker of another call in place of this move's.
    kept.write = <T>(by: string, fn: (tx: Tx) => T): T => {
      if (by === 'card-rekey') {
        write('test', tx =>
          putWatch(tx, { session: to, name: 'New', target: 'mine', what: 'all', idle: false, wake: false }, 9),
        )
        if (other) writeFileSync(cardRekeyFile(), other)
      }
      return write(by, fn)
    }
    const r = rekeyCard(ctx, moveOf(from, to))
    expect(r).toMatchObject({ ok: false, why: 'refused', holders: ['board.db'], db: 'old', moved: [] })
    expect(existsSync(cardRekeyFile()) ? readFileSync(cardRekeyFile(), 'utf8') : null).toBe(other)
    expect(readCard(from)).toMatchObject({ name: 'Fix the parser' })
  }
})

test('a move cut short, run again, is refused where the new session wrote something meanwhile: nothing merged', () => {
  const [from, to] = SHAPES[0] as [string, string]
  const root = isolatedHome()
  seed(from, to, true)
  setEnv('BOARD_LOCK_TIMEOUT_MS', '50')
  mkdirSync(`${teamAgentsFile()}.lock`)
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'failed' })
  rmdirSync(`${teamAgentsFile()}.lock`)
  // The new session takes a handle of its own on the hub meanwhile.
  changeDirectoryState(d => {
    d.handles[to] = 'anna-new'
  })
  const before = snapshot(root)
  const r = finishCardRekey(ctx)
  expect(r).toMatchObject({
    ok: false,
    why: 'refused',
    holders: ['team-directory'],
    db: 'new',
    moved: ['db', 'schedule', 'watches', 'owner-watch'],
  })
  expectSame(snapshot(root), before)
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'refused', holders: ['team-directory'] })

  // Once the handle is the new session's no more, the move finishes.
  changeDirectoryState(d => {
    delete d.handles[to]
  })
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
  expect(readDirectoryState().handles[to]).toBe('anna')
  expect(leftovers(snapshot(root), from, to)).toEqual([])
})

test('the old key with no state in journal.db of its own: the move and the way back leave the new key its state', () => {
  const [from, to] = SHAPES[0] as [string, string]
  const root = isolatedHome()
  seed(from, to, true, { fromState: false })
  const before = snapshot(root)
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
  expect(chainOf(readCard(to))?.at(-1)?.prior?.journal).toMatchObject({ took: false })
  const j = openJournalDb(false)
  if (!j) throw new Error('no journal')
  try {
    expect(journalStore(j).states().get(to)).toMatchObject({ name: 'hook' })
  } finally {
    j.close()
  }
  expect(rekeyCardBack(ctx, to, AT + 1)).toMatchObject({ ok: true })
  expectSame(snapshot(root), before)
})

test('a key with nothing under it is refused; a session with no card but rows elsewhere moves', () => {
  const root = isolatedHome()
  writeCard(NEW, { category: 'other', profile: 'agy-main' })
  const before = snapshot(root)
  expect(rekeyCard(ctx, moveOf('pane-w7:p1', NEW))).toMatchObject({
    ok: false,
    why: 'refused',
    error: 'nothing under pane-w7:p1',
  })
  expectSame(snapshot(root), before)
  expect(pendingCardRekey()).toBeNull()

  // A pane-only session: no card, a reminder of its own.
  addEntry({ key: 'pane-w7:p1', text: 'later', next: AT * 2 })
  expect(rekeyCard(ctx, moveOf('pane-w7:p1', NEW))).toMatchObject({ ok: true })
  expect(listEntries().map(e => e.key)).toEqual([NEW])
  expect(chainOf(readCard(NEW))?.map(l => l.session)).toEqual(['pane-w7:p1', NEW])
})

test('a move cut short keeps what an owner watch was told under the old key until the move ends', () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  seed(from, to, true)
  const db = openDb({ path: dbFile(), create: false })
  if (!db) throw new Error('no db')
  onTestFinished(() => db.close())
  db.write('test', tx =>
    putWatch(tx, { session: from, name: 'Anna', target: 'owner', what: 'all', idle: false, wake: true }, 3),
  )
  setEnv('BOARD_LOCK_TIMEOUT_MS', '50')
  // Another writer holds the lock of the old session's reminder: board.db moves, the rest waits.
  const entry = listEntries().find(e => e.key === from)
  const lock = join(scheduleDir(), `${entry?.id}.json.lock`)
  mkdirSync(lock)
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'failed', moved: ['db'] })

  // The web board's tick meanwhile: the watch is under the new key, what it was told under the old one.
  tellOwnerWatchers({ db, cfg: { gapSec: 0 }, items: [], now: Date.now() })
  expect(JSON.parse(readFileSync(ownerWatchFile(), 'utf8'))[from]).toMatchObject({ at: 1 })

  rmdirSync(lock)
  expect(finishCardRekey(ctx)).toMatchObject({ ok: true })
  expect(JSON.parse(readFileSync(ownerWatchFile(), 'utf8'))).toEqual({
    [to]: { told: { [`card:${to}`]: { who: 'Anna', text: 'q' } }, at: 1 },
  })
})

test('the marker is made whole and once: a second one is refused, a temporary file a crash left blocks no move', () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  const file = cardRekeyFile()
  mkdirSync(dirname(file), { recursive: true })
  const markers = () => readdirSync(dirname(file)).filter(n => n.startsWith('card-rekey.json'))
  const first = JSON.stringify({ id: 'a', from, to, at: AT, done: [] })
  expect(createFile(file, first)).toBe(true)
  expect(createFile(file, JSON.stringify({ id: 'b', from: OTHER, to, at: AT, done: [] }))).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(first)
  expect(markers()).toEqual(['card-rekey.json'])
  rmSync(file)

  // Crashes while a marker was written, in this process and another one, left half of it.
  seed(from, to, true)
  writeFileSync(`${file}.${process.pid}.new`, '{"from":"')
  writeFileSync(`${file}.12345.new`, '{"from":"')
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
  expect(markers()).toEqual(['card-rekey.json.12345.new'])
})

test("a move cut short whose board.db does not open stops as a failed step, not at the web board's start, and finishes once it opens", async () => {
  const [from, to] = SHAPES[0] as [string, string]
  const root = isolatedHome()
  seed(from, to, true)
  setEnv('BOARD_CARD_REKEY_RETRY_MS', '40')
  // A stop cut the move short before its first step, and board.db does not open meanwhile.
  createFile(cardRekeyFile(), JSON.stringify({ id: 'm1', from, to, at: AT, done: [] }))
  const parts = ['', '-wal', '-shm'].map(s => `${dbFile()}${s}`).filter(f => existsSync(f))
  for (const f of parts) renameSync(f, `${f}.good`)
  mkdirSync(dbFile())
  const logs: string[] = []
  const r = finishCardRekey({ log: line => logs.push(line) })
  expect(r).toMatchObject({ ok: false, why: 'failed', db: 'old', moved: [] })
  expect(r && !r.ok ? r.retryAt : undefined).toBeGreaterThan(Date.now() - 1000)
  expect(logs.filter(l => l.startsWith(`card rekey: the move of ${from} to ${to} stopped: `))).toHaveLength(1)
  expect(pendingCardRekey()).toMatchObject({ from, to, done: [] })

  rmdirSync(dbFile())
  for (const f of parts) renameSync(`${f}.good`, f)
  for (let i = 0; i < 300 && pendingCardRekey(); i++) await Bun.sleep(10)
  expect(pendingCardRekey()).toBeNull()
  expect(leftovers(snapshot(root), from, to)).toEqual([])
})

test("what the finishing of a move throws past its own handling ends that try, not the web board's start", () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  seed(from, to, true)
  setEnv('BOARD_LOCK_TIMEOUT_MS', '50')
  mkdirSync(`${teamAgentsFile()}.lock`)
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'failed' })
  // The step fails again, and this time the log it is told to throws as well.
  const logs: string[] = []
  const r = finishCardRekey({
    log: line => {
      if (line.includes(' stopped: ')) throw new Error('the log is gone')
      logs.push(line)
    },
  })
  expect(r).toMatchObject({ ok: false, why: 'failed', error: 'the log is gone', db: 'new' })
  expect(r && !r.ok ? r.left.slice(0, 1) : []).toEqual(['team-agents'])
  expect(logs).toEqual([`card rekey: the move of ${from} to ${to} did not finish: the log is gone`])
  expect(pendingCardRekey()).toMatchObject({ from, to })

  rmdirSync(`${teamAgentsFile()}.lock`)
  expect(finishCardRekey(ctx)).toMatchObject({ ok: true })
})

test('a marker that does not read as a move is left as it is, and the log says what it costs', () => {
  const [from, to] = SHAPES[0] as [string, string]
  isolatedHome()
  seed(from, to, true)
  writeFileSync(cardRekeyFile(), '{"from":')
  const logs: string[] = []
  expect(finishCardRekey({ log: line => logs.push(line) })).toBeNull()
  expect(logs).toEqual([
    'card rekey: card-rekey.json does not read as a move and is left as it is: no card can move until it is removed',
  ])
  expect(readFileSync(cardRekeyFile(), 'utf8')).toBe('{"from":')
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: false, why: 'refused' })
})

test('category assignments follow the native card through switch and clear', () => {
  isolatedHome()
  const from = '0f8fad5b-d9cb-469f-a165-70867728950e',
    to = NEW
  mkdirSync(dirname(configFile()), { recursive: true })
  writeFileSync(
    configFile(),
    JSON.stringify({
      categories: [
        {
          id: 'atlas',
          paths: [],
          color: 'blue',
          laneMaster: { master: from, by: 'owner', at: 1 },
          subLanes: [{ id: 'art', laneMaster: { backup: from, by: 'owner', at: 1 } }],
        },
      ],
    }),
  )
  writeCard(from, { name: 'Example' })
  expect(rekeyCard(ctx, moveOf(from, to))).toMatchObject({ ok: true })
  expect(loadConfig().categories[0]).toMatchObject({
    laneMaster: { master: to },
    subLanes: [{ laneMaster: { backup: to } }],
  })
  expect(readCard(to)?.teamMaster).toBeUndefined()
})
