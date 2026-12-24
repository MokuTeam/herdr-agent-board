// The live view of another machine's browser tab from a node's own page (#1605): the list of the tabs, the
// picture and the owner's input go node, master, the node that runs the session (core/master-relay.ts), as
// that session's terminal does (#830). A master and two nodes, each a real board with a fake herdr and a
// fake MokuTab bridge of its own; the owner is on the first node's page and nobody is on the master's.
// - The card shows that the session has a tab: the master and the other node look for tabs while a node's
//   page is open, and not before.
// - Take over, a click and Hand back reach the tab on its machine, and only that one.
// - Who it is not for: a page without the token or the header, another site, a session of the node, a
//   caller through the node's tunnel, and nobody with the view off on the master or on the page's own machine.
// - The other machine or the master away: one refusal that names it, and nothing done there later.
import { expect, onTestFinished, test } from 'bun:test'
import { LOGIN_COOKIE } from '../../src/core/access.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import { unusedPort } from '../support/board-server.ts'
import { type FakeMokutabBridge, fakeMokutabBridge } from '../support/fake-mokutab-bridge.ts'
import { type FakePane, nodePair, type Pair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'
import { DOMAIN, seedAccess, viaCaddy } from '../support/tunnel-board.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const LOGIN = 'tUnNeLlOgInToKeNtUnNeLlOgInToKeNtUnNeLlOgIn'

const paneOf = (box: Sandbox, session: string): FakePane => ({
  pane_id: 'p1',
  agent: 'claude',
  agent_session: { value: session },
  agent_status: 'idle',
  cwd: box.dir,
})

async function bridgeOf(session: string): Promise<FakeMokutabBridge> {
  const bridge = await fakeMokutabBridge({
    tabs: [
      {
        pane: null,
        session,
        mcp_session_started: null,
        profile: 'work',
        tab_id: 7,
        window_id: 1,
        url: `https://${session}.example/`,
        title: session,
        kind: 'lease',
        since: '2026-12-07T17:01:00.000Z',
        holder: { kind: 'agent', since: '2026-12-07T17:01:00.000Z' },
      },
    ],
  })
  onTestFinished(() => bridge.close())
  return bridge
}

const board = async (url: string): Promise<BoardPayload> =>
  (await (await fetch(`${url}/api/board`)).json()) as BoardPayload

const said = async (res: Response): Promise<[number, unknown, unknown]> => {
  const body = (await res.json()) as { error?: unknown; device?: unknown }
  return [res.status, body.error, body.device]
}

/** What a page keeps open: its text so far, whether it ended, and its close. */
async function watch(url: string) {
  const ac = new AbortController()
  const res = await fetch(url, { signal: ac.signal })
  const got = { status: res.status, text: '', ended: false, close: () => ac.abort() }
  onTestFinished(() => ac.abort())
  void (async () => {
    const reader = res.body?.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const next = await reader?.read()
        if (!next || next.done) break
        got.text += decoder.decode(next.value, { stream: true })
      }
    } catch {}
    got.ended = true
  })()
  return got
}

interface Mesh {
  pair: Pair
  a: PairNode
  b: PairNode
  bridges: Record<'master' | 'a' | 'b', FakeMokutabBridge>
  /** A path of the session's browser view on the first node's page. */
  at(key: string, rest: string): string
  input(key: string, body: Record<string, unknown>, headers?: Record<string, string>): Promise<Response>
}

const FAR = { master: `@laptop:${HEAD}`, b: `@server-2:${BEN}` } as const

async function mesh(
  o: { master?: object; node?: object; setup?: (id: string, box: Sandbox) => void } = {},
): Promise<Mesh> {
  const bridges = { master: await bridgeOf(HEAD), a: await bridgeOf(ANNA), b: await bridgeOf(BEN) }
  const view = (b: FakeMokutabBridge) => ({ browserView: { url: b.url, dataDir: b.dataDir } })
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200', BOARD_BROWSER_POLL_MS: '60', BOARD_RELAY_HEAD_MS: '4000' },
    masterPanes: box => [paneOf(box, HEAD)],
    panes: (id, box) => [paneOf(box, id === 'server-1' ? ANNA : BEN)],
    masterCfg: { ...view(bridges.master), ...o.master },
    nodeCfg: id => (id === 'server-1' ? { ...view(bridges.a), ...o.node } : view(bridges.b)),
    ...(o.setup && { nodeSetup: o.setup }),
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  await until(async () => {
    const keys = (await board(a.url)).items.map(i => i.key)
    return keys.includes(FAR.master) && keys.includes(FAR.b)
  }, 20_000)
  const at = (key: string, rest: string): string => `${a.url}/api/browser/${encodeURIComponent(key)}/${rest}`
  return {
    pair,
    a,
    b,
    bridges,
    at,
    input: (key, body, headers = {}) =>
      fetch(at(key, 'input'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
        body: JSON.stringify({ session: key.split(':').at(-1), profile: 'work', tab_id: 7, ...body }),
      }),
  }
}

