// What the other machines have under way, on a node's own page as on its master's (#1574): a master and
// two nodes, each a real board with a fake herdr. On main the node's page had its own sessions' cards and
// the others', but of the others' questions, reminders and starts it knew nothing:
// - the queue of questions is the master's, and an answer from there reaches a session on any machine;
// - the schedule has every machine's entries, each once, and a cancel there reaches the one that holds it;
//   `board schedule --session` in a terminal there lists another machine's session's;
// - a start that waits for room, or failed, has its card there, Cancel takes it off the queue, and one that
//   runs has one card on every page;
// - what was cancelled on a node's page does not come back there before the next round of asking;
// - a session of the node still gets none of it from the master.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { ALL_LANES } from '../../web/src/models/lane-picks.ts'
import { attentionCount } from '../../web/src/models/toolbar.ts'
import { type FakePane, nodePair, PAIR_ENV, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }

const RULE = '─'.repeat(40)
const IDLE = ['● done', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\n')

interface Start {
  id: string
  name: string
  state: string
  error: string
  device?: string
  asked?: string
  place?: { device?: string; wait?: { device: string; kind: string } }
}
interface Entry {
  id: string
  key: string
  text: string
  device?: string
  idle?: boolean
}
interface Board {
  stale: boolean
  items: { key: string; column: string; category: string }[]
  launches: Start[]
  schedules: Entry[]
  decisions?: { items: { key: string; id: string | null; question: string }[] }
}

const paneOf = (key: string, box: Sandbox): FakePane => ({
  pane_id: 'p1',
  agent: 'claude',
  agent_session: { value: key },
  agent_status: 'idle',
  cwd: box.dir,
  workspace_id: 'wA',
})

/** The session idle in pane p1, what a message typed into it needs, and what a new session's start does. */
function herdr(box: Sandbox, key: string): void {
  const pane = paneOf(key, box)
  const workspaces = [{ workspace_id: 'wA', label: 'atlas', focused: true }]
  const fresh = { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'idle' }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces } } },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9' } } },
    'tab rename': { result: null },
    'pane get': { result: { pane: fresh } },
    'pane get p1': { result: { pane } },
    'pane run': { result: null },
    'pane read': { text: 'Session renamed to: atlas' },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: key } } } },
    'agent list': { result: { agents: [] } },
    'agent read': { text: IDLE },
    'agent prompt': { result: null },
    'agent rename': { result: null },
  })
}

const typed = (box: Sandbox): string[] =>
  box
    .calls()
    .filter(c => c[0] === 'agent' && c[1] === 'prompt')
    .map(c => c[3] ?? '')

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const got = await f()
    if (got) return got
    if (Date.now() > deadline) throw new Error(`never came: ${what}`)
    await Bun.sleep(50)
  }
}

const boardOf = async (url: string): Promise<Board> => (await (await fetch(`${url}/api/board`)).json()) as Board
const post = async (url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** config.json on a board's disk, as its `board` command reads it. */
function configOnDisk(box: Sandbox, url: string, cfg: Record<string, unknown>): void {
  const path = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ language: 'en', wakeUrl: '', ...cfg, port: Number(new URL(url).port) }))
}

/** A `board` command: of the session `key` in pane p1, or of a terminal outside any session. */
const board = (box: Sandbox, key: string | null, args: string[]) =>
  box.run('cli', {
    args,
    env: { ...PAIR_ENV, ...(key && { CLAUDE_CODE_SESSION_ID: key, HERDR_PANE_ID: 'p1', HERDR_ENV: '1' }) },
  }).exited

const entryFile = (box: Sandbox, id: string): string => join(stateFolder(box), 'schedule', `${id}.json`)
function remind(box: Sandbox, id: string, key: string, text: string, inMs: number): void {
  mkdirSync(dirname(entryFile(box, id)), { recursive: true })
  const next = Date.now() + inMs
  const from = { key, name: 'x' }
  writeFileSync(
    entryFile(box, id),
    JSON.stringify({ id, key, name: 'x', text, at: next, next, created: 1, by: 'agent', from }),
  )
}

