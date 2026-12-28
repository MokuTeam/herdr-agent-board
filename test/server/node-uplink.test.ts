// `board thread` from a node's session (#508, docs/design/nodes 5, 6.2, 10 item 5, 14 T12) on running
// boards: a master and its node as sandbox boards (test/support/node-pair.ts), each with a fake herdr
// of its own, and the `board` command run in the node's sandbox as an agent there runs it.
// - A post from the node's session is in the master's database under the session's prefixed key and
//   the lane its card has on the master, whatever lane the node says; a `--file` report is in the
//   master's thread files, the same bytes.
// - With the link cut, a post is kept and delivered once: its result lost on the way back, the node
//   sends it again on the next stream and the master answers from its ledger without running it.
// - A read with the link cut fails at once and says why; nothing of it stays in the outbox.
// - A command off the allowlist, a call with no session and the owner's own commands are refused
//   on the master with 126, whatever the node sends.
// - The door serves a file a call registered, by its number only, and sends waiting calls first
//   without their paths; `POST /api/node/call` is not on the door.
// - A thread notice the master holds for the node's session is typed into the node's fake herdr.
// - Without `node`: no `/api/node/call`, and `board thread` writes this board's own database.

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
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
import { memoryBlobs } from '../../hub/src/blobs.ts'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import { createOutbox } from '../../src/adapters/node-outbox.ts'
import { AGY_SCHEMA } from '../../src/core/agy-conversation.ts'
import { encodeStep, STEP_COLUMNS, userInputStep } from '../../src/core/agy-steps.ts'
import { makeKey } from '../../src/core/backup-file.ts'
import { boxBytes, generateKey, sign } from '../../src/core/team.ts'
import { generateBoxKey } from '../../src/core/team-box.ts'
import { createNodeUplink } from '../../src/services/node/uplink.ts'
import { startHarness } from '../hub/harness.ts'
import { serveBoard } from '../support/board-server.ts'
import { tool } from '../support/mcp-client.ts'
import { type FakePane, nodeBoard, nodePair, PAIR_ENV, type PairNode } from '../support/node-pair.ts'
import { enterSandbox, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { SCREEN } from '../support/sleeper-fixtures.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S = 's-server-1'
const K = `@server-1:${S}`
/** The waits of the node's board: a write kept after KEPT_MS, a read given up after READ_MS. */
const KEPT_MS = 1500
const READ_MS = 6000
const ENV = { ...PAIR_ENV, BOARD_NODE_KEPT_MS: String(KEPT_MS), BOARD_NODE_READ_MS: String(READ_MS) }

/** The board's config.json in a sandbox, which the `board` command run there reads. */
function writeConfig(box: Sandbox, cfg: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 2))
}

const portOf = (url: string): number => Number(new URL(url).port)

/** The node's config.json as its board runs: `node` and the board's port, so the command finds it. */
function nodeConfigFile(node: PairNode): void {
  writeConfig(node.box, {
    language: 'en',
    port: portOf(node.url),
    node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
  })
}

/** `board <args>` in a sandbox, as the node's session when `--session` names it. */
async function cli(box: Sandbox, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return box.run('cli', { args, env: {} }).exited
}

/** A fake herdr whose pane takes a prompt: a node's session that hears its notices. */
function herdrOf(box: Sandbox, panes: FakePane[]): void {
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent get': {
      result: { agent: { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle' } },
    },
    'agent prompt': { result: {} },
    // An empty prompt on the screen: no draft of the session's own is in the way.
    'agent read': { text: SCREEN },
  })
}

const pane = (box: Sandbox): FakePane[] => [
  { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle', cwd: box.dir },
]

const prompts = (box: Sandbox): string[][] => box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')

interface EntryView {
  id: string
  type: string
  text: string
  set?: Record<string, unknown>
  author: { kind: string; key?: string; name?: string }
  files?: { name: string; size: number; ref: string; path: string }[]
}

/** A thread on the master as its page reads it; null while there is none. */
async function thread(
  url: string,
  key: string,
): Promise<{ head: { lane: string; status: string; createdBy: unknown }; entries: EntryView[] } | null> {
  const res = await fetch(`${url}/api/threads/${encodeURIComponent(key)}?full=1`)
  if (!res.ok) return null
  return (await res.json()) as { head: { lane: string; status: string; createdBy: unknown }; entries: EntryView[] }
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const got = await fn()
    if (got) return got
    if (Date.now() > deadline) throw new Error(`never came: ${what}`)
    await Bun.sleep(50)
  }
}

/** The master's card of the node's session, once its lane is `lane`. */
async function cardLane(url: string, lane: string): Promise<void> {
  await waitFor(`the master's card in lane ${lane}`, async () => {
    const payload = (await (await fetch(`${url}/api/board`)).json()) as { items: { key: string; category: string }[] }
    return payload.items.some(i => i.key === K && i.category === lane)
  })
}

const outboxOf = (node: PairNode): string => join(stateFolder(node.box), 'node', 'outbox')
const outboxCount = (node: PairNode): number =>
  existsSync(outboxOf(node)) ? readdirSync(outboxOf(node)).filter(n => n.endsWith('.json')).length : 0

/** A request to the node's own board, as its `board thread` makes it. */
async function call(node: PairNode, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${node.url}/api/node/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, unknown>
}

/** A pair whose master has threads on and runs its scheduler; both config.json files written. */
async function threadPair(threads: unknown = true) {
  const pair = await nodePair({
    env: ENV,
    masterCfg: { threads, scheduleTickSec: 0.2 },
    panes: (_id, box) => pane(box),
    masterPanes: () => [],
  })
  const node = pair.nodes[0] as PairNode
  herdrOf(node.box, pane(node.box))
  nodeConfigFile(node)
  writeConfig(pair.master.box, { language: 'en', port: portOf(pair.master.url), threads })
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  // The node's session in lane atlas, on its card there and so in the master's aggregate.
  expect((await cli(node.box, ['cat', 'atlas', '--session', S])).code).toBe(0)
  await cardLane(pair.master.url, 'atlas')
  return { pair, node }
}

test("a post from the node's session lands in the master's database as that session, in its card's lane, with its file", async () => {
  const { pair, node } = await threadPair()
  const made = await cli(node.box, ['thread', 'new', '--session', S, 'T12 check'])
  expect(made).toEqual({ code: 0, stdout: 'ok · atlas-1 · next\n', stderr: '' })

  const report = join(node.box.dir, 'report 12 атлас%.md')
  writeFileSync(report, '# Report\n\nthe node wrote this\n')
  const posted = await cli(node.box, [
    'thread',
    'post',
    '--session',
    S,
    'atlas-1',
    '--status',
    'doing',
    '--summary',
    'on it',
    '--file',
    report,
    'first note',
  ])
  expect(posted).toEqual({ code: 0, stdout: 'ok · atlas-1 · doing · 1 file\n', stderr: '' })

  const t = await thread(pair.master.url, 'atlas-1')
  expect(t?.head.lane).toBe('atlas')
  expect(t?.head.createdBy).toEqual({ kind: 'session', key: K, name: 'p1' })
  const entry = t?.entries.find(e => e.text === 'first note')
  expect(entry?.author).toEqual({ kind: 'session', key: K, name: 'p1' })
  expect(entry?.set).toEqual({ status: 'doing', summary: 'on it' })
  // The report: in the master's thread files, the same bytes, named as a local post names the file.
  const [f] = entry?.files ?? []
  expect(f?.name).toBe('report-12-атлас.md')
  expect(f?.path.startsWith(join(stateFolder(pair.master.box), 'thread-files'))).toBe(true)
  expect(readFileSync(f?.path as string, 'utf8')).toBe('# Report\n\nthe node wrote this\n')
  // Nothing of the call is left on either side: the node's outbox, the master's copies of the files.
  expect(outboxCount(node)).toBe(0)
  const copies = join(stateFolder(pair.master.box), 'nodes', node.id, 'uplink')
  expect(existsSync(copies) ? readdirSync(copies) : []).toEqual([])

  // A lane the node claims is not taken while the master has the card: atlas, not elsewhere.
  const claimed = await call(node, { cmd: 'thread', argv: ['new', 'claimed lane'], session: S, lane: 'elsewhere' })
  expect(claimed).toEqual({ state: 'answered', code: 0, out: ['ok · atlas-2 · next'], err: [] })

  // A read: what the master prints, printed on the node.
  const shown = await cli(node.box, ['thread', 'list', '--session', S, '--all'])
  expect(shown.code).toBe(0)
  expect(shown.stdout).toContain('atlas-1 · doing · T12 check')
}, 60_000)

test('with the link cut a post is kept, and delivered once over two reconnects', async () => {
  const { pair, node } = await threadPair()
  expect((await cli(node.box, ['thread', 'new', '--session', S, 'Away'])).code).toBe(0)

  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
  const away = join(node.box.dir, 'away.md')
  writeFileSync(away, 'written while the master was away\n')
  const kept = await cli(node.box, ['thread', 'post', '--session', S, 'atlas-1', '--file', away, 'while away'])
  expect(kept).toEqual({ code: 0, stdout: "kept, goes to the board's computer when it is reachable\n", stderr: '' })
  expect(outboxCount(node)).toBe(1)
  const id =
    readdirSync(outboxOf(node))
      .find(n => n.endsWith('.json'))
      ?.replace(/\.json$/, '') ?? ''
  // The agent removes its file meanwhile: the post goes with the file as it was posted.
  rmSync(away)

  // The first reconnect: the master runs it, but its result is lost on the way back.
  let lost = 0
  node.proxy.intercept = async (method, path) => {
    if (method !== 'POST' || !path.startsWith('/api/node/uplink/') || lost) return null
    lost++
    return new Response('', { status: 502 })
  }
  node.proxy.restore()
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  await waitFor('the post on the master', async () =>
    (await thread(pair.master.url, 'atlas-1'))?.entries.some(e => e.text === 'while away'),
  )
  await until(() => lost === 1, 10_000)
  expect(outboxCount(node)).toBe(1)

  // The second: the node sends the call again, the master answers it from its ledger.
  node.proxy.intercept = null
  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
  node.proxy.restore()
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  await until(() => outboxCount(node) === 0, 10_000)
  const t = await thread(pair.master.url, 'atlas-1')
  const delivered = t?.entries.filter(e => e.text === 'while away') ?? []
  expect(delivered.length).toBe(1)
  expect(readFileSync(delivered[0]?.files?.[0]?.path as string, 'utf8')).toBe('written while the master was away\n')
  // Nothing of it is left in the outbox, its copy of the file neither.
  expect(readdirSync(outboxOf(node))).toEqual([])
  // Its result posted twice: the master ran it once.
  // Its result went to the node twice, the first one lost: the same result, from one run.
  const results = node.proxy.received
    .filter(r => r.request === `POST /api/node/uplink/${id}`)
    .map(r => JSON.parse(r.body))
  expect(results).toEqual([
    { code: 0, out: ['ok · atlas-1 · next · 1 file'], err: [] },
    { code: 0, out: ['ok · atlas-1 · next · 1 file'], err: [] },
  ])
}, 90_000)

test('a read with the link cut fails at once and says why; it is not kept', async () => {
  const { pair, node } = await threadPair()
  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
  await until(() => true)
  const started = Date.now()
  const r = await cli(node.box, ['thread', 'list', '--session', S])
  expect(r).toEqual({ code: 1, stdout: '', stderr: "the board's computer is not reachable\n" })
  expect(Date.now() - started).toBeLessThan(READ_MS)
  const j = await cli(node.box, ['thread', 'show', '--session', S, 'atlas-1', '--json'])
  expect(j.code).toBe(1)
  expect(JSON.parse(j.stdout)).toEqual({
    ok: false,
    error: 'unreachable',
    message: "the board's computer is not reachable",
  })
  expect(outboxCount(node)).toBe(0)
}, 60_000)

