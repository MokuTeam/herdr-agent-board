// The board's HTTP MCP on a node (#813): a call is the board command on the node, so what the command
// sends to the master goes up the same uplink and relay. A thread made by the node's session through
// /mcp is the master's. With the master away each call answers as the command does there: a thread
// write is kept and reaches the master once it is back (#774's hold), a message is refused at once.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'

type Threads = { threads: { key: string; title: string }[] }

test("a node's session through /mcp: the master's threads, and with the master away the command's own answers", async () => {
  const pair = await nodePair({ masterCfg: { threads: true }, masterPanes: () => [] })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  boardConfig(node.box, node.url, { node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } })
  const me = { 'x-board-pane': 'p1' }
  const masterThreads = async (): Promise<Threads['threads']> =>
    ((await (await fetch(`${pair.master.url}/api/threads`)).json()) as Threads).threads

  const made = await tool(node.url, 'thread', { op: 'new', title: 'From the node MCP' }, me)
  expect(made, made.text).toMatchObject({ error: false })
  const key = /([a-z0-9-]+-\d+)/.exec(made.text)?.[1] ?? ''
  expect(key).not.toBe('')
  expect((await masterThreads()).find(t => t.key === key)?.title).toBe('From the node MCP')
  expect((await tool(node.url, 'threads', { op: 'list' }, me)).text).toContain(key)

  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state !== 'online', 10_000)
  const kept = await tool(node.url, 'thread', { op: 'new', title: 'While away' }, me)
  expect(kept).toEqual({ error: false, text: "kept, goes to the board's computer when it is reachable" })
  const send = await tool(node.url, 'agents', { op: 'send', to: 'anna', message: 'hello' }, me)
  expect(send.error, send.text).toBe(true)

  node.proxy.restore()
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const deadline = Date.now() + 20_000
  while (!(await masterThreads()).some(t => t.title === 'While away') && Date.now() < deadline) await Bun.sleep(100)
  expect((await masterThreads()).filter(t => t.title === 'While away')).toHaveLength(1)
}, 90_000)