test("a node's page has every machine's questions and reminders, each once, and acts on them", async () => {
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: { decisions: true, wakeUrl: '' },
    masterPanes: box => [paneOf(HEAD, box)],
    panes: (id, box) => [paneOf(id === 'server-1' ? ANNA : BEN, box)],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const { url: master, box } = pair.master
  herdr(box, HEAD)
  herdr(a.box, ANNA)
  herdr(b.box, BEN)
  configOnDisk(box, master, pair.masterConfig)
  for (const n of [a, b]) configOnDisk(n.box, n.url, { node: { id: n.id, port: n.doorPort, workRoot: n.box.dir } })
  await pair.waitDevice(a.id, d => d.link?.state === 'online', 10_000)
  await pair.waitDevice(b.id, d => d.link?.state === 'online', 10_000)
  const names = [`@laptop:${HEAD}`, ANNA, `@server-2:${BEN}`]
  await until("the node's page has the three cards", async () => {
    const keys = (await boardOf(a.url)).items.map(i => i.key)
    return names.every(k => keys.includes(k))
  })

  // One question on each machine.
  for (const [at, key, text] of [
    [box, HEAD, 'Merge now?'],
    [a.box, ANNA, 'Which branch?'],
    [b.box, BEN, 'Ship it, 100%?'],
  ] as const)
    expect(await board(at, key, ['ask', text, '--option', 'Да', '--option', 'Later'])).toMatchObject({ code: 0 })
  const queue = async (url: string): Promise<Board | null> => {
    const got = await boardOf(url)
    return got.decisions?.items.length === 3 ? got : null
  }
  const onMaster = await until("the master's queue", () => queue(master))
  const onNode = await until("the node's queue", () => queue(a.url))
  // The master's queue, in its order, each session named as the node's cards are.
  const named = (key: string): string => {
    if (key === HEAD) return `@laptop:${HEAD}`
    return key === `@server-1:${ANNA}` ? ANNA : key
  }
  const rows = (p: Board) => (p.decisions?.items ?? []).map(d => [named(d.key), d.id, d.question])
  expect(rows(onNode)).toEqual(rows(onMaster))
  // "Next" counts the cards that need the owner: as many on both pages, once each node's card is in.
  await until('three cards that need the owner on both pages', async () => {
    const all = await Promise.all([boardOf(master), boardOf(a.url)])
    return all.every(p => attentionCount(p.items as never, ALL_LANES, i => i.category, {}) === 3)
  })
  // Each answered from the node's page is typed on its own machine, and leaves both queues.
  for (const [key, at] of [
    [names[0], box],
    [names[1], a.box],
    [names[2], b.box],
  ] as const) {
    const id = onNode.decisions?.items.find(d => d.key === key)?.id
    const answer = await post(`${a.url}/api/decisions`, { op: 'answer', key, id, option: 1 })
    expect({ key, ...answer }).toEqual({ key: key as string, status: 200, body: { ok: true } })
    expect(typed(at)).toEqual(['Да'])
  }
  await until('both queues are empty', async () => {
    const all = await Promise.all([boardOf(master), boardOf(a.url)])
    return all.every(p => p.decisions?.items.length === 0)
  })

  // Reminders: each machine's own, and one the master holds for a session of the node.
  remind(box, 'aaa111', HEAD, 'the head looks', 3_600_000)
  remind(box, 'aaa222', `@server-1:${ANNA}`, 'held for anna ☃', 7_200_000)
  remind(a.box, 'ccc111', ANNA, 'her own', 1_800_000)
  remind(b.box, 'bbb111', BEN, 'ben calls, 100%', 5_400_000)
  for (const { proc } of [pair.master, a, b]) proc.send('refresh')
  const entries = async (url: string, n: number): Promise<string[][] | null> => {
    const { schedules } = await boardOf(url)
    return schedules.length === n ? schedules.map(e => [e.id, e.key, e.text]) : null
  }
  // Every machine's, once, the soonest first, by the ids a cancel takes there.
  expect(await until("the node's schedule", () => entries(a.url, 4))).toEqual([
    ['ccc111', ANNA, 'her own'],
    ['@laptop:aaa111', `@laptop:${HEAD}`, 'the head looks'],
    ['@server-2:bbb111', `@server-2:${BEN}`, 'ben calls, 100%'],
    ['@laptop:aaa222', ANNA, 'held for anna ☃'],
  ])
  expect((await until("the other node's", () => entries(b.url, 4))).map(e => e[0])).toEqual([
    '@server-1:ccc111',
    '@laptop:aaa111',
    'bbb111',
    '@laptop:aaa222',
  ])
  // The master takes from each node its own only, as before.
  const masters = await until("the master's schedule", () => entries(master, 4))
  expect(masters.map(e => e[0]).sort()).toEqual(['@server-1:ccc111', '@server-2:bbb111', 'aaa111', 'aaa222'])

  // The terminal there lists another machine's session's, by its key, its id or its name.
  for (const word of [`@server-2:${BEN}`, BEN]) {
    const listed = await board(a.box, null, ['schedule', '--session', word])
    expect({ word, code: listed.code, err: listed.stderr }).toEqual({ word, code: 0, err: '' })
    expect(listed.stdout.trim().split('\n')).toHaveLength(1)
    expect(listed.stdout).toStartWith('@server-2:bbb111 · ')
    expect(listed.stdout).toContain('ben calls, 100%')
  }
  expect((await board(a.box, null, ['schedule', '--session', HEAD])).stdout).toContain('the head looks')
  // The node's own session: its own here and what the master holds for it, as before (#806).
  const hers = (await board(a.box, ANNA, ['schedule'])).stdout
  expect([hers.includes('her own'), hers.includes('held for anna'), hers.includes('ben calls')]).toEqual([
    true,
    true,
    false,
  ])
  // A session of the node reads no other session's, there or through the relay.
  const asSession = await board(a.box, ANNA, ['schedule', '--session', BEN])
  expect(asSession.code).not.toBe(0)
  expect(asSession.stderr).toContain("the owner's to read")
  expect(asSession.stdout).not.toContain('ben calls')
  const slices = await fetch(`${a.url}/api/board-slices`, { headers: { 'x-board-session': ANNA } })
  expect(slices.status).toBe(403)

  // Cancelled on the node's page: the machine that holds it drops it.
  for (const [id, file] of [
    ['@laptop:aaa111', entryFile(box, 'aaa111')],
    ['@laptop:aaa222', entryFile(box, 'aaa222')],
    ['@server-2:bbb111', entryFile(b.box, 'bbb111')],
  ] as const) {
    expect(existsSync(file)).toBe(true)
    expect(await post(`${a.url}/api/schedule`, { op: 'cancel', id })).toMatchObject({ status: 200 })
    expect({ id, there: existsSync(file) }).toEqual({ id, there: false })
  }
  expect(await until('only her own is left', () => entries(a.url, 1))).toEqual([['ccc111', ANNA, 'her own']])
}, 90_000)

