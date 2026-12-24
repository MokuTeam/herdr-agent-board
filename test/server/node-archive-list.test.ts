// The archive of every machine (#1576): the master's page and a node's own list the same archived
// sessions, each under the machine it is on, and Return brings one back there. A machine that does
// not answer, or whose board is too old to be asked, is named and does not hold the list up.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArchiveList } from '../../src/core/archive.ts'
import { serveBoard } from '../support/board-server.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S_MASTER = 'a1b2c3d4-0000-4000-8000-000000000001'
const S_NODE1 = 'b9c068ec-0000-4000-8000-000000000003'
const S_NODE2 = 'f1e2d3c4-0000-4000-8000-000000000006'
const HOUR = 3_600_000
const launcher = join(import.meta.dir, '..', 'support', 'fake-launcher.ts')

/** Where a board's launcher writes what it was started with. */
const started = (box: Sandbox): string => join(box.dir, 'launcher.json')
/** Return starts sessions through the board's own launcher. */
const launch = (box: Sandbox) => ({
  command: [process.execPath, launcher, started(box), '-Name', '{name}', ['-Resume', '{resume}']],
})

/** Session `sid` in the board's archive, its conversation on this computer. */
function archived(box: Sandbox, sid: string, name: string, archivedAt: number, more: Record<string, unknown> = {}) {
  const projects = join(box.env.HOME as string, '.claude', 'projects', box.dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projects, { recursive: true })
  const line = { type: 'user', cwd: box.dir, sessionId: sid, message: { role: 'user', content: 'run the probe' } }
  writeFileSync(join(projects, `${sid}.jsonl`), `${JSON.stringify(line)}\n`)
  const dir = join(stateFolder(box), 'archive')
  mkdirSync(dir, { recursive: true })
  const record = {
    key: sid,
    session: sid,
    name,
    autoName: name,
    category: 'other',
    cwd: box.dir,
    workspace: 'Work',
    workspaceId: 'w1',
    pane: 'w1:p1',
    tab: 'w1:t1',
    note: `${name} is done`,
    title: name,
    sleeping: false,
    activity: archivedAt,
    archivedAt,
    by: 'user',
    state: 'archived',
    closeAt: archivedAt,
    closedAt: archivedAt,
    held: [],
    ...more,
  }
  writeFileSync(join(dir, `${sid}.json`), JSON.stringify(record))
}

/** The node's fake herdr has the workspace its session ran in. */
function showWorkspace(box: Sandbox): void {
  const workspaces = [{ workspace_id: 'w1', label: 'Work' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces } } },
    'workspace list': { result: { workspaces } },
  })
}

const list = async (url: string, query = ''): Promise<ArchiveList> =>
  (await (await fetch(`${url}/api/archive${query}`)).json()) as ArchiveList
const seen = (l: ArchiveList) => l.records.map(r => [r.key, r.device, r.name])