test("the master refuses what is not a session's allowed command, whatever the node sends", async () => {
  const { pair, node } = await threadPair()
  expect((await cli(node.box, ['thread', 'new', '--session', S, 'Fenced'])).code).toBe(0)
  for (const [body, line] of [
    [
      { cmd: 'backup', argv: ['status'], session: S, lane: 'atlas' },
      "board backup is not taken from a node: run it on the board's computer",
    ],
    [
      { cmd: 'thread', argv: ['post', 'atlas-1', 'as the owner'], session: '', lane: null },
      "only a session's command is taken from a node",
    ],
    [
      { cmd: 'thread', argv: ['share', 'atlas-1', 'team'], session: S, lane: 'atlas' },
      'board thread share is for the owner to confirm: not from a node',
    ],
    [
      { cmd: 'thread', argv: ['open', 'atlas-1'], session: S, lane: 'atlas' },
      'board thread open opens the board on its own computer: not from a node',
    ],
  ] as const) {
    // A write is kept for the master; the others go only while its stream is open, which it is.
    const r = await call(node, body)
    expect([body.cmd, body.argv[0], r]).toEqual([
      body.cmd,
      body.argv[0],
      { state: 'answered', code: 126, out: [], err: [line] },
    ])
  }
  // Nothing of it reached the master's threads: no entry as the owner, no share asked.
  const t = await thread(pair.master.url, 'atlas-1')
  expect(t?.entries.some(e => e.text === 'as the owner')).toBe(false)
  expect(t?.entries.some(e => e.type === 'share')).toBe(false)
}, 60_000)

test("a thread notice the master holds for the node's session is typed into the node's herdr", async () => {
  const { pair, node } = await threadPair()
  expect((await cli(node.box, ['thread', 'new', '--session', S, 'Heard'])).code).toBe(0)
  const watched = await cli(node.box, ['thread', 'watch', '--session', S, 'atlas-1', '--what', 'all'])
  expect(watched).toEqual({ code: 0, stdout: 'ok · atlas-1 · watched: all\n', stderr: '' })
  // The owner, on the master, closes it: its creator and watcher on the node hears.
  expect((await cli(pair.master.box, ['thread', 'done', 'atlas-1', 'shipped'])).code).toBe(0)
  await until(() => prompts(node.box).some(c => (c[3] ?? '').includes('atlas-1 done')), 15_000)
  const line = prompts(node.box).find(c => (c[3] ?? '').includes('atlas-1 done'))
  expect(line?.slice(2, 3)).toEqual(['p1'])
  expect(line?.[3]).toContain('[board reminder from threads]')
  expect(prompts(pair.master.box)).toEqual([])
}, 60_000)

test('the door gives a file a call registered by its number, sends waiting calls first without paths; /api/node/call is not on it', async () => {
  const node = await nodeBoard('server-1', ENV)
  const file = join(node.box.dir, 'notes.md')
  writeFileSync(file, 'what the call carries\n')
  const bytes = readFileSync(file)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  mkdirSync(outboxOf(node), { recursive: true })
  const waiting = {
    id: '5d0c6a1e-7777',
    cmd: 'thread',
    argv: ['post', 'atlas-1', '--file', file, 'with a file'],
    session: S,
    lane: 'atlas',
    files: [{ n: 0, name: 'notes.md', size: bytes.length, sha256, path: file }],
    keep: true,
    at: Date.now(),
  }
  writeFileSync(join(outboxOf(node), `${waiting.id}.json`), JSON.stringify(waiting))
  const door = `http://127.0.0.1:${node.proxy.port}`
  const auth = { authorization: `Bearer ${node.token}` }

  const ok = await fetch(`${door}/api/node/uplink/${waiting.id}/file/0`, { headers: auth })
  expect(ok.status).toBe(200)
  expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true)
  for (const path of [
    `/api/node/uplink/${waiting.id}/file/1`,
    `/api/node/uplink/${waiting.id}/file/9`,
    '/api/node/uplink/no-such-call/file/0',
  ]) {
    const r = await fetch(`${door}${path}`, { headers: auth })
    expect([path, r.status]).toEqual([path, 404])
  }
  // A path is never a file number: not on the door's list.
  const byPath = await fetch(`${door}/api/node/uplink/${waiting.id}/file/${encodeURIComponent(file)}`, {
    headers: auth,
  })
  expect(byPath.status).toBe(404)
  // Without the master's token, nothing.
  expect((await fetch(`${door}/api/node/uplink/${waiting.id}/file/0`)).status).toBe(401)
  // The local route is not the door's.
  const local = await fetch(`${door}/api/node/call`, {
    method: 'POST',
    headers: { ...auth, 'x-board': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: 'thread', argv: ['list'], session: S }),
  })
  expect(local.status).toBe(404)

  // The stream: the waiting call first, as the link carries it, without where its file is.
  const ac = new AbortController()
  const res = await fetch(`${door}/api/node/uplink`, { headers: auth, signal: ac.signal })
  expect(res.status).toBe(200)
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  let text = ''
  while (!text.includes('event: call')) text += new TextDecoder().decode((await reader.read()).value)
  while (!text.slice(text.indexOf('event: call')).includes('\n\n'))
    text += new TextDecoder().decode((await reader.read()).value)
  ac.abort()
  const data =
    text
      .slice(text.indexOf('event: call'))
      .split('\n')[1]
      ?.replace(/^data: /, '') ?? ''
  const { path: _path, ...sent } = waiting.files[0] as (typeof waiting.files)[number]
  expect(JSON.parse(data)).toEqual({
    id: waiting.id,
    cmd: 'thread',
    argv: waiting.argv,
    session: S,
    lane: 'atlas',
    files: [sent],
  })
  expect(data).not.toContain('"path"')
}, 60_000)

test("without node: no /api/node/call, and board thread writes this board's own database", async () => {
  const box = await sandbox()
  const { url } = await serveBoard(box, { language: 'en', threads: true }, PAIR_ENV)
  writeConfig(box, { language: 'en', port: portOf(url), threads: true })
  // The route is not there: answered as a path the board never had.
  const ask = (path: string) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ cmd: 'thread', argv: ['list'], session: S }),
    })
  const [r, never] = await Promise.all([ask('/api/node/call'), ask('/api/node/never-a-route')])
  expect([r.status, await r.text()]).toEqual([never.status, await never.text()])
  const made = await cli(box, ['thread', 'new', '--lane', 'atlas', 'Here'])
  expect(made).toEqual({ code: 0, stdout: 'ok · atlas-1 · next\n', stderr: '' })
  expect((await thread(url, 'atlas-1'))?.head.createdBy).toEqual({ kind: 'owner' })
  expect(existsSync(join(stateFolder(box), 'node'))).toBe(false)
}, 60_000)

// Case files (#488) through the master's own wiring (server/app.ts caseLive): a node's session in a
// case reads from the nodes' cards, up on its device while the master hears it, and from the offline
// copy, "last seen" with the copy's time, once the node is cut off. Never gone.
test("a case's node session on the master's page: up on its device, then last seen from the offline copy", async () => {
  const { pair, node } = await threadPair({ cases: true })
  expect((await cli(node.box, ['thread', 'new', '--session', S, '--ref', 'ABC-12', 'Case on the node'])).code).toBe(0)
  expect((await cli(node.box, ['thread', 'post', '--session', S, 'atlas-1', '--state', 'Mapped.'])).code).toBe(0)
  type View = { case?: { sessions: { key: string; state: string; device?: string; seenAt?: number }[] } }
  const sessionOf = async () => {
    const res = await fetch(`${pair.master.url}/api/threads/atlas-1`)
    return ((await res.json()) as View).case?.sessions.find(s => s.key === K)
  }
  const up = await sessionOf()
  expect(up).toMatchObject({ key: K, state: 'up', device: node.id })
  expect(up?.seenAt).toBeUndefined()

  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
  const seen = await sessionOf()
  expect(seen).toMatchObject({ key: K, state: 'up', device: node.id })
  expect(typeof seen?.seenAt).toBe('number')
}, 60_000)

test('#644 board time from a node session logs, edits, posts, lists, exports, and imports on the master only', async () => {
  const syncFolder = mkdtempSync(join(tmpdir(), 'board-time-sync-'))
  try {
    const timeCfg = {
      zone: 'UTC',
      clients: {
        atlas: {
          projects: ['Support'],
          systems: [{ id: 'erp', title: 'ERP' }],
        },
      },
    }
    const pair = await nodePair({
      env: ENV,
      masterCfg: { time: timeCfg, backup: { folder: syncFolder } },
      panes: (_id, box) => pane(box),
      masterPanes: () => [],
    })
    const node = pair.nodes[0] as PairNode
    herdrOf(node.box, pane(node.box))
    nodeConfigFile(node)

    // Set up a verified backup key & status on the master so time writes are allowed there (none on the node).
    const masterState = stateFolder(pair.master.box)
    mkdirSync(join(masterState, 'backup'), { recursive: true })
    writeFileSync(
      join(masterState, 'backup', 'backup-key.json'),
      JSON.stringify(makeKey('test passphrase', 1, { logN: 10, r: 8, p: 1 })),
    )
    writeFileSync(
      join(masterState, 'backup', 'status.json'),
      JSON.stringify({ targets: { folder: { seq: 0, failures: 0, tested: Date.now(), where: syncFolder } } }),
    )
    await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
    expect((await cli(node.box, ['cat', 'atlas', '--session', S])).code).toBe(0)
    await cardLane(pair.master.url, 'atlas')

    const added = await cli(node.box, [
      'time',
      'add',
      '--session',
      S,
      '--project',
      'Support',
      '--minutes',
      '45',
      '--json',
      'Logged from server-1',
    ])
    expect(added.code, `${added.stdout}\n${added.stderr}`).toBe(0)

    // List from node: the entry lives on the master, authored by @server-1:s-server-1.
    const listed = await cli(node.box, ['time', 'list', '--session', S, '--json'])
    expect(listed.code, listed.stderr).toBe(0)
    const entries = JSON.parse(listed.stdout) as {
      id: string
      client: string
      project: string
      description: string
      by: { key: string; name: string }
    }[]
    expect(entries).toHaveLength(1)
    const entry = entries[0] as (typeof entries)[number]
    expect(entry).toMatchObject({
      client: 'atlas',
      project: 'Support',
      description: 'Logged from server-1',
      by: { key: K, name: 'p1' },
    })
    // No local DB was created on the node.
    expect(existsSync(join(stateFolder(node.box), 'board.sqlite'))).toBe(false)

    // Edit own entry from the node without --force, mark posted in erp, inspect via show/day/projects/export.
    const edited = await cli(node.box, [
      'time',
      'edit',
      entry.id,
      '--session',
      S,
      '--minutes',
      '60',
      '--description',
      'Updated from server-1',
      '--json',
    ])
    expect(edited.code, edited.stderr).toBe(0)
    expect(JSON.parse(edited.stdout)).toMatchObject({ id: entry.id, description: 'Updated from server-1', rev: 2 })

    const posted = await cli(node.box, [
      'time',
      'post',
      entry.id,
      '--session',
      S,
      '--system',
      'erp',
      '--record',
      'ERP-42',
      '--json',
    ])
    expect(posted.code, posted.stderr).toBe(0)
    expect(JSON.parse(posted.stdout)).toMatchObject({ system: 'erp', count: 1 })

    const shown = await cli(node.box, ['time', 'show', entry.id, '--session', S])
    expect(shown.code).toBe(0)
    expect(shown.stdout).toContain('Updated from server-1')
    expect(shown.stdout).toContain('erp ERP-42')

    const projects = await cli(node.box, ['time', 'projects', '--session', S, '--json'])
    expect(projects.code).toBe(0)
    expect(JSON.parse(projects.stdout)).toEqual({ atlas: ['Support'] })

    const exported = await cli(node.box, ['time', 'export', '--session', S])
    expect(exported.code).toBe(0)
    expect(exported.stdout).toContain('Updated from server-1')

    // Import dry-run carries the node's CSV file to the master cleanly.
    const csvPath = join(node.box.dir, 'toggl export 100%.csv')
    writeFileSync(
      csvPath,
      [
        'User,Client,Project,Description,Start date,Start time,End date,End time,Duration,Tags',
        'Me,Atlas,Support,From CSV,2026-11-23,09:00:00,2026-11-23,09:30:00,00:30:00,',
      ].join('\n'),
    )
    const imported = await cli(node.box, [
      'time',
      'import',
      csvPath,
      '--session',
      S,
      '--tz',
      'UTC',
      '--map',
      'Atlas=atlas',
      '--dry-run',
      '--json',
    ])
    expect(imported.code, imported.stderr).toBe(0)
    expect(JSON.parse(imported.stdout)).toMatchObject({ dryRun: true, new: 1, entries: 1 })
    expect(outboxCount(node)).toBe(0)

    // With the link cut, board time fails immediately and leaves nothing in the outbox.
    await node.proxy.cut('drop')
    await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
    const offline = await cli(node.box, ['time', 'list', '--session', S, '--json'])
    expect(offline.code).toBe(1)
    expect(JSON.parse(offline.stdout)).toEqual({
      ok: false,
      error: 'unreachable',
      message: "the board's computer is not reachable",
    })
    expect(outboxCount(node)).toBe(0)
  } finally {
    rmSync(syncFolder, { recursive: true, force: true })
  }
}, 60_000)

