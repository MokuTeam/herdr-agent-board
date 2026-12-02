import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectFolderName } from '../../src/core/resume.ts'
import { serveBoard } from '../support/board-server.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { type FakePane, nodePair, type PairNode, showPanes } from '../support/node-pair.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'
import { asleepInFile, projectDir, SLEPT, twoProfiles } from '../support/sleeper-fixtures.ts'

setDefaultTimeout(60_000)

const ME = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b'
const S1 = '4f5a6b7c-8d9e-4f0a-9b1c-2d3e4f5a6b7c'
const S2 = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e'
const PI = '/home/me/.pi/agent/sessions/--work--/2026-12-01_pi.jsonl'

function writeConfig(box: Sandbox, raw: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', wakeUrl: null, ...raw }))
}

function writeClaudeTranscript(
  claudeDir: string,
  cwd: string,
  sessionId: string,
  lines: Record<string, unknown>[],
): void {
  const folder = join(claudeDir, 'projects', projectFolderName(cwd))
  mkdirSync(folder, { recursive: true })
  const text = lines.map(l => JSON.stringify({ cwd, sessionId, ...l })).join('\n')
  writeFileSync(join(folder, `${sessionId}.jsonl`), `${text}\n`)
}

async function runCli(
  box: Sandbox,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
    cwd: root,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: '', ...extraEnv },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

function standIn(o: {
  items: Record<string, unknown>[]
  details: Record<string, { status?: number; body: Record<string, unknown> }>
  nodeCall?: (body: unknown) => unknown
}) {
  const paths: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      paths.push(path)
      if (req.method === 'GET' && path === '/api/board') {
        return Response.json({
          items: o.items,
          devices: [{ id: 'local', link: null, status: { id: 'laptop' } }],
        })
      }
      if (req.method === 'POST' && path === '/api/node/call') {
        const body = await req.json()
        return Response.json(o.nodeCall ? o.nodeCall(body) : { state: 'unreachable' })
      }
      if (req.method === 'GET' && path.startsWith('/api/session/')) {
        const key = decodeURIComponent(path.slice('/api/session/'.length))
        const hit = o.details[key]
        if (!hit) return Response.json({ error: 'The session is no longer on the board' }, { status: 404 })
        return Response.json(hit.body, { status: hit.status ?? 200 })
      }
      return new Response(null, { status: 404 })
    },
  })
  return { port: server.port as number, paths, stop: () => server.stop(true) }
}

