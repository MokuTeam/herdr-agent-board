// A session's terminal from another machine's page (#830): a node's page asks for the terminal of a
// session on the other node, and of one of the master's own; the request goes node, master, the node
// that runs the session (core/master-relay.ts), as the card's data and the session's messages do.
// A master and two nodes as sandbox boards (test/support/node-pair.ts), each with a fake herdr of its own.
// - Both terminals, the session's own and Console, open, take keys and close, on either machine.
// - A page that closes leaves nothing reading there; so does a link that breaks, and the page is
//   told which machine does not answer.
// - What the page gave up on while a link stood still, the node's to the master or the master's to the
//   node of the session, is not done later: keys typed again arrive once.
// - Who it is not for: a page without the token or the header, another site, a session of the node, a
//   caller through the node's tunnel or its Tailscale, a node whose owner is turned off or that is
//   revoked, and nobody with the terminal off on the master or on the page's own machine.
// - The master's page and a phone signed in there open a node session's terminal as before.
import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { LOGIN_COOKIE } from '../../src/core/access.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import { dispatch } from '../../src/server/http.ts'
import { createNodeProxy } from '../../src/server/routes/node-proxy.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { unusedPort } from '../support/board-server.ts'
import { DEAD_MS, type FakePane, nodePair, type Pair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'
import { DOMAIN, seedAccess, viaCaddy } from '../support/tunnel-board.ts'

const MASTER = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
/** A Codex session of the other node, as in the issue. */
const CODEX = '5e1f0c2e-5b7a-4c39-9e1d-2a6b8c0f4e22'

const paneOf = (box: Sandbox, session: string, agent: string): FakePane => ({
  pane_id: 'w1:p1',
  workspace_id: 'w1',
  tab_id: 'w1:t1',
  agent,
  agent_session: { value: session },
  agent_status: 'idle',
  cwd: box.dir,
})

/** A fake herdr with one session in w1:p1, whose tab create gives a shell in w1:p9 of w1:t9; `more`: other answers of its. */
function herdrOf(box: Sandbox, session: string, agent: string, screen: string, more: object = {}): void {
  const pane = paneOf(box, session, agent)
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
    'pane get w1:p1': { result: { pane } },
    'pane get w1:p9': { result: { pane: { pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t9' } } },
    'tab create': { result: { root_pane: { pane_id: 'w1:p9', tab_id: 'w1:t9' }, tab: { tab_id: 'w1:t9' } } },
    'pane list': { result: { panes: [{ pane_id: 'w1:p9', tab_id: 'w1:t9' }] } },
    'pane send-text': { result: null },
    'pane send-keys': { result: null },
    'pane read': { text: `${screen}\n` },
    'pane layout': { result: { layout: { panes: [{ pane_id: 'w1:p9', rect: { width: 82, height: 30 } }] } } },
    'agent get': { result: { agent: { agent, agent_session: { value: session }, agent_status: 'idle' } } },
    'agent read': { text: screen },
    'pane close': { result: null },
    'tab close': { result: null },
    'tab focus': { result: null },
    ...more,
  })
}

const board = async (url: string): Promise<BoardPayload> =>
  (await (await fetch(`${url}/api/board`)).json()) as BoardPayload

const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
    body: JSON.stringify(body),
  })

const typed = (box: Sandbox): string[][] =>
  box
    .calls()
    .filter(c => c[0] === 'pane' && /^send-/.test(c[1] ?? ''))
    .map(c => c.slice(1))

const reads = (box: Sandbox): number => box.calls().filter(c => c[0] === 'pane' && c[1] === 'read').length

/** Nothing reads a pane there any more: the board reads one on show at least once a second. */
async function unread(box: Sandbox): Promise<void> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const before = reads(box)
    await Bun.sleep(1500)
    if (reads(box) === before) return
    if (Date.now() > deadline) throw new Error('its pane is still being read')
  }
}

const said = async (res: Response): Promise<[number, unknown, unknown]> => {
  const body = (await res.json()) as { error?: unknown; device?: unknown }
  return [res.status, body.error, body.device]
}

