// The master proxies by key (#501, docs/design/nodes 5, 6.2, 10 item 2, 12) on running boards: a
// master and its node as sandbox boards (test/support/node-pair.ts), each with a fake herdr of its own.
// - A session action from the master reaches the node and acts on the node's fake herdr, never on the
//   master's; the key spelled `%40server-1%3A...` routes the same; the sheet's reads, a card edit, a
//   schedule edit and a reminder the master's scheduler holds for the node's card go there too.
// - Files: a chip's preview and stat, the raw bytes with the master's token outside and the node's
//   inside, an upload into the node's uploads whose path a message then carries.
// - Focusing a pane, opening a file or a link, revealing: 403 desktop for a node key, before the node.
// - The bulk routes split by device; the tunnel's refusals apply before the proxy; an offline node
//   answers 503 node-offline.
// - The terminal's stream carries the node's screen and ends when the node forgets the master; a
//   secret form's answer writes the node's sink and nothing of it is on the master.
// - Without `nodes`: the route table is the board's own, and a prefixed key is what it was there.
import { describe, expect, onTestFinished, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceStore, createNodeStore } from '../../src/adapters/node-store.ts'
import { LOGIN_COOKIE } from '../../src/core/access.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { Item } from '../../src/core/types.ts'
import { HTML_CSP } from '../../src/server/routes/fs.ts'
import { serveBoard, unusedPort } from '../support/board-server.ts'
import { fakeMokutabBridge } from '../support/fake-mokutab-bridge.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type FakePane, nodePair, PAIR_ENV } from '../support/node-pair.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { routeTable, seedAccess, stateFolder, viaCaddy } from '../support/tunnel-board.ts'

const K = '@server-1:pane-p'
/** A login cookie's token: 43 characters of base64url. */
const LOGIN = 'tUnNeLlOgInToKeNtUnNeLlOgInToKeNtUnNeLlOgIn'
const SID = '5e1f0c2e-5b7a-4c39-9e1d-2a6b8c0f4e22'

const codexPane = (box: Sandbox, id: string): FakePane => ({
  pane_id: id,
  agent: 'codex',
  agent_status: 'idle',
  cwd: box.dir,
})

/** A fake herdr whose panes take a prompt and show a screen. */
function herdrOf(box: Sandbox, panes: FakePane[], agentStatus = 'idle'): void {
  const first = panes[0]
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    ...(first && { 'pane get': { result: { pane: first } } }),
    'agent get': { result: { agent: { agent: first?.agent ?? 'codex', agent_status: agentStatus } } },
    'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
    'agent prompt': { result: {} },
    'pane read': { text: 'PS> the node screen\n' },
  })
}

/** What the node's door was asked since `from`, without the link's own status, stream and master-relay calls. */
const askedSince = (requests: string[], from: number): string[] =>
  requests
    .slice(from)
    .filter(
      r =>
        r !== 'GET /api/node/status' &&
        r !== 'GET /api/events' &&
        r !== 'GET /api/hello' &&
        !/^(GET|POST) \/api\/node\/master-relay(\/|$)/.test(r),
    )

const prompts = (box: Sandbox): string[][] => box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')

async function board(url: string): Promise<BoardPayload> {
  const res = await fetch(`${url}/api/board`)
  if (!res.ok) throw new Error(`GET /api/board: ${res.status}`)
  return (await res.json()) as BoardPayload
}

async function boardWhen(url: string, ok: (p: BoardPayload) => boolean, ms = 15_000): Promise<BoardPayload> {
  const deadline = Date.now() + ms
  for (;;) {
    const last = await board(url)
    if (ok(last)) return last
    if (Date.now() > deadline)
      throw new Error(`the payload never came to that: ${JSON.stringify(last.items.map(i => i.key))}`)
    await Bun.sleep(50)
  }
}

const keys = (p: BoardPayload): string[] => p.items.map(i => i.key)

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
    body: JSON.stringify(body),
  })
}