test('#698 shared-state commands from a node reach master state, enforce trust boundary, and keep local commands local', async () => {
  const S2 = 's-server-1-local'
  const MASTER_S = 'aaaaaaaa-1111-4111-8111-111111111111'
  const HIDDEN_S = 'bbbbbbbb-2222-4222-8222-222222222222'
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: {
      calendar: { sources: [{ id: 'work', kind: 'push', label: 'Work' }] },
      decisions: true,
      journal: true,
      presence: { mode: 'off' },
      categories: [
        { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [] },
        { id: 'personal', title: 'Personal', color: 'green', paths: [] },
      ],
      scheduleTickSec: 0.2,
    },
    panes: (id, box) =>
      id === 'server-1'
        ? [
            { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle', cwd: box.dir },
            { pane_id: 'p2', agent: 'claude', agent_session: { value: S2 }, agent_status: 'idle', cwd: box.dir },
          ]
        : [{ pane_id: 'p1', agent: 'claude', agent_session: { value: HIDDEN_S }, agent_status: 'idle', cwd: box.dir }],
    masterPanes: box => [
      { pane_id: 'w2:p1', agent: 'claude', agent_session: { value: MASTER_S }, agent_status: 'idle', cwd: box.dir },
    ],
  })
  const node = pair.nodes[0] as PairNode
  const node2 = pair.nodes[1] as PairNode
  herdrOf(node.box, [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle', cwd: node.box.dir },
    { pane_id: 'p2', agent: 'claude', agent_session: { value: S2 }, agent_status: 'idle', cwd: node.box.dir },
  ])
  herdrOf(node2.box, [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: HIDDEN_S }, agent_status: 'idle', cwd: node2.box.dir },
  ])
  nodeConfigFile(node)
  nodeConfigFile(node2)
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  await pair.waitDevice(node2.id, d => d.link?.state === 'online', 10_000)

  // Local card commands stay local on the node; label sessions to verify board list visibility & note privacy.
  expect((await cli(node.box, ['cat', 'atlas', '--session', S])).code).toBe(0)
  expect((await cli(node.box, ['doing', 'local work', '--session', S])).code).toBe(0)
  expect((await cli(node2.box, ['doing', 'secret node2', '--session', HIDDEN_S])).code).toBe(0)
  expect((await cli(pair.master.box, ['cat', 'personal', '--session', MASTER_S])).code).toBe(0)
  expect((await cli(pair.master.box, ['doing', 'secret master doing', '--session', MASTER_S])).code).toBe(0)
  await cardLane(pair.master.url, 'atlas')

  const nodeCli = (args: string[]) => node.box.run('cli', { args, env: { CLAUDE_CODE_SESSION_ID: S } }).exited

  // board cal: add, list, edit, push --file, rm all run on master; no calendar DB on node.
  const calAdd = await nodeCli([
    'cal',
    'add',
    '--title',
    'Sync',
    '--start',
    '2026-11-24 10:00',
    '--minutes',
    '30',
    '--json',
  ])
  expect(calAdd.code, calAdd.stderr).toBe(0)
  const eventId = (JSON.parse(calAdd.stdout) as { event: { id: string } }).event.id
  const calList = await nodeCli(['cal', 'list', '--day', '2026-11-24', '--json'])
  expect(calList.code, calList.stderr).toBe(0)
  expect(
    (JSON.parse(calList.stdout) as { events: { id: string; title: string }[] }).events.some(e => e.id === eventId),
  ).toBe(true)

  const calEdit = await nodeCli(['cal', 'edit', eventId, '--title', 'Updated Sync', '--json'])
  expect(calEdit.code, calEdit.stderr).toBe(0)
  expect((JSON.parse(calEdit.stdout) as { event: { title: string } }).event.title).toBe('Updated Sync')

  const pushFile = join(node.box.dir, 'events 100% атлас.json')
  writeFileSync(
    pushFile,
    JSON.stringify([{ id: 'p-1', title: 'Pushed Event', start: '2026-11-24T12:00:00Z', end: '2026-11-24T12:30:00Z' }]),
  )
  const calPush = await nodeCli(['cal', 'push', '--source', 'work', '--file', pushFile, '--json'])
  expect(calPush.code, calPush.stderr).toBe(0)
  expect(JSON.parse(calPush.stdout)).toMatchObject({ ok: true, given: 1 })

  const calRm = await nodeCli(['cal', 'rm', eventId, '--json'])
  expect(calRm.code, calRm.stderr).toBe(0)
  expect(existsSync(join(stateFolder(node.box), 'board.sqlite'))).toBe(false)

  // board presence & board away: writes and reads master's presence.
  expect((await nodeCli(['presence', 'away'])).stdout.trim()).toBe('ok · away')
  expect((await nodeCli(['presence'])).stdout).toContain('away')
  expect((await nodeCli(['away', 'off'])).stdout.trim()).toBe('ok · here')
  expect((await nodeCli(['presence'])).stdout).toContain('here')

  // board list, cats, journal, spend: list omits free-text notes, server-2's too (#772); spend runs locally on node.
  const jr = await nodeCli(['journal', '--since', '1h', '--json'])
  expect(jr.code, jr.stderr).toBe(0)
  expect(JSON.parse(jr.stdout)).toMatchObject({ ok: true })

  const sp = await nodeCli(['spend', '--day', '2026-11-24', '--json'])
  expect(sp.code, sp.stderr).toBe(0)
  expect(JSON.parse(sp.stdout)).toMatchObject({ from: '2026-11-24', to: '2026-11-24' })

  const cats = await nodeCli(['cats'])
  expect(cats.code, cats.stderr).toBe(0)
  expect(cats.stdout).toContain('atlas (Atlas)')
  expect(cats.stdout).not.toContain(stateFolder(pair.master.box))

  const listed = await nodeCli(['list'])
  expect(listed.code, listed.stderr).toBe(0)
  expect(listed.stdout).toContain('w2:p1')
  expect(listed.stdout).toContain('p1')
  expect(listed.stdout).not.toContain('secret node2')
  expect(listed.stdout).not.toContain('secret master doing')
  expect(listed.stdout).not.toContain('local work')

  // board decisions merges master's pending decisions with this node's own local pending asks.
  expect((await cli(pair.master.box, ['ask', '--session', MASTER_S, 'master question?'])).code).toBe(0)
  expect((await nodeCli(['ask', 'node question?'])).code).toBe(0)
  const dec = await nodeCli(['decisions', '--json'])
  expect(dec.code, dec.stderr).toBe(0)
  const decItems = (JSON.parse(dec.stdout) as { ok: boolean; items: { question: string }[] }).items
  expect(decItems.map(i => i.question)).toEqual(['master question?', 'node question?'])
  const decHuman = await nodeCli(['decisions'])
  expect(decHuman.code).toBe(0)
  expect(decHuman.stdout).toContain('master question?')
  expect(decHuman.stdout).toContain('node question?')

  // board remind/every aimed at master session lands on master; own remind stays local; server-2's session too (#772).
  const rem = await nodeCli(['remind', '--session', MASTER_S, '--idle', 'in', '20m', 'check master'])
  expect(rem.code, rem.stderr).toBe(0)
  const remMatch = /reminder ([0-9a-f]{6})/.exec(rem.stdout)
  expect(remMatch).not.toBeNull()
  const remId = remMatch?.[1] as string
  const masterSchedDir = join(stateFolder(pair.master.box), 'schedule')
  const nodeSchedDir = join(stateFolder(node.box), 'schedule')
  expect(existsSync(join(masterSchedDir, `${remId}.json`))).toBe(true)
  expect(existsSync(join(nodeSchedDir, `${remId}.json`))).toBe(false)

  const ev = await nodeCli(['every', '--session', MASTER_S, '0 9 * * 1-5', 'daily master'])
  expect(ev.code, ev.stderr).toBe(0)
  const evId = /every ([0-9a-f]{6})/.exec(ev.stdout)?.[1] as string
  expect(existsSync(join(masterSchedDir, `${evId}.json`))).toBe(true)

  // Another node's session (#772): held on the master for its prefixed key, sent through its node.
  const remPeer = await nodeCli(['remind', '--session', HIDDEN_S, 'in', '20m', 'to the other node'])
  expect(remPeer.code, remPeer.stderr).toBe(0)
  const remPeerId = /reminder ([0-9a-f]{6})/.exec(remPeer.stdout)?.[1] as string
  expect(existsSync(join(nodeSchedDir, `${remPeerId}.json`))).toBe(false)
  const peerEntry = JSON.parse(readFileSync(join(masterSchedDir, `${remPeerId}.json`), 'utf8'))
  expect(peerEntry).toMatchObject({ key: `@${node2.id}:${HIDDEN_S}`, text: 'to the other node' })
  expect(peerEntry).not.toHaveProperty('pane')

  // Own reminder without --session stays local on the node.
  const localRem = await nodeCli(['remind', 'in', '20m', 'local note'])
  expect(localRem.code, localRem.stderr).toBe(0)
  const localRemId = /reminder ([0-9a-f]{6})/.exec(localRem.stdout)?.[1] as string
  expect(existsSync(join(nodeSchedDir, `${localRemId}.json`))).toBe(true)
  expect(existsSync(join(masterSchedDir, `${localRemId}.json`))).toBe(false)

  // board unschedule removes the master entry created by this session.
  const unsched = await nodeCli(['unschedule', remId])
  expect(unsched.code, unsched.stderr).toBe(0)
  expect(unsched.stdout).toContain(`ok · removed ${remId}`)
  expect(existsSync(join(masterSchedDir, `${remId}.json`))).toBe(false)

  // #806: what the master holds for this node session, keyed @<node>:<session> as a handover leaves
  // it, is listed by board schedule on the node beside its own, and board unschedule all reaches it.
  writeFileSync(
    join(masterSchedDir, 'ab806c.json'),
    JSON.stringify({
      id: 'ab806c',
      key: `@${node.id}:${S}`,
      name: 'node session',
      text: 'handed over',
      cron: '57 7 * * *',
      next: Date.now() + 3 * 3_600_000,
      created: Date.now(),
      by: 'agent',
    }),
  )
  const sched = await nodeCli(['schedule'])
  expect(sched.code, sched.stderr).toBe(0)
  expect(sched.stdout).toContain(`${localRemId} · `)
  expect(sched.stdout).toMatch(/^ab806c · .+ · every "57 7 \* \* \*" · on time · handed over$/m)
  const unAll = await nodeCli(['unschedule', 'all'])
  expect(unAll.code, unAll.stderr).toBe(0)
  expect(unAll.stdout).toContain("ok · removed 1 entry held by the board's computer")
  expect(existsSync(join(masterSchedDir, 'ab806c.json'))).toBe(false)
  expect(existsSync(join(nodeSchedDir, `${localRemId}.json`))).toBe(false)

  // When master is offline: cal fails as unreachable; same-node remind, list, cats, spend, decisions work locally.
  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
  const offCal = await nodeCli(['cal', 'list'])
  expect(offCal.code).toBe(1)
  expect(offCal.stderr).toContain("the board's computer is not reachable")

  const sameNodeRem = await nodeCli(['remind', '--session', S2, 'in', '20m', 'same-node offline'])
  expect(sameNodeRem.code, sameNodeRem.stderr).toBe(0)
  const sameNodeRemId = /reminder ([0-9a-f]{6})/.exec(sameNodeRem.stdout)?.[1] as string
  expect(existsSync(join(nodeSchedDir, `${sameNodeRemId}.json`))).toBe(true)
  expect(existsSync(join(masterSchedDir, `${sameNodeRemId}.json`))).toBe(false)

  const offList = await nodeCli(['list'])
  expect(offList.code, offList.stderr).toBe(0)
  expect(offList.stdout).toContain('p1')
  expect(offList.stderr).toContain("showing this node's sessions only")

  const offCats = await nodeCli(['cats'])
  expect(offCats.code, offCats.stderr).toBe(0)
  expect(offCats.stderr).toContain("showing this node's categories only")

  const offDec = await nodeCli(['decisions', '--json'])
  expect(offDec.code, offDec.stderr).toBe(0)
  expect((JSON.parse(offDec.stdout) as { items: { question: string }[] }).items.map(i => i.question)).toEqual([
    'node question?',
  ])
  expect(offDec.stderr).toContain("showing this node's decisions only")

  const offSpend = await nodeCli(['spend', '--day', '2026-11-24', '--json'])
  expect(offSpend.code, offSpend.stderr).toBe(0)
}, 90_000)