test('a headless MokuPilot day session on a node or master spawns via MCP with device local and without device', async () => {
  const DAY = '3dbb2396-0000-4000-8000-000000000967'
  const MASTER_DAY = '3dbb2396-0000-4000-8000-000000000968'
  let nodeProj = ''
  let masterProj = ''
  const writeDay = (box: PairNode['box'], session: string, cwd: string) => {
    const home = box.env.HOME as string
    const defDir = join(home, '.claude')
    mkdirSync(join(defDir, 'sessions'), { recursive: true })
    writeFileSync(join(defDir, 'settings.json'), '{}')
    writeFileSync(join(defDir, '.credentials.json'), '{}')
    const dayDir = join(home, '.meeting-copilot', 'day', dayName(new Date()))
    mkdirSync(dayDir, { recursive: true })
    writeFileSync(
      join(dayDir, 'state.json'),
      JSON.stringify({
        provider: 'claude',
        model: 'opus',
        cwd,
        claude_config_dir: null,
        name: 'Day Master',
        mode: 'agent',
        fork_session: session,
        ended_at: null,
      }),
    )
    writeFileSync(
      join(defDir, 'sessions', `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: session,
        cwd,
        startedAt: Date.now() - 60_000,
        kind: 'interactive',
        entrypoint: 'sdk-cli',
        name: 'day-master',
        status: 'idle',
        statusUpdatedAt: Date.now() - 5_000,
      }),
    )
  }
  const pair = await nodePair({
    nodesCfg: { lanes: 'all' },
    masterPanes: () => [],
    masterSetup: box => {
      masterProj = join(box.dir, 'Master project')
      mkdirSync(masterProj, { recursive: true })
      writeDay(box, MASTER_DAY, masterProj)
    },
    nodeSetup: (_id, box) => {
      nodeProj = join(box.dir, 'Day project')
      mkdirSync(nodeProj, { recursive: true })
      writeDay(box, DAY, nodeProj)
    },
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(
    node.id,
    d =>
      d.link?.state === 'online' && d.status?.profiles.some(p => p.id === 'default' && p.loggedIn !== false) === true,
    10_000,
  )
  boardConfig(pair.master.box, pair.master.url, { nodes: pair.masterConfig.nodes })
  boardConfig(node.box, node.url, { node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } })

  pair.master.box.state({
    'workspace list': { result: { workspaces: [{ workspace_id: 'w12', label: 'MasterWS', focused: true }] } },
    'tab create': { result: { tab: { tab_id: 'w12:t9' }, root_pane: { pane_id: 'w12:p9', terminal_id: 'term-m9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: 'claude', agent_status: 'idle' } } },
    'agent list': { result: { agents: [{ pane_id: 'w12:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: 'Session renamed to: Worker 1' },
    'pane send-keys': { result: null },
  })
  node.box.state({
    'workspace list': { result: { workspaces: [{ workspace_id: 'w12', label: 'Day project', focused: false }] } },
    'workspace create': {
      result: {
        workspace: { workspace_id: 'w12' },
        tab: { tab_id: 'w12:t9' },
        root_pane: { pane_id: 'w12:p9', terminal_id: 'term-n9' },
      },
    },
    'tab create': { result: { tab: { tab_id: 'w12:t9' }, root_pane: { pane_id: 'w12:p9', terminal_id: 'term-n9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': {
      seq: [
        { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: null } } },
        { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: 'claude', agent_status: 'idle' } } },
        { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: null } } },
        { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: 'claude', agent_status: 'idle' } } },
      ],
    },
    'agent list': { result: { agents: [{ pane_id: 'w12:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: 'Session renamed to: Worker 2' },
    'pane send-keys': { result: null },
  })

  // Wait until both boards see the headless day cards.
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const nb = (await (await fetch(`${node.url}/api/board`)).json()) as { stale: boolean; items: { key: string }[] }
    const mb = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      stale: boolean
      items: { key: string }[]
    }
    if (
      !nb.stale &&
      !mb.stale &&
      nb.items.some(i => i.key === DAY) &&
      mb.items.some(i => i.key === MASTER_DAY) &&
      mb.items.some(i => i.key === `@${node.id}:${DAY}`)
    )
      break
    await Bun.sleep(25)
  }

  // 1. On the master board, headless caller with device: 'local' starts in w12.
  const masterLocal = await tool(
    pair.master.url,
    'spawn',
    { name: 'Worker 1', cwd: masterProj, brief: 'start', device: 'local' },
    { 'x-board-session': MASTER_DAY, 'x-board-workspace': 'w12' },
  )
  expect(masterLocal, masterLocal.text).toMatchObject({ error: false })
  expect(masterLocal.text).toContain('pane=w12:p9')
  const masterTab = pair.master.box.calls().find(c => c[0] === 'tab' && c[1] === 'create')
  expect(masterTab?.[3]).toBe('w12')

  // 2. On the node, headless caller is recognised as on the board (reaches master placer for device: 'local' and places on server-1).
  const nodePinned = await tool(
    node.url,
    'spawn',
    { name: 'Worker 2', cwd: nodeProj, brief: 'start', device: 'server-1' },
    { 'x-board-session': DAY, 'x-board-workspace': 'w12' },
  )
  expect(nodePinned, nodePinned.text).toMatchObject({ error: false })
  expect(nodePinned.text).toContain('device=server-1')
  const nodeLocal = await tool(
    node.url,
    'spawn',
    { name: 'Worker 2', cwd: nodeProj, brief: 'start', device: 'local' },
    { 'x-board-session': DAY, 'x-board-workspace': 'w12' },
  )
  expect(nodeLocal.text).not.toContain('not on the board')

  // 3. Without device when master is unreachable, falls back to node and opens in HERDR_WORKSPACE_ID (w12).
  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state !== 'online', 10_000)
  const hereRes = await tool(
    node.url,
    'spawn',
    { name: 'Worker 3', cwd: nodeProj, brief: 'start' },
    { 'x-board-session': DAY, 'x-board-workspace': 'w12' },
  )
  expect(hereRes, hereRes.text).toMatchObject({ error: false })
  expect(hereRes.text).toContain('pane=w12:p9')
  const nodeTabs = node.box.calls().filter(c => c[0] === 'tab' && c[1] === 'create')
  expect(nodeTabs.at(-1)?.[3]).toBe('w12')
}, 90_000)
