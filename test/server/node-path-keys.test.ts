// Which key a path may name on another machine (core/node-proxy.ts keyedPath): the prefix once, then
// a key of that machine's own. A prefix again, or a key of dots, is no key: refused from a node's
// page, for a session of the node and on the master's page, with nothing asked of the machine named.
// A master and two nodes as sandbox boards (test/support/node-pair.ts), a session on each.
// The key of a pi session on Windows is its file, with backslashes (#1485): it opens from a node's page,
// its card and its terminal, and no other path with a backslash gets through, asked byte by byte.
import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import { staysPath } from '../../src/core/node-proxy.ts'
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

/** What reached a pane there; not the board's own look at an idle Claude's (services/resume-dialog.ts, `--source visible`). */
const touched = (box: Sandbox): string[][] =>
  box.calls().filter(c => c[0] === 'pane' && /^(?:read|send-)/.test(c[1] ?? '') && !c.includes('visible'))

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

/** A request line as it is written, with no URL parser before it: the status and the body. */
function raw(url: string, method: string, path: string, headers: Record<string, string>): Promise<[number, string]> {
  const { hostname, port } = new URL(url)
  const body = method === 'POST' ? JSON.stringify({ session: MASTER, steps: [{ text: 'x' }], text: 'x' }) : ''
  return new Promise((resolve, reject) => {
    let got = ''
    const socket = connect(Number(port), hostname, () =>
      socket.write(
        [
          `${method} ${path} HTTP/1.1`,
          `host: ${hostname}:${port}`,
          'connection: close',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          ...(body ? ['content-type: application/json', 'x-board: 1', `content-length: ${body.length}`] : []),
          '',
          body,
        ].join('\r\n'),
      ),
    )
    socket.setTimeout(5000, () => socket.destroy(new Error(`no answer: ${path}`)))
    socket.on('data', d => {
      got += d.toString('utf8')
    })
    socket.on('error', reject)
    socket.on('close', () => resolve([Number(got.split(' ')[1]), got]))
  })
}