/** The page's stream: what came so far, whether it ended, and its close. */
async function watch(url: string) {
  const ac = new AbortController()
  const res = await fetch(url, { signal: ac.signal })
  const got = { status: res.status, headers: res.headers, text: '', ended: false, close: () => ac.abort() }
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
  /** Node a's page: its per-run token. */
  token: string
  /** A terminal path of the session `key` on node a's page. */
  term(key: string, rest: string): string
}

const KEYS = { node: `@server-2:${CODEX}`, master: `@laptop:${MASTER}` }

/** `more`: other answers of node a's fake herdr. */
async function mesh(o: Parameters<typeof nodePair>[0] = {}, more: object = {}): Promise<Mesh> {
  const pair = await nodePair({
    count: 2,
    ...o,
    env: { BOARD_NODE_SLICES_MS: '200', ...o.env },
    masterPanes: box => [paneOf(box, MASTER, 'claude')],
    panes: (id, box) => [paneOf(box, id === 'server-2' ? CODEX : 's-server-1', id === 'server-2' ? 'codex' : 'claude')],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  herdrOf(pair.master.box, MASTER, 'claude', 'the master screen')
  herdrOf(a.box, 's-server-1', 'claude', 'the first node screen', more)
  herdrOf(b.box, CODEX, 'codex', 'the second node screen')
  let page: BoardPayload | null = null
  await until(async () => {
    page = await board(a.url)
    const keys = page.items.map(i => i.key)
    return keys.includes(KEYS.node) && keys.includes(KEYS.master)
  }, 20_000)
  const token = (page as unknown as BoardPayload).fsToken
  return { pair, a, b, token, term: (key, rest) => `${a.url}/api/term/${encodeURIComponent(key)}/${rest}` }
}

test("a node's page opens both terminals of a session on the other node and of one of the master's", async () => {
  const m = await mesh()
  for (const [key, box, screen, session] of [
    [KEYS.node, m.b.box, 'the second node screen', CODEX],
    [KEYS.master, m.pair.master.box, 'the master screen', MASTER],
  ] as const) {
    // The session's own terminal: its screen, then keys into its pane.
    const agent = await watch(m.term(key, `agent/stream?t=${m.token}`))
    expect([key, agent.status]).toEqual([key, 200])
    expect(agent.headers.get('content-type')).toStartWith('text/event-stream')
    await until(() => agent.text.includes(screen))
    const keys = await post(
      m.term(key, 'agent/input'),
      { session, steps: [{ text: 'да 100%' }, { key: 'enter' }] },
      { 'x-term-order': 'c1:1' },
    )
    expect([keys.status, await keys.json()]).toEqual([200, { ok: true }])
    // The page types ahead only when the answer names its order.
    expect(keys.headers.get('x-term-order')).toBe('c1:1')
    expect(typed(box)).toEqual([
      ['send-text', 'w1:p1', 'да 100%'],
      ['send-keys', 'w1:p1', 'enter'],
    ])
    agent.close()

    // Console: a shell in the session's folder there, typed into and closed.
    const opened = await post(m.term(key, 'shell/open'))
    expect([opened.status, await opened.json()]).toMatchObject([200, { ok: true, pane: 'w1:p9' }])
    const shell = await watch(m.term(key, `shell/stream?t=${m.token}`))
    expect(shell.status).toBe(200)
    await until(() => shell.text.includes(screen))
    expect((await post(m.term(key, 'shell/input'), { session, steps: [{ text: 'ls' }] })).status).toBe(200)
    expect(typed(box).at(-1)).toEqual(['send-text', 'w1:p9', 'ls'])
    expect((await post(m.term(key, 'shell/close'))).status).toBe(200)
    expect(box.calls().some(c => c[0] === 'pane' && c[1] === 'close' && c[2] === 'w1:p9')).toBe(true)
    await until(() => shell.text.includes('"t":"gone"') && shell.ended)
  }
  // Nothing of it was typed on the page's own machine.
  expect(typed(m.a.box)).toEqual([])
}, 60_000)

/** Node a's relay stream to the master, which the returned call stalls (nothing breaks) until the call it gives. */
async function stalling(m: Mesh): Promise<() => () => void> {
  let gate = Promise.resolve()
  m.a.proxy.intercept = async (_method, path, forward) => {
    if (path !== '/api/node/master-relay') return null
    const res = await forward().catch(() => null)
    if (!res) return new Response('', { status: 502 })
    const held = new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, c) {
        await gate
        c.enqueue(chunk)
      },
    })
    return new Response(res.body?.pipeThrough(held), { status: res.status, headers: res.headers })
  }
  // The master dials again, through that.
  await m.a.proxy.cut('drop')
  m.a.proxy.restore()
  for (const key of [KEYS.node, KEYS.master])
    await until(async () => {
      const res = await fetch(m.term(key, `agent/stream?t=${m.token}`))
      await res.body?.cancel()
      return res.status === 200
    }, 20_000)
  return () => {
    let goOn = (): void => {}
    gate = new Promise(resolve => {
      goOn = resolve
    })
    return goOn
  }
}