test('#765 board tail resolves local, sleeping, node, pi, pane and non-ASCII sessions, handles -n and errors', async () => {
  const box = await sandbox()
  const ambigA = '11111111-1111-4111-8111-111111111111'
  const ambigB = '22222222-2222-4222-8222-222222222222'
  const board = standIn({
    items: [
      {
        key: S1,
        session: S1,
        name: 'Отчёт 50%',
        category: 'agent-board',
        agent: 'claude',
        pane: 'w1:p2',
        status: 'working',
        doing: 'fixing tail',
      },
      {
        key: `@server-2:${S2}`,
        session: S2,
        name: 'Node Worker',
        device: 'server-2',
        category: 'personal',
        agent: 'claude',
        sleeping: true,
        status: 'idle',
      },
      { key: PI, session: PI, name: 'Pi Session', category: 'personal', agent: 'pi', pane: 'w1:p3', status: 'idle' },
      { key: 'pane-w1:p9', name: 'Agy Pane', category: 'other', agent: 'agy', pane: 'w1:p9', status: 'idle' },
      { key: ambigA, session: ambigA, name: 'Dup', pane: 'w1:p4', status: 'idle' },
      { key: ambigB, session: ambigB, name: 'Dup', pane: 'w1:p5', status: 'idle' },
    ],
    details: {
      [S1]: {
        body: {
          item: {
            key: S1,
            name: 'Отчёт 50%',
            category: 'agent-board',
            agent: 'claude',
            status: 'working',
            doing: 'fixing tail',
          },
          conversation: [
            { role: 'user', text: 'first prompt', at: 1 },
            { role: 'tool', label: 'Bash', detail: 'SECRET_TOKEN_ABC', done: true, at: 2 },
            { role: 'assistant', text: 'first reply', at: 3 },
            { role: 'notice', kind: 'reminder', text: 'internal notice', at: 4 },
            { role: 'user', text: 'second prompt', at: 5 },
            { role: 'assistant', text: 'second reply', at: 6 },
          ],
        },
      },
      [`@server-2:${S2}`]: {
        body: {
          item: { key: S2, name: 'Node Worker', category: 'personal', agent: 'claude', sleeping: true, status: 'idle' },
          conversation: [{ role: 'assistant', text: 'went to sleep after tests', at: 10 }],
        },
      },
      [PI]: {
        body: {
          item: { key: PI, name: 'Pi Session', category: 'personal', agent: 'pi', status: 'idle' },
          conversation: [{ role: 'user', text: 'pi prompt', at: 1 }],
        },
      },
      'pane-w1:p9': {
        body: {
          item: { key: 'pane-w1:p9', name: 'Agy Pane', category: 'other', agent: 'agy', status: 'idle' },
          conversation: [{ role: 'assistant', text: 'agy reply', at: 1 }],
        },
      },
      '@server-2:offline-id': { status: 503, body: { error: 'node-offline', device: 'server-2' } },
    },
  })
  writeConfig(box, { port: board.port, nodes: { id: 'laptop' } })
  try {
    // --help exits 0 with tail usage
    const help = await runCli(box, ['tail', '--help'])
    expect(help.code).toBe(0)
    expect(help.stdout.trim()).toBe('usage: board tail <name|key> [-n <N>]')

    // Local non-ASCII + % name with -n 2: drops tool/notice and older turn
    const local = await runCli(box, ['tail', 'Отчёт 50%', '-n', '2'])
    expect(local.code, local.stderr).toBe(0)
    expect(local.stdout).not.toContain('SECRET_TOKEN_ABC')
    expect(local.stdout).not.toContain('internal notice')
    expect(local.stdout).not.toContain('first prompt')
    expect(local.stdout.trim()).toBe(
      'Отчёт 50% [agent-board] · claude · working · doing: fixing tail\n\nuser: second prompt\n\nassistant: second reply',
    )

    // Node sleeping session
    const remote = await runCli(box, ['tail', `@server-2:${S2}`])
    expect(remote.code, remote.stderr).toBe(0)
    expect(remote.stdout.trim()).toBe(
      'Node Worker [personal] · claude · node server-2 · asleep\n\nassistant: went to sleep after tests',
    )

    // Pi key with slashes and pane-<id> key
    const pi = await runCli(box, ['tail', PI])
    expect(pi.code, pi.stderr).toBe(0)
    expect(pi.stdout.trim()).toBe('Pi Session [personal] · pi · idle\n\nuser: pi prompt')

    const agyPane = await runCli(box, ['tail', 'pane-w1:p9'])
    expect(agyPane.code, agyPane.stderr).toBe(0)
    expect(agyPane.stdout.trim()).toBe('Agy Pane [other] · agy · idle\n\nassistant: agy reply')

    // Errors: unknown, ambiguous
    const missing = await runCli(box, ['tail', 'nobody'])
    expect(missing.code).toBe(1)
    expect(missing.stderr.trim()).toBe('board: no session "nobody" on the board')

    const dup = await runCli(box, ['tail', 'Dup'])
    expect(dup.code).toBe(1)
    expect(dup.stderr).toContain('fits more than one session')
  } finally {
    board.stop()
  }
})

