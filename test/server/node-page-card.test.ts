// What the page does with a session's files, tasks and secret form (#1573), on a node's own page. A
// master and two nodes, each a real board with a fake herdr and a home of its own, the owner on the
// first node's page, a session on each machine:
// - its files are read, shown, downloaded and sent where that session runs. On main the node looked
//   each path up on its own disk, whose file was another one or none, and kept the upload;
// - a task goes on that session's card, a secret into that machine's sink and nowhere else. On main
//   both were 404;
// - what names the node's own session, or none, stays there, as before;
// - a session of the node is refused, and so is a file asked for without the page's token, or one of the
//   board's own;
// - a file that breaks off on the way ends in an error, on the master's page too, and never looks whole;
// - the other machine or the master away: one refusal that names it, and nothing from this disk.
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MAX_UPLOAD } from '../../src/core/upload-name.ts'
import { type FakePane, nodePair, type Pair, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const HEAD = '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e'
const ANNA = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const BEN = '0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const HEADERS = { 'content-type': 'application/json', 'x-board': '1' }
const SINKS = {
  wss: {
    kind: 'file',
    title: 'Web services login',
    path: '~/.wss_netrc',
    format: 'netrc',
    template: 'machine ws.example.com login me password {{token}}\n',
  },
}
// Over what a relayed answer may be when it is not streamed (4 MB).
const LONG = Buffer.alloc(5 * 1024 * 1024 + 17, 'long clip ')

interface Card {
  key: string
  todos?: { text: string }[]
  secrets?: { id: string; fingerprint: string }[]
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

const home = (box: Sandbox): string => box.env.HOME as string

/** The same paths on every machine, each with a content of its own. */
function files(box: Sandbox, who: string): void {
  writeFileSync(join(home(box), 'notes.txt'), `notes of ${who}`)
  writeFileSync(join(home(box), 'report.html'), `<p>report of ${who}</p>`)
  writeFileSync(join(home(box), 'clip.mp4'), `0123456789 ${who}`)
  writeFileSync(join(home(box), 'long.mp4'), Buffer.concat([Buffer.from(who), LONG]))
}

function configOnDisk(box: Sandbox, cfg: Record<string, unknown>): void {
  const path = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')
  mkdirSync(dirname(path), { recursive: true })
  // Port 9: its `board` command reaches no real board.
  writeFileSync(path, JSON.stringify({ language: 'en', port: 9, ...cfg }))
}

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
const tokenOf = async (url: string): Promise<string> =>
  ((await (await fetch(`${url}/api/board`)).json()) as { fsToken: string }).fsToken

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
  const cfg = { todos: true, wakeUrl: '', secrets: { sinks: SINKS } }
  const pair = await nodePair({
    count: 2,
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: cfg,
    nodeCfg: () => cfg,
    masterPanes: box => [paneOf(HEAD, box)],
    panes: (id, box) => [paneOf(id === 'server-1' ? ANNA : BEN, box)],
    masterSetup: box => files(box, 'laptop'),
    nodeSetup: (id, box) => files(box, id),
  })
  const [a, b] = pair.nodes as [PairNode, PairNode]
  const own: Machine = { name: ANNA, key: ANNA, who: 'server-1', box: a.box }
  const far: Machine[] = [
    { name: `@laptop:${HEAD}`, key: HEAD, who: 'laptop', box: pair.master.box },
    { name: `@server-2:${BEN}`, key: BEN, who: 'server-2', box: b.box },
  ]
  for (const m of [own, ...far]) configOnDisk(m.box, { secrets: { sinks: SINKS } })
  for (const n of [a, b]) await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
  await until("the node's page has the three cards", async () => {
    const keys = (await cards(a.url)).map(i => i.key)
    return [own, ...far].every(m => keys.includes(m.name))
  })
  return { pair, page: a.url, far, own, all: [own, ...far] }
}

test("a node's page reads, shows, downloads and sends files where the session runs", async () => {
  const { page, far, own, all } = await threeMachines()
  const t = await tokenOf(page)
  const q = (name: string): string => `key=${encodeURIComponent(name)}`

  for (const m of all) {
    const at = { who: m.who }
    const stat = await post(`${page}/api/fs/stat`, { key: m.name, paths: ['~/notes.txt', '~/none.txt'] })
    expect({ ...at, items: stat.body.items }).toMatchObject({
      ...at,
      items: [
        { path: join(home(m.box), 'notes.txt'), exists: true },
        { path: join(home(m.box), 'none.txt'), exists: false },
      ],
    })
    const look = await post(`${page}/api/fs/preview`, { key: m.name, path: '~/notes.txt' })
    expect({ ...at, text: look.body.text }).toEqual({ ...at, text: `notes of ${m.who}` })

    // A page of its own in the quick look: the ticket, then the frame, which sends no header.
    const { ticket } = (await post(`${page}/api/fs/html`, { key: m.name, path: '~/report.html' })).body
    const frame = await fetch(`${page}/api/fs/html?ticket=${ticket}${m === own ? '' : `&${q(m.name)}`}`)
    expect({ ...at, status: frame.status, html: await frame.text() }).toEqual({
      ...at,
      status: 200,
      html: `<p>report of ${m.who}</p>`,
    })
    expect(frame.headers.get('content-security-policy')).toContain('sandbox allow-scripts')

    // A piece of a video, as the player asks for it.
    const part = await fetch(`${page}/api/fs/raw?${q(m.name)}&path=${encodeURIComponent('~/clip.mp4')}&t=${t}`, {
      headers: { range: 'bytes=11-' },
    })
    const size = 11 + m.who.length
    expect({ ...at, status: part.status, range: part.headers.get('content-range'), text: await part.text() }).toEqual({
      ...at,
      status: 206,
      range: `bytes 11-${size - 1}/${size}`,
      text: m.who,
    })

    // Saved whole, past what an answer that is not streamed may be.
    const load = await fetch(`${page}/api/fs/download?${q(m.name)}&path=${encodeURIComponent('~/long.mp4')}&t=${t}`)
    expect(load.headers.get('content-disposition')).toContain('long.mp4')
    const got = createHash('sha256')
      .update(await load.bytes())
      .digest('hex')
    const want = createHash('sha256')
      .update(readFileSync(join(home(m.box), 'long.mp4')))
      .digest('hex')
    expect({ ...at, status: load.status, got }).toEqual({ ...at, status: 200, got: want })
    for (const kind of ['raw', 'download']) {
      const bare = await fetch(`${page}/api/fs/${kind}?${q(m.name)}&path=${encodeURIComponent('~/clip.mp4')}`)
      expect({ ...at, kind, status: bare.status }).toEqual({ ...at, kind, status: 403 })
    }

    // A file with a message: on that machine's disk, under the path its session is given.
    const up = await said(
      await fetch(`${page}/api/upload${m === own ? '' : `?${q(m.name)}`}`, {
        method: 'POST',
        headers: { 'x-board': '1', 'x-filename': encodeURIComponent(`для ${m.who}.txt`) },
        body: `sent to ${m.who}`,
      }),
    )
    expect({ ...at, status: up.status }).toEqual({ ...at, status: 200 })
    const path = String(up.body.path)
    expect(path.startsWith(join(stateFolder(m.box), 'uploads'))).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(`sent to ${m.who}`)
    const shown = await fetch(`${page}${up.body.url}${m === own ? '' : `?${q(m.name)}`}`)
    expect({ ...at, text: await shown.text() }).toEqual({ ...at, text: `sent to ${m.who}` })
  }
  // Each machine has its own one, and only that.
  for (const m of all) expect({ who: m.who, files: kept(m.box).length }).toEqual({ who: m.who, files: 1 })

  // No key at all is this computer, as before.
  const bare = await post(`${page}/api/fs/preview`, { path: '~/notes.txt' })
  expect(bare.body.text).toBe('notes of server-1')

  for (const m of far) {
    // Opening acts on a screen: refused, and this computer's file of that path is not opened.
    const open = await post(`${page}/api/fs/open`, { key: m.name, path: '~/notes.txt' })
    expect({ who: m.who, status: open.status, error: open.body.error }).toEqual({
      who: m.who,
      status: 403,
      error: 'desktop',
    })
    // A session of the node gets none of it.
    const session = { 'x-board-session': ANNA }
    for (const path of ['/api/fs/stat', '/api/fs/preview', '/api/fs/html', '/api/todos'])
      expect({
        path,
        status: (await post(`${page}${path}`, { key: m.name, path: '~/notes.txt' }, session)).status,
      }).toEqual({ path, status: 403 })
    for (const path of ['/api/fs/raw', '/api/fs/download', '/uploads/2026-01-02/a.txt']) {
      const res = await said(
        await fetch(`${page}${path}?${q(m.name)}&path=${encodeURIComponent('~/clip.mp4')}&t=${t}`, {
          headers: session,
        }),
      )
      expect({ path, status: res.status, error: res.body.error }).toEqual({
        path,
        status: 403,
        error: 'master-relay-session-file',
      })
    }
    // Too big: this board's own words, and nothing kept there.
    const big = await said(
      await fetch(`${page}/api/upload?${q(m.name)}`, {
        method: 'POST',
        headers: { 'x-board': '1', 'x-filename': 'big.txt' },
        body: new Uint8Array(MAX_UPLOAD + 1),
      }),
    )
    expect({ who: m.who, ...big }).toMatchObject({
      who: m.who,
      status: 413,
      body: { error: expect.stringContaining('30') },
    })
    expect(kept(m.box)).toHaveLength(1)
  }
}, 90_000)

test("the board's own files are none of a node's page: refused on every machine, as through the tunnel", async () => {
  const { page, far } = await threeMachines()
  const t = await tokenOf(page)
  for (const m of far) {
    const config = join(m.box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
    const state = stateFolder(m.box)
    const own = [
      join(config, 'config.json'),
      join(config, 'work.env'),
      join(state, 'nodes', 'kept.json'),
      join(state, 'clip.mp4'),
    ]
    for (const path of own.slice(1)) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'the board keeps this')
    }
    for (const path of own) {
      const at = { who: m.who, path }
      const q = `key=${encodeURIComponent(m.name)}&path=${encodeURIComponent(path)}&t=${t}`
      const got = await Promise.all([
        post(`${page}/api/fs/preview`, { key: m.name, path }),
        post(`${page}/api/fs/html`, { key: m.name, path }),
        fetch(`${page}/api/fs/download?${q}`).then(said),
        fetch(`${page}/api/fs/raw?${q}`).then(said),
        fetch(`${page}/api/fs/raw?${q}`, { headers: { range: 'bytes=0-3' } }).then(said),
      ])
      expect({ ...at, status: got.map(g => g.status) }).toEqual({ ...at, status: [403, 403, 403, 403, 403] })
      expect(JSON.stringify(got)).not.toContain('keeps this')
      // As through the tunnel, such a file is not there for the page: no link to it.
      const stat = await post(`${page}/api/fs/stat`, { key: m.name, paths: [path] })
      expect({ ...at, items: stat.body.items }).toMatchObject({ ...at, items: [{ exists: false }] })
    }
    const other = await post(`${page}/api/fs/preview`, { key: m.name, path: '~/notes.txt' })
    expect({ who: m.who, text: other.body.text }).toEqual({ who: m.who, text: `notes of ${m.who}` })
  }
}, 90_000)