test('what the page gave up on while the link stood still is not done later; typed again, keys arrive once', async () => {
  const m = await mesh()
  const stall = await stalling(m)
  /** The page's request, given up on before the link goes on. */
  const givenUp = (key: string, rest: string, body?: unknown): Promise<string> =>
    fetch(m.term(key, rest), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(400),
    }).then(
      res => `answered ${res.status}`,
      () => 'given up',
    )
  const did = (box: Sandbox, what: string): string[][] => box.calls().filter(c => c.join(' ').startsWith(what))
  for (const [key, box, session] of [
    [KEYS.node, m.b.box, CODEX],
    [KEYS.master, m.pair.master.box, MASTER],
  ] as const) {
    const yes = { session, steps: [{ text: 'yes' }, { key: 'enter' }] }
    let goOn = stall()
    expect(await Promise.all([givenUp(key, 'agent/input', yes), givenUp(key, 'shell/open', {})])).toEqual([
      'given up',
      'given up',
    ])
    goOn()
    expect((await post(m.term(key, 'agent/input'), yes)).status).toBe(200)
    await Bun.sleep(700)
    expect([key, ...typed(box)]).toEqual([key, ['send-text', 'w1:p1', 'yes'], ['send-keys', 'w1:p1', 'enter']])
    expect(did(box, 'tab create')).toEqual([])

    // Nor does a late close, sent with no body at all, end a shell that is in use.
    expect((await post(m.term(key, 'shell/open'))).status).toBe(200)
    goOn = stall()
    expect(await givenUp(key, 'shell/close')).toBe('given up')
    goOn()
    expect((await post(m.term(key, 'shell/input'), { session, steps: [{ text: 'ls' }] })).status).toBe(200)
    await Bun.sleep(700)
    expect(did(box, 'pane close')).toEqual([])
  }
}, 90_000)

/** The network between the master and a node's door, as TCP: stall() holds what the master sends, until the call it gives. */
async function wire(): Promise<{ port: number; to(port: number): void; stall(): () => void }> {
  const port = await unusedPort()
  let door = 0
  let held: (() => void)[] | null = null
  const pass = (fn: () => void): void => void (held ? held.push(fn) : fn())
  const server = createServer(from => {
    const up = connect(door, '127.0.0.1')
    from.on('data', d => pass(() => up.write(d)))
    from.on('close', () => pass(() => up.end()))
    up.on('data', d => from.write(d))
    up.on('close', () => from.destroy())
    for (const s of [from, up]) s.on('error', () => s.destroy())
  }).listen(port, '127.0.0.1')
  onTestFinished(() => void server.close())
  return {
    port,
    to: p => {
      door = p
    },
    stall: () => {
      held = []
      return () => {
        const all = held ?? []
        held = null
        for (const fn of all) fn()
      }
    },
  }
}