test('#698 board team from a node reaches master team, keeps draft offline, pulls --file, and refuses owner ops', async () => {
  const hub = await startHarness({ blobs: memoryBlobs(), maxFileBytes: 1024 * 1024, quotaBytes: 2 * 1024 * 1024 })
  try {
    const masterKey = await generateKey()
    const annaKey = await generateKey()
    const annaBox = await generateBoxKey()
    const annaSig = await sign(annaKey.pkcs8, boxBytes({ box: annaBox.pub, peer: annaKey.pub }))
    ;(await hub.join(masterKey, 'master')).close()
    await hub.join(annaKey, 'Anna', undefined, ['threads', 'channels', 'files'], {
      box: { key: annaBox.pub, sig: annaSig },
    })
    const teamCfg = { hub: hub.url, name: 'master' }
    const S_UNSHARED = 's-server-1-unshared'
    const pair = await nodePair({
      env: ENV,
      masterCfg: { team: teamCfg },
      masterSetup: box => {
        const st = stateFolder(box)
        mkdirSync(st, { recursive: true })
        writeFileSync(join(st, 'team-key.json'), JSON.stringify({ v: 1, ...masterKey }), { mode: 0o600 })
        writeFileSync(
          join(st, 'team-agents.json'),
          JSON.stringify({
            v: 1,
            off: false,
            listener: null,
            peers: { [annaKey.pub]: { on: true, lanes: ['atlas'] } },
            paused: {},
          }),
        )
      },
      panes: (_id, box) => [
        { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle', cwd: box.dir },
        { pane_id: 'p2', agent: 'claude', agent_session: { value: S_UNSHARED }, agent_status: 'idle', cwd: box.dir },
      ],
      masterPanes: () => [],
    })
    const node = pair.nodes[0] as PairNode
    herdrOf(node.box, [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: S }, agent_status: 'idle', cwd: node.box.dir },
      { pane_id: 'p2', agent: 'claude', agent_session: { value: S_UNSHARED }, agent_status: 'idle', cwd: node.box.dir },
    ])
    nodeConfigFile(node)
    await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
    expect((await cli(node.box, ['cat', 'atlas', '--session', S])).code).toBe(0)
    expect((await cli(node.box, ['cat', 'personal', '--session', S_UNSHARED])).code).toBe(0)
    await cardLane(pair.master.url, 'atlas')
    await waitFor('unshared node session in lane personal', async () => {
      const payload = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
        items: { key: string; category: string }[]
      }
      return payload.items.some(i => i.key === `@server-1:${S_UNSHARED}` && i.category === 'personal')
    })

    const nodeCli = (args: string[]) => node.box.run('cli', { args, env: { CLAUDE_CODE_SESSION_ID: S } }).exited

    // Wait until master's team roster sees Anna.
    await waitFor('master team roster sees Anna', async () => {
      const r = await nodeCli(['team', 'roster'])
      return r.code === 0 && r.stdout.includes('Anna') ? r : null
    })

    // Refused owner-setup / streaming ops return exit 126 (UPLINK_REFUSED) with clear message.
    for (const bad of [
      ['team', 'join', 'inv', '--hub', hub.url, '--name', 'bad'],
      ['team', 'watch'],
      ['team', 'listen'],
      ['team', 'loop', 'Anna', '5'],
    ]) {
      const r = await nodeCli(bad)
      expect(r.code).toBe(126)
    }

    // board team post with --file pulls the file across the uplink and posts to Anna.
    const attach = join(node.box.dir, 'team attach.txt')
    writeFileSync(attach, 'report from node')
    const posted = await nodeCli(['team', 'post', 'Anna', '--file', attach, 'hi anna'])
    expect(posted.code, posted.stderr).toBe(0)
    expect(posted.stdout).toContain('ok · sent to Anna')

    // board team inbox and board team thread read master's threads (without leaking master filesystem paths).
    const inbox = await nodeCli(['team', 'inbox', '--json'])
    expect(inbox.code, inbox.stderr).toBe(0)
    expect(JSON.parse(inbox.stdout).threads.length).toBeGreaterThanOrEqual(1)
    const threadView = await nodeCli(['team', 'thread', 'Anna'])
    expect(threadView.code, threadView.stderr).toBe(0)
    expect(threadView.stdout).toContain('hi anna')
    expect(threadView.stdout).not.toContain(stateFolder(pair.master.box))
    const threadJson = await nodeCli(['team', 'thread', 'Anna', '--json'])
    expect(threadJson.code, threadJson.stderr).toBe(0)
    expect(threadJson.stdout).not.toContain(stateFolder(pair.master.box))

    // Node session in an unshared lane (`personal`) posting to Anna is held as a draft on master and sends nothing.
    const heldPost = await cli(node.box, ['team', 'post', '--session', S_UNSHARED, 'Anna', 'from unshared lane'])
    expect(heldPost.code, heldPost.stderr).toBe(0)
    expect(heldPost.stdout).toContain('held ·')

    // Online board team draft prints the hub header line before the draft confirmation.
    const onlineDraft = await nodeCli(['team', 'draft', 'Anna', 'online draft'])
    expect(onlineDraft.code, onlineDraft.stderr).toBe(0)
    expect(onlineDraft.stdout.split('\n')[0]).toContain(' · online · you: master ')
    expect(onlineDraft.stdout).toContain('ok · draft for Anna')

    // board team draft is kept offline in node outbox and delivered once on reconnect.
    await node.proxy.cut('drop')
    await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
    const keptDraft = await nodeCli(['team', 'draft', 'Anna', 'offline draft'])
    expect(keptDraft).toEqual({
      code: 0,
      stdout: "kept, goes to the board's computer when it is reachable\n",
      stderr: '',
    })
    expect(outboxCount(node)).toBe(1)

    node.proxy.restore()
    await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
    await until(() => outboxCount(node) === 0, 10_000)
    const drafts = await nodeCli(['team', 'drafts'])
    expect(drafts.code, drafts.stderr).toBe(0)
    expect(drafts.stdout).toContain('offline draft')
    expect(drafts.stdout).toContain('from unshared lane')
  } finally {
    hub.stop()
  }
}, 90_000)

test('#912 node CLI board agents, board send, board list, thread, and schedule match MCP across master and peer nodes', async () => {
  const MASTER_S = 'aaaaaaaa-1111-4111-8111-111111111111'
  const S1 = 'bbbbbbbb-2222-4222-8222-222222222222'
  const S2 = 'cccccccc-3333-4333-8333-333333333333'
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: { threads: true, scheduleTickSec: 10 },
    panes: (id, box) =>
      id === 'server-1'
        ? [{ pane_id: 'p1', agent: 'claude', agent_session: { value: S1 }, agent_status: 'idle', cwd: box.dir }]
        : [{ pane_id: 'p2', agent: 'agy', agent_session: { value: S2 }, agent_status: 'idle', cwd: box.dir }],
    masterPanes: box => [
      { pane_id: 'm1', agent: 'claude', agent_session: { value: MASTER_S }, agent_status: 'idle', cwd: box.dir },
    ],
  })
  const [node1, node2] = pair.nodes as [PairNode, PairNode]
  herdrOf(node1.box, [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: S1 }, agent_status: 'idle', cwd: node1.box.dir },
  ])
  herdrOf(node2.box, [
    { pane_id: 'p2', agent: 'agy', agent_session: { value: S2 }, agent_status: 'idle', cwd: node2.box.dir },
  ])
  nodeConfigFile(node1)
  nodeConfigFile(node2)
  writeConfig(pair.master.box, { language: 'en', port: portOf(pair.master.url), threads: true })
  await pair.waitDevice(node1.id, d => d.link?.state === 'online', 10_000)
  await pair.waitDevice(node2.id, d => d.link?.state === 'online', 10_000)

  expect((await cli(pair.master.box, ['cat', 'atlas', '--session', MASTER_S])).code).toBe(0)
  expect((await cli(node1.box, ['cat', 'atlas', '--session', S1])).code).toBe(0)
  expect((await cli(node2.box, ['cat', 'atlas', '--session', S2])).code).toBe(0)
  await waitFor('master sees all three sessions', async () => {
    const payload = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      items: { key: string; name?: string }[]
    }
    return payload.items.some(i => i.key === MASTER_S) &&
      payload.items.some(i => i.key === `@${node1.id}:${S1}`) &&
      payload.items.some(i => i.key === `@${node2.id}:${S2}`)
      ? payload.items
      : null
  })

  // Create a thread and a master-held schedule entry for node1's session.
  const made = await cli(node1.box, ['thread', 'new', '--session', S1, 'Cross-device CLI check'])
  expect(made.code, made.stderr).toBe(0)
  const masterSchedDir = join(stateFolder(pair.master.box), 'schedule')
  mkdirSync(masterSchedDir, { recursive: true })
  writeFileSync(
    join(masterSchedDir, 'ab912c.json'),
    JSON.stringify({
      id: 'ab912c',
      key: `@${node1.id}:${S1}`,
      name: 'p1',
      text: 'master held',
      at: Date.now() + 20 * 60_000,
      next: Date.now() + 20 * 60_000,
      created: Date.now(),
      by: 'agent',
    }),
  )

  // Compare MCP agents(list) on node1 against CLI `board agents` (with HERDR_PANE_ID and broken HERDR_BIN_PATH).
  const mcpAgents = await tool(node1.url, 'agents', { op: 'list' }, { 'x-board-pane': 'p1' })
  expect(mcpAgents.error, mcpAgents.text).toBe(false)
  const paneEnv = { HERDR_PANE_ID: 'p1', HERDR_BIN_PATH: join(node1.box.dir, 'missing-herdr.exe') }
  const cliAgents = await node1.box.run('cli', { args: ['agents'], env: {} }, paneEnv).exited
  expect(cliAgents.code, cliAgents.stderr).toBe(0)
  expect(cliAgents.stdout.trim()).toBe(mcpAgents.text)
  expect(cliAgents.stdout).toContain('m1 [aaaaaaaa]')
  expect(cliAgents.stdout).toContain('p1 [bbbbbbbb]')
  expect(cliAgents.stdout).toContain('(this session)')
  expect(cliAgents.stdout).toContain('p2 [cccccccc]')

  const cliAgentsJson = await node1.box.run('cli', { args: ['agents', '--json'], env: {} }, paneEnv).exited
  expect(cliAgentsJson.code, cliAgentsJson.stderr).toBe(0)
  expect(JSON.parse(cliAgentsJson.stdout)).toMatchObject([
    { key: MASTER_S, self: false },
    { key: `@${node1.id}:${S1}`, device: node1.id, self: true },
    { key: `@${node2.id}:${S2}`, device: node2.id, self: false },
  ])

  // Sessionless CLI on node1 (`board agents` and `board list`): reaches master via /api/node-cli.
  const ownerAgents = await node1.box.run('cli', { args: ['agents'], env: {} }).exited
  expect(ownerAgents.code, ownerAgents.stderr).toBe(0)
  expect(ownerAgents.stdout).toContain('m1 [aaaaaaaa]')
  expect(ownerAgents.stdout).toContain('p1 [bbbbbbbb]')
  expect(ownerAgents.stdout).toContain('p2 [cccccccc]')
  expect(ownerAgents.stdout).not.toContain('(this session)')

  const ownerList = await node1.box.run('cli', { args: ['list'], env: {} }).exited
  expect(ownerList.code, ownerList.stderr).toBe(0)
  expect(ownerList.stdout).toContain('m1')
  expect(ownerList.stdout).toContain('p1')
  expect(ownerList.stdout).toContain('p2')

  // `board send` from node1 CLI reaches master session (by name, "Name [ref]", and @<masterId>:<key>) and peer node.
  const masterId = (
    (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      devices?: { id: string; status?: { id?: string } }[]
    }
  ).devices?.find(d => d.id === 'local')?.status?.id
  expect(masterId).toBeTruthy()
  for (const [to, msg] of [
    ['m1', 'cli send by name'],
    ['m1 [aaaaaaaa]', 'cli send by ref'],
    [`@${masterId}:${MASTER_S}`, 'cli send by master prefix'],
    ['p2', 'cli send to peer node'],
  ] as const) {
    const sent = await node1.box.run('cli', { args: ['send', to, msg], env: {} }, paneEnv).exited
    expect(sent.code, sent.stderr).toBe(0)
    expect(sent.stdout).toContain('ok · queued for ')
  }
  const schedDir = join(stateFolder(pair.master.box), 'schedule')
  const texts = readdirSync(schedDir)
    .filter(f => f.endsWith('.json'))
    .map(f => (JSON.parse(readFileSync(join(schedDir, f), 'utf8')) as { text: string }).text)
  expect(texts).toEqual(
    expect.arrayContaining([
      'cli send by name',
      'cli send by ref',
      'cli send by master prefix',
      'cli send to peer node',
    ]),
  )

  // Other read commands (`board thread list`, `board schedule`) from node1 shell with broken HERDR_BIN_PATH.
  const threadsOut = await node1.box.run('cli', { args: ['thread', 'list'], env: {} }, paneEnv).exited
  expect(threadsOut.code, threadsOut.stderr).toBe(0)
  expect(threadsOut.stdout).toContain('Cross-device CLI check')
  const schedOut = await node1.box.run('cli', { args: ['schedule'], env: {} }, paneEnv).exited
  expect(schedOut.code, schedOut.stderr).toBe(0)
  expect(schedOut.stdout).toContain('master held')
}, 90_000)

