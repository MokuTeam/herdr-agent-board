// Sessions as a node's page and its master name them (#1569): the page has its own by the bare key and
// the master's own under its id (#904), the master the other way round. A master and two nodes, each
// a real board with a fake herdr, the owner on the first node's page:
// - a question of the master's own session is answered there by its button, as the node's own and the
//   other node's are (on main: 404, the master knew no session by that key);
// - a thread handed there to the master's own session is that session's (on main it never heard of it),
//   and to the node's own or the other node's as before;
// - the threads come back with the sessions as the page's cards name them, so a card finds its own
//   (on main the node's own cards and the master's had none). The master's own page is as it was.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type FakePane, nodePair, PAIR_ENV, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }

const RULE = '─'.repeat(40)
const IDLE = ['● done', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\n')

interface Party {
  kind: string
  key?: string
}
interface Row {
  key: string
  title: string
  assignee: Party | null
}
interface Board {
  items: { key: string; decision?: { id: string } }[]
}

const paneOf = (key: string, box: Sandbox): FakePane => ({
  pane_id: 'p1',
  agent: 'claude',
  agent_session: { value: key },
  agent_status: 'idle',
  cwd: box.dir,
})

/** The session idle in pane p1, and what a message typed into it needs. */
function herdr(box: Sandbox, key: string): void {
  const pane = paneOf(key, box)
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
    'pane get': { result: { pane } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: key } } } },
    'agent read': { text: IDLE },
    'agent prompt': { result: null },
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

const get = async <T>(url: string): Promise<T> => (await (await fetch(url, { headers: HEADERS })).json()) as T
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

/** A `board` command of the session `key` in pane p1. */
const board = async (box: Sandbox, key: string, args: string[]): Promise<{ code: number | null; stdout: string }> =>
  box.run('cli', { args, env: { ...PAIR_ENV, CLAUDE_CODE_SESSION_ID: key, HERDR_PANE_ID: 'p1', HERDR_ENV: '1' } })
    .exited

test("a node's page answers and hands threads to the master's own sessions, and its cards find their threads", async () => {
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: { decisions: true, threads: true, wakeUrl: '' },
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

  // Each session asks with options; the page of server-1 has all three questions on its cards.
  const names = [`@laptop:${HEAD}`, ANNA, `@server-2:${BEN}`]
  await until("the node's page has the three cards", async () => {
    const keys = (await get<Board>(`${a.url}/api/board`)).items.map(i => i.key)
    return names.every(k => keys.includes(k))
  })
  for (const [at, key] of [
    [box, HEAD],
    [a.box, ANNA],
    [b.box, BEN],
  ] as const) {
    const asked = await board(at, key, ['ask', 'Merge now?', '--option', 'Да, 100%', '--option', 'Later'])
    expect(asked).toMatchObject({ code: 0 })
  }
  for (const [name, at] of [
    [names[0], box],
    [names[1], a.box],
    [names[2], b.box],
  ] as const) {
    const id = await until(
      `the question on ${name}`,
      async () => (await get<Board>(`${a.url}/api/board`)).items.find(i => i.key === name)?.decision?.id,
    )
    const answer = await post(`${a.url}/api/decisions`, { op: 'answer', key: name, id, option: 1 })
    expect({ name, ...answer }).toEqual({ name, status: 200, body: { ok: true } })
    expect(typed(at)).toEqual(['Да, 100%'])
    const { done } = await get<{ done: { id: string; answer: string }[] }>(
      `${a.url}/api/decisions?session=${encodeURIComponent(name as string)}`,
    )
    expect(done.map(d => [d.id, d.answer])).toEqual([[id, 'Да, 100%']])
  }

  // A thread handed to each from the page: the first when it is made, the others by the thread's select.
  const made = await post(`${a.url}/api/threads`, {
    op: 'new',
    title: 'For the head',
    lane: 'other',
    to: { key: names[0], name: 'Head' },
  })
  expect(made.status).toBe(200)
  // The answer to the write too: the page draws the thread from it.
  expect((made.body.head as Row).assignee?.key).toBe(names[0])
  for (const [title, key] of [
    ['For Anna', names[1]],
    ['For Ben', names[2]],
  ] as const) {
    const { body } = await post(`${a.url}/api/threads`, { op: 'new', title, lane: 'other' })
    const set = await post(`${a.url}/api/threads/${body.key}`, { op: 'set', assignee: { key, name: title } })
    expect(set.status).toBe(200)
  }
  const assignees = async (url: string): Promise<Record<string, string | undefined>> => {
    const { threads } = await get<{ threads: Row[] }>(`${url}/api/threads`)
    return Object.fromEntries(threads.map(r => [r.title, r.assignee?.key]))
  }
  // The master has each session by its own name for it, as a thread made on its own page has.
  expect(await assignees(master)).toEqual({
    'For the head': HEAD,
    'For Anna': `@server-1:${ANNA}`,
    'For Ben': `@server-2:${BEN}`,
  })
  // The page of server-1 by the names of its cards, the page of server-2 by its own.
  expect(await assignees(a.url)).toEqual({ 'For the head': names[0], 'For Anna': ANNA, 'For Ben': names[2] })
  expect(await assignees(b.url)).toEqual({
    'For the head': names[0],
    'For Anna': `@server-1:${ANNA}`,
    'For Ben': BEN,
  })
  // The master's session has it as its own, and is told.
  expect((await board(box, HEAD, ['thread', 'list', '--mine'])).stdout).toContain('For the head')
  await until('the master session is told', async () => typed(box).some(t => t.includes('board reminder from threads')))
}, 60_000)
