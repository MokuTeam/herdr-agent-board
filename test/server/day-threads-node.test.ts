// A MokuPilot day on a node goes on in a new conversation (#1358), end to end: the node's board reads
// its day folder and says on the day's card what it follows on from; the master, which has the
// threads, moves the day's open ones to the new conversation, each time the day goes on.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { createThread, getThread } from '../../src/adapters/work-thread-store.ts'
import { dayName } from '../../src/core/mokupilot-day.ts'
import type { Item } from '../../src/core/types.ts'
import { nodePair, type Pair, type PairNode } from '../support/node-pair.ts'
import { type ChildResult, type Sandbox, until } from '../support/sandbox.ts'

const id = (n: string): string => `01a279f4-3909-7e70-bc61-aea44d7687${n}`
const DAYS = ['a1', 'a2', 'a3'].map(id)

/** The state.json of the day `ago` days before today. */
function putDay(box: Sandbox, ago: number, state: string): void {
  const at = new Date()
  at.setDate(at.getDate() - ago)
  const folder = join(box.env.HOME as string, '.meeting-copilot', 'day', dayName(at))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'state.json'), state)
}

/** The master's config where its commands read it; returns a run of one of them. */
function masterCli(pair: Pair): (args: string[]) => Promise<ChildResult> {
  const { box, url } = pair.master
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  const cfg = { language: 'en', port: Number(new URL(url).port), wakeUrl: null, nodes: pair.masterConfig.nodes }
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
  return args => box.run('cli', { args }).exited
}

/** The day's `n`th conversation running, as MokuPilot writes it. */
const dayRuns = (box: Sandbox, n: number, name = `work-c${n}`, over: Record<string, unknown> = {}): void =>
  putDay(
    box,
    0,
    JSON.stringify({
      provider: 'codex',
      cwd: box.dir,
      name,
      mode: 'agent',
      fork_session: DAYS[n],
      rotated_from: DAYS.slice(0, n),
      ended_at: null,
      ...over,
    }),
  )

const dayEnded = (box: Sandbox, ago: number, session: string): void =>
  putDay(box, ago, JSON.stringify({ provider: 'codex', mode: 'agent', fork_session: session, ended_at: 1 }))

