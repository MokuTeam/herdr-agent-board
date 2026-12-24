// A node updates to its master's commit over the link (#590, docs/design/nodes 6.2, 6.5, 11.3), on
// sandbox boards with fake herdrs (test/support/node-pair.ts). Each board's plugin folder is a
// scratch one (BOARD_TEST_PLUGIN_ROOT): the master's a git repository at commit B, the node's an
// archive of commit A with its stamp. The master sees the node on another commit with no session in
// a turn and ships B; the node unpacks, installs, swaps and ends with 75, and is started again as
// run.ts starts it; it comes back on B, and its herdr was never asked to close a pane.
import { describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { ROOT } from '../../src/adapters/paths.ts'
import { besidePlugin, readPending, writeTree } from '../../src/adapters/plugin-update.ts'
import { SPAWN_NOT_STARTED, spawnCallArgv } from '../../src/core/launch/spawn-node.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { readTar } from '../../src/core/tar.ts'
import { serveBoard } from '../support/board-server.ts'
import { type FakePane, nodeBoard, nodePair, PAIR_ENV, showPanes } from '../support/node-pair.ts'
import { gitDir, type PluginRepo, pluginRepo } from '../support/plugin-tar.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

/** A scratch folder for the test, gone with it. */
async function scratch(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'node-update-board-'))
  const { onTestFinished } = await import('bun:test')
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

/** The node's plugin folder: commit A unpacked from its archive, with the stamp. */
function nodePlugin(repo: PluginRepo, root: string): void {
  const read = readTar(repo.archive(repo.a))
  if ('error' in read) throw new Error(read.error)
  writeTree(root, [
    ...read.entries,
    { kind: 'file', path: '.archive-commit', mode: 0o644, data: new TextEncoder().encode(`${repo.a}\n`) },
  ])
}

// git on Windows may write the archive with CRLF line ends (core.autocrlf): the content is compared as lines.
const text = (...p: string[]): string => readFileSync(join(...p), 'utf8').replaceAll('\r\n', '\n')
const sha = (bytes: Uint8Array): string => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

/** The `board` command on a sandbox board: it finds the running one by the port in config.json on disk. */
function cliOn(box: Sandbox, url: string, config: Record<string, unknown>) {
  const onDisk = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')
  mkdirSync(dirname(onDisk), { recursive: true })
  writeFileSync(
    onDisk,
    JSON.stringify({
      ...config,
      port: Number(new URL(url).port),
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      refreshSec: 3600,
    }),
  )
  return (args: string[]) => box.run('cli', { args, env: { CLAUDE_CODE_SESSION_ID: '' } }).exited
}

const CALL_DOOR = '/api/mokupilot/node-call'
const postJson = async (url: string, headers: Record<string, string>, body: unknown): Promise<Record<string, string>> =>
  (await (await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })).json()) as never

/** A call's agent: answers each line it reads, until the call ends. */
function callAgent(dir: string): string {
  const file = join(dir, 'claude.mjs')
  const answer = `console.log(JSON.stringify({ type: 'result', result: 'heard ' + JSON.parse(line).message.content }))`
  writeFileSync(file, `#!/usr/bin/env bun\nfor await (const line of console) ${answer}\n`, { mode: 0o755 })
  return file
}

/** An idle session with its conversation on disk, as a call's fork needs it. */
function talked(box: Sandbox, session: string) {
  const folder = join(box.env.HOME ?? box.dir, '.claude', 'projects', projectFolderName(box.dir))
  mkdirSync(folder, { recursive: true })
  const line = { type: 'user', cwd: box.dir, sessionId: session, message: { role: 'user', content: 'hi' } }
  writeFileSync(join(folder, `${session}.jsonl`), `${JSON.stringify(line)}\n`)
  return [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: session }, agent_status: 'idle' as const, cwd: box.dir },
  ]
}

/** A call opened at `url` to a session of `device`, its agent started: the grant, its headers and the run. */
async function callTo(url: string, session: string, device: string) {
  let call: Record<string, string> = {}
  await until(async () => {
    call = await postJson(`${url}${CALL_DOOR}/open`, { 'x-board': '1' }, { session, device })
    return !!call.url
  }, 10_000)
  const auth = { authorization: `Bearer ${call.token}` }
  const run = await postJson(`${call.url}/start`, auth, { fork: true })
  expect(run).toMatchObject({ ok: true })
  return { path: new URL(call.url ?? '').pathname, auth, run: run.id ?? '' }
}