const GIT = Bun.which('git') ?? 'git'
/** The default profile logged in, as Claude Code leaves it. */
function login(box: Sandbox): void {
  const dir = join(box.env.HOME ?? '', '.claude')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.credentials.json'), '{}')
}

/** A master and two nodes that take starts, server-1 full with its one session; node a's page asks every `slicesMs`. */
async function startsPair(slicesMs: string, masterCfg: Record<string, unknown> = {}) {
  const room = { minFreeMemMb: 0, maxLoad: 100 }
  const pair = await nodePair({
    count: 2,
    env: {
      ...PAIR_ENV,
      PATH: [dirname(process.execPath), dirname(GIT)].join(delimiter),
      BOARD_NODE_SLICES_MS: slicesMs,
    },
    masterEnv: { BOARD_NODE_QUEUE_MS: '400' },
    masterCfg: { categories: [{ id: 'atlas', title: 'Atlas', color: 'blue', paths: [] }], ...masterCfg },
    nodesCfg: { order: ['server-1', 'server-2', 'local'], whenFull: 'wait', lanes: ['atlas'] },
    masterPanes: box => [paneOf(HEAD, box)],
    panes: (id, box) => {
      login(box)
      return [paneOf(id === 'server-1' ? ANNA : BEN, box)]
    },
    masterSetup: login,
    deviceCfg: id => ({ maxSessions: id === 'server-1' ? 1 : 9, ...room }),
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const { url: master, box } = pair.master
  herdr(box, HEAD)
  herdr(a.box, ANNA)
  herdr(b.box, BEN)
  for (const { proc } of [pair.master, a, b]) proc.send('refresh')
  for (const n of [a, b]) await pair.waitDevice(n.id, d => d.link?.state === 'online' && !!d.status, 15_000)
  await until("the node's page has the devices", async () => {
    const p = await boardOf(a.url)
    return !p.stale && 'relayedDevices' in p
  })
  const start = async (name: string, device: string, cwd: string): Promise<string> => {
    const r = await post(`${a.url}/api/launch`, {
      name,
      cwd,
      category: 'atlas',
      message: '',
      workspace: { id: 'wA', label: 'atlas' },
      pin: { device },
    })
    expect(r).toMatchObject({ status: 200, body: { ok: true } })
    return String(r.body.id)
  }
  return { a, b, master, box, procs: [pair.master, a, b].map(p => p.proc), start }
}
const find = async (url: string, id: string): Promise<Start | undefined> =>
  (await boardOf(url)).launches.find(l => l.id === id)

test("a start asked for on a node's page has its card there while it waits, runs or failed, once on every page", async () => {
  const { a, b, master, start } = await startsPair('200')

  // On this computer, which is full: it waits in the master's queue, and says so here.
  const waits = await start('waits for room', 'local', a.box.dir)
  const queued = await until('its card on the node that asked', () =>
    find(a.url, waits).then(l => l?.state === 'queued' && l),
  )
  expect(queued).toMatchObject({ device: 'laptop', place: { wait: { device: 'local', kind: 'sessions' } } })
  // On the other node's page too, where this one goes by its id.
  const there = await until('its card on the other node', () =>
    find(b.url, waits).then(l => l?.state === 'queued' && l),
  )
  expect(there).toMatchObject({ device: 'laptop', place: { wait: { device: 'server-1' } } })
  // Cancelled from the page of the other node: out of the master's queue, and off every page.
  expect(await post(`${b.url}/api/launch/${waits}/dismiss`, {})).toMatchObject({ status: 200, body: { ok: true } })
  expect(await find(master, waits)).toBeUndefined()
  await until('off both pages', async () => !(await find(a.url, waits)) && !(await find(b.url, waits)))

  // A folder that is not there: it failed, and says why.
  const fails = await start('no such folder', 'server-2', join(b.box.dir, 'nowhere 100%'))
  const failed = await until('why it failed', () => find(a.url, fails).then(l => l?.state === 'failed' && l))
  expect(failed.error).toBe((await find(master, fails))?.error as string)
  expect(failed.error).not.toBe('')
  expect((await post(`${a.url}/api/launch/${fails}/dismiss`, {})).status).toBe(200)

  // One that runs on the other node: one card on every page, from the first moment to the last.
  const runs = await start('runs on ben', 'server-2', b.box.dir)
  const seen = new Set<string>()
  await until('it ran', async () => {
    const all = await Promise.all([master, a.url, b.url].map(boardOf))
    const mine = all.map(p => p.launches.filter(l => l.name === 'runs on ben'))
    expect(mine.map(l => l.length).filter(n => n > 1)).toEqual([])
    const [, onAsker, onRunner] = mine.map(l => l[0])
    if (onAsker) seen.add(onAsker.id.replace(/^@server-2:.*/, '@server-2'))
    // The node that runs it has it as its own, and says which start of the master's it is.
    if (onRunner && !onRunner.device) expect(onRunner.asked).toBe(runs)
    // The page that asked knows it by either: its own card goes for it.
    if (onAsker && onAsker.id !== runs) expect(onAsker.asked).toBe(runs)
    return onRunner?.state === 'done' && onAsker?.state === 'done'
  })
  expect(seen.has('@server-2')).toBe(true)
  // The buttons of another machine's start reach it: taken off the list there, its card goes here too.
  const other = (await boardOf(a.url)).launches.find(l => l.name === 'runs on ben')?.id ?? ''
  expect(other).toStartWith('@server-2:')
  const gone = await post(`${a.url}/api/launch/${encodeURIComponent(other)}/dismiss`, {})
  expect(gone).toMatchObject({ status: 200, body: { ok: true } })
  await until('off the page of the node that ran it, and here', async () => {
    const [here, ran] = await Promise.all([a.url, b.url].map(boardOf))
    return !ran?.launches.length && !here?.launches.some(l => l.id === other)
  })
}, 90_000)

test("what was cancelled on a node's page is gone with the answer, not back until the next round", async () => {
  // The next round of asking is hours away: only what a change brings shows here.
  const { a, b, master, box, procs, start } = await startsPair('100000000', { decisions: true, wakeUrl: '' })
  remind(box, 'aaa111', HEAD, 'the head looks', 3_600_000)
  remind(box, 'aaa222', HEAD, 'when free', 7_200_000)
  remind(box, 'aaa333', HEAD, 'from its own page', 9_000_000)
  remind(b.box, 'bbb111', BEN, 'ben calls, 100%', 5_400_000)
  for (const proc of procs) proc.send('refresh')
  const waits = await start('waits for room', 'local', a.box.dir)
  await until('the master has them all', async () => {
    const p = await boardOf(master)
    return p.schedules.length === 4 && p.launches.some(l => l.id === waits && l.state === 'queued')
  })
  // A relayed write that changes nothing: this page asks the master once more.
  expect((await post(`${a.url}/api/decisions`, { op: 'seen', upTo: 0 })).status).toBe(200)
  await until('this page has them all', async () => {
    const p = await boardOf(a.url)
    return p.schedules.length === 4 && p.launches.some(l => l.id === waits && l.state === 'queued')
  })
  await Bun.sleep(300)

  /** After the write is answered the page shows it within a moment, and goes on showing it. */
  const holds = async (what: string, shown: (p: Board) => boolean): Promise<void> => {
    await until(what, async () => shown(await boardOf(a.url)), 5000)
    const end = Date.now() + 500
    while (Date.now() < end) {
      expect({ what, shown: shown(await boardOf(a.url)) }).toEqual({ what, shown: true })
      await Bun.sleep(20)
    }
  }
  const schedule = async (body: Record<string, unknown>): Promise<void> =>
    expect(await post(`${a.url}/api/schedule`, body)).toMatchObject({ status: 200, body: { ok: true } })
  await schedule({ op: 'cancel', id: '@laptop:aaa111' })
  await holds("the master's entry is gone", p => !p.schedules.some(e => e.id === '@laptop:aaa111'))
  await schedule({ op: 'mode', id: '@laptop:aaa222', idle: true })
  await holds('it waits until the session is free', p => p.schedules.some(e => e.id === '@laptop:aaa222' && !!e.idle))
  await schedule({ op: 'cancel', id: '@server-2:bbb111' })
  await holds("the other node's entry is gone", p => !p.schedules.some(e => e.id === '@server-2:bbb111'))
  expect((await post(`${a.url}/api/launch/${waits}/dismiss`, {})).status).toBe(200)
  await holds('the start is off the queue', p => !p.launches.some(l => l.id === waits))

  // Why: the master's payload has the entry no more by the time it answers.
  expect((await post(`${master}/api/schedule`, { op: 'cancel', id: 'aaa333' })).status).toBe(200)
  expect((await boardOf(master)).schedules.map(e => e.id)).not.toContain('aaa333')
}, 90_000)