test("a Windows pi session opens from a node's page, card and terminal; no other backslash gets through (#1485)", async () => {
  const PI = 'C:\\Users\\Анна Мария\\.pi\\agent\\sessions\\--C--w--\\2026-10-20T05-10-02-695Z_01a1.jsonl'
  const MASTER_PI = 'D:\\pi\\2026-10-20T05-10-02-695Z_02b2.jsonl'
  const piPane = (box: Sandbox, file: string) => ({ ...paneOf(box, file), agent: 'pi' })
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterPanes: box => [piPane(box, MASTER_PI)],
    panes: (id, box) => [id === 'server-2' ? piPane(box, PI) : paneOf(box, 's-server-1')],
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  for (const [box, session] of [
    [b.box, PI],
    [pair.master.box, MASTER_PI],
  ] as const) {
    const pane = piPane(box, session)
    box.state({
      'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
      'pane get': { result: { pane } },
      'pane read': { text: 'the pi screen\n' },
      'pane send-text': { result: null },
      'agent get': { result: { agent: pane } },
    })
  }
  const targets = [
    { key: `@server-2:${PI}`, session: PI, box: b.box },
    { key: `@laptop:${MASTER_PI}`, session: MASTER_PI, box: pair.master.box },
  ]
  await until(async () => {
    const keys = (await board(a.url)).items.map(i => i.key)
    return targets.every(x => keys.includes(x.key))
  }, 20_000)
  const token = (await board(a.url)).fsToken
  const nodeToken = (await board(b.url)).fsToken

  for (const { key, session, box } of targets) {
    const seg = encodeURIComponent(key)
    const card = await fetch(`${a.url}/api/session/${seg}`)
    const { item } = (await card.json()) as { item?: { key: string; agent: string } }
    expect([card.status, item?.key, item?.agent]).toEqual([200, session, 'pi'])
    const ac = new AbortController()
    const screen = await fetch(`${a.url}/api/term/${seg}/agent/stream?t=${token}`, { signal: ac.signal })
    expect([key, screen.status]).toEqual([key, 200])
    const reader = screen.body?.getReader()
    let text = ''
    while (!text.includes('the pi screen')) text += new TextDecoder().decode((await reader?.read())?.value)
    ac.abort()
    const typed = await fetch(`${a.url}/api/term/${seg}/agent/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ session, steps: [{ text: 'hello' }] }),
    })
    expect([key, typed.status]).toEqual([key, 200])
    expect(touched(box).filter(c => c[1] === 'send-text')).toEqual([['pane', 'send-text', 'w1:p1', 'hello']])
  }

  // Every other spelling and every path around such a key, as it is written: from the node's page, for a
  // session of the node, and on the master's page, which asks the node itself.
  const typed = (): number => [a.box, b.box, pair.master.box].flatMap(touched).filter(c => c[1] !== 'read').length
  const before = typed()
  const asked = [a, b].map(n => n.proxy.requests.length)
  const [good, own] = targets.map(x => encodeURIComponent(x.key)) as [string, string]
  const around = (seg: string): [string, string][] => {
    const drive = seg.slice(0, seg.indexOf('%5C'))
    return [
      ['GET', `/api/session/${seg}/../../board`],
      ['GET', `/api/session/${seg}/..\\..\\board`],
      ['GET', `/api/session/${seg}/%2e%2e/%2e%2e/board`],
      ['GET', `/api/session/${seg}/..%5C..%5Cboard`],
      ['GET', `/api/session/${seg}/..%2F..%2Fboard`],
      ['GET', `/api/session/${seg}/%252e%252e/%252e%252e/board`],
      ['GET', `/api/session/${seg}%5C..%5C..%5Cboard`],
      ['GET', `/api/session/${seg}%2F..%2F..%2Fboard`],
      ['GET', `/api/session/${seg.replaceAll('%5C', '%255C')}`],
      ['GET', `/api/session/${seg.replaceAll('%', '%25')}`],
      ['GET', `/api/session/${seg.replaceAll('%5C', '%2F')}`],
      ['GET', `/api/session/${seg.replaceAll('%5C', '\\')}`],
      ['GET', `/api/session/${drive}%5C..%5C..%5Cx.jsonl`],
      ['GET', `/api/session/${drive}%5C..%2F..%2Fx.jsonl`],
      ['GET', `/api/session/${drive}%5C%2e%2e%5Cx.jsonl`],
      ['POST', `/api/term/${seg}/agent/../../../../board`],
      ['POST', `/api/term/${seg}%5C..%5C${MASTER}/agent/input`],
      ['POST', `/api/term/${seg.replaceAll('%5C', '%255C')}/agent/input`],
      ['POST', `/api/term/${seg.replaceAll('%5C', '\\')}/agent/input`],
      ['POST', `/api/term/${seg}/shell/focus`],
      ['GET', `/api/threads/${seg}`],
    ]
  }
  const masterToken = (await board(pair.master.url)).fsToken
  for (const door of [
    { url: a.url, headers: {}, here: token, paths: [...around(good), ...around(own)] },
    { url: a.url, headers: { 'x-board-session': 's-server-1' }, here: token, paths: [...around(good), ...around(own)] },
    { url: pair.master.url, headers: {}, here: masterToken, paths: around(good) },
  ])
    for (const [method, path] of [
      ...door.paths,
      // The page's one spelling is the only one the relay takes.
      ...(door.url === a.url ? [['GET', `/api/session/${good.replaceAll('%5C', '%5c')}`] as const] : []),
    ]) {
      const [status, answer] = await raw(door.url, method, path, door.headers)
      // Dot segments the listener itself folded on arrival are a plain request to that board itself.
      const here = status === 200 && answer.includes(door.here)
      expect([door.url, method, path, here || (status >= 400 && status < 500)]).toEqual([door.url, method, path, true])
      for (const other of [token, masterToken, nodeToken]) if (other !== door.here) expect(answer).not.toContain(other)
    }
  expect(typed()).toBe(before)
  // What reached a node is a path a URL holds as it is written, and no route of a session it has.
  const later = [a, b].flatMap((n, i) => n.proxy.requests.slice(asked[i])).map(r => r.replace(/^\w+ /, ''))
  expect(later.filter(p => /^\/api\/(?:board|threads)\b/.test(p))).toEqual([])
  const keyed = later.filter(p => /^\/api\/(?:session|term)\//.test(p))
  expect(keyed.filter(p => !staysPath(p))).toEqual([])
  for (const file of [PI, MASTER_PI])
    expect(
      keyed.filter(
        p =>
          p.split('/')[3] === encodeURIComponent(file) &&
          /^(?:\/\w+)*$/.test(
            p
              .split('/')
              .slice(4)
              .map(s => `/${s}`)
              .join(''),
          ),
      ),
    ).toEqual([])
}, 120_000)
