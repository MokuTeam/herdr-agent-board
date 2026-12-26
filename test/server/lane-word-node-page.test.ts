// The everyday-word mark from a node's own page (#1676). A master with Team on and one node, each a
// real board: the owner on the node's page sees the master's lanes with their marks, marks a lane
// from a held draft and takes the mark off again, and both land in the master's config.json. With the
// master's passkey on, marking waits for the owner at the master's computer, as "Send" does.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKey } from '../../src/core/team.ts'
import { type Harness, startHarness } from '../hub/harness.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type SoftAuthenticator, softAuthenticator } from '../support/soft-authenticator.ts'

const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }
const DRAFT = '11111111-1111-4111-8111-111111111111'
const LANES = [
  { id: 'video', title: 'Video', color: 'red', paths: [] },
  { id: 'other', title: 'Other', color: 'gray', paths: [] },
]

interface Board {
  categories?: { id: string; plainWords?: string[]; nodeOnly?: true }[]
}
interface Thread {
  lines: { id: string; reason?: string; offer?: { lane: string; title: string; word: string } }[]
}

const get = async <T>(url: string): Promise<T> => (await (await fetch(url, { headers: HEADERS })).json()) as T

async function until(what: string, f: () => Promise<unknown>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await f())) {
    if (Date.now() > deadline) throw new Error(`never came: ${what}`)
    await Bun.sleep(50)
  }
}

let hub: Harness
let key: SoftAuthenticator
beforeAll(async () => {
  hub = await startHarness()
  key = await softAuthenticator(-7)
})
afterAll(() => hub.stop())

test("a node's page marks a lane from a draft and unmarks it, on the main board; with the passkey it waits there", async () => {
  const owner = await generateKey()
  ;(await hub.join(owner, 'owner')).close()
  let config = ''
  const pair = await nodePair({
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: {
      categories: LANES,
      team: { hub: hub.url.replace(/\/v1$/, ''), name: 'owner' },
      wakeUrl: '',
    },
    nodeCfg: () => ({ categories: [{ id: 'mine', title: 'Mine', color: 'blue', paths: [] }] }),
    masterSetup(box) {
      const state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, 'team-key.json'), JSON.stringify({ v: 1, ...owner }), { mode: 0o600 })
      const draft = {
        id: DRAFT,
        to: 'team',
        text: 'the video is ready',
        createdAt: Date.now(),
        reason: 'lane_name',
        word: 'video',
        offer: { lane: 'video', title: 'Video', word: 'video' },
        check: { text: 'the video is ready', lanes: ['video'] },
        session: { key: 'demo', name: 'demo' },
      }
      writeFileSync(join(state, 'team-drafts.json'), JSON.stringify({ v: 1, drafts: { [DRAFT]: draft } }))
      const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
      mkdirSync(dir, { recursive: true })
      config = join(dir, 'config.json')
      writeFileSync(config, JSON.stringify({ categories: LANES }))
    },
  })
  const [node] = pair.nodes as [PairNode]
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)

  const marked = () =>
    (JSON.parse(readFileSync(config, 'utf8')) as { categories: { plainWords?: string[] }[] }).categories[0]?.plainWords
  const post = async (url: string, path: string, body: unknown, headers: Record<string, string> = HEADERS) => {
    const res = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  const lanes = async () => (await get<Board>(`${node.url}/api/board`)).categories ?? []
  const lane = async (id: string) => (await lanes()).find(c => c.id === id)
  const draft = async () =>
    (await get<Thread>(`${node.url}/api/team/threads/team/general`)).lines.find(l => l.id === DRAFT)

  await until("the node's page has the master's lanes", () => lane('video'))
  expect((await lane('video'))?.nodeOnly).toBeUndefined()
  expect((await lane('mine'))?.nodeOnly).toBe(true)
  expect((await draft())?.offer).toEqual({ lane: 'video', title: 'Video', word: 'video' })

  // The button on the draft: the mark on the main board, the draft unsent with nothing holding it.
  expect(await post(node.url, '/api/team/lane-word', { lane: 'video', word: 'video', on: true })).toMatchObject({
    status: 200,
  })
  expect(marked()).toEqual(['video'])
  await until("the node's page shows the mark", async () => (await lane('video'))?.plainWords)
  expect(await draft()).toMatchObject({ id: DRAFT })
  expect((await draft())?.reason).toBeUndefined()

  // And off again, from the node's page.
  expect(await post(node.url, '/api/team/lane-word', { lane: 'video', word: 'video', on: false })).toMatchObject({
    status: 200,
  })
  expect(marked()).toBeUndefined()
  await until('the mark is gone there too', async () => !(await lane('video'))?.plainWords)

  // The master's passkey on: the node's page is told it waits at the computer, and nothing changes.
  const local = `http://localhost:${new URL(pair.master.url).port}`
  const confirm = async (id: string) => {
    const v = await get<{ step: string; options: { challenge: string } }>(`${pair.master.url}/api/team/confirm/${id}`)
    const at = { challenge: v.options.challenge, origin: local, rpId: 'localhost' }
    const cred = v.step === 'create' ? key.register(at) : key.assert(at)
    return post(
      pair.master.url,
      `/api/team/confirm/${id}`,
      { ...cred, type: 'public-key' },
      { ...HEADERS, origin: local },
    )
  }
  for (const op of ['add', 'on'])
    await confirm((await post(pair.master.url, '/api/team/passkeys', { op })).body.id as string)
  const asked = await post(node.url, '/api/team/lane-word', { lane: 'video', word: 'video', on: true })
  expect(asked).toMatchObject({ status: 428, body: { error: 'confirm', where: 'computer' } })
  expect(marked()).toBeUndefined()
  expect((await confirm(asked.body.id as string)).status).toBe(200)
  expect(marked()).toEqual(['video'])
}, 60_000)