test('#765 board tail on a node resolves foreign sessions via uplink and reads /api/session/@device:key', async () => {
  const box = await sandbox()
  const serverWithMaster = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board') {
        return Response.json({
          items: [
            {
              key: S1,
              session: S1,
              name: 'Node Local',
              category: 'personal',
              agent: 'claude',
              pane: 'p1',
              status: 'idle',
            },
          ],
          relayedDevices: { master: 'laptop', devices: [] },
        })
      }
      if (req.method === 'POST' && path === '/api/node/call') {
        return Response.json({
          state: 'answered',
          code: 0,
          out: [
            JSON.stringify([
              { key: ME, name: 'Master Day', names: ['Master Day'], device: null, pane: 'w1:p1', session: ME },
            ]),
          ],
          err: [],
        })
      }
      if (req.method === 'GET' && path.startsWith('/api/session/')) {
        const key = decodeURIComponent(path.slice('/api/session/'.length))
        if (key === `@laptop:${ME}`) {
          return Response.json({
            item: { key: ME, name: 'Master Day', category: 'agent-board', agent: 'claude', status: 'working' },
            conversation: [{ role: 'assistant', text: 'from master relay', at: 2 }],
          })
        }
        if (key === S1) {
          return Response.json({
            item: { key: S1, name: 'Node Local', category: 'personal', agent: 'claude', status: 'idle' },
            conversation: [{ role: 'user', text: 'local prompt', at: 1 }],
          })
        }
      }
      return new Response(null, { status: 404 })
    },
  })
  writeConfig(box, { port: serverWithMaster.port, node: { id: 'server-2', port: 12430 } })
  try {
    const master = await runCli(box, ['tail', 'Master Day', '--session', S1])
    expect(master.code, master.stderr).toBe(0)
    expect(master.stdout.trim()).toBe(
      'Master Day [agent-board] · claude · node laptop · working\n\nassistant: from master relay',
    )

    const offline = await runCli(box, ['tail', 'Node Local', '--session', S1])
    expect(offline.code, offline.stderr).toBe(0)
    expect(offline.stdout.trim()).toBe('Node Local [personal] · claude · idle\n\nuser: local prompt')
  } finally {
    serverWithMaster.stop(true)
  }
})