test('nor while the link from the master to the node that runs the session stood still, from either page (#1500)', async () => {
  const net = await wire()
  const m = await mesh({
    // Longer than the stalls: the link is slow here, not gone.
    env: { BOARD_NODE_DEAD_MS: '30000' },
    deviceCfg: (id, node) => {
      if (id !== 'server-2') return {}
      net.to(node.doorPort)
      return { link: { kind: 'direct', url: `http://127.0.0.1:${net.port}` } }
    },
  })
  const did = (what: string): number => m.b.box.calls().filter(c => c.join(' ').startsWith(what)).length
  const yes = { session: CODEX, steps: [{ text: 'yes' }, { key: 'enter' }] }
  const master = (rest: string): string => `${m.pair.master.url}/api/term/${encodeURIComponent(KEYS.node)}/${rest}`
  for (const [name, at] of [
    ["the master's page", master],
    ["a node's page", (rest: string) => m.term(KEYS.node, rest)],
  ] as const) {
    const before = typed(m.b.box).length
    const [opened, closed] = [did('tab create'), did('pane close')]
    const givenUp = (rest: string, body: unknown): Promise<string> =>
      fetch(at(rest), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(400),
      }).then(
        res => `answered ${res.status}`,
        () => 'given up',
      )
    let goOn = net.stall()
    expect([name, await givenUp('agent/input', yes), await givenUp('shell/open', {})]).toEqual([
      name,
      'given up',
      'given up',
    ])
    await Bun.sleep(300)
    goOn()
    await Bun.sleep(1200)
    expect([name, typed(m.b.box).length, did('tab create')]).toEqual([name, before, opened])
    expect((await post(at('agent/input'), yes)).status).toBe(200)
    expect(typed(m.b.box).slice(before)).toEqual([
      ['send-text', 'w1:p1', 'yes'],
      ['send-keys', 'w1:p1', 'enter'],
    ])
    // Its page still waits after 3 seconds: typed whole, once.
    goOn = net.stall()
    const waited = post(at('agent/input'), yes)
    await Bun.sleep(3000)
    goOn()
    expect([name, (await waited).status]).toEqual([name, 200])
    expect(typed(m.b.box).slice(before + 2)).toEqual([
      ['send-text', 'w1:p1', 'yes'],
      ['send-keys', 'w1:p1', 'enter'],
    ])
    // A close given up on leaves the shell.
    expect((await post(at('shell/open'))).status).toBe(200)
    goOn = net.stall()
    expect(await givenUp('shell/close', {})).toBe('given up')
    await Bun.sleep(300)
    goOn()
    await Bun.sleep(1200)
    expect([name, did('pane close')]).toEqual([name, closed])
    expect((await post(at('shell/close'))).status).toBe(200)
    expect(did('pane close')).toBe(closed + 1)
  }
}, 90_000)

test('the node proxy asks nothing more of a node for a page that is gone already', async () => {
  const asked: boolean[] = []
  const link = {
    state: () => ({ state: 'online' }),
    onState: () => () => {},
    fetch: async (_path: string, init: RequestInit) => {
      asked.push(init.signal?.aborted === true)
      return Response.json({ ok: true })
    },
  } as unknown as Link
  const proxy = createNodeProxy({
    cfg: { nodes: { id: 'laptop', devices: { 'server-2': { link: { kind: 'direct', url: 'http://127.0.0.1:9' } } } } },
    links: { link: () => link, onChange: () => () => {} },
    find: () => undefined,
    own: () => [],
    remote: () => [],
    local: [],
  } as unknown as Parameters<typeof createNodeProxy>[0])
  const path = `/api/term/${encodeURIComponent(KEYS.node)}/agent/input`
  const ac = new AbortController()
  for (const gone of [false, true]) {
    if (gone) ac.abort()
    const req = new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'x-board': '1' },
      body: '{}',
      signal: ac.signal,
    })
    await dispatch([proxy.route], req, new URL(req.url), decodeURIComponent(path), {
      port: 80,
      token: 't',
      stale: () => false,
    }).catch(() => null)
  }
  expect(asked).toEqual([false, true])
})

