// A session that leaves the board by itself goes to the archive (#1743, services/left-sessions.ts).
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getArchived, listArchive, readArchiveLog, updateArchived } from '../../src/adapters/archive-store.ts'
import { removeCard, writeCard } from '../../src/adapters/cards.ts'
import { onBoardFile } from '../../src/adapters/paths.ts'
import { addEntry, listEntries } from '../../src/adapters/schedule-store.ts'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import type { Item } from '../../src/core/types.ts'
import { hides, settleReturned } from '../../src/services/archive.ts'
import { createLeftSessions, LEFT_MS } from '../../src/services/left-sessions.ts'
import { isolatedHome } from '../support/env.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const STEP = 30_000

const item = (o: Partial<Item> = {}): Item => ({
  key: S,
  session: S,
  pane: 'w1:p1',
  terminal: 'term-1',
  workspace: 'Personal',
  cwd: 'C:\\work\\project with spaces %',
  status: 'idle',
  name: 'Биллинг',
  autoName: 'Биллинг',
  category: 'personal',
  categorySet: true,
  column: 'idle',
  attention: '',
  agent: 'claude',
  alive: true,
  result: 'tests green',
  profile: 'work',
  ...o,
})

function world(
  o: { live?: string[]; conversations?: string[]; reach?: 'up' | 'down'; wake?: object; folder?: string } = {},
) {
  const at = { live: new Set(o.live ?? []), reach: o.reach ?? 'up', broken: '' }
  const has = (id: string | null): string | null => {
    if (id && id === at.broken) throw new Error('EACCES')
    return id && (o.conversations ?? [S, OTHER]).includes(id) ? join(o.folder ?? '/x', id) : null
  }
  const home = { liveSessions: () => new Map([...at.live].map(id => [id, {}])), transcriptPath: has }
  const deps = {
    wake: o.wake ?? { mode: 'new', reach: async () => at.reach },
    profiles: () => ({ list: [{ id: 'work', dir: process.env.HOME ?? '' }] }),
    homes: { forDir: () => home },
    codex: { transcriptPath: has },
    agy: { transcriptPath: has },
  } as unknown as Parameters<typeof createLeftSessions>[0]['deps']
  const clock = { at: 1_800_000_000_000 }
  const logs: string[] = []
  const make = () => createLeftSessions({ deps, log: line => logs.push(line), now: () => clock.at })
  let left = make()
  return {
    at,
    clock,
    logs,
    restart: () => {
      left = make()
    },
    look: () => left.observe([]),
    /** Refreshes with these items for as long as it takes to tell that the others left, and one more. */
    async refresh(items: Item[], ms = LEFT_MS + STEP) {
      for (let spent = 0; spent <= ms; spent += STEP) {
        clock.at += STEP
        await left.observe(items)
      }
    },
  }
}

test('one that is off the board for five minutes goes to the archive as it was, and Return can bring it back', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг', category: 'personal' })
  const w = world()
  await w.refresh([item(), item({ key: OTHER, session: OTHER, terminal: 'term-2' })], 0)
  await w.refresh([item({ key: OTHER, session: OTHER, terminal: 'term-2' })], LEFT_MS - STEP)
  expect(listArchive()).toEqual([])

  await w.refresh([item({ key: OTHER, session: OTHER, terminal: 'term-2' })], STEP)
  expect(getArchived(S)).toMatchObject({
    key: S,
    name: 'Биллинг',
    category: 'personal',
    cwd: 'C:\\work\\project with spaces %',
    profile: 'work',
    pane: '',
    state: 'archived',
    left: true,
    held: [],
  })
  expect(getArchived(OTHER)).toBeNull()
  expect(readArchiveLog()).toMatchObject([{ key: S, result: 'left' }])
  expect(w.logs).toHaveLength(1)

  // Wherever it shows again, asleep with no pane or in its old one, it is on the board and out of the archive.
  const record = getArchived(S)
  for (const back of [item(), item({ pane: null, sleeping: true })]) expect(hides(record, back)).toBe(false)
  expect(settleReturned(item({ pane: null, sleeping: true }))).toBe(true)
  expect(getArchived(S)).toBeNull()
})

test('a sleeper whose kept pane went is kept too, also when another session has its terminal; Codex and Antigravity as well', async () => {
  isolatedHome()
  for (const [sleeping, agent] of [
    [true, 'claude'],
    [false, 'codex'],
    [false, 'agy'],
  ] as const) {
    updateArchived(S, () => null)
    writeCard(S, { name: 'Биллинг' })
    const w = world()
    await w.refresh([item({ sleeping, agent, alive: false })], 0)
    await w.refresh(sleeping ? [item({ key: OTHER, session: OTHER })] : [])
    expect(getArchived(S)).toMatchObject({ left: true, sleeping, ...(agent !== 'claude' && { agent }) })
  }
})

test('a restart of the board or a sleep of the computer starts the wait again and forgets nobody', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const w = world()
  await w.refresh([item()], 0)
  w.restart()
  await w.refresh([], LEFT_MS - STEP)
  // Asleep for a night: the first looks after it say nothing yet.
  w.clock.at += 8 * 3_600_000
  await w.refresh([], LEFT_MS - STEP)
  expect(getArchived(S)).toBeNull()
  await w.refresh([], STEP)
  expect(getArchived(S)).toMatchObject({ left: true })
})