test('#765 real serveBoard + transcripts: awake, sleeping, -n limit, secrets filtered, CLI and HTTP MCP', async () => {
  const box = await sandbox()
  const { own, work, list } = twoProfiles(box)
  const awakeCwd = join(box.dir, 'Awake Proj')
  const sleepCwd = projectDir(box)
  mkdirSync(awakeCwd, { recursive: true })
  writeClaudeTranscript(own, awakeCwd, ME, [
    { type: 'user', uuid: 'u0', timestamp: '2026-12-02T08:59:00Z', message: { role: 'user', content: 'old question' } },
    {
      type: 'assistant',
      uuid: 'a0',
      timestamp: '2026-12-02T08:59:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] },
    },
    { type: 'user', uuid: 'u1', timestamp: '2026-12-02T09:00:00Z', message: { role: 'user', content: 'first prompt' } },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-12-02T09:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      timestamp: '2026-12-02T09:00:10Z',
      message: { role: 'user', content: 'second prompt' },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      timestamp: '2026-12-02T09:00:11Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] },
    },
    {
      type: 'user',
      uuid: 'u3',
      timestamp: '2026-12-02T09:01:00Z',
      message: { role: 'user', content: '<system-reminder>SECRET_HOOK_TEXT</system-reminder>\ncheck the build' },
    },
    {
      type: 'assistant',
      uuid: 'a3',
      timestamp: '2026-12-02T09:01:02Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'SECRET_THINKING_BLOCK' },
          { type: 'text', text: 'build passed cleanly' },
        ],
      },
    },
    ...Array.from({ length: 70 }, (_, i) => [
      {
        type: 'assistant',
        uuid: `at${i}`,
        timestamp: '2026-12-02T09:01:03Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `tu${i}`, name: 'Bash', input: { command: 'cat .env' } }],
        },
      },
      {
        type: 'user',
        uuid: `ut${i}`,
        timestamp: '2026-12-02T09:01:04Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: 'API_KEY=SECRET_TOOL_OUTPUT_XYZ' }],
        },
      },
    ]).flat(),
  ])
  writeClaudeTranscript(work, sleepCwd, S1, [
    {
      type: 'user',
      uuid: 'su1',
      timestamp: new Date(SLEPT - 2000).toISOString(),
      message: { role: 'user', content: 'sleep prompt' },
    },
    {
      type: 'assistant',
      uuid: 'sa1',
      timestamp: new Date(SLEPT - 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'going to sleep now' }] },
    },
  ])
  asleepInFile(box, { cwd: sleepCwd, profileDir: work, profile: 'work' })
  // Replace sleeper SID in wake-sessions.json with S1 so awake ME and sleeping S1 have distinct ids
  const wakePath = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'wake-sessions.json')
  writeFileSync(
    wakePath,
    JSON.stringify({
      p2: {
        session: S1,
        name: 'Sleeper',
        cwd: sleepCwd,
        seen_at: SLEPT,
        slept_at: SLEPT,
        profileDir: work,
        profile: 'work',
      },
    }),
  )
  showPanes(box, [
    {
      pane_id: 'p1',
      agent: 'claude',
      agent_session: { value: ME },
      agent_status: 'idle',
      cwd: awakeCwd,
      terminal_title_stripped: 'Builder',
    },
    { pane_id: 'p2', cwd: sleepCwd },
  ])
  const { url } = await serveBoard(box, { language: 'en', wake: false, wakeUrl: null, profiles: list })
  boardConfig(box, url, { wake: false, wakeUrl: null, profiles: list })

  // Awake session via CLI (-n 6, surviving >60 trailing tool calls)
  const cliAwake = await runCli(box, ['tail', 'Builder', '-n', '6'])
  expect(cliAwake.code, cliAwake.stderr).toBe(0)
  expect(cliAwake.stdout).not.toContain('SECRET_TOOL_OUTPUT_XYZ')
  expect(cliAwake.stdout).not.toContain('SECRET_THINKING_BLOCK')
  expect(cliAwake.stdout).not.toContain('SECRET_HOOK_TEXT')
  expect(cliAwake.stdout).not.toContain('old question')
  for (const line of [
    'user: first prompt',
    'assistant: first reply',
    'user: second prompt',
    'assistant: second reply',
    'user: check the build',
    'assistant: build passed cleanly',
  ]) {
    expect(cliAwake.stdout).toContain(line)
  }

  // Awake session via HTTP MCP `agents` op `tail`
  const mcpRes = await tool(url, 'agents', { op: 'tail', to: 'Builder', turns: 6 }, { 'x-board-pane': 'p1' })
  expect(mcpRes.error, mcpRes.text).toBe(false)
  expect(mcpRes.text).toContain('user: first prompt')
  expect(mcpRes.text).toContain('user: check the build')
  expect(mcpRes.text).toContain('assistant: build passed cleanly')
  expect(mcpRes.text).not.toContain('SECRET_TOOL_OUTPUT_XYZ')

  // Sleeping session via CLI
  const cliSleep = await runCli(box, ['tail', 'Sleeper'])
  expect(cliSleep.code, cliSleep.stderr).toBe(0)
  expect(cliSleep.stdout).toContain('asleep')
  expect(cliSleep.stdout).toContain('user: sleep prompt')
  expect(cliSleep.stdout).toContain('assistant: going to sleep now')

  // Unknown session via MCP
  const mcpBad = await tool(url, 'agents', { op: 'tail', to: 'nonexistent' }, { 'x-board-pane': 'p1' })
  expect(mcpBad.error).toBe(true)
  expect(mcpBad.text).toContain('no session "nonexistent" on the board')
})