test('a closed page leaves nothing reading; a broken link ends the stream and says which machine is away', async () => {
  const m = await mesh({ env: { BOARD_RELAY_HEAD_MS: '700' } })
  const master = m.pair.master.box
  for (const [key, box] of [
    [KEYS.node, m.b.box],
    [KEYS.master, master],
  ] as const) {
    const page = await watch(m.term(key, `agent/stream?t=${m.token}`))
    await until(() => page.text.includes('screen'))
    page.close()
    await unread(box)
  }

  // The other node goes: the stream ends, and what is asked next names it.
  const lost = await watch(m.term(KEYS.node, `agent/stream?t=${m.token}`))
  await until(() => lost.text.includes('screen'))
  await m.b.proxy.cut('drop')
  await until(() => lost.ended, 15_000)
  await m.pair.waitDevice(m.b.id, d => d.link?.state === 'offline', 15_000)
  for (const res of [
    await fetch(m.term(KEYS.node, `agent/stream?t=${m.token}`)),
    await post(m.term(KEYS.node, 'shell/open')),
    await post(m.term(KEYS.node, 'agent/input'), { session: CODEX, steps: [{ key: 'enter' }] }),
  ])
    expect(await said(res)).toEqual([503, 'node-offline', m.b.id])
  await unread(m.b.box)
  m.b.proxy.restore()
  await m.pair.waitDevice(m.b.id, d => d.link?.state === 'online', 15_000)

  // The page's own link to the master goes quiet: the far side stops by itself, a request is not left waiting.
  const quiet = await watch(m.term(KEYS.node, `agent/stream?t=${m.token}`))
  await until(() => quiet.text.includes('screen'))
  await m.a.proxy.cut('silent')
  expect(await said(await post(m.term(KEYS.node, 'shell/open')))).toEqual([504, 'master-relay-unknown', undefined])
  expect(await said(await fetch(m.term(KEYS.node, `agent/stream?t=${m.token}`)))).toEqual([
    504,
    'master-relay-timeout',
    undefined,
  ])
  await Bun.sleep(DEAD_MS)
  await unread(m.b.box)
  quiet.close()
  // Gone for good: said at once, as for every other request the master answers.
  await m.a.proxy.cut('drop')
  await until(async () => {
    const [status, error] = await said(await fetch(m.term(KEYS.master, `agent/stream?t=${m.token}`)))
    return status === 503 && error === 'node-master-offline'
  }, 15_000)
  // Nothing asked while the link was away was done later.
  expect(typed(m.b.box)).toEqual([])
  expect(m.b.box.calls().some(c => c[0] === 'tab' && c[1] === 'create')).toBe(false)
}, 90_000)