async function bringBack(url: string, key: string): Promise<{ status: number; body: { done?: { key: string }[] } }> {
  const res = await fetch(`${url}/api/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ op: 'return', keys: [key] }),
  })
  return { status: res.status, body: (await res.json()) as { done?: { key: string }[] } }
}
const resumed = async (box: Sandbox): Promise<string[]> => {
  await until(() => existsSync(started(box)), 10_000)
  return (JSON.parse(readFileSync(started(box), 'utf8')) as { args: string[] }).args
}

test('the archive lists every machine on the master and on a node, and Return brings a session back on its own (#1576)', async () => {
  const now = Date.now()
  const reminder = { id: 'abc123', key: S_NODE1, text: 'check the CI', at: now + HOUR, next: now + HOUR, created: now }
  const next = { key: 'next-session', name: 'Next', agent: 'claude', at: now }
  const pair = await nodePair({
    count: 2,
    masterCfg: { archiveUndoSec: 5 },
    masterSetup: box => archived(box, S_MASTER, 'On the master', now - 3 * HOUR, { handoffTo: next }),
    nodeCfg: (_id, box) => ({ launch: launch(box) }),
    nodeSetup: (id, box) =>
      id === 'server-1'
        ? archived(box, S_NODE1, 'On server-1', now - HOUR, {
            held: [reminder],
            by: 'agent',
            from: { key: 'helper', name: 'Helper' },
          })
        : archived(box, S_NODE2, 'On server-2', now - 2 * HOUR, { handoffTo: next, device: 'laptop' }),
  })
  const [n1, n2] = pair.nodes as [PairNode, PairNode]
  for (const id of ['server-1', 'server-2']) await pair.waitDevice(id, d => d.link?.state === 'online', 10_000)

  // The master's page: every machine's, newest first, a node's under its id (the node cannot name another).
  const all = await list(pair.master.url)
  expect(seen(all)).toEqual([
    [`@server-1:${S_NODE1}`, 'server-1', 'On server-1'],
    [`@server-2:${S_NODE2}`, 'server-2', 'On server-2'],
    [S_MASTER, undefined, 'On the master'],
  ])
  expect(all.missing).toBeUndefined()
  expect(all.undoMs).toBe(5000)
  // A node's reminders as a count, and its links under its id.
  expect(all.records[0]).toMatchObject({ held: 1, note: 'On server-1 is done', returning: false })
  expect(all.records[0]).not.toHaveProperty('parked')
  expect(all.records[0]?.from).toEqual({ key: '@server-1:helper', name: 'Helper' })
  expect(all.records[1]?.handoffTo?.key).toBe('@server-2:next-session')

  // A node's own page: the other machines' in its own terms, beside its own from its own board.
  await until(async () => (await fetch(`${n1.url}/api/archive`)).ok, 10_000)
  const fromNode = await list(n1.url)
  expect(seen(fromNode)).toEqual([
    [`@server-2:${S_NODE2}`, 'server-2', 'On server-2'],
    [`@laptop:${S_MASTER}`, 'laptop', 'On the master'],
  ])
  expect(fromNode.records[1]?.handoffTo?.key).toBe('@laptop:next-session')
  // Each computer's own part, its reminders with it.
  expect(seen(await list(pair.master.url, '?local=1'))).toEqual([[S_MASTER, undefined, 'On the master']])
  const own = await list(n1.url, '?local=1')
  expect(seen(own)).toEqual([[S_NODE1, undefined, 'On server-1']])
  expect(own.records[0]?.parked?.map(e => e.text)).toEqual(['check the CI'])

  // Return from the master's page starts it on its own machine, and nowhere else.
  for (const n of pair.nodes) showWorkspace(n.box)
  const back = await bringBack(pair.master.url, all.records[0]?.key ?? '')
  expect(back.status, JSON.stringify(back.body)).toBe(200)
  expect(back.body.done?.map(d => d.key)).toEqual([`@server-1:${S_NODE1}`])
  expect(await resumed(n1.box)).toEqual(['-Name', 'On server-1', '-Resume', S_NODE1])
  // And from another node's page.
  const across = await bringBack(n1.url, fromNode.records[0]?.key ?? '')
  expect(across.status, JSON.stringify(across.body)).toBe(200)
  expect(await resumed(n2.box)).toEqual(['-Name', 'On server-2', '-Resume', S_NODE2])
  expect(existsSync(started(pair.master.box))).toBe(false)
}, 60_000)

test('a machine that is silent, away or too old is named, and the list does not wait for it (#1576)', async () => {
  const now = Date.now()
  const pair = await nodePair({
    count: 3,
    env: { BOARD_NODE_ARCHIVE_MS: '400' },
    masterSetup: box => archived(box, S_MASTER, 'On the master', now - HOUR),
    nodeSetup: (id, box) => {
      if (id === 'server-3') archived(box, S_NODE2, 'On server-3', now)
    },
  })
  const [old, silent, away] = pair.nodes as [PairNode, PairNode, PairNode]
  for (const n of pair.nodes) await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
  // The door of the version before does not take the path; the other one never answers.
  old.proxy.intercept = async (method, path) =>
    method === 'GET' && path === '/api/archive' ? Response.json({ error: 'not found' }, { status: 404 }) : null
  silent.proxy.intercept = (method, path) =>
    method === 'GET' && path === '/api/archive' ? new Promise(() => {}) : Promise.resolve(null)

  const since = Date.now()
  const got = await list(pair.master.url)
  expect(Date.now() - since).toBeLessThan(3000)
  expect(got.records.map(r => r.name)).toEqual(['On server-3', 'On the master'])
  expect(got.missing).toEqual([{ device: 'server-1', old: true }, { device: 'server-2' }])

  // The silent one's own page: its records come from its own board, so its slow link hides nothing of its.
  await until(async () => (await fetch(`${silent.url}/api/archive`)).ok, 10_000)
  const own = await list(silent.url)
  expect(own.records.map(r => r.name)).toEqual(['On server-3', 'On the master'])
  expect(own.missing).toEqual([{ device: 'server-1', old: true }])

  // An answer that is no archive is not silence.
  old.proxy.intercept = async (method, path) =>
    method === 'GET' && path === '/api/archive' ? Response.json({ error: 'boom' }, { status: 500 }) : null
  expect((await list(pair.master.url)).missing).toEqual([{ device: 'server-1', unread: true }, { device: 'server-2' }])
  old.proxy.intercept = async (method, path) =>
    method === 'GET' && path === '/api/archive' ? Response.json({ error: 'not found' }, { status: 404 }) : null

  await away.proxy.cut('drop')
  await pair.waitDevice('server-3', d => d.link?.state !== 'online', 10_000)
  expect((await list(pair.master.url)).missing).toEqual([
    { device: 'server-1', old: true },
    { device: 'server-2' },
    { device: 'server-3' },
  ])

  // The master away from the node: its own part still answers, the whole list says it cannot.
  expect(seen(await list(away.url, '?local=1'))).toEqual([[S_NODE2, undefined, 'On server-3']])
  await until(async () => (await fetch(`${away.url}/api/archive`)).status === 503, 10_000)
}, 60_000)

test('a board without nodes lists its own archive as before', async () => {
  const box = await sandbox()
  archived(box, S_MASTER, 'Alone', Date.now() - HOUR)
  const { url } = await serveBoard(box, { language: 'en' })
  const got = await list(url)
  expect(Object.keys(got)).toEqual(['records', 'undoMs'])
  expect(seen(got)).toEqual([[S_MASTER, undefined, 'Alone']])
}, 30_000)