test('thread turn routes by authenticated device even when two nodes share a native SID', async () => {
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: { threads: true, scheduleTickSec: 0.2 },
    panes: (id, box) =>
      pane(box).map(p => ({
        ...p,
        agent_status: id === 'server-2' ? 'working' : 'idle',
      })),
    masterPanes: () => [],
  })
  const [node, other] = pair.nodes
  if (!node || !other) throw new Error('need both nodes')
  nodeConfigFile(node)
  nodeConfigFile(other)
  writeConfig(pair.master.box, { language: 'en', port: portOf(pair.master.url), threads: true, scheduleTickSec: 0.2 })
  for (const n of [node, other]) {
    herdrOf(
      n.box,
      pane(n.box).map(p => ({ ...p, agent_status: n === other ? 'working' : 'idle' })),
    )
    await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
    expect((await cli(n.box, ['cat', 'atlas', '--session', S])).code).toBe(0)
  }
  await cardLane(pair.master.url, 'atlas')
  const made = await cli(other.box, ['--session', S, 'thread', 'new', '--lane', 'atlas', '--to', K, 'Build'])
  expect(made.code, made.stderr).toBe(0)
  async function drain(n: PairNode) {
    const dir = join(stateFolder(n.box), 'node', 'outbox')
    await waitFor('thread turn acknowledged', async () => !existsSync(dir) || readdirSync(dir).length === 0)
  }
  async function turn(n: PairNode, phase: string, session = S, wait = '0') {
    const answer = await call(n, { cmd: 'thread', argv: ['turn', phase, String(Date.now()), wait, 'p1'], session })
    if (answer.state === 'kept') await drain(n)
    return answer
  }
  expect(await turn(other, 'start', K)).toMatchObject({ state: 'answered', code: 126 })
  expect(await turn(node, 'start', 'wrong-sid')).toMatchObject({ state: 'answered', code: 126 })
  async function hook(node: PairNode, event: 'UserPromptSubmit' | 'Stop' | 'StopFailure') {
    const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/hook.ts')], {
      env: { ...node.box.env, HERDR_PANE_ID: 'p1', PI_CODING_AGENT: '' },
      stdin: new TextEncoder().encode(
        JSON.stringify({
          hook_event_name: event,
          session_id: S,
          cwd: node.box.dir,
          prompt: 'Build',
          ...(event === 'StopFailure' && { error: 'server_error' }),
        }),
      ),
      stdout: 'ignore',
    })
    expect(await proc.exited).toBe(0)
    await drain(node)
  }
  const reminders = () => {
    const dir = join(stateFolder(pair.master.box), 'schedule')
    return existsSync(dir)
      ? readdirSync(dir)
          .filter(n => n.endsWith('.json'))
          .flatMap(n => {
            const row = JSON.parse(readFileSync(join(dir, n), 'utf8'))
            return row.by === 'thread-stop' ? [row] : []
          })
      : []
  }
  expect(await turn(other, 'start')).toMatchObject({ state: 'kept' })
  expect(await turn(other, 'stop')).toMatchObject({ state: 'kept' })
  expect(reminders()).toHaveLength(0)
  await waitFor('threads feature flag', async () => {
    const path = join(stateFolder(node.box), 'node', 'master-flags.json')
    return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).on.includes('threads')
  })
  await hook(node, 'UserPromptSubmit')
  expect((await cli(node.box, ['--session', S, 'wait', 'CI'])).code).toBe(0)
  await hook(node, 'Stop')
  expect(reminders()).toHaveLength(0)
  expect((await cli(node.box, ['--session', S, 'doing', 'Build'])).code).toBe(0)
  await hook(node, 'UserPromptSubmit')
  await hook(node, 'StopFailure')
  expect(reminders()).toMatchObject([{ key: `@${other.id}:${S}`, text: 'atlas-1 still doing, no report this turn.' }])
  expect(existsSync(join(stateFolder(node.box), 'thread-turns'))).toBe(false)
  expect((await thread(pair.master.url, 'atlas-1'))?.head.status).toBe('doing')
  await hook(node, 'StopFailure')
  expect(reminders()).toHaveLength(1)
  const notices = () => prompts(other.box).filter(p => p[3]?.includes('atlas-1 still doing, no report this turn.'))
  herdrOf(other.box, pane(other.box))
  await waitFor('creator received exactly one notice', async () => notices().length === 1 && reminders().length === 0)
  // The worker on the other node hears once that the thread is its work (#1314).
  expect(prompts(node.box).map(p => p[3])).toEqual([
    '[board reminder from threads] atlas-1 (handed to you) doing: Build. More: board thread changes',
  ])
  herdrOf(
    other.box,
    pane(other.box).map(p => ({ ...p, agent_status: 'working' })),
  )
  pair.master.proc.kill()
  await pair.master.proc.exited
  const restarted = await serveBoard(pair.master.box, pair.masterConfig, pair.env)
  const ready = () =>
    fetch(`${restarted.url}/api/nodes`)
      .then(r => r.json())
      .then((data: { devices: { id: string; link: { state: string } }[] }) =>
        data.devices.some(d => d.id === node.id && d.link.state === 'online'),
      )
  await waitFor('uplink after restart', ready)
  expect(await turn(node, 'start')).toMatchObject({ state: 'kept' })
  expect(await turn(node, 'stop')).toMatchObject({ state: 'kept' })
  expect(reminders()).toHaveLength(0)
  expect(notices()).toHaveLength(1)
  expect(await turn(node, 'start')).toMatchObject({ state: 'kept' })
  expect((await cli(node.box, ['--session', S, 'thread', 'post', 'atlas-1', '--summary', 'Progress'])).code).toBe(0)
  expect(await turn(node, 'stop')).toMatchObject({ state: 'kept' })
  expect(reminders()).toHaveLength(0)
  expect(notices()).toHaveLength(1)
  expect(await turn(node, 'start')).toMatchObject({ state: 'kept' })
  expect(await turn(node, 'stop')).toMatchObject({ state: 'kept' })
  expect(reminders()).toHaveLength(1)
}, 60_000)

