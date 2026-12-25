// Team from a node's own page (#1579): the page names its own sessions by the bare key and the master's
// own under its id (#904), the master the other way round. A master with Team on and two nodes, each a
// real board with a fake herdr, a teammate on the hub, the owner on the first node's page:
// - a session of the master, of the node itself and of the other node is marked as a master, gets a
//   published name and is made the listener (on main only the other node's: the master knew no session
//   by the keys of the first two);
// - the page's cards show the marks, its own cards too, and a mark comes off again;
// - the switches come back with the sessions as the page's cards name them; on the master's own page
//   and in its files they are as before.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKey } from '../../src/core/team.ts'
import { type Harness, startHarness } from '../hub/harness.ts'
import { type FakePane, nodePair, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }

interface Board {
  items: { key: string; teamMaster?: true }[]
}
interface Agents {
  listener: { key: string } | null
  exposed?: { alias?: string; session: { key: string } }[]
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

const get = async <T>(url: string): Promise<T> => (await (await fetch(url, { headers: HEADERS })).json()) as T

let hub: Harness
beforeAll(async () => {
  hub = await startHarness()
})
afterAll(() => hub.stop())

test("a node's page marks, names and makes the listener a session of any machine", async () => {
  const owner = await generateKey()
  const cleo = await generateKey()
  ;(await hub.join(owner, 'owner')).close()
  await hub.join(cleo, 'cleo', undefined, ['threads'])
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: { team: { hub: hub.url.replace(/\/v1$/, ''), name: 'owner' }, wakeUrl: '' },
    masterPanes: box => [paneOf(HEAD, box)],
    masterSetup(box) {
      const dir = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'team-key.json'), JSON.stringify({ v: 1, ...owner }), { mode: 0o600 })
    },
    panes: (id, box) => [paneOf(id === 'server-1' ? ANNA : BEN, box)],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const master = pair.master.url
  await pair.waitDevice(a.id, d => d.link?.state === 'online', 10_000)
  await pair.waitDevice(b.id, d => d.link?.state === 'online', 10_000)

  // [on server-1's page, on server-2's, on the master's]
  const names = [
    [`@laptop:${HEAD}`, `@laptop:${HEAD}`, HEAD],
    [ANNA, `@server-1:${ANNA}`, `@server-1:${ANNA}`],
    [`@server-2:${BEN}`, BEN, `@server-2:${BEN}`],
  ] as const
  const here = names.map(n => n[0])
  const change = async (body: unknown) => {
    const res = await fetch(`${a.url}/api/team/agents`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as unknown }
  }
  const ok = { status: 200, body: { ok: true } }
  const agents = (url: string) => get<Agents>(`${url}/api/team/agents`)
  const marked = async (url: string) =>
    (await get<Board>(`${url}/api/board`)).items.filter(i => i.teamMaster).map(i => i.key)

  await until("the node's page has the three cards", async () => {
    const keys = (await get<Board>(`${a.url}/api/board`)).items.map(i => i.key)
    return here.every(k => keys.includes(k))
  })
  await until('the teammate is on the roster', async () =>
    (await get<{ roster?: { peer: string }[] }>(`${a.url}/api/team`)).roster?.some(p => p.peer === cleo.pub),
  )
  expect(await change({ peer: cleo.pub, on: true, allLanes: true })).toEqual(ok)

  // Marked: on the page of every machine, by the names its cards have.
  for (const key of here) expect({ key, ...(await change({ master: { key, on: true } })) }).toEqual({ key, ...ok })
  for (const [i, url] of [a.url, b.url, master].entries())
    await until(`the marks on page ${i}`, async () => {
      const keys = await marked(url)
      return keys.length === 3 && names.every(n => keys.includes(n[i] as string))
    })
  // The node's own mark comes off by the same button.
  expect(await change({ master: { key: ANNA, on: false } })).toEqual(ok)
  await until('the mark is off', async () => !(await marked(a.url)).includes(ANNA))
  expect((await marked(master)).sort()).toEqual([HEAD, `@server-2:${BEN}`].sort())

  // Shared under a name: the list names each as the cards do, and takes that name back.
  await until('all three are shared', async () => (await agents(a.url)).exposed?.length === 3)
  for (const [i, key] of here.entries())
    expect({ key, ...(await change({ publishAlias: { key, name: `Desk${i}` } })) }).toEqual({ key, ...ok })
  for (const [i, url] of [a.url, b.url, master].entries()) {
    const shared = (await agents(url)).exposed?.map(e => [e.alias, e.session.key]).sort()
    expect(shared).toEqual(names.map((n, at) => [`Desk${at}`, n[i] as string]))
  }

  // The listener.
  for (const name of names) {
    expect(await change({ listener: { key: name[0], name: 'Desk' } })).toEqual(ok)
    for (const [i, url] of [a.url, b.url, master].entries())
      expect((await agents(url)).listener?.key).toBe(name[i] as string)
  }
  expect(await change({ listener: null })).toEqual(ok)
  expect((await agents(a.url)).listener).toBeNull()
}, 60_000)