test("a terminal on another machine is the owner's at the node's own page, nobody else's", async () => {
  const tunnelPort = await unusedPort()
  const LOGIN = 'tUnNeLlOgInToKeNtUnNeLlOgInToKeNtUnNeLlOgIn'
  const m = await mesh({
    nodeCfg: id =>
      id === 'server-1'
        ? { tunnel: { on: true, host: 'ssh.example.com', user: 'boardtunnel', domain: DOMAIN, port: tunnelPort } }
        : {},
    nodeSetup: (id, box) => (id === 'server-1' ? seedAccess(box, { logins: [{ token: LOGIN }] }) : undefined),
  })
  const input = { session: CODEX, steps: [{ text: 'x' }] }
  const before = m.b.proxy.requests.length
  // The node's page alone has its token, sends the header, and is of this origin.
  for (const path of ['agent/stream', 'agent/stream?t=nope'])
    expect(await said(await fetch(m.term(KEYS.node, path)))).toEqual([403, 'token', undefined])
  expect(await said(await post(m.term(KEYS.node, 'agent/input'), input, { 'x-board': '' }))).toEqual([
    403,
    'header',
    undefined,
  ])
  expect(await said(await post(m.term(KEYS.node, 'shell/open'), {}, { origin: 'http://evil.example' }))).toEqual([
    403,
    'origin',
    undefined,
  ])
  // A session of the node reads other machines' cards, never a terminal of theirs.
  const session = { 'x-board-session': 's-server-1' }
  for (const res of [
    await fetch(m.term(KEYS.node, `agent/stream?t=${m.token}`), { headers: session }),
    await fetch(m.term(KEYS.master, `agent/stream?t=${m.token}`), { headers: session }),
    await post(m.term(KEYS.node, 'agent/input'), input, session),
    await post(m.term(KEYS.master, 'shell/open'), {}, session),
  ])
    expect(await said(res)).toEqual([403, 'master-relay-session-terminal', undefined])
  // Through the node's tunnel, signed in: refused on the node, as every other request of the relay's.
  const caddy = viaCaddy(`http://127.0.0.1:${tunnelPort}`, `${LOGIN_COOKIE}=${LOGIN}`)
  await until(async () => (await caddy.get('/api/hello').catch(() => null))?.status === 200, 10_000)
  const phone = (key: string, rest: string): string => `/api/term/${encodeURIComponent(key)}/${rest}`
  for (const key of [KEYS.node, KEYS.master])
    for (const res of [
      await caddy.get(phone(key, `agent/stream?t=${m.token}`)),
      await caddy.post(phone(key, 'shell/open'), {}),
      await caddy.post(phone(key, 'agent/input'), input),
    ])
      expect(await said(res)).toEqual([403, 'master-relay-remote', undefined])
  // "Open in herdr" acts on the other machine's screen: not asked of the master at all.
  expect((await post(m.term(KEYS.node, 'shell/focus'))).status).toBe(404)
  expect(m.b.proxy.requests.slice(before).filter(r => r.includes('/api/term/'))).toEqual([])
  expect([...typed(m.b.box), ...typed(m.pair.master.box)]).toEqual([])

  // Turned off by the master's owner, which is written into its config.json: an open terminal ends, a
  // new one is refused.
  const dir = join(m.pair.master.box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(m.pair.masterConfig))
  const set = (body: unknown): Promise<Response> => post(`${m.pair.master.url}/api/nodes`, body)
  const open = await watch(m.term(KEYS.node, `agent/stream?t=${m.token}`))
  await until(() => open.text.includes('screen'))
  expect((await set({ op: 'set', id: m.a.id, owner: false })).status).toBe(200)
  await until(() => open.ended, 10_000)
  await unread(m.b.box)
  expect(await said(await post(m.term(KEYS.master, 'shell/open')))).toEqual([403, 'master-relay-owner', undefined])
  expect((await set({ op: 'set', id: m.a.id, owner: true })).status).toBe(200)

  // Revoked: the same, for good.
  const last = await watch(m.term(KEYS.master, `agent/stream?t=${m.token}`))
  expect(last.status).toBe(200)
  await until(() => last.text.includes('the master screen'))
  expect((await set({ op: 'revoke', id: m.a.id, sleep: false })).status).toBe(200)
  await until(() => last.ended, 10_000)
  await unread(m.pair.master.box)
  expect((await post(m.term(KEYS.master, 'shell/open'))).status).toBeGreaterThanOrEqual(400)
  expect(typed(m.pair.master.box)).toEqual([])
}, 90_000)

