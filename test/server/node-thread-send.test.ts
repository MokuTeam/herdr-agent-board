// A message to a thread from a node's page (#1680): the node hears of it at once, not with the next
// round, and a repeat under the same number writes nothing more on the master.
import { expect, test } from 'bun:test'
import type { ThreadView } from '../../src/core/work-threads.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'

test("a node's page: its thread message is in the payload at once, and a repeat writes it once", async () => {
  // The round is far off (paced, 20 minutes): only the write itself can bring the revision.
  const pair = await nodePair({ masterCfg: { threads: true }, env: { BOARD_NODE_SLICES_MS: '60000000' } })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const post = async (path: string, body: unknown) => {
    const res = await fetch(node.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as { key: string } }
  }
  const rev = async () =>
    ((await (await fetch(`${node.url}/api/board`)).json()) as { threads?: { rev: number } }).threads?.rev ?? -1
  let made = { status: 0, body: { key: '' } }
  await until(async () => {
    made = await post('/api/threads', { op: 'new', lane: 'atlas', title: 'Map the price columns' })
    return made.status === 200
  }, 10_000)
  await until(async () => (await rev()) > 0, 10_000)
  const before = await rev()
  const message = { op: 'post', text: 'check row 3', requestId: '7f0c2a9e-0000-4000-8000-000000000003' }
  expect((await post(`/api/threads/${made.body.key}`, message)).status).toBe(200)
  await until(async () => (await rev()) > before, 5000)
  expect((await post(`/api/threads/${made.body.key}`, message)).status).toBe(200)
  const res = await fetch(`${pair.master.url}/api/threads/${made.body.key}?full=1`)
  const view = (await res.json()) as ThreadView
  expect(view.entries.filter(e => e.text === 'check row 3')).toHaveLength(1)
}, 60_000)