test('#765 nodePair: master tails node session (node-proxy) and node tails master session (master-relay)', async () => {
  const masterPane: FakePane[] = [
    {
      pane_id: 'mp1',
      agent: 'claude',
      agent_session: { value: ME },
      agent_status: 'idle',
      cwd: '',
      terminal_title_stripped: 'Master',
    },
  ]
  const busyTail = (prefix: string, secret: string) => [
    ...[1, 2, 3].flatMap(i => [
      {
        type: 'user',
        uuid: `${prefix}u${i}`,
        timestamp: '2026-12-02T09:00:00Z',
        message: { role: 'user', content: `${prefix} prompt ${i}` },
      },
      {
        type: 'assistant',
        uuid: `${prefix}a${i}`,
        timestamp: '2026-12-02T09:00:01Z',
        message: { role: 'assistant', content: [{ type: 'text', text: `${prefix} reply ${i}` }] },
      },
    ]),
    ...Array.from({ length: 70 }, (_, i) => [
      {
        type: 'assistant',
        uuid: `${prefix}at${i}`,
        timestamp: '2026-12-02T09:00:02Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `${prefix}t${i}`, name: 'Bash', input: { command: 'env' } }],
        },
      },
      {
        type: 'user',
        uuid: `${prefix}ut${i}`,
        timestamp: '2026-12-02T09:00:03Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${prefix}t${i}`, content: secret }] },
      },
    ]).flat(),
  ]
  const pair = await nodePair({
    masterPanes: box => masterPane.map(p => ({ ...p, cwd: box.dir })),
    masterSetup: box => {
      const own = join(box.env.HOME as string, '.claude')
      mkdirSync(own, { recursive: true })
      writeFileSync(join(own, 'settings.json'), '{}')
      writeClaudeTranscript(own, box.dir, ME, busyTail('master', 'MASTER_SECRET_OUT'))
    },
    nodeSetup: (id, box) => {
      const own = join(box.env.HOME as string, '.claude')
      mkdirSync(own, { recursive: true })
      writeFileSync(join(own, 'settings.json'), '{}')
      writeClaudeTranscript(own, box.dir, `s-${id}`, busyTail('node', 'NODE_SECRET_OUT'))
    },
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  boardConfig(pair.master.box, pair.master.url, { nodes: pair.masterConfig.nodes })
  boardConfig(node.box, node.url, { node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } })

  // Master -> node session via CLI and HTTP MCP (with >60 trailing tool calls)
  const fromMaster = await runCli(pair.master.box, ['tail', `@${node.id}:s-${node.id}`])
  expect(fromMaster.code, fromMaster.stderr).toBe(0)
  expect(fromMaster.stdout).toContain(`node ${node.id}`)
  for (const i of [1, 2, 3]) {
    expect(fromMaster.stdout).toContain(`user: node prompt ${i}`)
    expect(fromMaster.stdout).toContain(`assistant: node reply ${i}`)
  }
  expect(fromMaster.stdout).not.toContain('NODE_SECRET_OUT')

  const mcpFromMaster = await tool(
    pair.master.url,
    'agents',
    { op: 'tail', to: `@${node.id}:s-${node.id}` },
    { 'x-board-pane': 'mp1' },
  )
  expect(mcpFromMaster.error, mcpFromMaster.text).toBe(false)
  expect(mcpFromMaster.text).toContain('user: node prompt 1')
  expect(mcpFromMaster.text).toContain('assistant: node reply 3')
  expect(mcpFromMaster.text).not.toContain('NODE_SECRET_OUT')

  // Node -> master session via CLI (foreignBoardLookup + master-relay GET /api/session/@laptop:<ME>?tail=6)
  const fromNode = await runCli(node.box, ['tail', 'Master', '--session', `s-${node.id}`])
  expect(fromNode.code, fromNode.stderr).toBe(0)
  expect(fromNode.stdout).toContain('node laptop')
  for (const i of [1, 2, 3]) {
    expect(fromNode.stdout).toContain(`user: master prompt ${i}`)
    expect(fromNode.stdout).toContain(`assistant: master reply ${i}`)
  }
  expect(fromNode.stdout).not.toContain('MASTER_SECRET_OUT')
})