test('a phone: refused through the node, as before on the master', async () => {
  const LOGIN = 'tUnNeLlOgInToKeNtUnNeLlOgInToKeNtUnNeLlOgIn'
  const [tailnetPort, tunnelPort] = [await unusedPort(), await unusedPort()]
  const tailscale = {
    'status --json': {
      text: JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'box.tail0.ts.net.', OS: 'linux', UserID: 1, TailscaleIPs: ['127.0.0.1'], Online: true },
        Peer: {},
        User: { '1': { LoginName: 'me@example.com' } },
      }),
    },
    'whois --json 127.0.0.1': {
      text: JSON.stringify({
        Node: { StableID: 'nPhone', ComputedName: 'phone', Hostinfo: { OS: 'android' } },
        UserProfile: { LoginName: 'me@example.com' },
      }),
    },
  }
  const m = await mesh(
    {
      nodeCfg: (id, box) => {
        if (id !== 'server-1') return {}
        // The fake herdr answers as `tailscale` too.
        box.env.TAILSCALE_BIN_PATH = box.env.HERDR_BIN_PATH as string
        box.state(tailscale)
        return { remote: { on: true, port: tailnetPort } }
      },
      masterCfg: {
        tunnel: { on: true, host: 'ssh.example.com', user: 'boardtunnel', domain: DOMAIN, port: tunnelPort },
      },
      masterSetup: box => seedAccess(box, { logins: [{ token: LOGIN }] }),
    },
    tailscale,
  )
  const input = { session: CODEX, steps: [{ text: 'x' }] }

  // Paired over the node's Tailscale: its board, and no terminal of another machine.
  const tailnet = `http://127.0.0.1:${tailnetPort}`
  await until(async () => (await fetch(`${tailnet}/api/hello`).catch(() => null))?.status === 200, 10_000)
  const { id } = (await (await post(`${tailnet}/api/remote/pair`, { name: 'phone' })).json()) as { id: string }
  expect((await post(`${m.a.url}/api/remote`, { op: 'approve', id })).status).toBe(200)
  const { token } = (await (await fetch(`${tailnet}/api/remote/pair/${id}`)).json()) as { token: string }
  const paired = { authorization: `Bearer ${token}` }
  expect((await fetch(`${tailnet}/api/board`, { headers: paired })).status).toBe(200)
  for (const key of [KEYS.node, KEYS.master]) {
    const at = `${tailnet}/api/term/${encodeURIComponent(key)}`
    for (const res of [
      await fetch(`${at}/agent/stream?t=${m.token}`, { headers: paired }),
      await post(`${at}/shell/open`, {}, paired),
      await post(`${at}/agent/input`, input, paired),
    ])
      expect(await said(res)).toEqual([403, 'master-relay-remote', undefined])
  }
  expect([...typed(m.b.box), ...typed(m.pair.master.box)]).toEqual([])

  // On the master: its page, and a phone signed in through its tunnel.
  const master = (await board(m.pair.master.url)).fsToken
  const path = `/api/term/${encodeURIComponent(KEYS.node)}`
  const page = await watch(`${m.pair.master.url}${path}/agent/stream?t=${master}`)
  await until(() => page.text.includes('the second node screen'))
  page.close()
  const caddy = viaCaddy(`http://127.0.0.1:${tunnelPort}`, `${LOGIN_COOKIE}=${LOGIN}`)
  await until(async () => (await caddy.get('/api/hello').catch(() => null))?.status === 200, 10_000)
  const stream = await caddy.get(`${path}/agent/stream?t=${master}`)
  expect(stream.status).toBe(200)
  await stream.body?.cancel()
  expect((await caddy.post(`${path}/agent/input`, input)).status).toBe(200)
  expect(typed(m.b.box)).toEqual([['send-text', 'w1:p1', 'x']])
}, 90_000)

test('the terminal turned off: on the master for every node, on a node for its own page', async () => {
  for (const off of [{ masterCfg: { terminal: false } }, { nodeCfg: () => ({ terminal: false }) }]) {
    const m = await mesh(off)
    for (const key of [KEYS.node, KEYS.master])
      for (const res of [
        await fetch(m.term(key, `agent/stream?t=${m.token}`)),
        await post(m.term(key, 'shell/open')),
        await post(m.term(key, 'agent/input'), { session: CODEX, steps: [{ text: 'x' }] }),
      ])
        expect(await said(res)).toEqual([404, expect.stringContaining('The terminal is off'), undefined])
    expect([...typed(m.b.box), ...typed(m.pair.master.box)]).toEqual([])
  }
}, 90_000)