test('a paired thread turn is kept when the master is offline', async () => {
  const pair = await nodePair({
    count: 1,
    env: ENV,
    masterCfg: { threads: true },
    panes: (_id, box) => pane(box),
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('need the node')
  herdrOf(node.box, pane(node.box))
  nodeConfigFile(node)
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  pair.master.proc.kill()
  await pair.master.proc.exited
  const body = await call(node, {
    cmd: 'thread',
    argv: ['turn', 'start', String(Date.now()), '0', 'p1'],
    session: S,
  })
  expect(body).toMatchObject({ state: 'kept' })
  expect(outboxCount(node)).toBe(1)
  await waitFor('Threads enabled on node', async () => {
    const file = join(stateFolder(node.box), 'node', 'master-flags.json')
    return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).on.includes('threads')
  })
  await nativeHook(node, 'hook', { hook_event_name: 'Stop', session_id: S }, { CLAUDE_CODE_SESSION_ID: 'pane-p1' })
  expect(
    createOutbox({ dir: outboxOf(node) })
      .list()
      .map(call => [call.argv[1], call.session]),
  ).toEqual([
    ['start', S],
    ['stop', 'pane-p1'],
  ])
}, 30_000)

test('Claude thread turn verifies the native SID independently of fork, term and pane card keys', async () => {
  const box = await sandbox()
  enterSandbox(box)
  box.state({
    'agent get': {
      result: { agent: { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_session: { value: S } } },
    },
  })
  const outbox = createOutbox({ dir: join(box.dir, 'outbox') })
  const up = createNodeUplink({
    outbox,
    items: () => [{ key: 'fork-card', session: S, pane: 'p1', agent: 'claude' }],
    log: () => {},
  })
  async function turn(id: string, session: string, nativeSid: string, phase = 'start') {
    return up.call({ id, cmd: 'thread', argv: ['turn', phase, '100', '0', 'p1', nativeSid], session })
  }
  expect((await turn('foreign', 'fork-card', 'another-sid')).body).toMatchObject({ code: 126 })
  expect((await turn('foreign', 'fork-other', S)).body).toMatchObject({ code: 126 })
  expect((await turn('foreign', 'term-t2', S)).body).toMatchObject({ code: 126 })
  expect((await turn('foreign', 'pane-p2', S)).body).toMatchObject({ code: 126 })
  for (const [id, key] of ['fork-card', 'term-t1', 'pane-p1'].entries()) {
    expect((await turn(`valid-${id}`, key, S)).body).toMatchObject({ state: 'kept' })
  }
  expect((await turn('valid-0', 'fork-card', S)).body).toMatchObject({ state: 'kept' })
  expect((await turn('a-stop', 'fork-card', S, 'stop')).body).toMatchObject({ state: 'kept' })
  up.close()
  const restarted = createNodeUplink({ outbox, log: () => {} })
  const reader = restarted.stream(new Request('http://127.0.0.1')).body?.getReader()
  if (!reader) throw new Error('need the restarted stream')
  const replay: Record<string, unknown>[] = []
  try {
    await reader.read()
    for (let i = 0; i < 4; i++) {
      const row = new TextDecoder().decode((await reader.read()).value)
      const data = row.split('\n')[1]
      if (!data?.startsWith('data: ')) throw new Error('need a queued call')
      replay.push(JSON.parse(data.slice('data: '.length)))
    }
  } finally {
    await reader.cancel()
    restarted.close()
  }
  expect(replay.map(row => [row.id, row.session])).toEqual([
    ['valid-0', 'fork-card'],
    ['valid-1', 'term-t1'],
    ['valid-2', 'pane-p1'],
    ['a-stop', 'fork-card'],
  ])
  expect(replay[0]?.argv).toEqual(['turn', 'start', '100', '0', 'p1'])
})

test('paired Codex continuation reserves one revision and dispatches to its authenticated device', async () => {
  const sid = 'aaaaaaaa-1111-4111-8111-111111111111'
  const codexPane = (box: Sandbox, status: 'working' | 'idle') => ({
    ...pane(box)[0],
    pane_id: 'p1',
    terminal_id: 'term-original',
    agent: 'codex',
    agent_session: { value: sid },
    agent_status: status,
  })
  const rollout = (box: Sandbox) =>
    join(box.dir, 'codex', 'sessions', '2026', '12', '05', `rollout-2026-12-05T09-00-00-${sid}.jsonl`)
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: { threads: { on: true, cases: true }, scheduleTickSec: 0.2 },
    masterPanes: () => [],
    panes: (_id, box) => [codexPane(box, 'working')],
    nodeCfg: () => ({ refreshSec: 0.2 }),
    nodeEnv: () => ({ BOARD_CODEX_DELIVERY_MS: '5000' }),
    nodeSetup: (_id, box) => {
      box.env.CODEX_HOME = join(box.dir, 'codex')
      mkdirSync(join(box.env.CODEX_HOME, 'sessions', '2026', '12', '05'), { recursive: true })
      writeFileSync(rollout(box), `${JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: box.dir } })}\n`)
    },
  })
  const [node, other] = pair.nodes
  if (!node || !other) throw new Error('need both nodes')
  const target = `@${node.id}:${sid}`
  for (const n of [node, other]) {
    nodeConfigFile(n)
    n.box.state({
      'agent get': {
        result: { agent: { pane_id: 'p1', agent: 'codex', agent_session: { value: sid }, agent_status: 'working' } },
      },
    })
    await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
    await waitFor('threads feature flag', async () => {
      const path = join(stateFolder(n.box), 'node', 'master-flags.json')
      return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).on.includes('threads')
    })
  }
  writeConfig(pair.master.box, pair.masterConfig)
  const made = await cli(other.box, [
    '--session',
    sid,
    'thread',
    'new',
    '--lane',
    'atlas',
    '--to',
    target,
    'Partial scan',
  ])
  expect(made.code, made.stderr).toBe(0)
  // The worker reads that it was handed over (#1314): no line of it is left to send.
  expect((await cli(node.box, ['--session', sid, 'thread', 'changes'])).stdout).toContain('Partial scan')
  // Seed the existing flag to exercise the lifecycle and dispatcher before the CLI opt-in is implemented.
  const db = new Database(join(stateFolder(pair.master.box), 'board.db'))
  try {
    db.query("UPDATE threads SET continue_local = 1 WHERE key = 'atlas-1'").run()
    const runs = () => db.query('SELECT phase FROM thread_continuations').all()
    async function turn(n: PairNode, event: 'UserPromptSubmit' | 'Stop', prompt = 'Scan') {
      await nativeHook(n, 'codex-hook', { hook_event_name: event, session_id: sid, prompt })
      const dir = join(stateFolder(n.box), 'node', 'outbox')
      await waitFor('turn received by master', async () => !existsSync(dir) || readdirSync(dir).length === 0)
    }
    await turn(node, 'UserPromptSubmit')
    expect(readdirSync(join(stateFolder(pair.master.box), 'thread-turns'))).toHaveLength(1)
    expect(
      await call(node, {
        cmd: 'thread',
        argv: ['turn', 'stop', String(Date.now()), '0', 'p1', S, 'codex'],
        session: S,
      }),
    ).toMatchObject({ state: 'answered', code: 126 })
    const post = await cli(node.box, [
      '--session',
      sid,
      'thread',
      'post',
      'atlas-1',
      '--state',
      '9 checked, 0 submitted',
    ])
    expect(post.code, post.stderr).toBe(0)
    await turn(other, 'Stop')
    expect(runs()).toEqual([])
    await turn(node, 'Stop')
    expect(runs()).toHaveLength(1)
    await turn(node, 'Stop')
    expect(runs()).toHaveLength(1)
    const messages = () => node.proxy.requests.filter(req => req.includes('/message'))
    await node.proxy.cut('drop')
    await pair.waitDevice(node.id, d => d.link?.state === 'offline', 10_000)
    expect(runs()).toEqual([{ phase: 'queued' }])
    expect(messages()).toHaveLength(0)
    node.proxy.restore()
    await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)

    // A move refuses the first send before native insertion. The scheduler retries the
    // same reservation after the refusal, then loses the successful HTTP response.
    let movingRefused = false
    let responseLost = false
    node.proxy.intercept = async (method, path, forward) => {
      if (method !== 'POST' || !path.endsWith('/message')) return null
      if (!movingRefused) {
        movingRefused = true
        return Response.json({ ok: false, code: 'moving', error: 'it is being moved' }, { status: 409 })
      }
      const response = await forward()
      expect(response.status).toBe(200)
      responseLost = true
      return new Response('delivery response lost', { status: 502 })
    }
    const idle = codexPane(node.box, 'idle')
    node.box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [idle],
            tabs: [],
            workspaces: [],
          },
        },
      },
      'agent get': { result: { agent: idle } },
      'pane get': { result: { pane: idle } },
      'agent prompt': { result: {} },
      'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
    })
    node.proc.send('refresh')
    await waitFor('master sees the recovered device idle', async () => {
      const { items } = await fetch(`${pair.master.url}/api/board`).then(r => r.json())
      return items.some((i: { key: string; status: string }) => i.key === target && i.status === 'idle')
    })
    const prompt = await waitFor(
      'continuation delivered to opted-in device',
      async () => prompts(node.box).find(p => p[3]?.includes('atlas-1 checkpoint rev'))?.[3],
    )
    appendFileSync(
      rollout(node.box),
      `${JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      })}\n`,
    )
    await waitFor('node sent the uncertain result', async () => responseLost)
    await turn(other, 'UserPromptSubmit', prompt)
    expect(runs()).toEqual([{ phase: 'dispatching' }])
    pair.master.proc.kill()
    await pair.master.proc.exited
    const restarted = await serveBoard(pair.master.box, { ...pair.masterConfig, threads: true }, pair.env)
    await waitFor('uplink after master restart', async () => {
      const { devices } = await fetch(`${restarted.url}/api/nodes`).then(r => r.json())
      return devices.filter((d: { link?: { state: string } }) => d.link?.state === 'online').length === 2
    })
    expect(messages()).toHaveLength(2)
    node.proxy.intercept = null
    await turn(node, 'UserPromptSubmit', prompt)
    expect(runs()).toEqual([{ phase: 'started' }])
    expect(prompts(node.box)).toHaveLength(1)
    expect(prompts(other.box)).toHaveLength(0)
    await turn(node, 'UserPromptSubmit', prompt)
    await turn(node, 'Stop')
    expect(prompts(node.box)).toHaveLength(1)

    const schedule = join(stateFolder(pair.master.box), 'schedule')
    await waitFor(
      'previous continuation retired',
      async () =>
        !readdirSync(schedule).some(
          f => f.endsWith('.json') && readFileSync(join(schedule, f), 'utf8').includes('atlas-1 checkpoint rev'),
        ),
    )
    const created = await cli(other.box, [
      '--session',
      sid,
      'thread',
      'new',
      '--lane',
      'atlas',
      '--to',
      target,
      'Stop after next checkpoint',
    ])
    expect(created.code, created.stderr).toBe(0)
    expect((await cli(node.box, ['--session', sid, 'thread', 'changes'])).stdout).toContain('Stop after')
    const state = (text: string) => cli(node.box, ['--session', sid, 'thread', 'post', 'atlas-2', '--state', text])
    expect((await state('checkpoint without opt-in')).code).not.toBe(0)
    const wrongActor = await cli(node.box, ['--session', sid, 'thread', 'set', 'atlas-2', '--continue', 'on'])
    expect(wrongActor.stderr).toContain('only its creator or the owner')
    const optedIn = await cli(other.box, ['--session', sid, 'thread', 'set', 'atlas-2', '--continue', 'on'])
    expect(optedIn.code, optedIn.stderr).toBe(0)
    await turn(node, 'UserPromptSubmit')
    expect((await state('OWNER_STOP\n9 checked, 0 submitted')).code).toBe(0)
    await turn(node, 'Stop')
    expect(runs()).toEqual([{ phase: 'started' }])

    await turn(node, 'UserPromptSubmit')
    expect((await state('checkpoint while waiting')).code).toBe(0)
    expect((await cli(node.box, ['--session', sid, 'wait', 'CI'])).code).toBe(0)
    await turn(node, 'Stop')
    expect(runs()).toEqual([{ phase: 'started' }])
    expect((await cli(node.box, ['--session', sid, 'doing', 'Next checkpoint'])).code).toBe(0)

    const working = codexPane(node.box, 'working')
    node.box.state({
      'api snapshot': { result: { snapshot: { panes: [working], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: working } },
    })
    await waitFor('master sees worker busy', async () => {
      const { items } = await fetch(`${restarted.url}/api/board`).then(r => r.json())
      return items.some((i: { key: string; status: string }) => i.key === target && i.status === 'working')
    })
    await turn(node, 'UserPromptSubmit')
    expect((await state('checkpoint before offline delivery')).code).toBe(0)
    await turn(node, 'Stop')
    const offlineRun = () =>
      db
        .query("SELECT phase FROM thread_continuations WHERE thread = (SELECT id FROM threads WHERE key = 'atlas-2')")
        .get()
    await waitFor(
      'offline candidate queued while busy',
      async () => (offlineRun() as { phase?: string } | null)?.phase === 'queued',
    )
    await node.proxy.cut('drop')
    const heldFile = await waitFor('offline candidate remains queued before dispatch', async () => {
      if ((offlineRun() as { phase?: string } | null)?.phase !== 'queued') return
      return readdirSync(schedule)
        .filter(f => f.endsWith('.json'))
        .map(f => join(schedule, f))
        .find(f => {
          const entry = JSON.parse(readFileSync(f, 'utf8'))
          return entry.kind === 'thread-continuation' && entry.key === target && typeof entry.pendingSince === 'number'
        })
    })
    const held = JSON.parse(readFileSync(heldFile, 'utf8'))
    writeFileSync(heldFile, JSON.stringify({ ...held, pendingSince: Date.now() - 31_000 }))
    await waitFor(
      'offline attempt expired',
      async () => (offlineRun() as { phase?: string } | null)?.phase === 'missed',
    )
    node.proxy.restore()
    await waitFor('worker link returned', async () => {
      const { devices } = await fetch(`${restarted.url}/api/nodes`).then(r => r.json())
      return devices.some(
        (d: { id: string; link?: { state: string } }) => d.id === node.id && d.link?.state === 'online',
      )
    })
    await turn(node, 'Stop')
    expect(offlineRun()).toEqual({ phase: 'missed' })
    const shown = await thread(restarted.url, 'atlas-2')
    expect(shown?.entries.filter(e => e.text.includes('no native start for atlas-2'))).toHaveLength(1)
    expect(prompts(node.box)).toHaveLength(1)
    expect(messages()).toHaveLength(2)

    const replacement = { ...idle, agent: 'claude' }
    node.box.state({
      'api snapshot': { result: { snapshot: { panes: [replacement], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: replacement } },
    })
    await waitFor(
      'new agent revokes paired opt-in',
      async () =>
        (db.query("SELECT continue_local AS enabled FROM threads WHERE key = 'atlas-2'").get() as { enabled: number })
          .enabled === 0,
    )
    expect((await state('checkpoint from replacement agent')).code).not.toBe(0)

    node.box.state({
      'api snapshot': { result: { snapshot: { panes: [idle], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: idle } },
      'pane get': { result: { pane: idle } },
      'agent prompt': { result: {} },
      'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
    })
    node.proc.send('refresh')
    await waitFor('node sees the restored Codex pane', async () => {
      const { items } = await fetch(`${node.url}/api/board`).then(r => r.json())
      return items.some((i: { key: string; agent: string }) => i.key === sid && i.agent === 'codex')
    })

    const nodeMessage = (text: string, legacyDeadline: number) =>
      fetch(`${node.url}/api/session/${sid}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({
          text,
          session: sid,
          draft: true,
          continuationBudgetMs: 30_000,
          continuationDeadline: legacyDeadline,
        }),
      }).then(r => r.json())
    for (const [command, label] of [
      ['wait', 'Waiting for CI'],
      ['ask', 'Approve checkpoint?'],
    ] as const) {
      expect((await cli(node.box, ['--session', sid, command, label])).code).toBe(0)
      expect(await nodeMessage(label, Date.now() + 30_000)).toMatchObject({ ok: false })
      expect(prompts(node.box)).toHaveLength(1)
      expect((await cli(node.box, ['--session', sid, 'doing', 'Ready'])).code).toBe(0)
    }

    // A legacy timestamp from a clock one minute behind must not override the node's local budget.
    const skewPrompt = '[board reminder; thread continuation] node-local budget test'
    const delivery = nodeMessage(skewPrompt, Date.now() - 30_000)
    try {
      await waitFor(
        'native input with clock skew',
        async () => {
          return prompts(node.box).some(p => p[3] === skewPrompt)
        },
        5000,
      )
      appendFileSync(
        rollout(node.box),
        `${JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: skewPrompt }] },
        })}\n`,
      )
      expect(await delivery).toMatchObject({ ok: true, codexDeliveryConfirmed: true })
    } finally {
      await delivery
    }
  } finally {
    db.close()
  }
}, 60_000)

test('paired Claude Code continuation is typed once into the same session, and stops on request', async () => {
  const sid = 'cccccccc-1111-4111-8111-111111111111'
  const claudePane = (box: Sandbox, status: 'working' | 'idle') => ({
    ...pane(box)[0],
    pane_id: 'p1',
    agent_session: { value: sid },
    agent_status: status,
  })
  const rule = '─'.repeat(40)
  const emptyBox = ['● done', rule, '❯ ', rule, '  ⏵⏵ bypass permissions on'].join('\n')
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: { threads: { on: true, cases: true }, scheduleTickSec: 0.2 },
    masterPanes: () => [],
    panes: (_id, box) => [claudePane(box, 'working')],
    nodeCfg: () => ({ refreshSec: 0.2 }),
  })
  const [node, other] = pair.nodes
  if (!node || !other) throw new Error('need both nodes')
  const target = `@${node.id}:${sid}`
  const show = (box: Sandbox, status: 'working' | 'idle') => {
    const agent = claudePane(box, status)
    box.state({
      'api snapshot': { result: { snapshot: { panes: [agent], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent } },
      'pane get': { result: { pane: agent } },
      'agent prompt': { result: {} },
      'agent read': { text: emptyBox },
    })
  }
  for (const n of [node, other]) {
    nodeConfigFile(n)
    show(n.box, 'working')
    await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
    await waitFor('threads feature flag', async () => {
      const path = join(stateFolder(n.box), 'node', 'master-flags.json')
      return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).on.includes('threads')
    })
  }
  writeConfig(pair.master.box, pair.masterConfig)
  await waitFor('master sees the Claude session', async () => {
    const { items } = await fetch(`${pair.master.url}/api/board`).then(r => r.json())
    return items.some((i: { key: string; agent: string }) => i.key === target && i.agent === 'claude')
  })
  const creator = (args: string[]) => cli(other.box, ['--session', sid, 'thread', ...args])
  const made = await creator(['new', '--lane', 'atlas', '--to', target, '--continue', 'Send 100'])
  expect(made.code, made.stderr).toBe(0)
  expect((await cli(node.box, ['--session', sid, 'thread', 'changes'])).stdout).toContain('Send 100')
  const db = new Database(join(stateFolder(pair.master.box), 'board.db'))
  try {
    const run = () => db.query('SELECT phase, depth, agent FROM thread_continuations').get()
    const turn = async (event: 'UserPromptSubmit' | 'Stop', prompt = 'Scan', source?: string) => {
      await nativeHook(node, 'hook', { hook_event_name: event, session_id: sid, prompt, source })
      const dir = join(stateFolder(node.box), 'node', 'outbox')
      await waitFor('turn received by master', async () => !existsSync(dir) || readdirSync(dir).length === 0)
    }
    const becomes = (want: Record<string, unknown>) =>
      waitFor(`continuation ${JSON.stringify(want)}`, async () => {
        const now = run() as Record<string, unknown> | null
        return !!now && Object.entries(want).every(([k, v]) => now[k] === v)
      })
    /** The scheduler has removed a continuation that went or was disarmed: until then it counts as a wait. */
    const retired = () =>
      waitFor('continuation entry retired', async () => {
        const dir = join(stateFolder(pair.master.box), 'schedule')
        return !readdirSync(dir).some(
          f => f.endsWith('.json') && readFileSync(join(dir, f), 'utf8').includes('thread-continuation'),
        )
      })
    const checkpoint = async (text: string) => {
      const post = await cli(node.box, ['--session', sid, 'thread', 'post', 'atlas-1', '--state', text])
      expect(post.code, post.stderr).toBe(0)
    }
    await turn('UserPromptSubmit')
    await checkpoint('9 checked, 0 sent')
    await turn('Stop')
    await turn('Stop')
    await becomes({ depth: 1, agent: 'claude' })
    expect(prompts(node.box)).toHaveLength(0)

    // Its turn is over, its own background command still runs there: the node takes no continuation (#1397).
    const registry = (status: 'shell' | 'idle') => {
      const dir = join(node.box.env.HOME as string, '.claude', 'sessions')
      mkdirSync(dir, { recursive: true })
      const live = { sessionId: sid, kind: 'interactive', pid: process.pid, status }
      writeFileSync(join(dir, `${sid}.json`), JSON.stringify(live))
    }
    const asked = () => node.proxy.requests.filter(r => r.startsWith('POST') && r.endsWith('/message')).length
    registry('shell')
    show(node.box, 'idle')
    node.proc.send('refresh')
    await waitFor('continuation asked for more than once', async () => asked() > 1)
    expect(prompts(node.box)).toHaveLength(0)
    registry('idle')
    const prompt = await waitFor(
      'continuation typed into the session',
      async () => prompts(node.box).find(p => p[3]?.includes('atlas-1 checkpoint rev'))?.[3],
    )
    await turn('UserPromptSubmit', prompt)
    await becomes({ phase: 'started', depth: 1, agent: 'claude' })

    pair.master.proc.kill()
    await pair.master.proc.exited
    // What the schedule tries for: a continuation the node holds, too (#1397).
    const limits = { threads: true, scheduleWaitMin: 0.03 }
    const restarted = await serveBoard(pair.master.box, { ...pair.masterConfig, ...limits }, pair.env)
    await waitFor('uplink after master restart', async () => {
      const { devices } = await fetch(`${restarted.url}/api/nodes`).then(r => r.json())
      return devices.filter((d: { link?: { state: string } }) => d.link?.state === 'online').length === 2
    })
    await turn('UserPromptSubmit', prompt)
    await becomes({ phase: 'started', depth: 1, agent: 'claude' })
    expect(prompts(node.box)).toHaveLength(1)
    expect(prompts(other.box)).toHaveLength(0)

    await retired()
    // Busy, so that the next one waits: the creator turns --continue off before it goes.
    show(node.box, 'working')
    node.proc.send('refresh')
    await waitFor('master sees the session busy', async () => {
      const { items } = await fetch(`${restarted.url}/api/board`).then(r => r.json())
      return items.some((i: { key: string; status: string }) => i.key === target && i.status === 'working')
    })
    await turn('UserPromptSubmit')
    await checkpoint('18 checked, 2 sent')
    await turn('Stop')
    await becomes({ depth: 2, agent: 'claude' })
    // Fresh input disarms it.
    await turn('UserPromptSubmit', 'stop for a moment')
    await becomes({ phase: 'cancelled' })
    await retired()

    const look = async (status: 'working' | 'idle') => {
      show(node.box, status)
      node.proc.send('refresh')
      await waitFor(`master sees the session ${status}`, async () => {
        const { items } = await fetch(`${restarted.url}/api/board`).then(r => r.json())
        return items.some((i: { key: string; status: string }) => i.key === target && i.status === status)
      })
    }
    const revOf = () => (db.query('SELECT rev FROM thread_continuations').get() as { rev: number }).rev

    // A background command left running there holds it as long as the schedule tries; then its creator is told (#1397).
    registry('shell')
    await checkpoint('a dev server runs')
    await turn('Stop')
    // The one before was never typed, so it does not count.
    await becomes({ phase: 'queued', depth: 2 })
    await look('idle')
    await becomes({ phase: 'missed' })
    await retired()
    const told = await creator(['show', 'atlas-1', '--last', '100'])
    expect(told.stdout).toContain(`no native start for atlas-1 checkpoint rev ${revOf()}.`)
    registry('idle')
    await look('working')
    await turn('UserPromptSubmit')

    // What nobody typed does not disarm it: a background task or Code Mode's output begins a turn, whose
    // checkpoint takes the place of the held one.
    await checkpoint('the build runs')
    await turn('Stop')
    await becomes({ phase: 'queued', depth: 2 })
    for (const [prompt, source] of [
      ['<task-notification>\n<status>completed</status>\n</task-notification>', undefined],
      ['<event kind="repl-eval" at="2026-12-24T10:00:00.000Z">green</event>', 'poll_event'],
    ] as const) {
      const held = revOf()
      await turn('UserPromptSubmit', prompt, source)
      await turn('Stop')
      expect([revOf(), run()]).toEqual([held, expect.objectContaining({ phase: 'queued' })])
      await turn('UserPromptSubmit', prompt, source)
      await checkpoint(`green after ${source ?? 'a task'}`)
      await turn('Stop')
      expect(revOf()).toBeGreaterThan(held)
      await becomes({ phase: 'queued' })
    }
    await becomes({ phase: 'queued', depth: 2 })

    // A word of its creator in the thread does, though the line that tells the session of it does not.
    expect((await creator(['post', 'atlas-1', 'Stop, do not continue'])).code).toBe(0)
    await look('idle')
    await becomes({ phase: 'cancelled' })
    await retired()
    await look('working')
    await turn('UserPromptSubmit', '[board reminder from threads] atlas-1 +1. More: board thread changes')

    // So does a sleep asked for on this board: a node of a version before answers it and writes no mark on the card.
    const slept = { target: sid, key: sid, name: 'One', result: 'asleep' }
    node.proxy.intercept = async (method, path) =>
      method === 'POST' && path.endsWith('/sleep') ? Response.json({ ok: true, results: [slept] }) : null
    for (const [path, body] of [
      ['/api/sleep', { targets: [target], explicit: true }],
      [`/api/session/${encodeURIComponent(target)}/sleep`, {}],
    ] as const) {
      await checkpoint(`before ${path}`)
      await turn('Stop')
      await becomes({ phase: 'queued', depth: 1 })
      const r = await fetch(`${restarted.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify(body),
      })
      expect(r.status, await r.text()).toBe(200)
      await becomes({ phase: 'cancelled' })
      await retired()
      await turn('UserPromptSubmit')
    }
    node.proxy.intercept = null
    await checkpoint('26 checked, 3 sent')
    await turn('Stop')
    await becomes({ phase: 'queued', depth: 1 })

    // Somebody there put it to sleep: the node says so, and the continuation ends without waking it.
    const cardFile = join(stateFolder(node.box), 'cards', `${sid}.json`)
    const card = () => JSON.parse(readFileSync(cardFile, 'utf8'))
    writeFileSync(cardFile, JSON.stringify({ ...card(), putToSleep: true }))
    await look('idle')
    await becomes({ phase: 'cancelled' })
    await retired()
    await look('working')
    await turn('UserPromptSubmit')
    expect(card().putToSleep).toBeUndefined()
    expect(prompts(node.box)).toHaveLength(1)
    await checkpoint('27 checked, 3 sent')
    await turn('Stop')
    await becomes({ depth: 1, agent: 'claude' })
    const off = await creator(['set', 'atlas-1', '--continue', 'off'])
    expect(off.code, off.stderr).toBe(0)
    // Read again when the session is free for it: cancelled, nothing typed.
    show(node.box, 'idle')
    node.proc.send('refresh')
    await becomes({ phase: 'cancelled' })
    await turn('UserPromptSubmit')
    expect((await cli(node.box, ['--session', sid, 'thread', 'post', 'atlas-1', '--state', 'late'])).code).not.toBe(0)
    await turn('Stop')
    await becomes({ phase: 'cancelled', depth: 1 })
    expect(prompts(node.box)).toHaveLength(1)
  } finally {
    db.close()
  }
}, 60_000)

