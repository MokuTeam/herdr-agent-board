// Which key a path may name on another machine (core/node-proxy.ts keyedPath): the prefix once, then
// a key of that machine's own. A prefix again, or a key of dots, is no key: refused from a node's
// page, for a session of the node and on the master's page, with nothing asked of the machine named.
// A master and two nodes as sandbox boards (test/support/node-pair.ts), a session on each.
import { expect, test } from 'bun:test'
import type { BoardPayload } from '../../src/core/payload.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const MASTER = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'

const paneOf = (box: Sandbox, session: string) => ({
  pane_id: 'w1:p1',
  workspace_id: 'w1',
  tab_id: 'w1:t1',
  agent: 'claude',
  agent_session: { value: session },
  agent_status: 'idle',
  cwd: box.dir,
})

const board = async (url: string): Promise<BoardPayload> =>
  (await (await fetch(`${url}/api/board`)).json()) as BoardPayload

/** What reached a pane there. */
const touched = (box: Sandbox): string[][] =>
  box.calls().filter(c => c[0] === 'pane' && /^(?:read|send-)/.test(c[1] ?? ''))

test('a second prefix or a key of dots is refused at every door, and the machine is asked nothing', async () => {
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterPanes: box => [paneOf(box, MASTER)],
    panes: (id, box) => [paneOf(box, `s-${id}`)],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const master = pair.master
  await until(async () => {
    const keys = (await board(a.url)).items.map(i => i.key)
    return keys.includes('@server-2:s-server-2') && keys.includes(`@laptop:${MASTER}`)
  }, 20_000)
  const doors = [
    { name: "a node's page", url: a.url, headers: {} },
    { name: "a node's session", url: a.url, headers: { 'x-board-session': 's-server-1' } },
    { name: "the master's page", url: master.url, headers: {} },
  ]
  const boxes = [a.box, b.box, master.box]
  const before = boxes.map(box => touched(box).length)
  const asked = [a, b].map(n => n.proxy.requests.length)

  const keys: string[] = []
  for (const device of ['laptop', 'server-2'])
    for (const dots of ['..', '.', '%2e%2e', '%2E.', '..%5C', '..%2F'])
      for (const again of ['', '%40laptop%3A', '%40server-2%3A', '%40server-9%3A', '%40laptop%3A%40laptop%3A'])
        keys.push(`%40${device}%3A${again}${dots}`)
  // A second prefix with a real key, and with none.
  keys.push(`%40laptop%3A%40laptop%3A${MASTER}`, '%40laptop%3A%40server-2%3As-server-2', '%40laptop%3A%40laptop%3A')

  for (const door of doors) {
    const token = (await board(door.url)).fsToken
    for (const key of keys)
      for (const [method, rest] of [
        ['GET', '/board'],
        ['GET', `/term/${MASTER}/agent/stream`],
        ['POST', `/term/${MASTER}/agent/input`],
        ['GET', `/session/${MASTER}/history`],
        ['GET', ''],
      ] as const) {
        const path = `/api/session/${key}${rest}`
        const res = await fetch(`${door.url}${path}?t=${token}`, {
          method,
          headers: {
            ...door.headers,
            ...(method === 'POST' && { 'content-type': 'application/json', 'x-board': '1' }),
          },
          ...(method === 'POST' && { body: JSON.stringify({ session: MASTER, steps: [{ text: 'x' }] }) }),
          signal: AbortSignal.timeout(5000),
        })
        const body = await res.text()
        expect([door.name, method, path, res.status >= 400 && res.status < 500]).toEqual([
          door.name,
          method,
          path,
          true,
        ])
        expect(body).not.toContain('fsToken')
      }
  }
  expect(boxes.map(box => touched(box).length)).toEqual(before)
  // `../` or `..\` within a segment is a key like any other: asked as that one segment, and no session's there.
  const later = [a, b].flatMap((n, i) => n.proxy.requests.slice(asked[i]))
  expect(
    later.filter(r => /^\w+ \/api\/(?:board|session|term)\b/.test(r) && !/ \/api\/session\/\.\.%(?:2F|5C)/.test(r)),
  ).toEqual([])

  // The keys that are there still answer: the other node's from a node's page, the master's own, a node's from the master.
  for (const [url, key] of [
    [a.url, '%40server-2%3As-server-2'],
    [a.url, `%40laptop%3A${MASTER}`],
    [master.url, '%40server-1%3As-server-1'],
  ])
    expect([key, (await fetch(`${url}/api/session/${key}`)).status]).toEqual([key, 200])
}, 120_000)
