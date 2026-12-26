// What the payload says of board switch (#1119), from server/board-state.ts in a process of its own on
// a sandbox with a fake herdr:
// - switchTo: agy where its usage reading found it installed (no look of its own), Claude Code only
//   on a board with an agy card (its look on PATH is not made on a board without one).
// - switching: a card that moves to the other agent, drawn from the move's record where herdr shows
//   it nowhere; what starts in its pane meanwhile is not a card of its own; a kept move hides nothing.
// - With no move the payload is the one without the moves option: the look at moves down (its records
//   never listed), none found, an empty list, a look that throws. A record the card cannot be drawn
//   from costs only itself. Sessions keyed by a Claude id, by `pane-<id>` and by pi file paths (a
//   Windows one too), names with spaces, Cyrillic and %.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SID = '5a6b7c8d-1e2f-4a3b-9c4d-5e6f7a8b9c0d'
const AGY = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'
const AT = 1_765_000_000_000

const src = join(root, 'src').replaceAll('\\', '/')

const PI_WIN = 'C:\\Users\\o w\\.pi\\sessions\\Тест 50%.jsonl'
const END = { ok: true, to: 'agy', at: AT, lines: ['Moved', 'Not carried: 2 images'] }
/** Ends of moves for a Claude id, a pane key, a Windows pi path and a card the board does not show. */
const ENDS: [string, unknown][] = [
  [SID, END],
  ['pane-1', { ...END, ok: false, lines: ['Refused: 50% x'] }],
  [PI_WIN, { ...END, to: 'claude' }],
  ['gone', END],
]

/**
 * The script: one board state per way of being asked, each refreshed once; their payloads, how often
 * Claude Code was looked for, how often the flag-down look listed the records, and what was logged.
 */
const SCRIPT = (moves: unknown[], records: unknown[]) => `
import { normalizeConfig } from '${src}/core/categories.ts'
import { defaultDeps } from '${src}/services/deps.ts'
import { createBoardState } from '${src}/server/board-state.ts'
import { createMovesShown } from '${src}/services/session-switch.ts'

const cfg = normalizeConfig({ language: 'en', wakeUrl: null, categories: [{ id: 'other', title: 'Other', color: 'gray' }] })
const launches = { decorate: i => i, list: () => [], shown: () => [], took: () => false, observe: () => {} }
const logs = []
const deps = { ...defaultDeps(cfg), log: line => logs.push(String(line)) }
const looked = {}
const make = (name, extra = {}) => {
  looked[name] = 0
  const claudeOnPath = () => { looked[name]++; return true }
  // agy not installed unless a board says so: whatever this computer has on PATH.
  return createBoardState({ deps, launches, version: () => 'v1', push: () => {}, agyLimits: () => undefined, claudeOnPath, ...extra })
}
const MOVES = ${JSON.stringify(moves)}
const RECORDS = ${JSON.stringify(records)}
// How moves asked through the page ended (#1119, server/routes/switch.ts createSwitchEnds), by card key.
const ENDS = new Map(${JSON.stringify(ENDS)})
const minutesAgo = (key, min) => ({
  key, session: key, pane: 'n1:p1', workspace: null, cwd: '/srv/Проект 50%', status: 'idle', name: key, autoName: '',
  category: 'other', categorySet: false, column: 'idle', attention: '', device: 'server-1',
  switchEnd: { ok: false, to: 'agy', at: Date.now() - min * 60_000, lines: ['Not moved: 50%'] },
})
const AWAY = [minutesAgo('@server-1:in-time', 9), minutesAgo('@server-1:over', 11)]
let listed = 0
// The web board's look at moves (services/session-switch.ts): down (no folder seen, no move begun), or up.
const FILES = RECORDS.map((rec, i) => ({ file: 'r' + i + '.json', rec }))
const down = createMovesShown(60_000, () => { listed++; return FILES })
const up = createMovesShown(60_000, () => FILES, Date.now, line => logs.push(line))
up.seen(true)
const boards = {
  now: make('now'),
  agy: make('agy', { agyLimits: () => null }),
  noClaude: make('noClaude', { claudeOnPath: () => false }),
  nullMoves: make('nullMoves', { moves: () => null }),
  none: make('none', { moves: () => [] }),
  down: make('down', { moves: down.read }),
  throws: make('throws', { moves: () => { throw new Error('a look that fails') } }),
  moving: make('moving', { moves: () => MOVES }),
  records: make('records', { moves: up.read }),
  ended: make('ended', { switchEnds: () => ENDS }),
  endsNone: make('endsNone', { switchEnds: () => new Map() }),
  // Another device's cards (#1171): on its master, and as the master gives them to a node's page.
  away: make('away', { nodes: () => ({ part: () => ({ items: AWAY, launches: [], schedules: [], devices: [] }), find: () => undefined }) }),
  relayed: make('relayed', { masterSlices: () => ({ items: AWAY }) }),
}
for (const b of Object.values(boards)) await b.refresh()
const payload = b => {
  const p = JSON.parse(b.payload())
  delete p.lastSuccessfulRefreshAt
  return p
}
console.log(JSON.stringify({ boards: Object.fromEntries(Object.entries(boards).map(([k, b]) => [k, payload(b)])), looked, listed, logs }))
process.exit(0)
`