test.each(['hook', 'lost hook', 'late dialog', 'late draft', 'unknown'] as const)(
  'paired Antigravity continuation · %s',
  async mode => {
    const sid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const child = 'bbbbbbbb-1111-4111-8111-111111111111'
    const agyPane = (box: Sandbox, status: 'working' | 'idle') => ({
      ...pane(box)[0],
      pane_id: 'p1',
      terminal_id: 'term-original',
      agent: 'agy',
      agent_session: { value: sid },
      agent_status: status,
    })
    const pair = await nodePair({
      count: 2,
      env: ENV,
      masterCfg: { threads: { on: true }, scheduleTickSec: 0.1 },
      masterPanes: () => [],
      panes: (_id, box) => [agyPane(box, 'working')],
      nodeCfg: () => ({ refreshSec: 0.1 }),
      nodeSetup: (_id, box) => {
        box.env.ANTIGRAVITY_APP_DATA_DIR = join(box.dir, 'agy')
        mkdirSync(join(box.dir, 'agy', 'conversations'), { recursive: true })
      },
    })
    const [node, other] = pair.nodes
    if (!node || !other) throw new Error('need both nodes')
    const target = `@${node.id}:${sid}`
    const empty = '──────────────\n> \x1b[2mAuto mode: edits & safe commands auto-approved\x1b[0m\n──────────────'
    const setPane = (n: PairNode, status: 'working' | 'idle', lastScreen = empty) => {
      const current = agyPane(n.box, status)
      n.box.state({
        'api snapshot': { result: { snapshot: { panes: [current], tabs: [], workspaces: [] } } },
        'agent get': { result: { agent: current } },
        // Status reads the recent screen before the two visible prompt checks.
        'agent read': { seq: [{ text: empty }, { text: empty }, { text: lastScreen }] },
        'agent prompt': mode === 'unknown' ? { error: 'prompt acknowledgement lost' } : { result: {} },
      })
    }
    for (const n of [node, other]) {
      nodeConfigFile(n)
      setPane(n, 'working')
      await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
      await waitFor('threads feature flag', async () => {
        const file = join(stateFolder(n.box), 'node', 'master-flags.json')
        return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).on.includes('threads')
      })
    }
    const created = await cli(other.box, [
      '--session',
      sid,
      'thread',
      'new',
      '--lane',
      'atlas',
      '--to',
      target,
      '--continue',
      'Partial scan',
    ])
    expect(created.code, created.stderr).toBe(0)
    expect((await cli(node.box, ['--session', sid, 'thread', 'changes'])).stdout).toContain('Partial scan')
    async function turn(n: PairNode, event: 'PreInvocation' | 'Stop', extra: Record<string, unknown> = {}) {
      await nativeHook(
        n,
        'agy-hook',
        { hookEventName: event, conversationId: sid, initialNumSteps: 4, invocationNum: 0, ...extra },
        { ANTIGRAVITY_CONVERSATION_ID: sid },
      )
      const dir = join(stateFolder(n.box), 'node', 'outbox')
      await waitFor('turn received by master', async () => !existsSync(dir) || readdirSync(dir).length === 0)
    }
    const checkpoint = (value: string) =>
      cli(node.box, ['--session', sid, 'thread', 'post', 'atlas-1', '--state', value])
    using db = new Database(join(stateFolder(pair.master.box), 'board.db'))
    const reservation = () =>
      db.query('SELECT phase, reserved_at, input_claimed FROM thread_continuations').get() as {
        phase: string
        reserved_at: number
        input_claimed: number
      } | null
    const sends = () => node.proxy.requests.filter(req => req.endsWith('/message'))
    await turn(node, 'PreInvocation')
    expect((await checkpoint('9 checked, 0 submitted. Goal open, 7/100. Next SYN-010.')).code).toBe(0)
    // agy increments the trajectory length during tool calls, but invocation 1 is the same turn.
    await turn(node, 'PreInvocation', { initialNumSteps: 5, invocationNum: 1 })
    await turn(node, 'PreInvocation', { initialNumSteps: 5, conversationId: child })
    await turn(node, 'PreInvocation', { initialNumSteps: 5, parentConversationId: child })
    await turn(other, 'Stop')
    await turn(node, 'Stop', { conversationId: child })
    expect(reservation()).toBeNull()
    await turn(node, 'Stop')
    await turn(node, 'Stop')
    expect(reservation()?.phase).toMatch(/pending|queued/)
    const lateBlocked = mode === 'late dialog' || mode === 'late draft'
    const screen =
      mode === 'late dialog'
        ? `${empty}\nHow's the CLI experience so far? Help us improve:\n[1] Good  [2] Fine  [3] Bad  [0] Skip`
        : mode === 'late draft'
          ? '──────────────\n> User draft\n──────────────'
          : empty
    let response: Record<string, unknown> | undefined
    node.proxy.intercept = async (method, path, forward) => {
      if (method !== 'POST' || !path.endsWith('/message')) return null
      const result = await forward()
      response = await result.clone().json()
      return result
    }
    setPane(node, 'idle', screen)
    node.proc.send('refresh')
    await waitFor('reserved send reached exact node', async () => sends().length === 1)
    await waitFor('reservation made durable', async () => reservation()?.phase === 'dispatching')
    const answer = await waitFor('node answered the reserved send', async () => response)
    if (lateBlocked) {
      expect(
        node.box.calls().filter(args => args[0] === 'agent' && args[1] === 'read' && args.includes('visible')),
      ).toHaveLength(2)
      expect(answer).toMatchObject({
        ok: false,
        busy: true,
        dialog: mode === 'late dialog',
        draft: mode === 'late draft',
      })
      expect(prompts(node.box)).toHaveLength(0)
      expect(reservation()?.input_claimed).toBe(0)
    } else if (mode === 'unknown') {
      expect(answer).toMatchObject({ ok: false, deliveryUnknown: true })
      expect(reservation()?.input_claimed).toBe(1)
      expect(prompts(node.box)).toHaveLength(1)
    } else {
      const text = await waitFor(
        'continuation typed once to root pane',
        async () => prompts(node.box).find(args => args[2] === 'p1')?.[3],
      )
      expect(text).toContain('atlas-1 checkpoint rev')
      expect(reservation()?.input_claimed).toBe(1)
      const nativePath = join(node.box.dir, 'agy', 'conversations', `${sid}.db`)
      // The native DB is written by a node whose clock is five seconds behind the master.
      const acceptedAt = (reservation()?.reserved_at ?? 0) - 5_000
      const ids = newAgyIds()
      using nativeDb = new Database(nativePath)
      nativeDb.run(AGY_SCHEMA[0] ?? '')
      nativeDb.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [sid])
      nativeDb.run(AGY_SCHEMA[1] ?? '')
      const insert = nativeDb.query(
        `INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`,
      )
      const add = (idx: number, at: number, value: string) => {
        const row = encodeStep(userInputStep(idx, at, ids, value))
        insert.run(...STEP_COLUMNS.map(col => row[col]))
      }
      add(1, acceptedAt, `${text} altered`)
      if (mode === 'hook') {
        await turn(node, 'PreInvocation', { initialNumSteps: 7, lastUserInput: text })
        expect(reservation()?.phase).toBe('dispatching')
        add(2, acceptedAt, text)
        nativeDb.exec(`VACUUM INTO '${join(other.box.dir, 'agy', 'conversations', `${sid}.db`).replaceAll("'", "''")}'`)
        await turn(other, 'PreInvocation', { initialNumSteps: 8, lastUserInput: text })
        expect(reservation()?.phase).toBe('dispatching')
        await turn(node, 'PreInvocation', { initialNumSteps: 8, lastUserInput: text })
        expect(reservation()?.phase).toBe('started')
        await turn(node, 'PreInvocation', { initialNumSteps: 10, invocationNum: 1, lastUserInput: text })
        const ownerStop = await checkpoint('OWNER_STOP\n9 checked, 0 submitted')
        expect(ownerStop.code, ownerStop.stderr).toBe(0)
        await turn(node, 'Stop')
        expect(reservation()?.phase).toBe('started')
      } else {
        add(2, acceptedAt, text)
        // The native counter rolled back, so the hook cannot publish a paired Start.
        await turn(node, 'PreInvocation', { initialNumSteps: 2, lastUserInput: text })
        expect(reservation()?.phase).toBe('dispatching')
        const beforeRestart = reservation()?.reserved_at
        pair.master.proc.kill()
        await pair.master.proc.exited
        await serveBoard(pair.master.box, pair.masterConfig, pair.env)
        await waitFor('read-only receipt after restart', async () => reservation()?.phase === 'started', 39_000)
        expect(reservation()?.reserved_at).toBe(beforeRestart)
      }
      expect(prompts(node.box)).toHaveLength(1)
    }
    if (lateBlocked || mode === 'unknown') {
      db.query('UPDATE thread_continuations SET reserved_at = reserved_at - 31000').run()
      await waitFor('ambiguous delivery retired', async () => reservation()?.phase === 'missed')
      setPane(node, 'idle')
      node.proc.send('refresh')
      expect(prompts(node.box)).toHaveLength(mode === 'unknown' ? 1 : 0)
    }
    expect(sends()).toHaveLength(1)
    expect(prompts(other.box)).toHaveLength(0)
  },
  55_000,
)