test('a file that breaks off between the master and the other node never looks whole, on either page', async () => {
  const { pair, page, far } = await threeMachines()
  const ben = far[1] as Machine
  const { proxy } = pair.nodes[1] as PairNode
  const file = `key=${encodeURIComponent(ben.name)}&path=${encodeURIComponent('~/long.mp4')}`
  /** The first of `answer`, and then the whole link goes. */
  const cutAfter = (first: Uint8Array, type: string): Response => {
    let sent = false
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          if (!sent) {
            sent = true
            c.enqueue(first)
            return
          }
          await Bun.sleep(100)
          await proxy.cut('drop')
        },
      }),
      { headers: { 'content-type': type } },
    )
  }
  for (const url of [page, pair.master.url]) {
    const t = await tokenOf(url)
    const load = (): Promise<Response> => fetch(`${url}/api/fs/download?${file}&t=${t}`)
    for (const kind of ['download', 'stream'] as const) {
      proxy.intercept = async (_method, path) =>
        path === '/api/fs/download'
          ? cutAfter(new Uint8Array(LONG.subarray(0, 1024 * 1024)), 'application/octet-stream')
          : path.endsWith('/agent/stream')
            ? cutAfter(new TextEncoder().encode('data: {"t":"frame"}\n\n'), 'text/event-stream')
            : null
      const res =
        kind === 'download'
          ? await load()
          : await fetch(`${url}/api/term/${encodeURIComponent(ben.name)}/agent/stream?t=${t}`)
      const end = await res.text().then(
        x => `ended after ${x.length}`,
        () => 'broke off',
      )
      // An event stream just ends: its page opens it again.
      expect([url === page, kind, res.status, end]).toEqual([
        url === page,
        kind,
        200,
        kind === 'download' ? 'broke off' : 'ended after 21',
      ])
      proxy.intercept = null
      proxy.restore()
      await pair.waitDevice('server-2', d => d.link?.state === 'online', 15_000)
    }
    // One the page gives up on leaves nothing behind: the next comes whole.
    await (await load()).body?.cancel()
    const whole = await until('the file again', async () => {
      const res = await load()
      return res.ok && (await res.bytes())
    })
    expect(whole.byteLength).toBe('server-2'.length + LONG.byteLength)
  }
}, 90_000)