const CLICK = { type: 'mouse', event: 'down', x: 10, y: 20, button: 'left', click_count: 1, modifiers: 0 }
const typesOf = (b: FakeMokutabBridge): unknown[] => b.inputs.map(i => i.msg.type)

test("a node's page shows the browser of the master's session and of the other node's, and acts there", async () => {
  const m = await mesh()
  // No page is open anywhere: nobody asks a bridge for its tabs (#1185).
  await Bun.sleep(500)
  expect(Object.values(m.bridges).map(b => b.tabsCalls.length)).toEqual([0, 0, 0])
  const page = await watch(`${m.a.url}/api/events`)
  const token = (await board(m.a.url)).fsToken
  const tabs = async (): Promise<unknown[]> => {
    const items = (await board(m.a.url)).items
    return [ANNA, FAR.master, FAR.b].map(key => items.find(i => i.key === key)?.browser?.count)
  }
  await until(async () => (await tabs()).every(n => n === 1), 15_000)

  for (const [key, session, bridge] of [
    [FAR.master, HEAD, m.bridges.master],
    [FAR.b, BEN, m.bridges.b],
    [ANNA, ANNA, m.bridges.a],
  ] as const) {
    const list = await fetch(m.at(key, `tabs?t=${token}`))
    expect([key, list.status]).toEqual([key, 200])
    expect(await list.json()).toMatchObject({ supported: true, tabs: [{ title: session, tab_id: 7 }] })

    const view = await watch(m.at(key, `stream?profile=work&tab_id=7&quality=75&t=${token}`))
    expect([key, view.status]).toEqual([key, 200])
    await until(() => view.text.includes(`https://${session}.example/`))
    bridge.pushFrame('work', 7, { data: Buffer.alloc(900_000, 7).toString('base64'), ts: 41 })
    await until(() => view.text.includes('"ts":41'))
    await until(() => bridge.acks.some(k => k.ts === 41))

    expect(await (await m.input(key, CLICK)).json()).toMatchObject({ ok: false, code: 'not_held' })
    const took = await m.input(key, { type: 'take' }, { 'x-browser-order': 'pg:1' })
    expect([took.status, took.headers.get('x-browser-order'), await took.json()]).toEqual([
      200,
      'pg:1',
      { ok: true, holder: 'person' },
    ])
    expect((await m.input(key, CLICK, { 'x-browser-order': 'pg:2' })).status).toBe(200)
    expect((await m.input(key, { type: 'release' }, { 'x-browser-order': 'pg:3' })).status).toBe(200)
    await until(() => typesOf(bridge).length === 3)
    expect([key, typesOf(bridge)]).toEqual([key, ['take', 'mouse', 'release']])

    // The page goes while it holds the tab: given back there.
    expect((await m.input(key, { type: 'take' })).status).toBe(200)
    view.close()
    await until(() => typesOf(bridge).length === 5)
    expect(typesOf(bridge).slice(3)).toEqual(['take', 'release'])
  }
  // The node's token stayed there.
  for (const p of [m.a.proxy, m.b.proxy]) expect(JSON.stringify(p.received)).not.toContain(token)

  // The page closed: a while later nobody looks for tabs any more.
  page.close()
  const calls = (): number => m.bridges.master.tabsCalls.length + m.bridges.b.tabsCalls.length
  let before = -1
  await until(async () => {
    const same = calls() === before
    before = calls()
    await Bun.sleep(400)
    return same && calls() === before
  }, 20_000)
}, 90_000)