describe('a node updates to its master’s commit', () => {
  test('shipped by itself, the node comes back on the new commit, and its panes were never closed', async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const pair = await nodePair({
      env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
      // git for the master's commit and its archive; the node has none, so its stamp says its commit
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    // The node's board ends with 75 once the new copy is in place, as it does under run.ts.
    const ended = await Promise.race([node.proc.exited, Bun.sleep(60_000).then(() => null)])
    expect(ended?.code).toBe(75)
    expect(text(root, '.archive-commit')).toBe(`${repo.b}\n`)
    expect(text(root, 'src', 'b.ts')).toBe('export const B = true\n')
    expect(text(besidePlugin(root).old, '.archive-commit')).toBe(`${repo.a}\n`)
    // run.ts starts it again from the plugin's folder: here the test does
    await serveBoard(
      node.box,
      { language: 'en', node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } },
      {
        ...PAIR_ENV,
        BOARD_TEST_PLUGIN_ROOT: root,
        BOARD_TEST_PLATFORM: 'linux',
      },
    )
    const back = await pair.waitDevice('server-1', d => d.sameCommit === true && d.update === undefined, 20_000)
    expect(back.status?.commit).toBe(repo.b)
    // herdr was asked to read, never to close a pane, stop or restart anything
    const asked = node.box.calls().map(c => c.join(' '))
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.filter(c => /\b(close|kill|stop|restart|quit|exit)\b/.test(c))).toEqual([])
    // and its session is still on the master's board, once the node's payload came again
    let keys: string[] = []
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(50)) {
      const board = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
      keys = board.items.map(i => i.key)
      if (keys.includes('@server-1:s-server-1')) break
    }
    expect(keys).toContain('@server-1:s-server-1')
  }, 120_000)

  test('a call to a node whose update is on its way waits for the node and starts on it, back on the new commit (#1468)', async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const session = '11111111-2222-3333-4444-555555555555'
    const nodeEnv = { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux', CLAUDE_BIN: callAgent(dir) }
    const pair = await nodePair({
      env: nodeEnv,
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
      panes: (_id, box) => talked(box, session),
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const ended = await Promise.race([node.proc.exited, Bun.sleep(60_000).then(() => null)])
    expect(ended?.code).toBe(75)
    // the node is away: MokuPilot on the master asks for a call with its session
    const opened = postJson(`${pair.master.url}${CALL_DOOR}/open`, { 'x-board': '1' }, { session, device: 'server-1' })
    expect(await Promise.race([opened, Bun.sleep(500).then(() => 'waits')])).toBe('waits')
    await serveBoard(
      node.box,
      { language: 'en', node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } },
      { ...PAIR_ENV, ...nodeEnv },
    )
    const call = await opened
    expect(call).toMatchObject({ ok: true, locality: 'remote', device: 'server-1' })
    const run = await postJson(`${call.url}/start`, { authorization: `Bearer ${call.token}` }, { fork: true })
    expect(run).toMatchObject({ ok: true })
    expect((await pair.waitDevice('server-1', d => d.sameCommit === true)).status?.commit).toBe(repo.b)
  }, 120_000)

  test("a master at work itself: its own sessions, on the node's page too, do not hold the node's update (#1454)", async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const checkout = (commit: string) => Bun.spawnSync(['git', '-C', repo.dir, 'checkout', '-q', commit])
    checkout(repo.a)
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const pair = await nodePair({
      env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
      masterPanes: box => [
        {
          pane_id: 'm1',
          agent: 'claude',
          agent_session: { value: '9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e' },
          agent_status: 'working',
          cwd: box.dir,
        },
      ],
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    await pair.waitDevice('server-1', d => d.sameCommit === true, 10_000)
    // the node's payload has the master's session at work beside its own idle one
    const working = async (): Promise<(string | undefined)[]> =>
      (
        (await (await fetch(`${node.url}/api/board`)).json()) as { items: { device?: string; status: string }[] }
      ).items.flatMap(i => (i.status === 'working' ? [i.device] : []))
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(50))
      if ((await working()).length) break
    expect(await working()).toEqual(['laptop'])
    // the master updates itself: it is back on B, and its session is still in its turn
    checkout(repo.b)
    pair.master.proc.kill()
    await pair.master.proc.exited
    await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    const ended = await Promise.race([node.proc.exited, Bun.sleep(30_000).then(() => null)])
    expect(ended?.code).toBe(75)
    expect(text(root, '.archive-commit')).toBe(`${repo.b}\n`)
  }, 90_000)

  for (const how of ['hung up', 'forced from the node'] as const)
    test(`a MokuPilot call on the node holds its update over the master's own restart, asked too, until it is ${how} (#1454, #1024)`, async () => {
      const dir = await scratch()
      const repo = pluginRepo(join(dir, 'repo'))
      const checkout = (commit: string) => Bun.spawnSync(['git', '-C', repo.dir, 'checkout', '-q', commit])
      checkout(repo.a)
      const root = join(dir, 'node', 'agent-board')
      nodePlugin(repo, root)
      const session = '11111111-2222-3333-4444-555555555555'
      const pair = await nodePair({
        env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
        masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
        // paced as the rest: a minute without MokuPilot's stream
        nodeEnv: () => ({ CLAUDE_BIN: callAgent(dir), BOARD_PILOT_CALL_IDLE_MS: '3000000' }),
        panes: (_id, box) => talked(box, session),
      })
      const node = pair.nodes[0]
      if (!node) throw new Error('no node')
      await pair.waitDevice('server-1', d => d.sameCommit === true, 10_000)
      const call = await callTo(pair.master.url, session, 'server-1')
      const said = { line: JSON.stringify({ message: { content: 'and the tests?' } }) }
      const door = `${call.path}/runs/${call.run}`
      expect(await postJson(`${pair.master.url}${door}/stdin`, call.auth, said)).toMatchObject({ ok: true })
      // the master updates itself: it is back on B, the node idle on A, its call still on
      checkout(repo.b)
      pair.master.proc.kill()
      await pair.master.proc.exited
      const back = await serveBoard(pair.master.box, pair.masterConfig, pair.env)
      const row = async (): Promise<{ updateWaits?: unknown; status?: { calls?: number } } | undefined> =>
        (
          (await (await fetch(`${back.url}/api/nodes`)).json()) as { devices: { id: string; updateWaits?: unknown }[] }
        ).devices.find(d => d.id === 'server-1')
      await until(async () => (await row())?.updateWaits !== undefined, 10_000)
      expect(await row()).toMatchObject({ updateWaits: { turns: 0, starts: 0, call: true }, status: { calls: 1 } })
      // MokuPilot comes back to the same run: what the agent said while the master was away is there
      const stream = await fetch(`${back.url}${door}/events`, { headers: call.auth })
      expect(stream.status).toBe(200)
      const reader = (stream.body as ReadableStream<Uint8Array>).getReader()
      let heard = ''
      while (!heard.includes('heard and the tests?')) {
        const next = await reader.read()
        if (next.done) throw new Error(`the stream ended: ${heard}`)
        heard += new TextDecoder().decode(next.value)
      }
      await reader.cancel()
      // asked on the master, and by the node's own board update: refused with the reason
      const onMaster = cliOn(pair.master.box, back.url, pair.masterConfig)
      const onNode = cliOn(node.box, node.url, {
        language: 'en',
        node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
      })
      const why =
        'the restart would cut off a MokuPilot call; it updates by itself once the call ends, or now with --force'
      for (const r of [await onMaster(['nodes', 'update', 'server-1']), await onNode(['update'])])
        expect([r.code, r.stdout]).toEqual([1, `not updated · server-1: ${why}\n`])
      await Bun.sleep(1000)
      expect(node.proxy.requests.filter(r => r.includes('/api/node/update'))).toEqual([])
      const logs = (): string[] => back.proc.messages.flatMap(m => (m as { log?: string }).log ?? [])
      expect(logs().filter(l => l.includes('waits for a MokuPilot call'))).toHaveLength(1)
      const to = repo.b.slice(0, 12)
      for (const where of ['this computer', 'server-1'])
        expect(logs()).toContain(
          `nodes: not updating server-1 to ${to} yet (asked by the command line, ${where}): a MokuPilot call`,
        )
      if (how === 'hung up') await postJson(`${back.url}${call.path}/end`, call.auth, {})
      else void onNode(['update', '--force'])
      const ended = await Promise.race([node.proc.exited, Bun.sleep(30_000).then(() => null)])
      expect(ended?.code).toBe(75)
      expect(text(root, '.archive-commit')).toBe(`${repo.b}\n`)
      const forced = how === 'hung up' ? '' : ', --force'
      expect(logs()).toContain(`nodes: updating server-1 to ${to} (asked by the command line, server-1${forced})`)
    }, 90_000)

  test("the master's own update waits for a call whose agent it runs, not for one on a node, and for a session's move (#1024, #1467)", async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', ...args])
        .stdout.toString()
        .trim()
    const mine = join(dir, 'master', 'agent-board')
    git('clone', '-q', repo.dir, mine)
    git('-C', mine, 'reset', '-q', '--hard', repo.a)
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const [here, there] = ['11111111-2222-3333-4444-555555555555', '22222222-3333-4444-5555-666666666666']
    const pair = await nodePair({
      env: {
        BOARD_TEST_PLUGIN_ROOT: root,
        BOARD_TEST_PLATFORM: 'linux',
        CLAUDE_BIN: callAgent(dir),
        BOARD_PILOT_CALL_IDLE_MS: '3000000',
      },
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: mine, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
      masterPanes: box => talked(box, here),
      panes: (_id, box) => talked(box, there),
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    await pair.waitDevice('server-1', d => d.link?.state === 'online', 10_000)
    // the node's MokuPilot calls a session of the master, the master's one a session of the node
    const own = await callTo(node.url, here, 'laptop')
    await callTo(pair.master.url, there, 'server-1')
    const r = await cliOn(pair.master.box, pair.master.url, pair.masterConfig)(['update'])
    expect([r.code, r.stdout]).toEqual([
      1,
      'not updated · Waiting for a MokuPilot call: the restart would cut it off. The update goes in once the call ends; board update --force does not wait.\n',
    ])
    expect(git('-C', mine, 'rev-parse', 'HEAD')).toBe(repo.a)
    await postJson(`${node.url}${own.path}/end`, own.auth, {})
    // the node's session moves here: the node takes its time to pack it
    const packed = Promise.withResolvers<void>()
    node.proxy.intercept = async (_method, path) => {
      if (path !== '/api/node/move/out') return null
      await packed.promise
      return Response.json({ ok: false, error: 'at work' }, { status: 409 })
    }
    const page = { 'x-board': '1' }
    const move = postJson(`${pair.master.url}/api/move`, page, { targets: [`@server-1:${there}`], device: 'local' })
    await until(() => node.proxy.requests.some(q => q.endsWith('/api/node/move/out')), 10_000)
    const check = () => postJson(`${pair.master.url}/api/self-update`, page, { op: 'check', by: 'page' })
    expect((await check()).result).toMatchObject({ outcome: 'skipped', reason: 'move' })
    packed.resolve()
    await move
    // the node hands its session off: its threads and time move here once it has answered (#1499)
    const started = Promise.withResolvers<void>()
    node.proxy.intercept = async (_method, path) => {
      if (!path.endsWith('/handoff')) return null
      if (handoffs() === 1) await started.promise
      return Response.json({ ok: false, error: 'at work' }, { status: 409 })
    }
    const handOff = () =>
      postJson(`${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${there}`)}/handoff`, page, {
        to: 'agy',
      })
    const handoffs = () => node.proxy.requests.filter(q => q.endsWith('/handoff')).length
    const handoff = handOff()
    await until(() => handoffs() === 1, 10_000)
    // a second request for the same session, which the node refuses at once, does not end the first one's hold
    expect(await handOff()).toMatchObject({ error: 'at work' })
    expect((await check()).result).toMatchObject({ outcome: 'skipped', reason: 'busy' })
    started.resolve()
    expect(await handoff).toMatchObject({ error: 'at work' })
    const asked = await check()
    expect(asked.result).toMatchObject({ outcome: 'updated', restarting: true })
    expect(git('-C', mine, 'rev-parse', 'HEAD')).toBe(repo.b)
    // until it is gone, a call to its session is told so, not started and cut (#1468)
    const late = await fetch(`${node.url}${CALL_DOOR}/open`, {
      method: 'POST',
      headers: page,
      body: JSON.stringify({ session: here, device: 'laptop' }),
    })
    expect([late.status, await late.json()]).toEqual([
      503,
      { ok: false, error: 'laptop is being updated, and a call would be cut off: try again in a minute' },
    ])
    // and so is a session start: from the page, by an agent here, and one the node's session asks for (#1479)
    const why = 'The board is being updated, and a start would be cut off: try again in a minute'
    const start = {
      name: 'Late',
      cwd: pair.master.box.dir,
      category: 'other',
      workspace: { create: 'Late' },
      message: '',
    }
    for (const body of [start, { ...start, byHand: false }])
      expect(await postJson(`${pair.master.url}/api/launch`, page, body)).toMatchObject({ ok: false, error: why })
    const facts = { checkout: null, identity: null, localPath: null }
    const call = { name: 'Late', cwd: node.box.dir, message: '', timeoutSec: 5, workspace: 'Late', facts }
    const spawn = { cmd: 'spawn', argv: spawnCallArgv(call), session: there, lane: null, files: [] }
    const answer = await postJson(`${node.url}/api/node/call`, page, spawn)
    expect(answer).toMatchObject({ state: 'answered', code: SPAWN_NOT_STARTED, err: [why] })
    const board = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { launches: unknown[] }
    expect(board.launches).toEqual([])
    // a handoff on the node too, which is not asked (#1499)
    expect(await handOff()).toEqual({ ok: false, error: why } as never)
    expect(handoffs()).toBe(2)
    const logs = pair.master.proc.messages.flatMap(m => (m as { log?: string }).log ?? [])
    expect(logs).toContain('self-update: skipped (call) (asked by the command line, this computer)')
    expect(
      logs.filter(l => l.startsWith('self-update: main ') && l.endsWith('(asked by the page, this computer)')),
    ).toHaveLength(1)
  }, 90_000)

  test("a handoff the node makes for the master holds the node's update, though its last status counts no start (#1499)", async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const session = '11111111-2222-3333-4444-555555555555'
    const pane = (box: Sandbox, agent_status: 'working' | 'idle'): FakePane[] => [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: session }, agent_status, cwd: box.dir },
    ]
    const pair = await nodePair({
      env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
      panes: (_id, box) => pane(box, 'working'),
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    await pair.waitDevice('server-1', d => d.updateWaits?.turns === 1, 10_000)
    // the node takes its time for it, and its status goes on saying no start
    const started = Promise.withResolvers<void>()
    node.proxy.intercept = async (method, path) => {
      if (method === 'POST' && path === '/api/node/update') return Response.json({ error: 'install' }, { status: 500 })
      if (!path.endsWith('/handoff')) return null
      await started.promise
      return Response.json({ ok: false, error: 'at work' }, { status: 409 })
    }
    const handoff = postJson(
      `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${session}`)}/handoff`,
      { 'x-board': '1' },
      { to: 'agy' },
    )
    await until(() => node.proxy.requests.some(q => q.endsWith('/handoff')), 10_000)
    // the last turn there ends
    showPanes(node.box, pane(node.box, 'idle'))
    const waits = await pair.waitDevice('server-1', d => d.updateWaits?.turns !== 1, 10_000)
    expect(waits).toMatchObject({ updateWaits: { turns: 0, starts: 1 }, status: { launches: 0 } })
    expect(node.proxy.requests.filter(r => r.includes('/api/node/update'))).toEqual([])
    started.resolve()
    expect(await handoff).toMatchObject({ error: 'at work' })
    await pair.waitDevice('server-1', d => d.update?.state === 'failed', 10_000)
  }, 60_000)

  test('a start on the node itself holds its update, one that failed does not; while the update is on its way no handoff is forwarded there (#1510)', async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const session = '11111111-2222-3333-4444-555555555555'
    const gate = join(dir, 'gate')
    const at = (box: Sandbox, agent_status: string) => talked(box, session).map(p => ({ ...p, agent_status }))
    const show = (box: Sandbox, status: string): void =>
      box.state({
        'api snapshot': { result: { snapshot: { panes: at(box, status), tabs: [], workspaces: [] } } },
        'workspace list': { result: { workspaces: [] } },
        // herdr takes its time for the start, then has no room for it
        'workspace create': { waitFor: gate, error: 'no room' },
      })
    const pair = await nodePair({
      env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
      masterEnv: {
        BOARD_TEST_PLUGIN_ROOT: repo.dir,
        PATH: [dirname(process.execPath), gitDir()].join(delimiter),
        // the status is asked once, as the link comes up
        BOARD_NODE_STATUS_MS: '600000',
      },
      panes: (_id, box) => at(box, 'working'),
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    await pair.waitDevice('server-1', d => d.updateWaits?.turns === 1, 10_000)
    show(node.box, 'working')
    const updated = Promise.withResolvers<void>()
    const asked = (what: string) => node.proxy.requests.filter(q => q.endsWith(what)).length
    node.proxy.intercept = async (method, path) => {
      if (path.endsWith('/handoff')) return Response.json({ ok: false, error: 'at work' }, { status: 409 })
      if (method !== 'POST' || path !== '/api/node/update') return null
      await updated.promise
      return Response.json({ error: 'install' }, { status: 500 })
    }
    const page = { 'x-board': '1' }
    expect(await postJson(`${node.url}/api/session/${session}/fork`, page, {})).toMatchObject({ ok: true })
    // the last turn there ends, and the status the master has counts no start yet
    show(node.box, 'idle')
    const waits = await pair.waitDevice('server-1', d => d.updateWaits?.turns !== 1, 10_000)
    expect(waits).toMatchObject({ updateWaits: { turns: 0, starts: 1 }, status: { launches: 0 } })
    expect(asked('/api/node/update/blob')).toBe(0)
    // the start fails: it stays on the node's page, and the update goes
    writeFileSync(gate, '')
    await until(() => asked('/api/node/update') === 1, 10_000)
    const failed = (await (await fetch(`${node.url}/api/board`)).json()) as { launches: { state: string }[] }
    expect(failed.launches).toMatchObject([{ state: 'failed' }])
    const handOff = () =>
      postJson(`${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${session}`)}/handoff`, page, {
        to: 'agy',
      })
    expect(await handOff()).toEqual({
      ok: false,
      error: 'server-1 is being updated, and a start would be cut off: try again in a minute',
    } as never)
    expect(asked('/handoff')).toBe(0)
    updated.resolve()
    await pair.waitDevice('server-1', d => d.update?.state === 'failed', 10_000)
    expect(await handOff()).toMatchObject({ error: 'at work' })
  }, 60_000)

  test('asked by `board nodes update`: a node on this commit is current; one whose update fails says so on its row', async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const pair = await nodePair({
      env: { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'linux' },
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
      // the node's session is in a turn: nothing goes by itself
      panes: (id, box) => [
        { pane_id: 'p1', agent: 'claude', agent_session: { value: `s-${id}` }, agent_status: 'working', cwd: box.dir },
      ],
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    await pair.waitDevice('server-1', d => d.sameCommit === false, 10_000)
    // its row says what the update waits for, and the log once (#1454)
    const waits = await pair.waitDevice('server-1', d => d.updateWaits !== undefined)
    expect(waits.updateWaits).toMatchObject({ turns: 1, starts: 0 })
    await Bun.sleep(500)
    const said = pair.master.proc.messages.filter(m => (m as { log?: string }).log?.includes('waits for 1 session'))
    expect(said).toHaveLength(1)
    expect(node.proxy.requests.filter(r => r.includes('/api/node/update'))).toEqual([])
    // asked: the node refuses the archive (the proxy answers for it), and the row says why
    node.proxy.intercept = async (method, path) =>
      method === 'POST' && path === '/api/node/update'
        ? Response.json({ ok: false, error: 'install', detail: 'no network' }, { status: 500 })
        : null
    const cli = cliOn(pair.master.box, pair.master.url, pair.masterConfig)
    expect((await cli(['nodes'])).stdout).toContain('· another commit · its update waits for 1 session in a turn (')
    const r = await cli(['nodes', 'update', 'server-1'])
    expect(r.stdout).toBe(
      'not updated · server-1: bun install --production failed on the node (it needs the network); the old copy stays (no network)\n',
    )
    expect(r.code).toBe(1)
    const usage = await cli(['nodes', 'update', 'local'])
    expect(usage.code).not.toBe(0)
    expect(usage.stdout + usage.stderr).toContain('no device local with a link')
    const failed = await pair.waitDevice('server-1', d => d.update?.state === 'failed')
    expect(failed.update).toMatchObject({ commit: repo.b, error: 'install' })
    expect(failed.updateWaits).toBeUndefined()
    // the payload's device row carries it too, for the panel
    const board = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      devices: { id: string; update?: { state: string } }[]
    }
    expect(board.devices.find(d => d.id === 'server-1')?.update?.state).toBe('failed')
    // the node's plugin is as it was
    expect(text(root, '.archive-commit')).toBe(`${repo.a}\n`)
  }, 60_000)

  test("through the door only with the master's token; a wrong sha256 leaves the old copy; the board's own listener has no such route", async () => {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    const node = await nodeBoard('server-1', {
      ...PAIR_ENV,
      BOARD_TEST_PLUGIN_ROOT: root,
      BOARD_TEST_PLATFORM: 'linux',
    })
    const door = `http://127.0.0.1:${node.proxy.port}`
    const archive = repo.archive(repo.b)
    const auth = { authorization: `Bearer ${node.token}`, 'x-board': '1' }
    expect(
      (await fetch(`${door}/api/node/update/blob`, { method: 'PUT', headers: { 'x-board': '1' }, body: archive }))
        .status,
    ).toBe(401)
    const put = await fetch(`${door}/api/node/update/blob`, { method: 'PUT', headers: auth, body: archive })
    expect(await put.json()).toEqual({ ok: true, sha256: sha(archive), size: archive.length })
    const wrong = await fetch(`${door}/api/node/update`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ commit: repo.b, sha256: 'f'.repeat(64) }),
    })
    expect(wrong.status).toBe(409)
    expect(await wrong.json()).toEqual({ ok: false, error: 'sha256' })
    const current = await fetch(`${door}/api/node/update`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ commit: repo.a, sha256: sha(archive) }),
    })
    expect(await current.json()).toEqual({ ok: true, current: true, commit: repo.a })
    expect(text(root, '.archive-commit')).toBe(`${repo.a}\n`)
    expect(existsSync(besidePlugin(root).fresh)).toBe(false)
    // not on the board's own listener, which phones and the tunnel share
    const at = async (method: string, path: string): Promise<number> =>
      (await fetch(`${node.url}${path}`, { method, headers: { 'x-board': '1' }, body: '{}' })).status
    expect(await at('PUT', '/api/node/update/blob')).toBe(await at('PUT', '/api/node/no-such-route'))
    expect(await at('POST', '/api/node/update')).toBe(await at('POST', '/api/node/no-such-route'))
    expect(text(root, '.archive-commit')).toBe(`${repo.a}\n`)
  }, 60_000)
})