test('one accounted for otherwise is not put there', async () => {
  const cases: [string, () => void | Promise<void>, Partial<Item>?, Parameters<typeof world>[0]?, Item[]?][] = [
    ['moved to another device', () => void writeCard(S, { name: 'B', moved: { to: 'laptop', at: 1 } })],
    ['no conversation', () => void writeCard(S, { name: 'B' }), {}, { conversations: [] }],
    ['running outside herdr', () => void writeCard(S, { name: 'B' }), {}, { live: [S] }],
    ['wake not answering', () => void writeCard(S, { name: 'B' }), {}, { reach: 'down' }],
    ['a call agent', () => void writeCard(S, { name: 'B' }), { call: {} as NonNullable<Item['call']> }],
    ['a MokuPilot day', () => void writeCard(S, { name: 'B' }), { day: true }],
    ['pi, which Return cannot resume', () => void writeCard(S, { name: 'B' }), { agent: 'pi' }],
    ['never ran in its pane', () => void writeCard(S, { name: 'B' }), { alive: false }],
    ['/clear in its terminal', () => void writeCard(S, { name: 'B' }), {}, {}, [item({ key: OTHER, session: OTHER })]],
  ]
  for (const [what, prepare, own = {}, scene = {}, then = []] of cases) {
    isolatedHome()
    await prepare()
    const w = world(scene)
    await w.refresh([item(own)], 0)
    await w.refresh(then, 2 * LEFT_MS)
    expect([what, getArchived(S)]).toEqual([what, null])
  }
})

test('a new start in its terminal later, or another agent there at once, does not take it from the archive', async () => {
  const next = item({ key: OTHER, session: OTHER })
  for (const [idle, after] of [
    [3 * 60_000, next],
    [0, { ...next, agent: 'codex' }],
  ] as const) {
    isolatedHome()
    writeCard(S, { name: 'Биллинг' })
    const w = world()
    await w.refresh([item()], 0)
    if (idle) await w.refresh([], idle)
    await w.refresh([after])
    expect(getArchived(S)).toMatchObject({ left: true })
  }
})

test('one that never had a card is kept; one whose card its owner removed is not', async () => {
  isolatedHome()
  const w = world()
  await w.refresh([item()], 0)
  await w.refresh([])
  expect(getArchived(S)).toMatchObject({ left: true })

  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const other = world()
  await other.refresh([item()], 0)
  await other.refresh([], 0)
  removeCard(S)
  await other.refresh([])
  expect(getArchived(S)).toBeNull()
})

test('a Codex or Antigravity session that may still run waits: its conversation is written, or a pane there has no name yet', async () => {
  for (const agent of ['codex', 'agy']) {
    const folder = isolatedHome()
    writeCard(S, { name: 'Биллинг' })
    const conversation = join(folder, S)
    writeFileSync(conversation, '')
    const w = world({ folder })
    const mine = item({ agent, alive: false })
    await w.refresh([mine], 0)
    for (let i = 0; i < 25; i++) {
      utimesSync(conversation, w.clock.at / 1000, w.clock.at / 1000)
      await w.refresh([], 0)
    }
    expect(getArchived(S)).toBeNull()

    const nameless = item({ key: 'pane-w1:p7', session: null, pane: 'w1:p7', terminal: 'term-7', agent })
    await w.refresh([nameless], 3 * LEFT_MS)
    expect(getArchived(S)).toBeNull()
    await w.refresh([{ ...nameless, cwd: '/elsewhere' }])
    expect(getArchived(S)).toMatchObject({ left: true, agent })
  }
})

test('its reminders wait in the archive and come back with it', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const w = world()
  await w.refresh([item()], 0)
  const due = w.clock.at + 86_400_000
  const id = addEntry({ key: S, name: 'Биллинг', text: 'check the invoice', at: due, next: due, by: 'user' }).id
  await w.refresh([])
  expect(getArchived(S)?.held).toMatchObject([{ id, text: 'check the invoice' }])
  expect(listEntries()).toEqual([])
  settleReturned(item())
  expect(listEntries()).toMatchObject([{ id, text: 'check the invoice' }])
})

test('one whose files cannot be read keeps nobody else waiting, and is looked at again', async () => {
  isolatedHome()
  for (const key of [S, OTHER]) writeCard(key, { name: key.slice(0, 4) })
  const w = world()
  await w.refresh([item(), item({ key: OTHER, session: OTHER, terminal: 'term-2' })], 0)
  w.at.broken = S
  await w.refresh([])
  expect(getArchived(S)).toBeNull()
  expect(getArchived(OTHER)).toMatchObject({ left: true })
  expect(w.logs.some(l => l.includes('EACCES'))).toBe(true)
  w.at.broken = ''
  await w.refresh([])
  expect(getArchived(S)).toMatchObject({ left: true })
})

test('one the owner archived keeps their record', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const w = world()
  await w.refresh([item()], 0)
  const theirs = { key: S, session: S, name: 'Биллинг', pane: 'w1:p1', state: 'archived', by: 'user', held: [] }
  updateArchived(S, () => theirs as unknown as ArchiveRecord)
  await w.refresh([])
  expect(getArchived(S)).toEqual(theirs as unknown as ArchiveRecord)
})

test('without the board’s own wake nothing is read or written', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const w = world({ wake: { sleepers: async () => [] } })
  await w.refresh([item()], 0)
  await w.refresh([])
  expect(existsSync(onBoardFile())).toBe(false)
  expect(listArchive()).toEqual([])
})

test('its words changing on every refresh does not write the file every time', async () => {
  isolatedHome()
  writeCard(S, { name: 'Биллинг' })
  const w = world()
  await w.refresh([item()], 0)
  const first = readFileSync(onBoardFile(), 'utf8')
  await w.refresh([item({ result: 'more green' })], STEP)
  expect(readFileSync(onBoardFile(), 'utf8')).toBe(first)
  await w.refresh([item({ result: 'more green', name: 'Счета' })], 0)
  expect(readFileSync(onBoardFile(), 'utf8')).toContain('Счета')
})
