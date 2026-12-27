// A node's own Settings, Profiles (#1642): "not yet in force on <main board>" for a profile closed on
// the node, through a main board and a node as two web boards.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { nodePair } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'
import { twoProfiles } from '../support/sleeper-fixtures.ts'

setDefaultTimeout(60_000)

async function pairWith(mainLeavesOpen: boolean) {
  let list: object[] = []
  const closing = (all: object[], closed: boolean) =>
    all.map(p => ({ ...p, ...((p as { id: string }).id === 'work' && closed && { closed: true }) }))
  const masterCfg: Record<string, unknown> = {}
  const pair = await nodePair({
    nodeSetup: (_id, box) => {
      list = closing(twoProfiles(box).list, true)
    },
    nodeCfg: () => ({ profiles: list }),
    masterCfg,
    masterSetup: box => {
      masterCfg.profiles = closing(twoProfiles(box).list, !mainLeavesOpen)
    },
  })
  const [node] = pair.nodes
  if (!node) throw new Error('no node')
  const page = async () =>
    (await (await fetch(`${node.url}/api/board`)).json()) as {
      masterFlags?: { closedRule?: true; closedOpen?: string[] }
      profiles: { id: string; closed?: true; notYet?: string[] }[]
    }
  const work = async () => (await page()).profiles.find(p => p.id === 'work')
  return { node, page, work }
}

test('a main board that holds the rule is not marked; an older one is', async () => {
  const { node, page, work } = await pairWith(false)
  await until(async () => (await page()).masterFlags?.closedRule === true, 20_000)
  expect(await work()).toMatchObject({ closed: true })
  expect((await work())?.notYet).toBeUndefined()

  // An older main board sends flags without the rule; this one's own posts are held back.
  node.proxy.intercept = async (_method, path) =>
    path === '/api/node/master-flags' ? Response.json({ ok: true }) : null
  const res = await fetch(`http://127.0.0.1:${node.doorPort}/api/node/master-flags`, {
    method: 'POST',
    headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ master: 'laptop', on: [] }),
  })
  expect(res.status).toBe(200)
  await until(async () => (await work())?.notYet !== undefined, 20_000)
  expect((await work())?.notYet).toEqual(['master'])
})

test('a main board whose own config leaves the profile open is marked', async () => {
  const { page, work } = await pairWith(true)
  await until(async () => (await page()).masterFlags?.closedOpen !== undefined, 30_000)
  expect((await page()).masterFlags?.closedOpen).toEqual(['work'])
  expect((await work())?.notYet).toEqual(['master'])
})