test("a day on a node: its open threads on the master follow it, a closed one and another session's do not", async () => {
  const pair = await nodePair({
    masterCfg: { threads: true, refreshSec: 1 },
    masterPanes: () => [],
    panes: () => [],
    nodeCfg: () => ({ refreshSec: 1 }),
    nodeSetup: (_id, box) => dayRuns(box, 0),
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const at = (n: number): string => `@${node.id}:${DAYS[n]}`

  const file = join(pair.master.box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'board.db')
  const db = openDb({ path: file, create: true })
  if (!db) throw new Error('no board.db')
  try {
    const day = { kind: 'session' as const, key: at(0), name: 'work-c0' }
    const ben = { kind: 'session' as const, key: 'ben-key', name: 'Бен 100%' }
    const [made, held, closed, other] = db.write('test', tx => [
      createThread(tx, { lane: 'atlas', title: 'map', status: 'doing', author: day, assignee: ben, at: 1 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'tiles', status: 'doing', author: ben, assignee: day, at: 2 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'docs', status: 'done', author: day, at: 3 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'units', status: 'doing', author: ben, at: 4 }).head.id,
    ]) as [string, string, string, string]
    const key = (id: string, who: 'createdBy' | 'assignee') => {
      const p = getThread(db, id)?.[who]
      return p?.kind === 'session' ? p.key : null
    }
    for (const n of [1, 2]) {
      dayRuns(node.box, n)
      await until(() => key(made, 'createdBy') === at(n), 20_000)
      expect(key(held, 'assignee')).toBe(at(n))
    }
    expect([key(made, 'assignee'), key(held, 'createdBy')]).toEqual([ben.key, ben.key])
    expect([key(closed, 'createdBy'), key(other, 'createdBy')]).toEqual([at(0), ben.key])
  } finally {
    db.close()
  }
}, 90_000)

test("a call's report with an id for a node's day that is away (#1537): it goes on there, and the master finds its receipt", async () => {
  const pair = await nodePair({
    masterCfg: { refreshSec: 1 },
    masterPanes: () => [],
    panes: () => [],
    nodeCfg: () => ({ refreshSec: 1, scheduleTickSec: 1 }),
    nodeSetup: (_id, box) => dayRuns(box, 0, 'work-c0', { alive_at: 0 }),
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const { box, url } = pair.master
  const at = (n: number): string => `@${node.id}:${DAYS[n]}`
  const cli = masterCli(pair)
  const file = join(box.dir, 'report.md')
  writeFileSync(file, 'the results;')
  const call = (args: string[]) => cli(['call-report', '--report-id', 'rep-1', ...args])
  const items = async (): Promise<Item[]> =>
    ((await (await fetch(`${url}/api/board`)).json()) as { items?: Item[] }).items ?? []
  await until(async () => (await items()).some(i => i.key === at(0) && i.dayAway), 20_000)

  const sent = await call(['--session', at(0), '--file', file])
  expect(sent.code, sent.stderr).toBe(0)
  const receipt = JSON.parse(sent.stdout) as Record<string, unknown>
  expect(receipt).toMatchObject({ session: DAYS[0], state: 'queued' })

  dayRuns(node.box, 1)
  await until(async () => (await items()).some(i => i.key === at(1)), 20_000)
  let last = ''
  for (const session of [DAYS[0] as string, at(0), at(1)])
    await until(async () => {
      const r = await call(['--session', session, '--status'])
      last = `${session}: ${r.stdout}${r.stderr}`
      return r.code === 0 && JSON.parse(r.stdout).state === 'sent' && last
    }, 20_000).catch(() => expect(last).toBe('sent'))
  const now = await call(['--session', DAYS[0] as string, '--status'])
  expect(JSON.parse(now.stdout)).toEqual({ ...receipt, state: 'sent', followedTo: DAYS[1] })
  // A master of the version before names no conversation: the card's own finds it.
  const old = await fetch(`${url}/api/session/${encodeURIComponent(at(1))}/callreport`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ status: true, reportId: 'rep-1' }),
  })
  expect(await old.json()).toMatchObject({ ok: true, receipt: { state: 'sent', followedTo: DAYS[1] } })
}, 90_000)

test("receipts of a node's session that moved to another agent (#1537 leaves them): the master finds them by its earlier id too", async () => {
  const [before, now] = [id('d1'), id('d2')]
  const pair = await nodePair({
    masterCfg: { refreshSec: 1 },
    masterPanes: () => [],
    panes: (_id, box) => [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: now }, agent_status: 'working', cwd: box.dir },
    ],
    nodeCfg: () => ({ refreshSec: 1 }),
    nodeSetup: (_id, box) => {
      mkdirSync(box.cards, { recursive: true })
      const chain = [
        { provider: 'agy', session: before, to: 1 },
        { provider: 'claude', session: now, from: 1 },
      ]
      writeFileSync(join(box.cards, `${now}.json`), JSON.stringify({ key: now, name: 'Invoices', chain }))
    },
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const { box, url } = pair.master
  await until(async () => {
    const b = (await (await fetch(`${url}/api/board`)).json()) as { items?: Item[] }
    return b.items?.some(i => i.key === `@${node.id}:${now}` && i.chain)
  }, 20_000)
  const cli = masterCli(pair)
  const file = join(box.dir, 'report.md')
  writeFileSync(file, 'the results;')
  const start = ['--start', new Date().toISOString()]
  for (const [cmd, by, more] of [
    ['call-report', ['--report-id', 'rep-1'], ['--file', file]],
    ['call-start', ['--call-id', 'call-1'], start],
    ['call-end', ['--call-id', 'call-1'], []],
  ] as [string, string[], string[]][]) {
    const sent = await cli([cmd, '--session', before, ...by, ...more])
    expect(sent.code, sent.stderr).toBe(0)
    const { updated: _u, ...receipt } = JSON.parse(sent.stdout) as Record<string, unknown>
    expect(receipt).toMatchObject({ session: now, state: 'queued' })
    for (const session of [before, now]) {
      const asked = await cli([cmd, '--session', session, ...by, '--status'])
      expect(asked.code, `${cmd} by ${session}: ${asked.stderr}`).toBe(0)
      expect(JSON.parse(asked.stdout)).toEqual(receipt)
    }
  }
}, 90_000)

test('a node names every earlier agent day, and reads their folders once for each conversation', async () => {
  const pair = await nodePair({
    masterPanes: () => [],
    panes: () => [],
    nodeCfg: () => ({ refreshSec: 1 }),
    nodeSetup: (_id, box) => {
      dayEnded(box, 3, id('b1'))
      putDay(box, 2, '{ "provider": ')
      dayEnded(box, 1, id('b3'))
      dayRuns(box, 0)
    },
  })
  const node = pair.nodes[0] as PairNode
  const card = async (name: string): Promise<Item> => {
    let got: Item | undefined
    await until(async () => {
      const b = (await (await fetch(`${node.url}/api/board`)).json()) as { items?: Item[] }
      got = b.items?.find(i => i.day && i.name === name)
      return got
    }, 20_000)
    return got as Item
  }
  expect((await card('work-c0')).dayFrom).toEqual([id('b1'), id('b3')])
  // The refresh that shows the new name came after the folders changed.
  dayEnded(node.box, 3, id('c1'))
  dayEnded(node.box, 2, id('c2'))
  dayRuns(node.box, 0, 'renamed')
  expect((await card('renamed')).dayFrom).toEqual([id('b1'), id('b3')])
  dayRuns(node.box, 1)
  expect((await card('work-c1')).dayFrom).toEqual([id('c1'), id('c2'), id('b3'), DAYS[0] as string])
}, 90_000)