async function answer(res: Response): Promise<{ status: number; body: Record<string, unknown> }> {
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** A schedule entry written as the store writes one; the board's folder watch sees it. */
function entry(box: Sandbox, e: Record<string, unknown>): string {
  const dir = join(stateFolder(box), 'schedule')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${e.id}.json`)
  writeFileSync(file, JSON.stringify({ created: Date.now(), ...e }))
  return file
}

/** Every file under `dir` holding `text`. */
function holding(dir: string, text: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const path = join(dir, name)
    try {
      if (readFileSync(path).includes(text)) out.push(path)
    } catch {}
  }
  return out
}

describe('a node card through the master', () => {
  test.each(['legacy success', 'unknown', 'confirmed'])(
    'an agy node reports %s',
    async mode => {
      const pair = await nodePair({
        panes: (_id, box) => [{ ...codexPane(box, 'p'), agent: 'agy', agent_session: { value: SID } }],
        masterEnv: { BOARD_AGY_SETTLE_MS: '450' },
        masterCfg: { scheduleTickSec: 0.2 },
      })
      const [node] = pair.nodes
      if (!node) throw new Error('no node')
      herdrOf(pair.master.box, [])
      const key = `@${node.id}:${SID}`
      await boardWhen(pair.master.url, board => keys(board).includes(key))
      let attempts = 0
      node.proxy.intercept = async (method, path) => {
        if (method !== 'POST' || !path.endsWith('/message')) return null
        attempts++
        return mode === 'unknown'
          ? Response.json({ ok: false, deliveryUnknown: true }, { status: 409 })
          : Response.json({ ok: true, ...(mode === 'confirmed' && { agyDeliveryConfirmed: true }) })
      }
      entry(pair.master.box, { id: 'affe04', key, text: 'check', next: Date.now() - 1000 })
      const log = join(stateFolder(pair.master.box), 'schedule', 'log.jsonl')
      await until(() => attempts > 1 || (existsSync(log) && readFileSync(log, 'utf8').includes('affe04')))
      expect(attempts).toBe(1)
      expect(JSON.parse(readFileSync(log, 'utf8').trim()).result).toBe(mode === 'unknown' ? 'delivery-unknown' : 'sent')
    },
    30_000,
  )

  test('a legacy Codex node success without a submission receipt stays visible on the master', async () => {
    const pair = await nodePair({
      panes: (_id, box) => [codexPane(box, 'p')],
      masterCfg: { scheduleTickSec: 0.2 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    herdrOf(pair.master.box, [])
    await boardWhen(pair.master.url, board => keys(board).includes(K))
    let attempts = 0
    node.proxy.intercept = async (method, path) => {
      if (method !== 'POST' || !path.endsWith('/message')) return null
      attempts++
      return Response.json({ ok: true })
    }
    const held = entry(pair.master.box, { id: 'd1d2d4', key: K, text: 'unconfirmed', next: Date.now() - 1000 })
    await until(() => attempts >= 1)
    await Bun.sleep(850)
    expect(JSON.parse(readFileSync(held, 'utf8')).why).toBe('delivery-unknown')
    expect(attempts).toBe(1)
    expect(prompts(node.box)).toEqual([])
  }, 30_000)

  test.each(['this version', 'an older one'] as const)(
    'a delivery to a node Codex not seen in time is looked for by the node (%s, #1151)',
    async version => {
      const rollouts = join('sessions', '2026', '12', '20')
      const codexHome = mkdtempSync(join(tmpdir(), 'node-codex-'))
      onTestFinished(() => rmSync(codexHome, { recursive: true, force: true }))
      const pane = (box: Sandbox): FakePane => ({ ...codexPane(box, 'p'), agent_session: { value: SID } })
      const pair = await nodePair({
        panes: (_id, box) => [pane(box)],
        masterCfg: { scheduleTickSec: 0.2 },
        masterEnv: { BOARD_CODEX_SETTLE_MS: version === 'this version' ? '20000' : '1500' },
        nodeEnv: () => ({ CODEX_HOME: codexHome }),
      })
      const [node] = pair.nodes
      if (!node) throw new Error('no node')
      herdrOf(pair.master.box, [])
      const key = `@server-1:${SID}`
      await boardWhen(pair.master.url, board => keys(board).includes(key))
      let typed = 0
      let typedAt = 0
      let asked = 0
      node.proxy.intercept = async (method, path) => {
        // The node's board did not see it in time, and says so.
        if (method === 'POST' && path.endsWith('/message')) {
          typed++
          typedAt = Date.now()
          return Response.json({ ok: false, deliveryUnknown: true, error: 'unconfirmed' }, { status: 409 })
        }
        if (!path.endsWith('/codex-delivery-receipt')) return null
        asked++
        if (version === 'an older one') return Response.json({ error: 'not found' }, { status: 404 })
        // A slow way to the node: its "so long ago" is that much off when it gets there.
        await new Promise(resolve => setTimeout(resolve, 700))
        return null
      }
      const held = entry(pair.master.box, { id: 'd1d2d5', key, text: 'late.\n\nVery', next: Date.now() - 1000 })
      await until(() => asked >= 2)
      expect(JSON.parse(readFileSync(held, 'utf8')).why).toBe('delivery-unknown')
      if (version === 'this version') {
        mkdirSync(join(codexHome, rollouts), { recursive: true })
        const line = {
          timestamp: new Date(typedAt + 100).toISOString(),
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '[board reminder] late.Very' }],
          },
        }
        writeFileSync(
          join(codexHome, rollouts, `rollout-2026-12-20T09-00-00-${SID}.jsonl`),
          `${JSON.stringify({ type: 'session_meta', payload: { id: SID, cwd: node.box.dir } })}\n${JSON.stringify(line)}\n`,
        )
      }
      await until(() => !existsSync(held))
      const log = readFileSync(join(stateFolder(pair.master.box), 'schedule', 'log.jsonl'), 'utf8')
      expect(
        log
          .trim()
          .split('\n')
          .map(l => JSON.parse(l).result),
      ).toEqual([version === 'this version' ? 'sent' : 'delivery-unknown'])
      expect(typed).toBe(1)
      expect(prompts(node.box)).toEqual([])
    },
    40_000,
  )

  describe('a message for a Codex of a node that had no session id yet (#1407)', () => {
    /** A node whose pane p holds Codex as process 11 of terminal term_1, with its session and rollout by now. */
    async function named(masterEnv: Record<string, string> = {}) {
      const codexHome = mkdtempSync(join(tmpdir(), 'node-codex-'))
      onTestFinished(() => rmSync(codexHome, { recursive: true, force: true }))
      const folder = join(codexHome, 'sessions', '2026', '12', '20')
      const rollout = join(folder, `rollout-2026-12-20T09-00-00-${SID}.jsonl`)
      mkdirSync(folder, { recursive: true })
      writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: SID, cwd: codexHome } })}\n`)
      const pane = (box: Sandbox): FakePane =>
        ({ ...codexPane(box, 'p'), terminal_id: 'term_1', agent_session: { value: SID } }) as FakePane
      const pair = await nodePair({
        panes: (_id, box) => [pane(box)],
        masterCfg: { scheduleTickSec: 0.2 },
        masterEnv,
        nodeEnv: () => ({ CODEX_HOME: codexHome }),
      })
      const [node] = pair.nodes
      if (!node) throw new Error('no node')
      const p = pane(node.box)
      node.box.state({
        'api snapshot': { result: { snapshot: { panes: [p], tabs: [], workspaces: [] } } },
        'pane get': { result: { pane: p } },
        'pane process-info': {
          result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex'] }] } },
        },
        'agent get': { result: { agent: p } },
        'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
        'agent prompt': { result: {} },
      })
      const box = pair.master.box
      herdrOf(box, [])
      await boardWhen(pair.master.url, board => keys(board).includes(`@server-1:${SID}`))
      const from = { key: 'pane-m', name: 'atlas' }
      const queue = (e: Record<string, unknown>): string =>
        entry(box, {
          id: 'e1e2e3',
          key: K,
          name: 'Fresh',
          text: 'go on',
          by: 'agent',
          from,
          next: Date.now() - 1000,
          ...e,
        })
      const said = (text: string): void =>
        appendFileSync(
          rollout,
          `${JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
          })}\n`,
        )
      const schedule = join(stateFolder(box), 'schedule')
      const log = (): Record<string, unknown>[] =>
        existsSync(join(schedule, 'log.jsonl'))
          ? readFileSync(join(schedule, 'log.jsonl'), 'utf8')
              .trim()
              .split('\n')
              .map(l => JSON.parse(l))
          : []
      /** The entry is gone and its line is in the log, which the board writes after it (#1501). */
      const logged = (file: string): Promise<void> => until(() => !existsSync(file) && log().length > 0, 15_000)
      /** The lines the board wrote to the sender. */
      const told = (): string[] =>
        readdirSync(schedule)
          .filter(f => /^[\da-f]{6}\.json$/.test(f))
          .map(f => JSON.parse(readFileSync(join(schedule, f), 'utf8')))
          .filter(e => e.key === from.key)
          .map(e => e.text)
      return { node, queue, said, log, logged, told }
    }

    test.each([
      ['', {}],
      [', held while the node was away', { why: 'node-offline', pendingSince: 1 }],
    ])(
      'goes on to the session that same Codex got since%s',
      async (_name, state) => {
        const { node, queue, said, log, logged, told } = await named()
        const file = queue({ codexRun: '7,11@term_1', ...state })
        await until(() => prompts(node.box).length === 1, 15_000)
        const text = String(prompts(node.box)[0]?.[3])
        expect(prompts(node.box)[0]?.[2]).toBe('p')
        expect(text).toContain('go on')
        const followed = JSON.parse(readFileSync(file, 'utf8'))
        expect(followed.key).toBe(`@server-1:${SID}`)
        expect(followed).not.toHaveProperty('codexRun')
        said(text)
        await logged(file)
        expect(log()).toMatchObject([{ id: 'e1e2e3', key: `@server-1:${SID}`, result: 'sent' }])
        expect(prompts(node.box)).toHaveLength(1)
        expect(told()).toEqual([])
      },
      40_000,
    )

    test('is not typed into another Codex that has the pane now, and its sender is told', async () => {
      const { node, queue, log, logged, told } = await named()
      const file = queue({ codexRun: '7@term_1' })
      await logged(file)
      await until(() => told().length === 1)
      expect(told()[0]).toStartWith('Your message to Fresh was not delivered')
      expect(log()).toMatchObject([{ id: 'e1e2e3', result: 'missed', why: 'gone' }])
      await Bun.sleep(600)
      expect(prompts(node.box)).toEqual([])
    }, 40_000)

    test('waits as before when an older node does not say which Codex that is', async () => {
      const { node, queue, log } = await named()
      let asked = 0
      node.proxy.intercept = async (_method, path) => {
        if (path !== '/api/node/codex-now') return null
        asked++
        return Response.json({ error: 'not found' }, { status: 404 })
      }
      const file = queue({ codexRun: '11@term_1' })
      await until(() => asked >= 2, 15_000)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ key: K, why: 'gone', codexRun: '11@term_1' })
      expect(log()).toEqual([])
      expect(prompts(node.box)).toEqual([])
    }, 40_000)

    test('typed as its first prompt and not seen in time, it is found in the session that prompt opened', async () => {
      const { node, queue, said, log, logged, told } = await named()
      const text = '[board reminder from atlas] go on'
      const codexTyped = { digest: createHash('sha256').update(text).digest('hex'), at: Date.now() - 5000 }
      said(text)
      const file = queue({ codexRun: '11@term_1', why: 'delivery-unknown', pendingSince: codexTyped.at, codexTyped })
      await logged(file)
      expect(log()).toMatchObject([{ id: 'e1e2e3', key: `@server-1:${SID}`, result: 'sent' }])
      expect(prompts(node.box)).toEqual([])
      expect(told()).toEqual([])
    }, 40_000)
  })

  test('actions, the sheet, files, uploads, schedule edits and reminders reach the node; desktop routes do not', async () => {
    const tunnelPort = await unusedPort()
    const masterWake = await fakeWake()
    const nodeWake = await fakeWake()
    const pair = await nodePair({
      panes: (_id, box) => [codexPane(box, 'p')],
      masterPanes: box => [codexPane(box, 'm')],
      nodeCfg: () => ({ wakeUrl: nodeWake.url }),
      deviceCfg: () => ({ profiles: { work: 'nodework' } }),
      masterCfg: {
        wakeUrl: masterWake.url,
        scheduleTickSec: 0.2,
        tunnel: {
          on: true,
          host: 'ssh.example.com',
          user: 'boardtunnel',
          domain: 'board.example.com',
          port: tunnelPort,
        },
      },
      masterSetup: box => seedAccess(box, { logins: [{ token: LOGIN }] }),
      env: { TEST_ROUTE_TABLE: '1' },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    const master = pair.master
    herdrOf(node.box, [codexPane(node.box, 'p')])
    herdrOf(master.box, [codexPane(master.box, 'm')])
    await boardWhen(master.url, b => keys(b).includes(K) && keys(b).includes('pane-m'))
    const at = (path: string): string => `${master.url}${path}`

    // A message, by the key encoded and as it is: typed into the node's pane, nothing into the master's.
    const encoded = await answer(
      await post(at(`/api/session/${encodeURIComponent(K)}/message`), { text: 'hello node', session: null }),
    )
    expect(encoded.status, JSON.stringify(encoded.body)).toBe(200)
    const plain = await answer(await post(at(`/api/session/${K}/message`), { text: 'plain key', session: null }))
    expect(plain.status, JSON.stringify(plain.body)).toBe(200)
    expect(prompts(node.box).map(c => c.slice(2))).toEqual([
      ['p', 'hello node'],
      ['p', 'plain key'],
    ])
    expect(prompts(master.box)).toEqual([])

    // The sheet's reads are the node's, by its own key.
    const detail = await answer(await fetch(at(`/api/session/${encodeURIComponent(K)}`)))
    expect(detail.status).toBe(200)
    expect((detail.body.item as Item).key).toBe('pane-p')
    expect((await fetch(at(`/api/session/${encodeURIComponent(K)}/history`))).status).toBe(200)
    // A card edit lands on the node's card.
    expect((await post(at(`/api/session/${encodeURIComponent(K)}/card`), { doing: 'on the node' })).status).toBe(200)
    expect(JSON.parse(readFileSync(join(node.box.cards, 'pane-p.json'), 'utf8')).doing).toBe('on the node')
    expect(holding(master.box.cards, 'on the node')).toEqual([])

    // Focusing herdr there, opening a file or a link, revealing: refused here, the node never asked.
    const before = node.proxy.requests.length
    const file = join(node.box.dir, 'notes.txt')
    writeFileSync(file, 'anna on the node')
    for (const [path, body] of [
      [`/api/session/${encodeURIComponent(K)}/focus`, {}],
      [`/api/term/${encodeURIComponent(K)}/shell/focus`, {}],
      ['/api/fs/open', { key: K, path: file }],
      ['/api/open-url', { key: K, url: 'https://example.com/' }],
      ['/api/reveal', { key: K }],
    ] as const) {
      const r = await answer(await post(at(path), body))
      expect([path, r.status, r.body.error]).toEqual([path, 403, 'desktop'])
    }
    expect(askedSince(node.proxy.requests, before)).toEqual([])

    // The caller's cookie, Authorization and Origin stay here: the node hears the link's own token.
    const leaked = await post(
      at(`/api/session/${encodeURIComponent(K)}/card`),
      { doing: 'headers' },
      { cookie: 'session=callers-cookie', authorization: 'Bearer callers-own-token-0123456789', origin: master.url },
    )
    expect(leaked.status).toBe(200)
    const sentCard = node.proxy.received.filter(r => r.request === 'POST /api/session/pane-p/card').at(-1)
    expect(sentCard?.headers.cookie).toBeUndefined()
    expect(sentCard?.headers.origin).toBeUndefined()
    expect(sentCard?.headers.authorization).toBe(`Bearer ${node.token}`)
    // A terminal's GET other than its stream is no request of the terminal's, as on this board.
    expect((await fetch(at(`/api/term/${encodeURIComponent(K)}/shell/open`))).status).toBe(405)
    // The node board's own files are none of the master's, as the master's are none of the tunnel's.
    const ownFile = join(stateFolder(node.box), 'node', 'masters.json')
    expect(existsSync(ownFile)).toBe(true)
    expect((await post(at('/api/fs/preview'), { key: K, path: ownFile })).status).toBe(403)

    // A file chip: its stat and preview are the node's.
    const preview = await answer(await post(at('/api/fs/preview'), { key: K, path: file }))
    expect(preview.status).toBe(200)
    expect(JSON.stringify(preview.body)).toContain('anna on the node')
    const stat = await answer(await post(at('/api/fs/stat'), { key: K, paths: [file] }))
    expect((stat.body.items as { exists: boolean }[])[0]?.exists).toBe(true)
    const relStat = await answer(await post(at('/api/fs/stat'), { key: K, cwd: node.box.dir, paths: ['notes.txt'] }))
    expect((relStat.body.items as { exists: boolean; path: string }[])[0]).toMatchObject({
      exists: true,
      path: file,
    })
    expect(node.proxy.requests).toContain('POST /api/fs/preview')
    expect(node.proxy.requests).toContain('POST /api/fs/stat')

    // Raw bytes: the master's token outside, the node's inside; the node's own token is no way in here.
    const pic = join(node.box.dir, 'pic.png')
    writeFileSync(pic, 'png bytes of the node')
    const outside = (await board(master.url)).fsToken
    const inside = (await board(node.url)).fsToken
    expect(outside).not.toBe(inside)
    const raw = (t: string): Promise<Response> =>
      fetch(at(`/api/fs/raw?key=${encodeURIComponent(K)}&path=${encodeURIComponent(pic)}&t=${t}`))
    const got = await raw(outside)
    expect(got.status).toBe(200)
    expect(await got.text()).toBe('png bytes of the node')
    const asked = node.proxy.requests.length
    expect((await raw(inside)).status).toBe(403)
    expect((await raw('')).status).toBe(403)
    expect(askedSince(node.proxy.requests, asked)).toEqual([])
    const download = await fetch(
      at(`/api/fs/download?key=${encodeURIComponent(K)}&path=${encodeURIComponent(pic)}&t=${outside}`),
    )
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('pic.png')
    await download.body?.cancel()

    // HTML quick look (#1006): POST mints via the node's /api/fs/preview through the door, GET serves from the master with HTML_CSP and no fs-token.
    const htmlFile = join(node.box.dir, 'report.html')
    const htmlBody = '<!doctype html><html><body><script>window.ok=1</script></body></html>'
    writeFileSync(htmlFile, htmlBody)
    const ownHtml = join(stateFolder(node.box), 'node', 'own.html')
    writeFileSync(ownHtml, '<p>secret</p>')
    expect((await post(at('/api/fs/html'), { key: K, path: ownHtml })).status).toBe(403)
    const htmlMint = await answer(await post(at('/api/fs/html'), { key: K, path: htmlFile }))
    expect(htmlMint.status, JSON.stringify(htmlMint.body)).toBe(200)
    const htmlTicket = String(htmlMint.body.ticket ?? '')
    expect(htmlTicket.length).toBeGreaterThan(0)
    const htmlRes = await fetch(at(`/api/fs/html?ticket=${encodeURIComponent(htmlTicket)}`))
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(htmlRes.headers.get('content-security-policy')).toBe(HTML_CSP)
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')
    expect(await htmlRes.text()).toBe(htmlBody)
    expect((await fetch(at(`/api/fs/html?ticket=${encodeURIComponent(htmlTicket)}`))).status).toBe(403)

    // An upload lands in the node's uploads; the message carries the node's path.
    const name = 'заметки 100%.txt'
    const up = await answer(
      await fetch(at(`/api/upload?key=${encodeURIComponent(K)}`), {
        method: 'POST',
        headers: { 'x-board': '1', 'x-filename': encodeURIComponent(name) },
        body: 'uploaded for the node',
      }),
    )
    expect(up.status, JSON.stringify(up.body)).toBe(200)
    const upPath = String(up.body.path)
    expect(upPath.startsWith(join(stateFolder(node.box), 'uploads'))).toBe(true)
    expect(readFileSync(upPath, 'utf8')).toBe('uploaded for the node')
    expect(existsSync(join(stateFolder(master.box), 'uploads'))).toBe(false)
    expect(String(up.body.url).endsWith(`?key=${encodeURIComponent(K)}`)).toBe(true)
    const fetched = await fetch(at(String(up.body.url)))
    expect(fetched.status).toBe(200)
    expect(await fetched.text()).toBe('uploaded for the node')
    const withFile = await answer(
      await post(at(`/api/session/${encodeURIComponent(K)}/message`), { text: 'see', session: null, files: [upPath] }),
    )
    expect(withFile.status, JSON.stringify(withFile.body)).toBe(200)
    expect(prompts(node.box).at(-1)?.[3]).toBe(`see\n\nFile:\n${upPath}`)

    // A schedule entry of the node's session, cancelled from the master: gone on the node.
    const nodeEntry = entry(node.box, { id: 'a1b2c3', key: 'pane-p', text: 'later', next: Date.now() + 3_600_000 })
    await boardWhen(master.url, b => b.schedules.some(e => e.id === '@server-1:a1b2c3'))
    const cancelled = await answer(await post(at('/api/schedule'), { id: '@server-1:a1b2c3', op: 'cancel' }))
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    expect(existsSync(nodeEntry)).toBe(false)

    // A scheduled Codex reminder reaches the node, where missing native identity prevents submission.
    const held = entry(master.box, { id: 'd1d2d3', key: K, text: 'from the master', next: Date.now() - 1000 })
    await until(() => String(JSON.parse(readFileSync(held, 'utf8')).why ?? '').includes('journal'), 10_000)
    expect(
      node.proxy.received.some(r => r.request.endsWith('/message') && JSON.parse(r.body).verifyDelivery === true),
    ).toBe(true)
    expect(prompts(node.box).some(c => c[3]?.includes('from the master'))).toBe(false)
    expect(prompts(master.box)).toEqual([])
    await post(at('/api/schedule'), { id: 'd1d2d3', op: 'cancel' })
    // One queued for one Codex tells the node which: the node's fake herdr knows none, so nothing is typed (#1342).
    const bound = entry(master.box, { id: 'd1d2d4', key: K, text: 'for one', codexRun: '7@t', next: Date.now() - 1000 })
    await until(
      () => node.proxy.received.some(r => r.request.endsWith('/message') && JSON.parse(r.body).codexRun === '7@t'),
      10_000,
    )
    await until(() => !['', 'delivery-unknown'].includes(JSON.parse(readFileSync(bound, 'utf8')).why ?? ''), 10_000)
    expect(prompts(node.box).some(c => c[3]?.includes('for one'))).toBe(false)
    await post(at('/api/schedule'), { id: 'd1d2d4', op: 'cancel' })

    // The tunnel: its refusals first, the node never asked; what it lets through reaches the node.
    const caddy = viaCaddy(`http://127.0.0.1:${tunnelPort}`, `${LOGIN_COOKIE}=${LOGIN}`)
    await until(async () => (await caddy.get('/api/hello').catch(() => null))?.status === 200, 10_000)
    const seen = node.proxy.requests.length
    for (const [path, body] of [
      [`/api/term/${encodeURIComponent(K)}/shell/focus`, {}],
      ['/api/fs/open', { key: K, path: file }],
      ['/api/reveal', { key: K }],
    ] as const) {
      const r = await caddy.post(path, body)
      expect([path, r.status, ((await r.json()) as { error?: string }).error]).toEqual([path, 403, 'desktop'])
    }
    expect(askedSince(node.proxy.requests, seen)).toEqual([])
    const away = await caddy.post(`/api/session/${encodeURIComponent(K)}/message`, {
      text: 'from the phone',
      session: null,
    })
    expect(away.status, await away.clone().text()).toBe(200)
    expect(prompts(node.box).at(-1)?.slice(2)).toEqual(['p', 'from the phone'])
    const tunnelMint = await caddy.post('/api/fs/html', { key: K, path: htmlFile })
    expect(tunnelMint.status).toBe(200)
    const { ticket: tunnelTicket } = (await tunnelMint.json()) as { ticket: string }
    const tunnelHtml = await caddy.get(`/api/fs/html?ticket=${encodeURIComponent(tunnelTicket)}`)
    expect(tunnelHtml.status).toBe(200)
    expect(tunnelHtml.headers.get('content-security-policy')).toBe(HTML_CSP)
    expect(tunnelHtml.headers.get('x-frame-options')).toBeNull()
    expect(await tunnelHtml.text()).toBe(htmlBody)

    const route = routeTable(master.proc)
    expect(route[0]).toEqual({ method: 'ANY', path: '^\\/' })
    const plainBox = await sandbox()
    const plainBoard = await serveBoard(plainBox, { language: 'en' }, { ...PAIR_ENV, TEST_ROUTE_TABLE: '1' })
    // Without `nodes`: the board's own table, which the master's is with the proxy put first.
    expect(routeTable(plainBoard.proc)).toEqual(route.slice(1))
    plainBoard.proc.kill()

    // The bulk routes: this computer's sessions here, the node's there, in the order asked.
    // Sleep: each side answers for its own targets, in the order asked, the node's under the keys asked.
    const slept = await answer(await post(at('/api/sleep'), { targets: [K, 'pane-m', '@server-1:nobody'] }))
    expect(slept.status, JSON.stringify(slept.body)).toBe(200)
    const outcomes = slept.body.results as { target: string; key?: string; result: string; why?: string }[]
    expect(outcomes.map(o => [o.target, o.key ?? null, o.result, o.why ?? null])).toEqual([
      [K, K, 'kept', 'notClaude'],
      ['pane-m', 'pane-m', 'kept', 'notClaude'],
      ['@server-1:nobody', null, 'kept', 'unknown'],
    ])
    const explicitSleep = await post(at('/api/sleep'), { targets: [K, 'pane-m'], explicit: true })
    expect(explicitSleep.status).toBe(200)
    const sentSleep = node.proxy.received.filter(r => r.request === 'POST /api/sleep')
    expect(sentSleep.map(r => JSON.parse(r.body))).toEqual([
      { targets: ['pane-p', 'nobody'] },
      { targets: ['pane-p'], explicit: true },
    ])
    // Move: the node is sent its own keys and the profile by its own id (nodes.devices.<id>.profiles).
    const moved = await answer(await post(at('/api/move'), { targets: [K, 'pane-m'], profile: 'work' }))
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    expect((moved.body.results as { target: string; result: string }[]).map(o => [o.target, o.result])).toEqual([
      [K, 'refused'],
      ['pane-m', 'refused'],
    ])
    const sentMove = node.proxy.received.filter(r => r.request === 'POST /api/move')
    expect(sentMove.map(r => JSON.parse(r.body))).toEqual([{ targets: ['pane-p'], profile: 'nodework' }])

    // Each side answers for its own (both refuse a working session and say so), the
    // node's outcome under the key the master asked for.
    herdrOf(node.box, [codexPane(node.box, 'p')], 'working')
    herdrOf(master.box, [codexPane(master.box, 'm')], 'working')
    const bulkSeen = node.proxy.requests.length
    const archived = await answer(await post(at('/api/archive'), { op: 'archive', keys: [K, 'pane-m'] }))
    expect(archived.status, JSON.stringify(archived.body)).toBe(409)
    expect(
      (archived.body.failed as { key: string; name: string; why: string }[]).map(f => [f.key, f.name, f.why]),
    ).toEqual([
      [K, 'p', 'archive.why.working'],
      ['pane-m', 'm', 'archive.why.working'],
    ])
    expect(askedSince(node.proxy.requests, bulkSeen)).toEqual(['POST /api/archive'])

    // Offline: 503 node-offline, naming the device.
    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state !== 'online', 10_000)
    const off = await answer(
      await post(at(`/api/session/${encodeURIComponent(K)}/message`), { text: 'gone?', session: null }),
    )
    expect([off.status, off.body]).toEqual([503, { error: 'node-offline', device: 'server-1' }])
  }, 90_000)

  test('a secret form writes the node sink; the terminal carries the node screen and ends when the node forgets the master', async () => {
    const value = 'node-Secret-9Qx!"y'
    const sinks = {
      wss: {
        kind: 'file',
        title: 'Web services login',
        path: '~/.wss_netrc',
        format: 'netrc',
        template: 'machine ws.example.com login me password {{token}}\n',
      },
    }
    const claudePane = (box: Sandbox): FakePane => ({
      pane_id: 'c',
      agent: 'claude',
      agent_session: { value: SID },
      agent_status: 'working',
      cwd: box.dir,
    })
    const pair = await nodePair({
      panes: (_id, box) => [codexPane(box, 'p'), claudePane(box)],
      nodeCfg: () => ({ secrets: { sinks } }),
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    const master = pair.master
    herdrOf(node.box, [codexPane(node.box, 'p'), claudePane(node.box)])
    const remoteSid = `@server-1:${SID}`
    await boardWhen(master.url, b => keys(b).includes(remoteSid) && keys(b).includes(K))

    // The session on the node asks, as `board secret request` there does (it reads config.json there).
    const confDir = join(node.box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
    mkdirSync(confDir, { recursive: true })
    writeFileSync(join(confDir, 'config.json'), JSON.stringify({ language: 'en', port: 9, secrets: { sinks } }))
    const asked = await node.box.run('cli', {
      args: ['secret', 'request', '--title', 'Node login', '--sink', 'wss', '--field', 'token', '--no-wait'],
      env: { CLAUDE_CODE_SESSION_ID: SID },
    }).exited
    expect(asked.code, `${asked.stdout}${asked.stderr}`).toBe(2)
    const id = /pending · ([0-9a-f]{12}) · wss/.exec(`${asked.stdout}`)?.[1] ?? ''
    expect(id).toMatch(/^[0-9a-f]{12}$/)
    const shown = await boardWhen(master.url, b => !!b.items.find(i => i.key === remoteSid)?.secrets)
    const secrets = shown.items.find(i => i.key === remoteSid)?.secrets as
      | { id: string; fingerprint: string }[]
      | undefined
    const view = secrets?.[0]
    expect(view?.id).toBe(id)
    // The owner answers on the master: the node's board writes its own sink.
    const wrote = await answer(
      await post(`${master.url}/api/secret/${id}`, {
        op: 'submit',
        values: { token: value },
        fingerprint: view?.fingerprint,
      }),
    )
    const nodeHome = node.box.env.HOME as string
    expect([wrote.status, wrote.body]).toEqual([200, { ok: true, target: join(nodeHome, '.wss_netrc') }])
    expect(readFileSync(join(nodeHome, '.wss_netrc'), 'utf8')).toBe(
      `machine ws.example.com login me password ${value}\n`,
    )
    // Nothing of the value on the master: no file, no log line.
    expect(holding(master.box.dir, value)).toEqual([])
    expect(master.proc.messages.map(m => JSON.stringify(m)).join('\n')).not.toContain(value)

    // The terminal: the master's token outside, the node's screen inside.
    const outside = (await board(master.url)).fsToken
    const inside = (await board(node.url)).fsToken
    const streamAt = (t: string): string => `${master.url}/api/term/${encodeURIComponent(K)}/agent/stream?t=${t}`
    expect((await fetch(streamAt(inside))).status).toBe(403)
    const stream = await fetch(streamAt(outside))
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toBe('text/event-stream')
    expect(stream.headers.get('cache-control')).toBe('no-cache, no-transform')
    expect(stream.headers.get('x-accel-buffering')).toBe('no')
    const reader = stream.body?.getReader()
    if (!reader) throw new Error('no stream')
    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('the node screen')) {
      const next = await reader.read()
      if (next.done) throw new Error(`the stream ended: ${seen}`)
      seen += decoder.decode(next.value, { stream: true })
    }
    expect(node.proxy.requests.some(r => r.startsWith(`GET /api/term/pane-p/agent/stream`))).toBe(true)
    // Proxied terminal input forwards x-term-order to the node.
    node.box.state({
      'api snapshot': { result: { snapshot: { panes: [codexPane(node.box, 'p')], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: { agent_status: 'idle' } } },
      'agent prompt': { result: {} },
      'pane read': { text: 'PS> the node screen\n' },
      'pane send-text': { result: null },
    })
    const termInputRes = await post(
      `${master.url}/api/term/${encodeURIComponent(K)}/agent/input`,
      { session: null, steps: [{ text: 'hi' }] },
      { 'x-term-order': 'c9:1' },
    )
    expect(termInputRes.status).toBe(200)
    const sentInput = node.proxy.received.findLast(r => r.request === 'POST /api/term/pane-p/agent/input')
    expect(sentInput?.headers['x-term-order']).toBe('c9:1')

    // The node forgets the master, as `board node forget` does: the stream ends.
    const store = createNodeStore({ dir: join(stateFolder(node.box), 'node') })
    const [held] = store.list()
    expect(store.forget(held?.id ?? '')).toBe(true)
    const ended = await Promise.race([
      (async () => {
        for (;;) {
          const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
          if (next.done) return true
        }
      })(),
      Bun.sleep(5000).then(() => false),
    ])
    expect(ended).toBe(true)
    await pair.waitDevice('server-1', d => d.link?.state === 'refused', 10_000)
    const refused = await answer(
      await post(`${master.url}/api/session/${encodeURIComponent(K)}/message`, { text: 'x', session: null }),
    )
    expect([refused.status, refused.body]).toEqual([503, { error: 'node-offline', device: 'server-1' }])
  }, 90_000)

  test('a node whose link is refused for its version answers 503 node-api', async () => {
    // A door that says it is server-1 but speaks another version of the link.
    const asked: string[] = []
    const door = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        asked.push(`${req.method} ${path}`)
        return path === '/api/hello'
          ? Response.json({ board: 'agent-board', node: { api: 99, id: 'server-1' } })
          : Response.json({ error: 'not found' }, { status: 404 })
      },
    })
    onTestFinished(() => void door.stop(true))
    const box = await sandbox()
    createDeviceStore({ dir: join(stateFolder(box), 'nodes') }).setToken('server-1', LOGIN)
    const link = { kind: 'direct', url: `http://127.0.0.1:${door.port}` }
    const { url } = await serveBoard(
      box,
      { language: 'en', nodes: { id: 'laptop', devices: { 'server-1': { link } } } },
      PAIR_ENV,
    )
    await until(async () => {
      const res = await fetch(`${url}/api/nodes`).catch(() => null)
      if (!res?.ok) return false
      const devices = ((await res.json()) as { devices: { id: string; link: { reason?: string } | null }[] }).devices
      return devices.find(d => d.id === 'server-1')?.link?.reason === 'api'
    }, 10_000)
    const r = await answer(
      await post(`${url}/api/session/${encodeURIComponent('@server-1:s1')}/message`, { text: 'x', session: null }),
    )
    expect([r.status, r.body]).toEqual([503, { error: 'node-api', device: 'server-1' }])
    expect(asked.filter(a => !a.endsWith('/api/hello'))).toEqual([])
  }, 30_000)

  test('browser view proxies item.browser, tabs, stream with token swap, input and browserView off', async () => {
    const bridge = await fakeMokutabBridge({
      tabs: [
        {
          pane: 'p',
          session: null,
          mcp_session_started: '2026-12-07T17:00:00.000Z',
          profile: 'work',
          tab_id: 77,
          window_id: 1,
          url: 'https://node.example/',
          title: 'Node Tab',
          kind: 'lease',
          since: '2026-12-07T17:01:00.000Z',
          holder: { kind: 'agent', since: '2026-12-07T17:01:00.000Z' },
        },
      ],
    })
    onTestFinished(() => bridge.close())

    const pair = await nodePair({
      panes: (_id, box) => [{ ...codexPane(box, 'p'), started_at: '2026-12-07T16:50:00.000Z' }],
      masterCfg: { browserView: { on: true, url: 'http://127.0.0.1:1' } },
      nodeCfg: () => ({ browserView: { url: bridge.url, dataDir: bridge.dataDir } }),
      env: { ...PAIR_ENV, BOARD_BROWSER_POLL_MS: '60' },
    })
    const { master } = pair
    const node = pair.nodes[0]
    if (!node) throw new Error('missing node')

    // With only the node link open (no board page on master), node MUST NOT poll bridge (#1185).
    await Bun.sleep(150)
    expect(bridge.tabsCalls.length).toBe(0)

    // Opening a real /api/events viewer on master triggers pageOpen -> node polls -> item.browser flows.
    const eventsAc = new AbortController()
    let eventsReader: ReadableStreamDefaultReader<Uint8Array> | undefined
    void fetch(`${master.url}/api/events`, { signal: eventsAc.signal }).then(async res => {
      eventsReader = res.body?.getReader()
      await eventsReader?.read().catch(() => {})
    })
    onTestFinished(() => {
      eventsAc.abort()
      void eventsReader?.cancel().catch(() => {})
    })

    const shown = await boardWhen(master.url, b => b.items.find(i => i.key === K)?.browser?.count === 1)
    expect(shown.items.find(i => i.key === K)?.browser).toEqual({ count: 1, holder: 'agent' })

    const outside = shown.fsToken
    const inside = (await board(node.url)).fsToken

    // GET /tabs requires fs-token (node's token rejected) and swaps token across the link.
    expect((await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/tabs`)).status).toBe(403)
    expect((await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/tabs?t=${inside}`)).status).toBe(403)
    const tabsRes = await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/tabs?t=${outside}`)
    expect(tabsRes.status).toBe(200)
    const tabsBody = (await tabsRes.json()) as { tabs: { tab_id: number }[]; supported: boolean }
    expect(tabsBody.supported).toBe(true)
    expect(tabsBody.tabs.map(t => t.tab_id)).toEqual([77])

    // Wrong GET op under browser is 405; POST without X-Board is 403.
    expect((await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/other`)).status).toBe(405)
    expect(
      (
        await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: null, type: 'take' }),
        })
      ).status,
    ).toBe(403)

    // GET /stream takes master fsToken outside and swaps to node fsToken inside.
    expect(
      (await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/stream?profile=work&tab_id=77&t=${inside}`))
        .status,
    ).toBe(403)
    const streamRes = await fetch(
      `${master.url}/api/browser/${encodeURIComponent(K)}/stream?profile=work&tab_id=77&t=${outside}`,
    )
    expect(streamRes.status).toBe(200)
    const reader = streamRes.body?.getReader()
    if (!reader) throw new Error('no stream')
    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('"holder":"agent"')) {
      const next = await reader.read()
      if (next.done) throw new Error(`stream ended early: ${seen}`)
      seen += decoder.decode(next.value, { stream: true })
    }

    // POST /input forwards session, take & mouse input and echoes x-browser-order over the link.
    const took = await post(`${master.url}/api/browser/${encodeURIComponent(K)}/input`, {
      session: null,
      profile: 'work',
      tab_id: 77,
      type: 'take',
    })
    expect(took.status).toBe(200)
    const orderedMouse = await fetch(`${master.url}/api/browser/${encodeURIComponent(K)}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', 'x-browser-order': 'np:1' },
      body: JSON.stringify({
        session: null,
        profile: 'work',
        tab_id: 77,
        type: 'mouse',
        event: 'down',
        x: 10,
        y: 20,
        button: 'left',
        click_count: 1,
        modifiers: 0,
      }),
    })
    expect(orderedMouse.status).toBe(200)
    expect(orderedMouse.headers.get('x-browser-order')).toBe('np:1')
    await until(() => bridge.inputs.some(i => i.msg.type === 'mouse'), 3000)

    // Master page closing /stream closes the node's bridge stream and releases control.
    await reader.cancel()
    await until(() => bridge.inputs.some(i => i.msg.type === 'release') || bridge.releaseOnCloseCount >= 1, 5000)
    const nodeCardPath = join(node.box.cards, 'pane-p.json')
    await until(() => {
      try {
        const card = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as {
          browserLog?: { op: string; reason?: string }[]
        }
        return card.browserLog?.some(e => e.op === 'release' && e.reason === 'close')
      } catch {
        return false
      }
    }, 5000)

    // Reopen stream, then node forgets master -> proxied stream ends cleanly.
    const streamRes2 = await fetch(
      `${master.url}/api/browser/${encodeURIComponent(K)}/stream?profile=work&tab_id=77&t=${outside}`,
    )
    expect(streamRes2.status).toBe(200)
    const reader2 = streamRes2.body?.getReader()
    if (!reader2) throw new Error('no stream 2')
    const store = createNodeStore({ dir: join(stateFolder(node.box), 'node') })
    const [held] = store.list()
    expect(store.forget(held?.id ?? '')).toBe(true)
    const ended = await Promise.race([
      (async () => {
        for (;;) {
          const next = await reader2.read().catch(() => ({ done: true as const, value: undefined }))
          if (next.done) return true
        }
      })(),
      Bun.sleep(5000).then(() => false),
    ])
    expect(ended).toBe(true)

    // browserView: false on master disables proxy routes as 404.
    const offPair = await nodePair({
      masterCfg: { browserView: false },
      panes: (_id, box) => [codexPane(box, 'p')],
    })
    const offTok = (await board(offPair.master.url)).fsToken
    expect((await fetch(`${offPair.master.url}/api/browser/${encodeURIComponent(K)}/tabs?t=${offTok}`)).status).toBe(
      404,
    )
  }, 60_000)
})