test("it is the owner's at the node's own page, nobody else's", async () => {
  const port = await unusedPort()
  const m = await mesh({
    node: { tunnel: { on: true, host: 'ssh.example.com', user: 'boardtunnel', domain: DOMAIN, port } },
    setup: (id, box) => (id === 'server-1' ? seedAccess(box, { logins: [{ token: LOGIN }] }) : undefined),
  })
  const token = (await board(m.a.url)).fsToken
  const stream = 'stream?profile=work&tab_id=7'
  const caddy = viaCaddy(`http://127.0.0.1:${port}`, `${LOGIN_COOKIE}=${LOGIN}`)
  await until(async () => (await caddy.get('/api/hello').catch(() => null))?.status === 200, 10_000)
  const foreign = { origin: 'http://evil.example' }
  const session = { 'x-board-session': ANNA }
  for (const key of [FAR.master, FAR.b]) {
    for (const path of ['tabs', 'tabs?t=nope', stream, `${stream}&t=nope`])
      expect(await said(await fetch(m.at(key, path)))).toEqual([403, 'token', undefined])
    for (const path of [`tabs?t=${token}`, `${stream}&t=${token}`]) {
      expect(await said(await fetch(m.at(key, path), { headers: foreign }))).toEqual([403, 'origin', undefined])
      expect(await said(await fetch(m.at(key, path), { headers: session }))).toEqual([
        403,
        'master-relay-session-browser',
        undefined,
      ])
      expect(await said(await caddy.get(`/api/browser/${encodeURIComponent(key)}/${path}`))).toEqual([
        403,
        'master-relay-remote',
        undefined,
      ])
    }
    expect(await said(await m.input(key, { type: 'take' }, { 'x-board': '' }))).toEqual([403, 'header', undefined])
    expect(await said(await m.input(key, { type: 'take' }, foreign))).toEqual([403, 'origin', undefined])
    expect(await said(await m.input(key, { type: 'take' }, session))).toEqual([
      403,
      'master-relay-session-browser',
      undefined,
    ])
    expect(
      await said(await caddy.post(`/api/browser/${encodeURIComponent(key)}/input`, { session: BEN, type: 'take' })),
    ).toEqual([403, 'master-relay-remote', undefined])
  }
  expect(m.b.proxy.requests.filter(r => r.includes('/api/browser/'))).toEqual([])
  expect([...m.bridges.master.inputs, ...m.bridges.b.inputs]).toEqual([])
}, 60_000)

test("the view turned off, on the master or on the page's own machine; the other machine or the master away", async () => {
  for (const off of [{ master: { browserView: false } }, { node: { browserView: false } }]) {
    const m = await mesh(off)
    const token = (await board(m.a.url)).fsToken
    for (const key of [FAR.master, FAR.b]) {
      expect((await fetch(m.at(key, `tabs?t=${token}`))).status).toBe(404)
      expect((await m.input(key, { type: 'take' })).status).toBe(404)
    }
    expect([...m.bridges.master.tabsCalls, ...m.bridges.b.tabsCalls]).toEqual([])
  }

  const m = await mesh()
  const token = (await board(m.a.url)).fsToken
  const view = await watch(m.at(FAR.b, `stream?profile=work&tab_id=7&t=${token}`))
  await until(() => view.text.includes('"holder":"agent"'))
  await m.b.proxy.cut('drop')
  await until(() => view.ended, 15_000)
  await m.pair.waitDevice(m.b.id, d => d.link?.state === 'offline', 15_000)
  expect(await said(await fetch(m.at(FAR.b, `tabs?t=${token}`)))).toEqual([503, 'node-offline', m.b.id])
  expect(await said(await m.input(FAR.b, { type: 'take' }))).toEqual([503, 'node-offline', m.b.id])
  await m.a.proxy.cut('drop')
  await until(
    async () => (await said(await fetch(m.at(FAR.master, `tabs?t=${token}`))))[1] === 'node-master-offline',
    15_000,
  )
  expect(await said(await m.input(FAR.master, { type: 'take' }))).toEqual([503, 'node-master-offline', undefined])
  // The node's own is there as before, and nothing asked meanwhile is done once both are back.
  expect((await fetch(m.at(ANNA, `tabs?t=${token}`))).status).toBe(200)
  m.a.proxy.restore()
  m.b.proxy.restore()
  await until(async () => (await fetch(m.at(FAR.b, `tabs?t=${token}`))).status === 200, 20_000)
  expect([...m.bridges.master.inputs, ...m.bridges.b.inputs]).toEqual([])
}, 90_000)