type Payload = Record<string, unknown>
type Boards = Record<
  | 'now'
  | 'agy'
  | 'noClaude'
  | 'nullMoves'
  | 'none'
  | 'down'
  | 'throws'
  | 'moving'
  | 'records'
  | 'ended'
  | 'endsNone'
  | 'away'
  | 'relayed',
  Payload
>
type Got = { boards: Boards; looked: Record<string, number>; listed: number; logs: string[] }

async function payloads(box: Sandbox, panes: unknown[], moves: unknown[] = [], records: unknown[] = []): Promise<Got> {
  box.state({ 'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } } })
  const script = join(box.dir, 'switch-payload.ts')
  writeFileSync(script, SCRIPT(moves, records))
  const proc = Bun.spawn([process.execPath, script], { cwd: root, env: box.env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  expect([await proc.exited, err]).toEqual([0, ''])
  return JSON.parse(out.trim().split('\n').at(-1) ?? 'null')
}

/** Sessions of every shape a board keys: a pane with no session id, a Claude id, pi files of both systems. */
const PANES = (dir: string): unknown[] => [
  { pane_id: '1', agent: 'claude', agent_status: 'idle', cwd: dir, terminal_title_stripped: 'shell one' },
  {
    pane_id: '2',
    agent: 'claude',
    agent_session: { value: SID },
    agent_status: 'working',
    cwd: join(dir, 'Проект 50%'),
    terminal_title_stripped: 'Тест 50% x',
  },
  {
    pane_id: '3',
    agent: 'pi',
    agent_session: { value: '/home/o w/.pi/sessions/Тест 50%.jsonl' },
    agent_status: 'idle',
    cwd: dir,
  },
  {
    pane_id: '4',
    agent: 'pi',
    agent_session: { value: 'C:\\Users\\o w\\.pi\\sessions\\Тест 50%.jsonl' },
    agent_status: 'idle',
    cwd: dir,
  },
]
const shell = { pane_id: '2', agent_status: 'idle', cwd: '/' }
const agyIn2 = (dir: string) => ({
  pane_id: '2',
  agent: 'agy',
  agent_session: { value: AGY },
  agent_status: 'working',
  cwd: join(dir, 'Проект 50%'),
})
const withPane2 = (dir: string, pane: unknown) =>
  PANES(dir).map(p => ((p as { pane_id: string }).pane_id === '2' ? pane : p))

const without = (p: Record<string, unknown>, ...fields: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !fields.includes(k)))
const keyed = (p: Payload): Map<string, Record<string, unknown>> =>
  new Map((p.items as Record<string, unknown>[]).map(i => [String(i.key), i]))
const others = (p: Payload, ...keys: string[]) =>
  (p.items as Record<string, unknown>[]).filter(i => !keys.includes(String(i.key)))
/** The same payload, field for field and as text. */
const same = (a: Payload, b: Payload): void => {
  expect(a).toEqual(b)
  expect(JSON.stringify(a)).toBe(JSON.stringify(b))
}

test('no agy card, no move: the payload of a board without the moves option, Claude Code never looked for', async () => {
  const box = await sandbox()
  const { boards, looked, listed, logs } = await payloads(box, PANES(box.dir))
  expect(boards.now.items).toHaveLength(4)
  expect(boards.now).not.toHaveProperty('switchTo')
  for (const b of [
    boards.noClaude,
    boards.nullMoves,
    boards.none,
    boards.down,
    boards.throws,
    boards.moving,
    boards.records,
  ])
    same(b, boards.now)
  expect(listed).toBe(0)
  expect(logs).toEqual(['moves: a look that fails'])
  // With agy: it says so, and that is all that changes (agyLimits: its reading, null with none yet).
  expect(boards.agy.switchTo).toEqual({ agy: true })
  expect(without(boards.agy, 'switchTo', 'agyLimits')).toEqual(boards.now)
  expect(Object.values(looked)).toEqual(Object.values(looked).map(() => 0))
}, 30_000)

test('how a move asked through the page ended (#1119): on the card of that key, field for field; none noted, the payload as without', async () => {
  const box = await sandbox()
  const { boards } = await payloads(box, PANES(box.dir))
  same(boards.endsNone, boards.now)
  const ended = keyed(boards.ended)
  const ends = new Map(ENDS)
  // Every card as before, the ones of a noted key with how it ended; a key no card has: nothing.
  expect([...ended.keys()]).toEqual([...keyed(boards.now).keys()])
  expect([...ended.values()].filter(i => 'switchEnd' in i).map(i => i.key)).toEqual(
    [...ended.keys()].filter(k => ends.has(k)),
  )
  for (const [key, it] of ended) {
    expect(without(it, 'switchEnd')).toEqual(keyed(boards.now).get(key) ?? {})
    if (ends.has(key)) expect(it.switchEnd).toEqual(ends.get(key))
  }
  expect([SID, 'pane-1', PI_WIN].every(k => ended.get(k)?.switchEnd)).toBe(true)
  expect(without(boards.ended, 'items')).toEqual(without(boards.now, 'items'))
}, 30_000)

test("another device's card, its copy here no newer (#1171): how its move ended goes after ten minutes by this board's clock, the card stays as it is", async () => {
  const box = await sandbox()
  const { boards } = await payloads(box, PANES(box.dir))
  for (const b of [boards.away, boards.relayed]) {
    const cards = keyed(b)
    expect(cards.get('@server-1:in-time')?.switchEnd).toMatchObject({ ok: false, lines: ['Not moved: 50%'] })
    const over = cards.get('@server-1:over') ?? {}
    expect(over).toEqual({
      ...without(cards.get('@server-1:in-time') ?? {}, 'switchEnd'),
      key: '@server-1:over',
      session: '@server-1:over',
      name: '@server-1:over',
    })
  }
}, 30_000)

test('an agy card: Claude Code is looked for, and switchTo says where it can go; nothing else changes', async () => {
  const box = await sandbox()
  const agyPane = { pane_id: '5', agent: 'agy', agent_session: { value: AGY }, agent_status: 'idle', cwd: box.dir }
  const { boards, looked } = await payloads(box, [...PANES(box.dir), agyPane])
  expect(boards.now.items).toHaveLength(5)
  expect(boards.now.switchTo).toEqual({ claude: true, back: true })
  expect(boards.agy.switchTo).toEqual({ agy: true, claude: true, back: true })
  expect(boards.noClaude).not.toHaveProperty('switchTo')
  expect(without(boards.now, 'switchTo')).toEqual(boards.noClaude)
  expect(looked.now).toBeGreaterThan(0)
}, 30_000)

describe('a card that moves to agy', () => {
  const move = (dir: string, over: Record<string, unknown> = {}) => ({
    key: SID,
    name: 'Тест 50% x',
    pane: '2',
    cwd: join(dir, 'Проект 50%'),
    at: AT,
    phase: 'asleep',
    source: { agent: 'claude', session: SID },
    target: { agent: 'agy', session: AGY },
    ...over,
  })

  test('its source asleep, a shell in the pane: drawn from the record, carrying the move', async () => {
    const box = await sandbox()
    const { boards } = await payloads(box, withPane2(box.dir, shell), [move(box.dir)])
    expect(keyed(boards.now).has(SID)).toBe(false)
    expect(keyed(boards.moving).get(SID)).toMatchObject({
      name: 'Тест 50% x',
      pane: '2',
      agent: 'claude',
      session: SID,
      status: 'idle',
      switching: { to: 'agy', phase: 'asleep', at: AT },
    })
    expect(others(boards.moving, SID)).toEqual(others(boards.now))
  }, 30_000)

  test('agy starting in its pane: no card of its own while the move lasts', async () => {
    const box = await sandbox()
    const { boards } = await payloads(box, withPane2(box.dir, agyIn2(box.dir)), [move(box.dir, { phase: 'starting' })])
    expect(keyed(boards.now).has(AGY)).toBe(true)
    expect(keyed(boards.moving).has(AGY)).toBe(false)
    expect(keyed(boards.moving).get(SID)).toMatchObject({ pane: '2', switching: { to: 'agy', phase: 'starting' } })
    expect(others(boards.moving, SID)).toEqual(others(boards.now, AGY))
  }, 30_000)

  test('kept as it is: agy runs as a card of its own, the card that moved is shown with why and how to give it up', async () => {
    const box = await sandbox()
    const kept = { why: 'The card did not follow: Тест 50%', how: `board switch ${SID} --give-up` }
    const { boards } = await payloads(box, withPane2(box.dir, agyIn2(box.dir)), [
      move(box.dir, { phase: 'committing', kept }),
    ])
    expect(keyed(boards.moving).get(AGY)).toEqual(keyed(boards.now).get(AGY))
    expect(keyed(boards.moving).get(SID)).toMatchObject({
      pane: null,
      switching: { to: 'agy', phase: 'committing', at: AT, kept },
    })
    expect(others(boards.moving, SID)).toEqual(others(boards.now))
  }, 30_000)

  test('from its records: the look down lists none; up, a record the card cannot be drawn from costs only its own card, said once by its file', async () => {
    const box = await sandbox()
    const rec = (over: Record<string, unknown>) => ({
      v: 1,
      pid: 0,
      log: 'x',
      label: null,
      ...move(box.dir),
      ...over,
    })
    const { name: _, ...nameless } = rec({ key: 'pane-9', pane: '9' })
    const records = [
      rec({ kept: {}, key: 'pane-8', pane: '8' }),
      rec({}),
      nameless,
      // What would reach the file system with the card: a path or a session id too long for it.
      rec({ key: 'pane-7', pane: '7', cwd: `/${'x'.repeat(4096)}` }),
      rec({ key: 'pane-6', pane: '6', source: { agent: 'claude', session: 'x'.repeat(4096) } }),
      rec({ key: '', pane: '5' }),
      rec({ key: 'pane-4', pane: '4', name: '' }),
      rec({ key: 'pane-3', pane: '3', kept: { why: '', at: 1 } }),
      // A second record of the same card.
      rec({ phase: 'starting' }),
    ]
    const { boards, listed, logs } = await payloads(box, withPane2(box.dir, shell), [], records)
    same(boards.down, boards.now)
    expect(listed).toBe(0)
    expect(keyed(boards.records).get(SID)).toMatchObject({
      pane: '2',
      switching: { to: 'agy', phase: 'asleep', at: AT },
    })
    expect(others(boards.records, SID)).toEqual(others(boards.now))
    expect(logs.filter(l => l.startsWith('switch: ')).map(l => l.split(' ')[1])).toEqual(
      [0, 2, 3, 4, 5, 6, 7, 8].map(i => `r${i}.json`),
    )
  }, 30_000)
})
