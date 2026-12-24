// What the page does with another machine's session beside its own path (#1573), on a node's own page: a
// file sent with a message, a task. A master and two nodes, each a real board with a fake herdr, the
// owner on the first node's page, a session on each machine:
// - the file is kept where that session runs, under the path it is given. On main the node kept it;
// - the task goes on that session's card. On main it was 404;
// - what names the node's own session, or none, stays there, as before; a session of the node is refused;
// - the other machine or the master away: one refusal that names it, and nothing kept here.
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_UPLOAD } from '../../src/core/upload-name.ts'
import { type FakePane, nodePair, type Pair, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }
interface Card {
  key: string
  todos?: { text: string }[]
}
interface Machine {
  /** The session as the first node's page names it. */
  name: string
  key: string
  who: string
  box: Sandbox
}

const paneOf = (key: string, box: Sandbox): FakePane => ({
  pane_id: 'p1',
  agent: 'claude',
  agent_session: { value: key },
  agent_status: 'idle',
  cwd: box.dir,
})

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const got = await f()
    if (got) return got
    if (Date.now() > deadline) throw new Error(`never came: ${what}`)
    await Bun.sleep(50)
  }
}

interface Said {
  status: number
  body: Record<string, unknown>
}
const said = async (res: Response): Promise<Said> => ({
  status: res.status,
  body: (await res.json()) as Record<string, unknown>,
})
const post = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Said> =>
  said(await fetch(url, { method: 'POST', headers: { ...HEADERS, ...headers }, body: JSON.stringify(body) }))
const cards = async (url: string): Promise<Card[]> =>
  ((await (await fetch(`${url}/api/board`)).json()) as { items: Card[] }).items
/** Every file under `dir` that holds `text`. */
const holding = (dir: string, text: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => {
    try {
      return readFileSync(join(dir, name)).includes(text)
    } catch {
      return false
    }
  })

/** The files a board keeps from the page. */
const kept = (box: Sandbox): string[] => {
  const dir = join(stateFolder(box), 'uploads')
  return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.txt')) : []
}

async function threeMachines(): Promise<{ pair: Pair; page: string; far: Machine[]; own: Machine; all: Machine[] }> {
  const cfg = { todos: true, wakeUrl: '' }
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: cfg,
    nodeCfg: () => cfg,
    masterPanes: box => [paneOf(HEAD, box)],
    panes: (id, box) => [paneOf(id === 'server-1' ? ANNA : BEN, box)],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const own: Machine = { name: ANNA, key: ANNA, who: 'server-1', box: a.box }
  const far: Machine[] = [
    { name: `@laptop:${HEAD}`, key: HEAD, who: 'laptop', box: pair.master.box },
    { name: `@server-2:${BEN}`, key: BEN, who: 'server-2', box: b.box },
  ]
  for (const n of [a, b]) await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
  await until("the node's page has the three cards", async () => {
    const keys = (await cards(a.url)).map(i => i.key)
    return [own, ...far].every(m => keys.includes(m.name))
  })
  return { pair, page: a.url, far, own, all: [own, ...far] }
}

const upload = async (
  page: string,
  key: string | null,
  name: string,
  body: string | Uint8Array<ArrayBuffer>,
): Promise<Said> =>
  said(
    await fetch(`${page}/api/upload${key ? `?key=${encodeURIComponent(key)}` : ''}`, {
      method: 'POST',
      headers: { 'x-board': '1', 'x-filename': encodeURIComponent(name) },
      body,
    }),
  )

test("a node's page sends a message's file and a task to the machine the session runs on", async () => {
  const { page, far, own, all } = await threeMachines()
  for (const m of all) {
    // On that machine's disk, under the path its session is given.
    const up = await upload(page, m === own ? null : m.name, `для ${m.who}.txt`, `sent to ${m.who}`)
    expect({ who: m.who, status: up.status }).toEqual({ who: m.who, status: 200 })
    const path = String(up.body.path)
    expect(path.startsWith(join(stateFolder(m.box), 'uploads'))).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(`sent to ${m.who}`)

    const added = await post(`${page}/api/todos`, { key: m.name, op: 'add', text: `task for ${m.who}`, owner: 'agent' })
    expect({ who: m.who, status: added.status, ok: added.body.ok }).toEqual({ who: m.who, status: 200, ok: true })
    await until(`the task on ${m.name}`, async () =>
      (await cards(page)).find(i => i.key === m.name)?.todos?.some(x => x.text === `task for ${m.who}`),
    )
  }
  // Each machine has its own ones, and only those.
  for (const m of all)
    expect({ who: m.who, files: kept(m.box).length, tasks: holding(m.box.cards, 'task for ') }).toEqual({
      who: m.who,
      files: 1,
      tasks: [`${m.key}.json`],
    })

  for (const m of far) {
    // A session of the node gets none of it.
    const session = { 'x-board-session': ANNA }
    const task = await post(`${page}/api/todos`, { key: m.name, op: 'add', text: 'no', owner: 'user' }, session)
    expect({ who: m.who, status: task.status }).toEqual({ who: m.who, status: 403 })
    // Too big: this board's own words, and nothing kept there.
    const big = await upload(page, m.name, 'big.txt', new Uint8Array(MAX_UPLOAD + 1))
    expect({ who: m.who, ...big }).toMatchObject({
      who: m.who,
      status: 413,
      body: { error: expect.stringContaining('30') },
    })
    expect(kept(m.box)).toHaveLength(1)
  }
}, 90_000)

test('the other machine or the master away: a refusal that says so, and nothing kept here', async () => {
  const { pair, page, far } = await threeMachines()
  const [head, ben] = far as [Machine, Machine]
  const asks = (name: string): Promise<Said>[] => [
    post(`${page}/api/todos`, { key: name, op: 'add', text: 'lost', owner: 'user' }),
    upload(page, name, 'a.txt', 'x'),
  ]

  await (pair.nodes[1] as PairNode).proxy.cut('drop')
  await pair.waitDevice('server-2', d => d.link?.state !== 'online', 10_000)
  for (const got of await Promise.all(asks(ben.name)))
    expect(got).toMatchObject({ status: 503, body: { error: 'node-offline', device: 'server-2' } })

  pair.master.proc.kill()
  await pair.master.proc.exited
  await until('the node sees the master gone', async () => (await asks(head.name)[0])?.status === 503)
  for (const got of await Promise.all([...asks(head.name), ...asks(ben.name)]))
    expect(got).toMatchObject({ status: 503, body: { error: 'node-master-offline' } })
  expect(kept((pair.nodes[0] as PairNode).box)).toEqual([])
}, 90_000)