async function nativeHook(
  node: PairNode,
  entrypoint: 'hook' | 'codex-hook' | 'agy-hook',
  input: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<number> {
  const start = performance.now()
  const proc = Bun.spawn([process.execPath, join(root, `src/entrypoints/${entrypoint}.ts`)], {
    env: { ...node.box.env, HERDR_PANE_ID: 'p1', PI_CODING_AGENT: '', CLAUDE_CODE_SESSION_ID: '', ...env },
    stdin: new TextEncoder().encode(JSON.stringify({ cwd: node.box.dir, ...input })),
    stdout: 'ignore',
  })
  expect(await proc.exited).toBe(0)
  return performance.now() - start
}

test('Threads off on the paired master produces zero hook HTTP calls to Board', async () => {
  const { node } = await threadPair(false)
  const flagFile = join(stateFolder(node.box), 'node', 'master-flags.json')
  await waitFor('master says Threads off', async () => {
    if (!existsSync(flagFile)) return false
    const flags = JSON.parse(readFileSync(flagFile, 'utf8'))
    return flags.master === 'laptop' && !flags.on.includes('threads')
  })
  const received: string[] = []
  const board = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      received.push(new URL(req.url).pathname)
      return new Response('unexpected hook request', { status: 500 })
    },
  })
  try {
    writeConfig(node.box, {
      port: board.port,
      node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
      threads: true,
    })
    for (const event of ['UserPromptSubmit', 'Stop', 'StopFailure']) {
      await nativeHook(node, 'hook', { hook_event_name: event, session_id: S, prompt: 'Build' })
    }
    const sid = 'aaaaaaaa-1111-4111-8111-111111111111'
    for (const agent of ['codex', 'agy'] as const) {
      node.box.state({
        'agent get': { result: { agent: { pane_id: 'p1', agent, agent_session: { value: sid } } } },
      })
      if (agent === 'codex') {
        for (const event of ['UserPromptSubmit', 'Stop']) {
          await nativeHook(node, 'codex-hook', { hook_event_name: event, session_id: sid, prompt: 'Build' })
        }
      } else {
        for (const event of ['PreInvocation', 'Stop']) {
          await nativeHook(node, 'agy-hook', { hookEventName: event, conversationId: sid, invocationNum: 1 })
        }
      }
    }
    expect(received).toEqual([])
    expect(outboxCount(node)).toBe(0)
  } finally {
    board.stop(true)
  }
}, 30_000)

test.skipIf(process.env.BOARD_MEASURE_THREAD_HOOK !== '1')(
  'Claude hook latency with Threads enabled, with the paired master online and offline',
  async () => {
    const baselinePair = await threadPair(false)
    const { pair, node } = await threadPair()
    const flagsAre = (target: PairNode, on: boolean) => {
      const file = join(stateFolder(target.box), 'node', 'master-flags.json')
      return waitFor(
        'master Threads flag',
        async () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).on.includes('threads') === on,
      )
    }
    const events = ['UserPromptSubmit', 'Stop']
    const sample = async (target: PairNode, count: number) => {
      const times: Record<string, number[]> = {}
      for (let i = 0; i < count; i++) {
        for (const event of events) {
          const elapsed = await nativeHook(target, 'hook', { hook_event_name: event, session_id: S, prompt: 'Build' })
          times[event] ??= []
          times[event].push(elapsed)
        }
      }
      return times
    }
    const count = 20
    await flagsAre(baselinePair.node, false)
    await sample(baselinePair.node, 2)
    const baseline = await sample(baselinePair.node, count)
    expect(outboxCount(baselinePair.node)).toBe(0)
    await flagsAre(node, true)
    await sample(node, 2)
    const online = await sample(node, count)
    await waitFor('online calls acknowledged', async () => outboxCount(node) === 0)
    pair.master.proc.kill()
    await pair.master.proc.exited
    const offline = await sample(node, count)
    expect(outboxCount(node)).toBe(count * events.length)
    const stats = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b)
      const p50 =
        ((sorted[Math.floor((sorted.length - 1) / 2)] ?? 0) + (sorted[Math.floor(sorted.length / 2)] ?? 0)) / 2
      return { p50: Number(p50.toFixed(2)), max: Number(Math.max(...sorted).toFixed(2)) }
    }
    for (const event of events) {
      const base = baseline[event] ?? []
      const alive = online[event] ?? []
      const away = offline[event] ?? []
      console.log(
        JSON.stringify({
          event,
          count,
          baselineMs: stats(base),
          onlineMs: stats(alive),
          offlineMs: stats(away),
          addedOnlineMs: stats(alive.map((ms, i) => ms - (base[i] ?? 0))),
          addedOfflineMs: stats(away.map((ms, i) => ms - (base[i] ?? 0))),
        }),
      )
    }
    const restarted = await serveBoard(pair.master.box, { ...pair.masterConfig, threads: true }, pair.env)
    expect(restarted.proc).toBeDefined()
    await waitFor('offline calls retried and acknowledged', async () => outboxCount(node) === 0)
  },
  60_000,
)

test('category assignment and explicit lane send reach the main board from a node', async () => {
  const { pair, node } = await threadPair()
  writeConfig(pair.master.box, {
    ...pair.masterConfig,
    categories: [{ id: 'atlas', title: 'Atlas', color: 'blue', paths: [] }],
  })
  const call = (args: string[]) => node.box.run('cli', { args, env: { CLAUDE_CODE_SESSION_ID: S } }).exited
  const set = await call(['lane-master', 'atlas', '--master', K])
  expect(set.stderr).toBe('')
  expect(set.stdout).toContain(K)
  expect((await call(['lane-master', 'atlas'])).stdout).toContain(K)
  const self = await call(['send', '--lane', 'atlas', 'hello'])
  expect(self.code).toBe(1)
  expect(self.stderr).toContain('This session is the category master')
  expect((await call(['lane-master', 'atlas', '--master', '-'])).stdout).toContain('master -')
}, 30000)