describe('a node on Windows', () => {
  /**
   * A master and a Windows node on commit A, the master on B. The node's plugin folder holds this
   * code's own src besides commit A's files, so the copy of it the board makes carries the guard it
   * starts from there. The node's board does not end on its own here (no run.ts): the tests end it.
   */
  async function windowsPair(guardMs: string) {
    const dir = await scratch()
    const repo = pluginRepo(join(dir, 'repo'))
    const root = join(dir, 'node', 'agent-board')
    nodePlugin(repo, root)
    cpSync(join(ROOT, 'src'), join(root, 'src'), { recursive: true })
    const env = { BOARD_TEST_PLUGIN_ROOT: root, BOARD_TEST_PLATFORM: 'win32', BOARD_NODE_GUARD_MS: guardMs }
    const pair = await nodePair({
      env,
      masterEnv: { BOARD_TEST_PLUGIN_ROOT: repo.dir, PATH: [dirname(process.execPath), gitDir()].join(delimiter) },
    })
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const state = stateFolder(node.box)
    const pending = join(state, 'node', 'update', 'pending.json')
    const stamp = (): string => (existsSync(join(root, '.archive-commit')) ? text(root, '.archive-commit') : '')
    return { repo, root, pair, node, env, pending, weblog: join(state, 'web.log'), stamp }
  }

  test('the guard puts the new copy in place; the board that comes back on the new commit settles it', async () => {
    const { repo, root, pair, node, env, pending, stamp } = await windowsPair('60000')
    // The stamp is the last file of the copy, but not the guard's last step: it removes `.new` and
    // writes this phase after it (#1458).
    await until(() => readPending(pending)?.phase === 'applied', 30_000)
    expect(stamp()).toBe(`${repo.b}\n`)
    expect(text(root, 'src', 'b.ts')).toBe('export const B = true\n')
    expect(text(besidePlugin(root).old, '.archive-commit')).toBe(`${repo.a}\n`)
    expect(existsSync(besidePlugin(root).fresh)).toBe(false)
    // run.ts ends the board on the code change and starts it again from the plugin's folder: here the test does
    node.proc.kill()
    await node.proc.exited
    await serveBoard(
      node.box,
      { language: 'en', node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } },
      { ...PAIR_ENV, ...env },
    )
    const back = await pair.waitDevice('server-1', d => d.sameCommit === true && d.update === undefined, 20_000)
    expect(back.status?.commit).toBe(repo.b)
    await until(() => !existsSync(pending), 10_000)
    expect(stamp()).toBe(`${repo.b}\n`)
    const asked = node.box.calls().map(c => c.join(' '))
    expect(asked.filter(c => /\b(close|kill|stop|restart|quit|exit)\b/.test(c))).toEqual([])
  }, 120_000)

  test('a board that does not come back on the new commit: the guard puts the copy before back, its own files too', async () => {
    const { repo, root, node, weblog, pending, stamp } = await windowsPair('1500')
    await until(() => stamp() === `${repo.b}\n`, 30_000)
    await until(() => stamp() === `${repo.a}\n`, 30_000)
    expect(existsSync(join(root, 'src', 'b.ts'))).toBe(false)
    expect(existsSync(join(root, 'src', 'entrypoints', 'node-update-guard.ts'))).toBe(true)
    // the guard's last step, after its log line (#1458)
    await until(() => !existsSync(`${pending}.alive`), 10_000)
    expect(existsSync(pending)).toBe(false)
    expect(readFileSync(weblog, 'utf8')).toContain('is back in place')
    node.proc.kill()
  }, 120_000)
})