test("a node's page pins a task and answers a secret form on another machine's card, there and nowhere else", async () => {
  const { pair, page, far, all } = await threeMachines()
  for (const m of all) {
    const added = await post(`${page}/api/todos`, { key: m.name, op: 'add', text: `task for ${m.who}`, owner: 'agent' })
    expect({ who: m.who, status: added.status, ok: added.body.ok }).toEqual({ who: m.who, status: 200, ok: true })
    await until(`the task on ${m.name}`, async () =>
      (await cards(page)).find(i => i.key === m.name)?.todos?.some(x => x.text === `task for ${m.who}`),
    )
  }
  for (const m of all)
    expect({ who: m.who, on: holding(m.box.cards, 'task for ') }).toEqual({ who: m.who, on: [`${m.key}.json`] })

  for (const m of all) {
    const canary = `canary-${m.who}-9Qx!y4Lm`
    const asked = await m.box.run('cli', {
      args: ['secret', 'request', '--title', 'Login', '--sink', 'wss', '--field', 'token', '--no-wait'],
      env: { CLAUDE_CODE_SESSION_ID: m.key },
    }).exited
    const id = /pending · ([0-9a-f]{12}) · wss/.exec(asked.stdout)?.[1] ?? ''
    expect(id, `${asked.stdout}${asked.stderr}`).toMatch(/^[0-9a-f]{12}$/)
    const form = await until(`the form on ${m.name}`, async () =>
      (await cards(page)).find(i => i.key === m.name)?.secrets?.find(s => s.id === id),
    )
    const wrote = await post(`${page}/api/secret/${id}`, {
      op: 'submit',
      values: { token: canary },
      fingerprint: form.fingerprint,
    })
    const file = join(home(m.box), '.wss_netrc')
    expect({ who: m.who, ...wrote }).toEqual({ who: m.who, status: 200, body: { ok: true, target: file } })
    expect(readFileSync(file, 'utf8')).toContain(canary)
    // In that one file of that one machine: no other file, no log, no payload has it.
    for (const other of all) {
      const found = holding(other.box.dir, canary).map(n => join(other.box.dir, n))
      expect({ at: other.who, found }).toEqual({ at: other.who, found: other === m ? [file] : [] })
    }
    for (const proc of [pair.master.proc, ...pair.nodes.map(n => n.proc)])
      expect(proc.messages.map(x => JSON.stringify(x)).join('\n')).not.toContain(canary)
    for (const url of [pair.master.url, ...pair.nodes.map(n => n.url)])
      expect(await (await fetch(`${url}/api/board`)).text()).not.toContain(canary)
  }

  // A form nobody has stays with this board, which says so; a session's word for the owner's is refused.
  const [first] = far
  expect((await post(`${page}/api/secret/0123456789ab`, { op: 'decline' })).status).toBe(404)
  const asked = await (first as Machine).box.run('cli', {
    args: ['secret', 'request', '--title', 'Login', '--sink', 'wss', '--field', 'token', '--no-wait'],
    env: { CLAUDE_CODE_SESSION_ID: (first as Machine).key },
  }).exited
  const id = /pending · ([0-9a-f]{12}) · wss/.exec(asked.stdout)?.[1] ?? ''
  await until('the second form', async () => (await cards(page)).some(i => i.secrets?.some(s => s.id === id)))
  expect((await post(`${page}/api/secret/${id}`, { op: 'decline' }, { 'x-board-session': ANNA })).status).toBe(403)
  expect((await post(`${page}/api/secret/${id}`, { op: 'decline' })).status).toBe(200)
}, 90_000)

test('the other machine or the master away: a refusal that says so, and nothing from this disk', async () => {
  const { pair, page, far } = await threeMachines()
  const t = await tokenOf(page)
  const [head, ben] = far as [Machine, Machine]
  const asks = (name: string): Promise<Said>[] => {
    const q = `key=${encodeURIComponent(name)}`
    const path = encodeURIComponent('~/clip.mp4')
    return [
      post(`${page}/api/fs/stat`, { key: name, paths: ['~/notes.txt'] }),
      post(`${page}/api/fs/preview`, { key: name, path: '~/notes.txt' }),
      post(`${page}/api/fs/html`, { key: name, path: '~/report.html' }),
      post(`${page}/api/todos`, { key: name, op: 'add', text: 'lost', owner: 'user' }),
      fetch(`${page}/api/fs/raw?${q}&path=${path}&t=${t}`).then(said),
      fetch(`${page}/api/fs/download?${q}&path=${path}&t=${t}`).then(said),
      fetch(`${page}/api/upload?${q}`, {
        method: 'POST',
        headers: { 'x-board': '1', 'x-filename': 'a.txt' },
        body: 'x',
      }).then(said),
    ]
  }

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
