// End-to-end tests (#997): board archive --session, board sleep, and board unschedule reach a
// session on any device (master -> node, node -> master, node -> node), while local sessions keep
// today's path with zero new master calls.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Item } from '../../src/core/types.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { nodePair, PAIR_ENV, type PairNode } from '../support/node-pair.ts'
import { root, type Sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S_MASTER = 'a1b2c3d4-0000-4000-8000-000000000001'
const S_MASTER_BUSY = 'e5f6a7b8-0000-4000-8000-000000000002'
const S_NODE1 = 'b9c068ec-0000-4000-8000-000000000003'
const S_NODE1_LOCAL = 'c1d2e3f4-0000-4000-8000-000000000004'
const S_NODE1_BUSY = 'd1e2f3a4-0000-4000-8000-000000000005'
const S_NODE2 = 'f1e2d3c4-0000-4000-8000-000000000006'
const S_NODE2_PANE = 'f2e3d4c5-0000-4000-8000-000000000007'
const S_NODE2_BUSY = 'f9e8d7c6-0000-4000-8000-000000000008'

const RULE = '─'.repeat(40)
const IDLE_SCREEN = ['● done', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\n')

const configPath = (box: Sandbox): string =>
  join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')

function seedClaudeSession(box: Sandbox, sid: string, name: string): void {
  const projDir = join(box.env.HOME as string, '.claude', 'projects', box.dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projDir, { recursive: true })
  writeFileSync(
    join(projDir, `${sid}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: box.dir, sessionId: sid, message: { role: 'user', content: 'hi' } })}\n`,
  )
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${sid}.json`), JSON.stringify({ key: sid, name }))
}

function paneObj(
  paneId: string,
  tabId: string,
  wsId: string,
  sid: string,
  cwd: string,
  title: string,
  status = 'idle',
) {
  return {
    pane_id: paneId,
    tab_id: tabId,
    workspace_id: wsId,
    agent: 'claude',
    agent_session: { value: sid },
    agent_status: status,
    cwd,
    terminal_title_stripped: title,
    label: '',
  }
}

function setHerdrPanes(
  box: Sandbox,
  panes: ReturnType<typeof paneObj>[],
  activePane: ReturnType<typeof paneObj>,
  agentGet: { sid: string; status: string },
  teaching = false,
): void {
  box.state({
    'api snapshot': {
      result: { snapshot: { panes, tabs: [], workspaces: [{ workspace_id: activePane.workspace_id, label: 'Work' }] } },
    },
    'pane get': {
      until: [`tab close ${activePane.tab_id}`, `pane close ${activePane.pane_id}`],
      // biome-ignore lint/suspicious/noThenProperty: fake herdr transitions after pane close
      then: { code: 'pane_not_found', error: 'no such pane' },
      result: { pane: activePane },
    },
    'pane list': { result: { panes } },
    'agent get': {
      ...(teaching &&
        agentGet.status === 'blocked' && {
          until: ['agent send-keys'],
          // biome-ignore lint/suspicious/noThenProperty: fake herdr transitions after Escape
          then: {
            result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: agentGet.sid } } },
          },
        }),
      result: { agent: { agent: 'claude', agent_status: agentGet.status, agent_session: { value: agentGet.sid } } },
    },
    'agent read': teaching
      ? {
          text: readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8'),
          until: ['agent send-keys'],
          // biome-ignore lint/suspicious/noThenProperty: fake herdr transitions after Escape
          then: { text: IDLE_SCREEN },
        }
      : { text: IDLE_SCREEN },
    ...(teaching && { 'agent send-keys': { result: null } }),
    'pane close': { result: null },
    'tab close': { result: null },
  })
}

async function runBoardCli(box: Sandbox, args: string[], envExtra: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
    cwd: root,
    env: { ...box.env, ...PAIR_ENV, ...envExtra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: `${o}${e}`.trim() }
}

function schedFiles(box: Sandbox): string[] {
  const dir = join(stateFolder(box), 'schedule')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(f => f.endsWith('.json'))
}

function writeScheduleEntry(box: Sandbox, id: string, key: string, name: string, text: string): void {
  const dir = join(stateFolder(box), 'schedule')
  mkdirSync(dir, { recursive: true })
  const next = Date.now() + 3_600_000
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({ id, key, name, text, at: next, next, created: Date.now(), by: 'agent' }),
  )
}

function writeWatchEntry(box: Sandbox, id: string, key: string, name: string, text: string): void {
  const dir = join(stateFolder(box), 'schedule', 'watches')
  mkdirSync(dir, { recursive: true })
  const next = Date.now() + 3_600_000
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      kind: 'watch',
      key,
      name,
      text,
      next,
      created: Date.now(),
      probe: { cmd: 'true', everyMs: 600_000, timeoutMs: 20_000 },
    }),
  )
}

test('board archive, sleep, and unschedule resolve board-wide across master and two nodes while keeping local path local (#997)', async () => {
  const wakeServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname
      if (p === '/sleeping') return Response.json([])
      if (p === '/sleep') return Response.json({ ok: true })
      return Response.json({})
    },
  })
  const wakeUrl = `http://127.0.0.1:${wakeServer.port}`

  try {
    const pair = await nodePair({
      count: 2,
      masterCfg: { wakeUrl },
      nodeCfg: () => ({ wakeUrl }),
      masterPanes: box => [
        paneObj('wM:p1', 'wM:t1', 'wM', S_MASTER, box.dir, 'MasterAlpha'),
        paneObj('wM:p2', 'wM:t2', 'wM', S_MASTER_BUSY, box.dir, 'MasterBusy', 'working'),
      ],
      panes: (id, box) =>
        id === 'server-1'
          ? [
              paneObj('w1:p1', 'w1:t1', 'w1', S_NODE1, box.dir, 'Node1Alpha'),
              paneObj('w1:p2', 'w1:t2', 'w1', S_NODE1_LOCAL, box.dir, 'Node1Local'),
              paneObj('w1:p3', 'w1:t3', 'w1', S_NODE1_BUSY, box.dir, 'Node1Busy', 'working'),
            ]
          : [
              paneObj('wZ:p1', 'wZ:t1', 'wZ', S_NODE2, box.dir, 'Node2Beta'),
              paneObj('wZ:p9', 'wZ:t9', 'wZ', S_NODE2_PANE, box.dir, 'Node2Gamma'),
              paneObj('wZ:p2', 'wZ:t2', 'wZ', S_NODE2_BUSY, box.dir, 'Node2Busy', 'working'),
            ],
      masterSetup: box => {
        seedClaudeSession(box, S_MASTER, 'MasterAlpha')
        seedClaudeSession(box, S_MASTER_BUSY, 'MasterBusy')
      },
      nodeSetup: (id, box) => {
        if (id === 'server-1') {
          seedClaudeSession(box, S_NODE1, 'Node1Alpha')
          seedClaudeSession(box, S_NODE1_LOCAL, 'Node1Local')
          seedClaudeSession(box, S_NODE1_BUSY, 'Node1Busy')
        } else {
          seedClaudeSession(box, S_NODE2, 'Node2Beta')
          seedClaudeSession(box, S_NODE2_PANE, 'Node2Gamma')
          seedClaudeSession(box, S_NODE2_BUSY, 'Node2Busy')
        }
      },
    })

    const n1 = pair.nodes[0] as PairNode
    const n2 = pair.nodes[1] as PairNode
    const master = pair.master

    const masterPanes = [
      paneObj('wM:p1', 'wM:t1', 'wM', S_MASTER, master.box.dir, 'MasterAlpha'),
      paneObj('wM:p2', 'wM:t2', 'wM', S_MASTER_BUSY, master.box.dir, 'MasterBusy', 'working'),
    ]
    const n1Panes = [
      paneObj('w1:p1', 'w1:t1', 'w1', S_NODE1, n1.box.dir, 'Node1Alpha'),
      paneObj('w1:p2', 'w1:t2', 'w1', S_NODE1_LOCAL, n1.box.dir, 'Node1Local'),
      paneObj('w1:p3', 'w1:t3', 'w1', S_NODE1_BUSY, n1.box.dir, 'Node1Busy', 'working'),
    ]
    const n2Panes = [
      paneObj('wZ:p1', 'wZ:t1', 'wZ', S_NODE2, n2.box.dir, 'Node2Beta'),
      paneObj('wZ:p9', 'wZ:t9', 'wZ', S_NODE2_PANE, n2.box.dir, 'Node2Gamma'),
      paneObj('wZ:p2', 'wZ:t2', 'wZ', S_NODE2_BUSY, n2.box.dir, 'Node2Busy', 'working'),
    ]

    setHerdrPanes(master.box, masterPanes, masterPanes[0] as ReturnType<typeof paneObj>, {
      sid: S_MASTER,
      status: 'idle',
    })
    setHerdrPanes(n1.box, n1Panes, n1Panes[1] as ReturnType<typeof paneObj>, { sid: S_NODE1_LOCAL, status: 'idle' })
    setHerdrPanes(n2.box, n2Panes, n2Panes[0] as ReturnType<typeof paneObj>, { sid: S_NODE2, status: 'idle' })

    // Write CLI config.json on master and node1.
    mkdirSync(dirname(configPath(master.box)), { recursive: true })
    writeFileSync(
      configPath(master.box),
      JSON.stringify({ ...pair.masterConfig, wakeUrl, port: Number(new URL(master.url).port) }),
    )
    mkdirSync(dirname(configPath(n1.box)), { recursive: true })
    writeFileSync(
      configPath(n1.box),
      JSON.stringify({
        language: 'en',
        wakeUrl,
        port: Number(new URL(n1.url).port),
        node: { id: 'server-1', port: n1.doorPort, workRoot: n1.box.dir },
      }),
    )

    await pair.waitDevice('server-1', d => d.link?.state === 'online', 10_000)
    await pair.waitDevice('server-2', d => d.link?.state === 'online', 10_000)
    await until(async () => {
      master.proc.send('refresh')
      const b = (await (await fetch(`${master.url}/api/board`)).json()) as { stale?: boolean; items: Item[] }
      return (
        !b.stale &&
        b.items.some(i => i.key === S_MASTER) &&
        b.items.some(i => i.key === `@server-1:${S_NODE1}`) &&
        b.items.some(i => i.key === `@server-2:${S_NODE2}`)
      )
    }, 10_000)
    await until(async () => {
      n1.proc.send('refresh')
      const b = (await (await fetch(`${n1.url}/api/board`)).json()) as {
        stale?: boolean
        relayedDevices?: { master?: string }
      }
      return !b.stale && b.relayedDevices?.master === 'laptop'
    }, 10_000)

    // 1. Local archive on node1 keeps today's path with zero master calls.
    const proxyReqsBeforeLocal = n1.proxy.requests.length
    const localArch = await runBoardCli(n1.box, ['archive', '--session', 'Node1Local'])
    expect(localArch.code, localArch.out).toBe(0)
    expect(localArch.out).toBe(
      "ok · archived Node1Local: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(existsSync(join(stateFolder(n1.box), 'archive', `${S_NODE1_LOCAL}.json`))).toBe(true)
    const uplinkCallsDuringLocal = n1.proxy.requests.slice(proxyReqsBeforeLocal).filter(r => r.includes('uplink'))
    expect(uplinkCallsDuringLocal).toEqual([])
    expect(existsSync(join(stateFolder(master.box), 'archive', `${S_NODE1_LOCAL}.json`))).toBe(false)

    // 2. Master -> Node1: archive by 8-hex short ref (`b9c068ec`).
    setHerdrPanes(
      n1.box,
      n1Panes.filter(p => p.pane_id !== 'w1:p2'),
      n1Panes[0] as ReturnType<typeof paneObj>,
      { sid: S_NODE1, status: 'idle' },
      true,
    )
    await until(async () => {
      n1.proc.send('refresh')
      const b = (await (await fetch(`${n1.url}/api/board`)).json()) as { stale?: boolean; items: Item[] }
      return !b.stale && !b.items.some(i => i.key === S_NODE1_LOCAL)
    }, 10_000)
    const role = (on: boolean) =>
      fetch(`${master.url}/api/session/${encodeURIComponent(`@server-1:${S_NODE1}`)}/card`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ projectMaster: on }),
      })
    expect((await role(true)).status).toBe(200)
    await until(async () => {
      n1.proc.send('refresh')
      master.proc.send('refresh')
      const b = (await (await fetch(`${master.url}/api/board`)).json()) as { items: Item[] }
      return b.items.some(i => i.key === `@server-1:${S_NODE1}` && i.projectMaster)
    }, 10_000)
    setHerdrPanes(n1.box, [], n1Panes[0] as ReturnType<typeof paneObj>, { sid: S_NODE1, status: 'idle' })
    await until(async () => {
      n1.proc.send('refresh')
      master.proc.send('refresh')
      const b = (await (await fetch(`${master.url}/api/board`)).json()) as { items: Item[] }
      const matching = b.items.filter(i => i.key === `@server-1:${S_NODE1}`)
      return (
        matching.length === 1 &&
        matching[0]?.name === 'Node1Alpha' &&
        matching[0]?.status === 'no-pane' &&
        matching[0]?.sleeping === false
      )
    }, 10_000)
    const sendRefused = await runBoardCli(master.box, ['send', `@server-1:${S_NODE1}`, 'Example message'], {
      CLAUDE_CODE_SESSION_ID: S_MASTER,
    })
    expect(sendRefused.code, sendRefused.out).toBe(1)
    expect(sendRefused.out).toContain('cannot be woken')
    const mcpSend = await tool(
      master.url,
      'agents',
      { op: 'send', to: `@server-1:${S_NODE1}`, message: 'Example message' },
      { 'x-board-session': S_MASTER },
    )
    expect(mcpSend.error, mcpSend.text).toBe(true)
    expect(mcpSend.text).toContain('cannot be woken')
    expect(schedFiles(master.box)).toEqual([])
    expect(schedFiles(n1.box)).toEqual([])

    const attachment = join(master.box.dir, 'example.txt')
    writeFileSync(attachment, 'Example attachment')
    const urgentFile = await runBoardCli(
      master.box,
      ['send', '--now', '--file', attachment, `@server-1:${S_NODE1}`, 'Example message'],
      { CLAUDE_CODE_SESSION_ID: S_MASTER },
    )
    expect(urgentFile.code, urgentFile.out).toBe(1)
    expect(urgentFile.out).toContain('cannot be woken')
    const nodeAttachment = join(n2.box.dir, 'example.txt')
    writeFileSync(nodeAttachment, 'Example attachment on a different node')
    boardConfig(n2.box, n2.url, {
      wakeUrl,
      node: { id: 'server-2', port: n2.doorPort, workRoot: n2.box.dir },
    })
    const nodeSend = await tool(
      n2.url,
      'agents',
      { op: 'send', to: `@server-1:${S_NODE1}`, message: 'Example message', now: true, files: [nodeAttachment] },
      { 'x-board-session': S_NODE2 },
    )
    expect(nodeSend.error, nodeSend.text).toBe(true)
    expect(nodeSend.text).toContain('cannot be woken')
    for (const { box } of [master, n1, n2]) {
      expect(schedFiles(box)).toEqual([])
      expect(existsSync(join(stateFolder(box), 'uploads'))).toBe(false)
      expect(box.calls().filter(c => c[1] === 'send-keys' || c[1] === 'prompt')).toEqual([])
    }

    await n1.proxy.cut('drop')
    try {
      await pair.waitDevice('server-1', d => d.link?.state === 'offline', 10_000)
      const board = (await (await fetch(`${master.url}/api/board`)).json()) as { items: Item[] }
      expect(board.items.filter(i => i.key === S_NODE1 || i.key === `@server-1:${S_NODE1}`)).toEqual([
        expect.objectContaining({ key: `@server-1:${S_NODE1}`, device: 'server-1', status: 'no-pane' }),
      ])
      const disconnectedSend = await tool(
        master.url,
        'agents',
        { op: 'send', to: `@server-1:${S_NODE1}`, message: 'Example message while disconnected' },
        { 'x-board-session': S_MASTER },
      )
      expect(disconnectedSend.error, disconnectedSend.text).toBe(true)
      expect(disconnectedSend.text).toContain('cannot be woken')
      expect(schedFiles(master.box)).toEqual([])
    } finally {
      n1.proxy.restore()
    }
    await pair.waitDevice('server-1', d => d.link?.state === 'online', 10_000)
    const namesakeCard = join(master.box.cards, `${S_MASTER_BUSY}.json`)
    const originalNamesake = readFileSync(namesakeCard, 'utf8')
    writeFileSync(namesakeCard, JSON.stringify({ key: S_MASTER_BUSY, name: 'Node1Alpha' }))
    try {
      await until(async () => {
        master.proc.send('refresh')
        const board = (await (await fetch(`${master.url}/api/board`)).json()) as { items: Item[] }
        return board.items.some(i => i.key === S_MASTER_BUSY && i.name === 'Node1Alpha')
      }, 10_000)
      const byName = await runBoardCli(master.box, ['send', 'Node1Alpha', 'Example from CLI'], {
        CLAUDE_CODE_SESSION_ID: S_MASTER,
      })
      expect(byName.code, byName.out).toBe(0)
      const byMcp = await tool(
        n2.url,
        'agents',
        { op: 'send', to: 'Node1Alpha', message: 'Example from MCP' },
        { 'x-board-session': S_NODE2 },
      )
      expect(byMcp.error, byMcp.text).toBe(false)
      const scheduled = schedFiles(master.box)
      expect(scheduled).toHaveLength(2)
      for (const file of scheduled) {
        const path = join(stateFolder(master.box), 'schedule', file)
        expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ key: S_MASTER_BUSY })
        unlinkSync(path)
      }
      const exact = await runBoardCli(master.box, ['send', `@server-1:${S_NODE1}`, 'Example exact ref'], {
        CLAUDE_CODE_SESSION_ID: S_MASTER,
      })
      expect(exact.code, exact.out).toBe(1)
      expect(exact.out).toContain('cannot be woken')
      expect(schedFiles(master.box)).toEqual([])
    } finally {
      writeFileSync(namesakeCard, originalNamesake)
    }
    const refused = await runBoardCli(master.box, ['archive', '--session', S_NODE1.slice(0, 8)])
    expect(refused.code, refused.out).toBe(1)
    expect(refused.out).toContain('project master sessions stay on the board')
    expect(existsSync(join(stateFolder(n1.box), 'archive', `${S_NODE1}.json`))).toBe(false)
    expect(n1.box.calls().filter(c => c[1] === 'send-keys')).toEqual([])
    setHerdrPanes(
      n1.box,
      n1Panes.slice(0, 1),
      n1Panes[0] as ReturnType<typeof paneObj>,
      { sid: S_NODE1, status: 'idle' },
      true,
    )
    await until(async () => {
      n1.proc.send('refresh')
      master.proc.send('refresh')
      const b = (await (await fetch(`${master.url}/api/board`)).json()) as { items: Item[] }
      return b.items.some(i => i.key === `@server-1:${S_NODE1}` && i.pane)
    }, 10_000)
    expect((await role(false)).status).toBe(200)
    const mToN1 = await runBoardCli(master.box, ['archive', '--session', S_NODE1.slice(0, 8)])
    expect(mToN1.code, mToN1.out).toBe(0)
    expect(n1.box.calls().filter(c => c[1] === 'send-keys')).toEqual([['agent', 'send-keys', 'w1:p1', 'esc']])
    expect(master.box.calls().filter(c => c[1] === 'send-keys')).toEqual([])
    expect(mToN1.out).toBe(
      "ok · archived Node1Alpha: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(existsSync(join(stateFolder(n1.box), 'archive', `${S_NODE1}.json`))).toBe(true)
    expect(existsSync(join(stateFolder(master.box), 'archive', `${S_NODE1}.json`))).toBe(false)

    // 3. Master -> Node2: archive by remote pane (`wZ:p1`).
    const mToN2 = await runBoardCli(master.box, ['archive', '--session', 'wZ:p1'])
    expect(mToN2.code, mToN2.out).toBe(0)
    expect(mToN2.out).toBe(
      "ok · archived Node2Beta: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(existsSync(join(stateFolder(n2.box), 'archive', `${S_NODE2}.json`))).toBe(true)

    // 4. Node1 -> Master (sessionless): archive by 8-hex short ref (`a1b2c3d4`).
    const n1ToM = await runBoardCli(n1.box, ['archive', '--session', S_MASTER.slice(0, 8)])
    expect(n1ToM.code, n1ToM.out).toBe(0)
    expect(n1ToM.out).toBe(
      "ok · archived MasterAlpha: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(existsSync(join(stateFolder(master.box), 'archive', `${S_MASTER}.json`))).toBe(true)

    // 5. Node1 -> Node2 (from a node session): archive by remote pane (`wZ:p9`).
    setHerdrPanes(
      n2.box,
      n2Panes.filter(p => p.pane_id !== 'wZ:p1'),
      n2Panes[1] as ReturnType<typeof paneObj>,
      { sid: S_NODE2_PANE, status: 'idle' },
    )
    await until(async () => {
      n2.proc.send('refresh')
      const b = (await (await fetch(`${n2.url}/api/board`)).json()) as { stale?: boolean; items: Item[] }
      return !b.stale && !b.items.some(i => i.key === S_NODE2)
    }, 10_000)
    const n1ToN2 = await runBoardCli(n1.box, ['archive', '--session', 'wZ:p9'], {
      CLAUDE_CODE_SESSION_ID: S_NODE1_BUSY,
    })
    expect(n1ToN2.code, n1ToN2.out).toBe(0)
    expect(n1ToN2.out).toBe(
      "ok · archived Node2Gamma: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(existsSync(join(stateFolder(n2.box), 'archive', `${S_NODE2_PANE}.json`))).toBe(true)

    // 6. Sleep --when-free and unschedule across master <-> nodes.
    setHerdrPanes(
      master.box,
      [masterPanes[1] as ReturnType<typeof paneObj>],
      masterPanes[1] as ReturnType<typeof paneObj>,
      {
        sid: S_MASTER_BUSY,
        status: 'working',
      },
    )
    setHerdrPanes(n1.box, [n1Panes[2] as ReturnType<typeof paneObj>], n1Panes[2] as ReturnType<typeof paneObj>, {
      sid: S_NODE1_BUSY,
      status: 'working',
    })
    setHerdrPanes(n2.box, [n2Panes[2] as ReturnType<typeof paneObj>], n2Panes[2] as ReturnType<typeof paneObj>, {
      sid: S_NODE2_BUSY,
      status: 'working',
    })
    await until(async () => {
      master.proc.send('refresh')
      n1.proc.send('refresh')
      n2.proc.send('refresh')
      const [mb, b1, b2] = await Promise.all([
        fetch(`${master.url}/api/board`).then(r => r.json()) as Promise<{ stale?: boolean; items: Item[] }>,
        fetch(`${n1.url}/api/board`).then(r => r.json()) as Promise<{ stale?: boolean; items: Item[] }>,
        fetch(`${n2.url}/api/board`).then(r => r.json()) as Promise<{ stale?: boolean; items: Item[] }>,
      ])
      return (
        !mb.stale &&
        !b1.stale &&
        !b2.stale &&
        mb.items.some(i => i.key === S_MASTER_BUSY) &&
        b1.items.some(i => i.key === S_NODE1_BUSY) &&
        b2.items.some(i => i.key === S_NODE2_BUSY)
      )
    }, 10_000)

    // Master -> Node1 sleep --when-free by 8-hex ref, then unschedule by @server-1:<id>.
    const mSleepN1 = await runBoardCli(master.box, ['sleep', S_NODE1_BUSY.slice(0, 8), '--when-free'])
    expect(mSleepN1.code, mSleepN1.out).toBe(0)
    expect(mSleepN1.out).toContain('ok · 0 put to sleep, 1 once free')
    const n1SleepId = mSleepN1.out.match(/cancel: board unschedule (@server-1:[0-9a-f]+)/)?.[1]
    expect(n1SleepId).toBeTruthy()
    expect(schedFiles(n1.box)).toHaveLength(1)
    const mUnschedN1 = await runBoardCli(master.box, ['unschedule', n1SleepId as string])
    expect(mUnschedN1.code, mUnschedN1.out).toBe(0)
    expect(mUnschedN1.out).toContain(`ok · removed ${n1SleepId}`)
    expect(schedFiles(n1.box)).toEqual([])

    // Node1 -> Master sleep --when-free (sessionless), then unschedule @laptop:<id>.
    const n1SleepM = await runBoardCli(n1.box, ['sleep', S_MASTER_BUSY.slice(0, 8), '--when-free'])
    expect(n1SleepM.code, n1SleepM.out).toBe(0)
    expect(n1SleepM.out).toContain('ok · 0 put to sleep, 1 once free')
    const mSleepId = n1SleepM.out.match(/cancel: board unschedule (@laptop:[0-9a-f]+)/)?.[1]
    expect(mSleepId).toBeTruthy()
    expect(schedFiles(master.box)).toHaveLength(1)
    const n1UnschedM = await runBoardCli(n1.box, ['unschedule', mSleepId as string])
    expect(n1UnschedM.code, n1UnschedM.out).toBe(0)
    expect(n1UnschedM.out).toContain(`ok · removed ${mSleepId}`)
    expect(schedFiles(master.box)).toEqual([])

    // Node1 -> Node2 sleep --when-free by 8-hex ref, then unschedule @server-2:<id>.
    const n1SleepN2 = await runBoardCli(n1.box, ['sleep', S_NODE2_BUSY.slice(0, 8), '--when-free'])
    expect(n1SleepN2.code, n1SleepN2.out).toBe(0)
    expect(n1SleepN2.out).toContain('ok · 0 put to sleep, 1 once free')
    const n2SleepId = n1SleepN2.out.match(/cancel: board unschedule (@server-2:[0-9a-f]+)/)?.[1]
    expect(n2SleepId).toBeTruthy()
    expect(schedFiles(n2.box)).toHaveLength(1)
    const n1UnschedN2 = await runBoardCli(n1.box, ['unschedule', n2SleepId as string])
    expect(n1UnschedN2.code, n1UnschedN2.out).toBe(0)
    expect(n1UnschedN2.out).toContain(`ok · removed ${n2SleepId}`)
    expect(schedFiles(n2.box)).toEqual([])

    // 7. board unschedule all --session <remote> clears node-held entries, master-held entries, and master-held watches.
    writeScheduleEntry(n2.box, 'aa0001', S_NODE2_BUSY, 'Node2Busy', 'on node2')
    writeScheduleEntry(master.box, 'aa0002', `@server-2:${S_NODE2_BUSY}`, 'Node2Busy', 'on master for node2')
    writeWatchEntry(master.box, 'aa0003', `@server-2:${S_NODE2_BUSY}`, 'Node2Busy', 'watch on master for node2')
    const n1UnschedAllN2 = await runBoardCli(n1.box, ['unschedule', 'all', '--session', S_NODE2_BUSY.slice(0, 8)])
    expect(n1UnschedAllN2.code, n1UnschedAllN2.out).toBe(0)
    expect(n1UnschedAllN2.out).toBe('ok · removed 3 entries')
    expect(schedFiles(n2.box)).toEqual([])
    expect(schedFiles(master.box)).toEqual([])
    expect(existsSync(join(stateFolder(master.box), 'schedule', 'watches', 'aa0003.json'))).toBe(false)

    // The node receives the explicit intent through the split bulk route.
    const teachPane = { ...(n2Panes[2] as ReturnType<typeof paneObj>), agent_status: 'blocked' }
    setHerdrPanes(n2.box, [teachPane], teachPane, { sid: S_NODE2_BUSY, status: 'blocked' }, true)
    await until(async () => {
      n2.proc.send('refresh')
      const b = (await (await fetch(`${n2.url}/api/board`)).json()) as { items: Item[] }
      return b.items.some(i => i.key === S_NODE2_BUSY && i.status !== 'working')
    }, 10_000)
    const sleepOnNode = async (explicit?: true) => {
      const r = await fetch(`${master.url}/api/sleep`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ targets: [`@server-2:${S_NODE2_BUSY}`], explicit }),
      })
      expect(r.status, await r.clone().text()).toBe(200)
      return (await r.json()).results[0]
    }
    expect(await sleepOnNode()).toMatchObject({ result: 'kept', why: 'dialog' })
    expect(n2.box.calls().filter(c => c[1] === 'send-keys')).toEqual([])
    expect(await sleepOnNode(true)).toMatchObject({ result: 'asleep' })
    expect(n2.box.calls().filter(c => c[1] === 'send-keys')).toEqual([['agent', 'send-keys', teachPane.pane_id, 'esc']])
    expect(master.box.calls().filter(c => c[1] === 'send-keys')).toEqual([])
  } finally {
    wakeServer.stop(true)
  }
}, 120_000)