describe('without nodes', () => {
  test('a key with a device prefix is a session the board does not have, as before', async () => {
    const box = await sandbox()
    herdrOf(box, [codexPane(box, 'm')])
    const { url } = await serveBoard(box, { language: 'en', scheduleTickSec: 0.2 }, PAIR_ENV)
    const r = await answer(
      await post(`${url}/api/session/${encodeURIComponent(K)}/message`, { text: 'x', session: null }),
    )
    expect(r.status).toBe(404)
    expect((await post(`${url}/api/fs/open`, { key: K, path: box.dir })).status).not.toBe(403)
    const due = entry(box, { id: 'e1e2e3', key: K, text: 'nobody', next: Date.now() - 1000 })
    const written = readFileSync(due, 'utf8')
    await until(() => readFileSync(due, 'utf8') !== written, 10_000)
    expect(JSON.parse(readFileSync(due, 'utf8')).why).toBe('gone')
    expect(prompts(box)).toEqual([])
  }, 30_000)
})

describe('node proxy idle delivery with Claude hook turn timestamps (#1183)', () => {
  const RULE = '─'.repeat(40)
  const claudeScreen = ['● done', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\n')

  test('idle entry reaches a working node Claude card once lastStopAt > lastPromptAt while card stays in working', async () => {
    const claudePane = (box: Sandbox): FakePane => ({
      pane_id: 'c',
      agent: 'claude',
      agent_session: { value: SID },
      agent_status: 'working',
      cwd: box.dir,
    })
    const pair = await nodePair({
      panes: (_id, box) => [claudePane(box)],
      masterCfg: { scheduleTickSec: 0.2 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    node.box.state({
      'api snapshot': { result: { snapshot: { panes: [claudePane(node.box)], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: { agent: 'claude', agent_status: 'working', agent_session: { value: SID } } } },
      'agent read': { text: claudeScreen },
      'agent prompt': { result: {} },
    })
    herdrOf(pair.master.box, [])
    mkdirSync(node.box.cards, { recursive: true })
    const cardPath = join(node.box.cards, `${SID}.json`)
    writeFileSync(cardPath, JSON.stringify({ key: SID, lastPromptAt: 2000, lastStopAt: 1000 }))

    const remoteSid = `@server-1:${SID}`
    const whileBusy = await boardWhen(
      pair.master.url,
      b => !!b.items.find(i => i.key === remoteSid && i.status === 'working'),
    )
    const busyItem = whileBusy.items.find(i => i.key === remoteSid)
    expect(busyItem?.column).toBe('work')
    expect(busyItem?.promptFree).toBeUndefined()

    const held = entry(pair.master.box, {
      id: 'a11830',
      key: remoteSid,
      idle: true,
      text: 'node idle message',
      next: Date.now() - 1000,
    })
    await until(() => JSON.parse(readFileSync(held, 'utf8')).why === 'busy', 10_000)
    await Bun.sleep(400)
    expect(prompts(node.box)).toEqual([])

    writeFileSync(cardPath, JSON.stringify({ key: SID, lastPromptAt: 2000, lastStopAt: 3000 }))
    const whileFree = await boardWhen(
      pair.master.url,
      b => !!b.items.find(i => i.key === remoteSid && i.promptFree === true),
    )
    const freeItem = whileFree.items.find(i => i.key === remoteSid)
    expect(freeItem?.status).toBe('working')
    expect(freeItem?.column).toBe('work')

    await until(() => prompts(node.box).length === 1, 10_000)
    expect(prompts(node.box)).toEqual([['agent', 'prompt', 'c', '[board reminder] node idle message']])
  }, 30_000)
})