describe('Without node and nodes', () => {
  test('no update route on the listener, none in the route table, no /api/nodes op, no update in the payload', async () => {
    const box = await sandbox()
    const { url, proc } = await serveBoard(box, { language: 'en' }, { TEST_ROUTE_TABLE: '1' })
    await until(() => proc.messages.some(m => (m as { routes?: unknown }).routes))
    const routes = (proc.messages.find(m => (m as { routes?: unknown }).routes) as { routes: { path: string }[] })
      .routes
    expect(routes.filter(r => r.path.includes('node') && r.path.includes('update'))).toEqual([])
    // answered as a path the board has no route for
    const none = async (method: string, path: string): Promise<number> =>
      (await fetch(`${url}${path}`, { method, headers: { 'x-board': '1' }, body: '{}' })).status
    expect(await none('PUT', '/api/node/update/blob')).toBe(await none('PUT', '/api/node/no-such-route'))
    expect(await none('POST', '/api/node/update')).toBe(await none('POST', '/api/node/no-such-route'))
    const nodes = await fetch(`${url}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'update', id: 'server-1' }),
    })
    expect(nodes.status).toBe(await none('POST', '/api/no-such-route'))
    const board = (await (await fetch(`${url}/api/board`)).json()) as Record<string, unknown>
    expect('devices' in board).toBe(false)
    expect(JSON.stringify(board)).not.toContain('"update"')
  }, 30_000)
})
