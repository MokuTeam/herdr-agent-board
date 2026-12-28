import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

// `board send <name|key> "<text>"` (#619, entrypoints/cli.ts sendCmd): on the board's computer it
// reads the running board's cards and queues the message in the schedule; on a node it hands the call
// to the node's board, which takes it up the link to the master (test/services/node-uplink.test.ts).
// A stand-in on a port of the test's answers what the running board would.
const ME = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b'
const N1 = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e'
const MON = '4f5a6b7c-8d9e-4f0a-9b1c-2d3e4f5a6b7c'

const BOARD = {
  items: [
    { key: ME, session: ME, name: 'Laptop Work', pane: 'w1:p1', cwd: 'C:\\Work', status: 'working' },
    { key: MON, session: MON, name: 'Monitor', pane: 'w1:p2', cwd: 'C:\\Work\\Проект 100%', status: 'idle' },
    {
      key: `@server-2:${N1}`,
      session: N1,
      name: 'Agent-board Master',
      device: 'server-2',
      pane: 'w5:p2',
      status: 'idle',
    },
  ],
  devices: [
    { id: 'server-2', link: { state: 'online' } },
    { id: 'local', link: null, status: { id: 'laptop' } },
  ],
}

/** A stand-in for the running board: GET /api/board, and POST /api/node/call answered by `call`. */
function standIn(call: (body: unknown) => unknown = () => ({ state: 'unreachable' })) {
  const calls: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board') return Response.json(BOARD)
      if (req.method === 'POST' && path === '/api/node/call') {
        const body = await req.json()
        calls.push(body)
        return Response.json(call(body))
      }
      return new Response(null, { status: 404 })
    },
  })
  return { port: server.port as number, calls, stop: () => server.stop(true) }
}

function config(box: Sandbox, raw: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', wakeUrl: null, ...raw }))
}

function scheduled(box: Sandbox): ScheduleEntry[] {
  const dir = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => /^[0-9a-f]{6}\.json$/.test(f))
    .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as ScheduleEntry)
    .sort((a, b) => a.text.localeCompare(b.text))
}

async function send(box: Sandbox, args: string[]): Promise<{ code: number | null; out: string }> {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), 'send', '--session', ME, ...args], {
    cwd: root,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: '' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: `${o}${e}`.trim() }
}

test('#619 board send on the board’s computer: to a node’s session and to one here, by name or ref; refused as it should be', async () => {
  const box = await sandbox()
  const board = standIn()
  config(box, { port: board.port, nodes: { id: 'laptop' } })
  try {
    const there = await send(box, ['agent-board master', 'ping from the laptop'])
    expect(there).toEqual({
      code: 0,
      out:
        'ok · queued for Agent-board Master [7b8c9d0e] on node server-2: the board types it in once it is free, ' +
        'waking it first if it sleeps; the answer comes back as a board reminder · note: no board with the scheduler ' +
        'is running now; this goes out once one runs (late, with a note)',
    })
    const here = await send(box, ['Monitor [4f5a6b7c]', 'a', 'local', 'one'])
    expect(here.code).toBe(0)
    expect(here.out).toStartWith('ok · queued for Monitor [4f5a6b7c] on laptop:')
    expect(scheduled(box)).toMatchObject([
      {
        key: MON,
        name: 'Monitor',
        pane: 'w1:p2',
        cwd: 'C:\\Work\\Проект 100%',
        text: 'a local one',
        from: { key: ME, name: 'Laptop Work' },
        replyTo: 'Laptop Work [3e4f5a6b]',
        replyBy: 'board',
      },
      {
        key: `@server-2:${N1}`,
        text: 'ping from the laptop',
        idle: true,
        from: { key: ME, name: 'Laptop Work' },
        replyTo: 'Laptop Work [3e4f5a6b]',
        fromDevice: 'laptop',
      },
    ])
    // This computer to this computer: no device named in the prompt.
    expect(scheduled(box)[0]?.fromDevice).toBeUndefined()
    expect(await send(box, ['nobody', 'x'])).toEqual({ code: 1, out: 'board: no session "nobody" on the board' })
    expect(await send(box, ['Laptop Work', 'x'])).toEqual({
      code: 1,
      out: 'board: that is this session: nothing was sent',
    })
    expect((await send(box, ['Monitor'])).out).toBe('board: usage: board send <name|key> "<text>" [--file <path>]...')
    expect(board.calls).toEqual([])
    expect(scheduled(box)).toHaveLength(2)
  } finally {
    board.stop()
  }
})

test('#619 board send on a node goes to its board as a call, not kept; what the master answered is printed', async () => {
  const box = await sandbox()
  let answer: unknown = {
    state: 'answered',
    code: 0,
    out: ['ok · queued for Monitor [4f5a6b7c] on laptop: …'],
    err: [],
  }
  const board = standIn(() => answer)
  config(box, { port: board.port, node: { id: 'server-2', port: 12430, workRoot: '/srv/work' } })
  try {
    expect(await send(box, ['Monitor', 'done: case 42'])).toEqual({
      code: 0,
      out: 'ok · queued for Monitor [4f5a6b7c] on laptop: …',
    })
    expect(board.calls).toEqual([
      { cmd: 'send', argv: ['Monitor', 'done: case 42'], session: ME, lane: null, files: [] },
    ])
    answer = { state: 'answered', code: 1, out: [], err: ['no session "Monitor" on the board'] }
    expect(await send(box, ['Monitor', 'x'])).toEqual({ code: 1, out: 'no session "Monitor" on the board' })
    answer = { state: 'unreachable' }
    expect(await send(box, ['Monitor', 'x'])).toEqual({
      code: 1,
      out: "board: the board's computer did not answer: it may not have been sent; check before sending it again",
    })
    // Nothing is queued on the node itself: the master holds the board.
    expect(scheduled(box)).toEqual([])
  } finally {
    board.stop()
  }
})

async function runCli(
  box: Sandbox,
  args: string[],
  stdin?: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
    cwd: root,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: '', ...extraEnv },
    ...(stdin !== undefined && { stdin: new TextEncoder().encode(stdin) }),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

test('#628 board agents lists local and node sessions (including agy), marks self, and supports --json and node fallback', async () => {
  const box = await sandbox()
  const AGY = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
  let answer: unknown = {
    state: 'answered',
    code: 0,
    out: ['Laptop Work [3e4f5a6b]  ·  claude  ·  laptop  ·  working'],
    err: [],
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({
          items: [
            { key: ME, session: ME, agent: 'claude', name: 'Agent-board Master', pane: 'w5:p2', status: 'done' },
            { key: AGY, session: AGY, agent: 'agy', name: 'Gemini-dev', pane: 'w5:p7', status: 'working' },
          ],
        })
      if (req.method === 'POST' && path === '/api/node/call') return Response.json(answer)
      return new Response(null, { status: 404 })
    },
  })
  try {
    // Standalone board: lists both claude and agy, marks caller.
    config(box, { port: server.port })
    const local = await runCli(box, ['agents', '--session', AGY])
    expect(local.code).toBe(0)
    expect(local.stdout.trim().split('\n')).toEqual([
      'Agent-board Master [3e4f5a6b]  ·  claude  ·  done',
      'Gemini-dev [509dfc37]  ·  agy  ·  working  ·  (this session)',
    ])
    const json = await runCli(box, ['agents', '--json', '--session', AGY])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject([
      { key: ME, agent: 'claude', self: false },
      { key: AGY, agent: 'agy', self: true },
    ])

    // On a node: uses master uplink when answered, falls back to local board when older master refuses (126) or unreachable.
    config(box, { port: server.port, node: { id: 'server-2', port: 12430 } })
    const viaMaster = await runCli(box, ['agents', '--session', AGY])
    expect(viaMaster.code).toBe(0)
    expect(viaMaster.stdout.trim()).toBe('Laptop Work [3e4f5a6b]  ·  claude  ·  laptop  ·  working')

    for (const [fallback, expectedErr] of [
      [
        { state: 'answered', code: 126, out: [], err: ['board agents is not taken from a node'] },
        'board agents is not taken from a node',
      ],
      [
        { state: 'unreachable' },
        "note: the board's computer did not answer: the other machines' sessions are not in this list",
      ],
    ] as const) {
      answer = fallback
      const localFallback = await runCli(box, ['agents', '--session', AGY])
      expect(localFallback.code).toBe(0)
      expect(localFallback.stderr).toContain(expectedErr)
      expect(localFallback.stdout.trim().split('\n')).toEqual([
        'Agent-board Master [3e4f5a6b]  ·  claude  ·  done',
        'Gemini-dev [509dfc37]  ·  agy  ·  working  ·  (this session)',
      ])
    }
  } finally {
    server.stop(true)
  }
})

test("#1578 board agents on a node whose master does not answer: the others' sessions as of when they were heard", async () => {
  const box = await sandbox()
  const MAIN = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
  const FAR = '6f1d2c3b-4a59-4687-9b0c-1d2e3f4a5b6c'
  const heardAt = new Date(2026, 11, 24, 14, 5).getTime()
  const away = { state: 'offline', since: heardAt, heardAt }
  const board = {
    items: [
      { key: ME, session: ME, agent: 'claude', name: 'Here', pane: 'w5:p2', status: 'idle' },
      { key: `@atlas:${MAIN}`, session: MAIN, agent: 'agy', name: 'Main', pane: 'p1', status: 'idle', device: 'atlas' },
      {
        key: `@cleo:${FAR}`,
        session: FAR,
        agent: 'claude',
        name: 'Third 100%',
        pane: 'p2',
        status: 'working',
        device: 'cleo',
      },
    ],
    devices: [
      { id: 'atlas', link: away, status: null },
      { id: 'local', link: null, status: { id: 'win-node' } },
      { id: 'cleo', link: away, status: null },
    ] as unknown[],
    relayedDevices: { master: 'atlas' } as { master: string } | undefined,
    nodeMaster: { nodeId: 'win-node', name: 'atlas', url: null, online: false },
  }
  let answer: object = { state: 'unreachable' }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/board') return Response.json(board)
      if (path === '/api/node/call') return Response.json(answer)
      return new Response(null, { status: 404 })
    },
  })
  try {
    config(box, { port: server.port, node: { id: 'win-node', port: 12430 } })
    const r = await runCli(box, ['agents', '--session', ME])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr.trim()).toBe(
      "note: atlas did not answer: the other machines' sessions are as of Thu 2026-12-24 14:05, messages to them have to wait",
    )
    expect(r.stdout.trim().split('\n')).toEqual([
      'Here [3e4f5a6b]  ·  claude  ·  win-node  ·  idle  ·  (this session)',
      'Main [509dfc37]  ·  agy  ·  atlas  ·  idle  ·  not reachable now',
      'Third 100% [6f1d2c3b]  ·  claude  ·  cleo  ·  working  ·  not reachable now',
    ])

    // The master is there and gives no list (an older one): it keeps what is sent to a machine that is away.
    answer = { state: 'answered', code: 126, out: [], err: ['board agents is not taken from a node'] }
    const refused = await runCli(box, ['agents', '--session', ME])
    expect(refused.stderr.trim()).toBe(
      "note: board agents is not taken from a node: the other machines' sessions are as of Thu 2026-12-24 14:05",
    )
    expect(refused.stdout).toContain('cleo  ·  working  ·  not reachable now: goes out once it is back')

    answer = { state: 'unreachable' }
    // A master before #904 gave no sessions, one that has not answered since the board started none yet.
    board.items.splice(1)
    board.devices = []
    board.relayedDevices = undefined
    const none = await runCli(box, ['agents', '--session', ME])
    expect(none.stderr.trim()).toBe("note: atlas did not answer: the other machines' sessions are not in this list")
    expect(none.stdout.trim()).toBe('Here [3e4f5a6b]  ·  claude  ·  idle  ·  (this session)')
  } finally {
    server.stop(true)
  }
})

test('#1613 board agents on a node: no answer in time is no answer; a master that is a node too has its own nodes listed', async () => {
  const box = await sandbox()
  const FAR = '6f1d2c3b-4a59-4687-9b0c-1d2e3f4a5b6c'
  const heardAt = new Date(2026, 11, 24, 14, 5).getTime()
  const own = { key: ME, session: ME, agent: 'claude', name: 'Here', pane: 'w5:p2', status: 'idle' }
  const far = { key: `@cleo:${FAR}`, session: FAR, agent: 'claude', name: 'Third 100%', pane: 'p2', device: 'cleo' }
  const local = { id: 'local', link: null, status: { id: 'win-node' } }
  let board: object = {
    items: [own, { ...far, status: 'working' }],
    devices: [
      { id: 'atlas', link: { state: 'online', since: heardAt, heardAt }, status: null },
      local,
      { id: 'cleo', link: { state: 'offline', since: heardAt, heardAt }, status: null },
    ],
    relayedDevices: { master: 'atlas' },
    nodeMaster: { nodeId: 'win-node', name: 'atlas', url: null, online: true },
  }
  let answer: { status: number; body: object } = { status: 504, body: {} }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/board') return Response.json(board)
      if (path === '/api/node-cli') return Response.json(answer.body, { status: answer.status })
      return new Response(null, { status: 404 })
    },
  })
  try {
    config(box, { port: server.port, node: { id: 'win-node', port: 12430 } })
    for (const error of ['master-relay-unknown', 'master-relay-timeout']) {
      answer = { status: 504, body: { ok: false, error, message: 'The link to the master went before its answer.' } }
      const r = await runCli(box, ['agents'])
      expect(r.code, r.stderr).toBe(0)
      expect(r.stderr.trim()).toBe(
        "note: atlas did not answer: the other machines' sessions are as of Thu 2026-12-24 14:05, messages to them have to wait",
      )
      expect(r.stdout.trim().split('\n')[1]).toBe(
        'Third 100% [6f1d2c3b]  ·  claude  ·  cleo  ·  working  ·  not reachable now',
      )
    }
    // Refused by the master, which is there: it keeps a message for a machine that is away.
    answer = {
      status: 403,
      body: { ok: false, error: 'master-relay-owner', message: 'Requests from here are turned off.' },
    }
    const refused = await runCli(box, ['agents'])
    expect(refused.stderr.trim()).toBe(
      "note: Requests from here are turned off.: the other machines' sessions are as of Thu 2026-12-24 14:05",
    )
    expect(refused.stdout).toContain('cleo  ·  working  ·  not reachable now: goes out once it is back')

    // A computer with nodes of its own that is a node of another board: what it lists is its own nodes'.
    answer = { status: 503, body: { ok: false, error: 'node-master-offline' } }
    board = {
      items: [own, { ...far, status: 'working' }],
      devices: [local, { id: 'cleo', link: { state: 'online', since: heardAt, heardAt }, status: null }],
    }
    const both = await runCli(box, ['agents'])
    expect(both.stderr.trim()).toBe(
      "note: the board's computer did not answer: this list has this computer and its own nodes only",
    )
    expect(both.stdout.trim().split('\n')).toEqual([
      'Here [3e4f5a6b]  ·  claude  ·  win-node  ·  idle',
      'Third 100% [6f1d2c3b]  ·  claude  ·  cleo  ·  working',
    ])
  } finally {
    server.stop(true)
  }
})

test('#628 board mcp --agents serves ListAgents and SendMessage over stdio JSON-RPC', async () => {
  const box = await sandbox()
  const board = standIn()
  config(box, { port: board.port, nodes: { id: 'laptop' } })
  try {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ListAgents', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'SendMessage', arguments: { to: 'Monitor', message: 'hello via mcp' } },
      },
    ]
      .map(m => JSON.stringify(m))
      .join('\n')
    const r = await runCli(box, ['mcp', '--agents', '--session', ME], `${input}\n`)
    expect(r.code).toBe(0)
    expect(r.stderr).toBe('')
    const lines = r.stdout
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { id: number; result?: { tools?: { name: string }[]; content?: { text: string }[] } })
    expect(lines.map(l => l.id)).toEqual([1, 2, 3, 4])
    expect(lines[1]?.result?.tools?.map(t => t.name)).toEqual(['ListAgents', 'SendMessage', 'LaneMaster'])
    const listed = lines[2]?.result?.content?.[0]?.text ?? ''
    expect(listed).toContain('Laptop Work [3e4f5a6b]')
    expect(listed).toContain('(this session)')
    expect(listed).toContain('Monitor [4f5a6b7c]')
    expect(listed).toContain('Agent-board Master [7b8c9d0e]')
    expect(lines[3]?.result?.content?.[0]?.text).toStartWith('ok · queued for Monitor [4f5a6b7c] on laptop:')
    expect(scheduled(box)).toMatchObject([{ key: MON, text: 'hello via mcp', from: { key: ME, name: 'Laptop Work' } }])
  } finally {
    board.stop()
  }
})

test('#912 board agents without a session on a node goes via /api/node-cli, and pane shells without herdr resolve via /api/board', async () => {
  const box = await sandbox()
  const PANE_SID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
  const calls: { path: string; body: unknown }[] = []
  let cliAnswer: { status: number; body: unknown } = {
    status: 200,
    body: {
      code: 0,
      out: ['Master Session [3e4f5a6b]  ·  claude  ·  master-box  ·  working'],
      err: [],
    },
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({
          items: [
            {
              key: PANE_SID,
              session: PANE_SID,
              agent: 'claude',
              name: 'Pane Worker',
              pane: 'w5:p7',
              cwd: '/tmp/work',
              status: 'working',
            },
          ],
        })
      const body = await req.json()
      calls.push({ path, body })
      if (req.method === 'POST' && path === '/api/node-cli')
        return Response.json(cliAnswer.body, { status: cliAnswer.status })
      if (req.method === 'POST' && path === '/api/node/call')
        return Response.json({
          state: 'answered',
          code: 0,
          out: ['Pane Worker [509dfc37]  ·  claude  ·  node win-node  ·  working  ·  (this session)'],
          err: [],
        })
      return new Response(null, { status: 404 })
    },
  })
  try {
    // On a node without a session: uses /api/node-cli for plain and --json agents.
    config(box, { port: server.port, node: { id: 'win-node', port: 12430 } })
    const noSess = await runCli(box, ['agents'])
    expect(noSess.code, noSess.stderr).toBe(0)
    expect(noSess.stdout.trim()).toBe('Master Session [3e4f5a6b]  ·  claude  ·  master-box  ·  working')
    expect(calls.at(-1)).toEqual({ path: '/api/node-cli', body: { cmd: 'agents', argv: [] } })

    cliAnswer = {
      status: 200,
      body: {
        code: 0,
        out: [JSON.stringify([{ key: ME, name: 'Master Session', self: false }])],
        err: [],
      },
    }
    const noSessJson = await runCli(box, ['agents', '--json'])
    expect(noSessJson.code, noSessJson.stderr).toBe(0)
    expect(JSON.parse(noSessJson.stdout)).toMatchObject([{ key: ME, name: 'Master Session' }])
    expect(calls.at(-1)).toEqual({ path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } })

    // Offline master on /api/node-cli (503 node-master-offline): falls back to local board with a note on stderr.
    cliAnswer = { status: 503, body: { ok: false, error: 'node-master-offline' } }
    const offlineFallback = await runCli(box, ['agents'])
    expect(offlineFallback.code, offlineFallback.stderr).toBe(0)
    expect(offlineFallback.stderr).toContain(
      "the board's computer did not answer: the other machines' sessions are not in this list",
    )
    expect(offlineFallback.stdout.trim()).toBe('Pane Worker [509dfc37]  ·  claude  ·  working')

    // In a herdr pane when HERDR_BIN_PATH is broken/missing from PATH: falls back to /api/board for pane resolution.
    const brokenHerdrEnv = {
      HERDR_PANE_ID: 'w5:p7',
      HERDR_BIN_PATH: join(box.dir, 'missing-herdr.exe'),
    }
    const viaPane = await runCli(box, ['agents'], undefined, brokenHerdrEnv)
    expect(viaPane.code, viaPane.stderr).toBe(0)
    expect(viaPane.stdout.trim()).toBe(
      'Pane Worker [509dfc37]  ·  claude  ·  node win-node  ·  working  ·  (this session)',
    )
    expect(calls.at(-1)).toEqual({
      path: '/api/node/call',
      body: { cmd: 'agents', argv: [], session: PANE_SID, lane: null, files: [] },
    })

    const sendViaPane = await runCli(box, ['send', 'Master Session', 'hello from pane'], undefined, brokenHerdrEnv)
    expect(sendViaPane.code, sendViaPane.stderr).toBe(0)
    expect(calls.at(-1)).toEqual({
      path: '/api/node/call',
      body: { cmd: 'send', argv: ['Master Session', 'hello from pane'], session: PANE_SID, lane: null, files: [] },
    })

    // Standalone board (no `node`): never touches /api/node/call or /api/node-cli, and never uses paneOf /api/board fallback.
    calls.length = 0
    config(box, { port: server.port })
    const standalone = await runCli(box, ['agents'])
    expect(standalone.code, standalone.stderr).toBe(0)
    expect(standalone.stderr).toBe('')
    expect(standalone.stdout.trim()).toBe('Pane Worker [509dfc37]  ·  claude  ·  working')
    const standaloneSend = await runCli(box, ['send', 'Master Session', 'hello'], undefined, brokenHerdrEnv)
    expect(standaloneSend.code).not.toBe(0)
    expect(calls).toEqual([])
  } finally {
    server.stop(true)
  }
})

test('#1126 board send --now delivers immediately when /urgent succeeds and falls back to queue with reason otherwise', async () => {
  const box = await sandbox()
  const AGY_ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
  const urgentCalls: { path: string; body: unknown }[] = []
  let urgentAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true } }
  const boardPayload = {
    items: [
      { key: ME, session: ME, agent: 'claude', name: 'Laptop Work', pane: 'w1:p1', status: 'working' },
      { key: MON, session: MON, agent: 'claude', name: 'Monitor', pane: 'w1:p2', cwd: 'C:\\Work', status: 'working' },
      { key: AGY_ID, session: AGY_ID, agent: 'agy', name: 'Gemini', pane: 'w1:p3', status: 'working' },
    ],
    devices: [{ id: 'local', link: null, status: { id: 'laptop' } }],
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board') return Response.json(boardPayload)
      if (req.method === 'POST' && path.endsWith('/urgent')) {
        urgentCalls.push({ path, body: await req.json() })
        return Response.json(urgentAnswer.body, { status: urgentAnswer.status })
      }
      if (req.method === 'POST' && path === '/api/node/call') {
        urgentCalls.push({ path, body: await req.json() })
        return Response.json({ state: 'answered', code: 0, out: ['ok · typed in now'], err: [] })
      }
      return new Response(null, { status: 404 })
    },
  })
  try {
    config(box, { port: server.port, nodes: { id: 'laptop' } })
    const ok = await send(box, ['--now', 'Monitor', 'stop tests now'])
    expect(ok).toEqual({
      code: 0,
      out: 'ok · typed in now for Monitor [4f5a6b7c] on laptop; the answer comes back as a board reminder',
    })
    expect(urgentCalls).toHaveLength(1)
    expect(urgentCalls[0]?.path).toBe(`/api/session/${MON}/urgent`)
    expect(urgentCalls[0]?.body).toMatchObject({
      text: '[board reminder from Laptop Work; answer with board send "Laptop Work [3e4f5a6b]" "<your answer>"] stop tests now',
      session: MON,
    })
    expect(scheduled(box)).toEqual([])

    // Refusal with dialog -> falls back to normal schedule entry with reason.
    urgentAnswer = { status: 409, body: { ok: false, busy: true, dialog: true, why: 'dialog open' } }
    const dialog = await send(box, ['--now', 'Monitor', 'queued dialog'])
    expect(dialog.code).toBe(0)
    expect(dialog.out).toContain('ok · queued for Monitor [4f5a6b7c] on laptop (queued: dialog open):')
    expect(scheduled(box)).toMatchObject([{ key: MON, text: 'queued dialog' }])

    // Older board returning 404 -> falls back cleanly.
    urgentAnswer = { status: 404, body: { error: 'not found' } }
    const older = await send(box, ['--now', 'Monitor', 'queued older'])
    expect(older.code).toBe(0)
    expect(older.out).toContain('(queued: older board does not support --now)')

    // Unsupported harness (agy) -> skips HTTP /urgent and queues directly.
    const callsBeforeAgy = urgentCalls.length
    const agy = await send(box, ['--now', 'Gemini', 'queued agy'])
    expect(agy.code).toBe(0)
    expect(agy.out).toContain('(queued: agy does not support --now)')
    expect(urgentCalls).toHaveLength(callsBeforeAgy)

    // On a node: forwards --now via /api/node/call.
    config(box, { port: server.port, node: { id: 'server-2', port: 12430 } })
    const nodeRes = await send(box, ['--now', 'Monitor', 'from node'])
    expect(nodeRes).toEqual({ code: 0, out: 'ok · typed in now' })
    expect(urgentCalls.at(-1)).toEqual({
      path: '/api/node/call',
      body: { cmd: 'send', argv: ['--now', '--', 'Monitor', 'from node'], session: ME, lane: null, files: [] },
    })

    // Sleeping Claude target -> queues immediately with zero /urgent calls.
    config(box, { port: server.port, nodes: { id: 'laptop' } })
    boardPayload.items[1] = {
      key: MON,
      session: MON,
      agent: 'claude',
      name: 'Monitor',
      pane: 'w1:p2',
      cwd: 'C:\\Work',
      status: 'sleeping',
      sleeping: true,
    } as never
    const callsBeforeSleeper = urgentCalls.length
    const sleeper = await send(box, ['--now', 'Monitor', 'queued sleeper'])
    expect(sleeper.code).toBe(0)
    expect(sleeper.out).toContain('(queued: session is asleep)')
    expect(urgentCalls).toHaveLength(callsBeforeSleeper)

    // 503 node-offline without notSent: true -> delivery unknown (exit 1, NOT queued).
    boardPayload.items[1] = {
      key: MON,
      session: MON,
      agent: 'claude',
      name: 'Monitor',
      pane: 'w1:p2',
      cwd: 'C:\\Work',
      status: 'working',
    }
    urgentAnswer = { status: 503, body: { error: 'node-offline', device: 'laptop' } }
    const countBeforeDrop = scheduled(box).length
    const drop = await send(box, ['--now', 'Monitor', 'must not queue twice'])
    expect(drop.code).toBe(1)
    expect(drop.out).toContain('went offline while delivering')
    expect(scheduled(box)).toHaveLength(countBeforeDrop)
  } finally {
    server.stop(true)
  }
})

test('#1192 real cli findNotify resolves via nodes and without nodes, handles /clear chain, ambiguity, hub peer, self, and idle for non-Claude', async () => {
  const box = await sandbox()
  const OLD_MON = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const DUP_A = '12121212-1111-4111-8111-111111111111'
  const DUP_B = '34343434-2222-4222-8222-222222222222'
  const boardPayload = {
    items: [
      { key: ME, session: ME, agent: 'claude', name: 'Laptop Work', pane: 'w1:p1', cwd: 'C:\\Work', status: 'working' },
      {
        key: MON,
        session: MON,
        agent: 'claude',
        name: 'Monitor',
        pane: 'w1:p2',
        cwd: 'C:\\Work\\Monitor',
        status: 'idle',
        chain: [{ session: OLD_MON }, { session: MON }],
      },
      {
        key: `@server-2:${N1}`,
        session: N1,
        agent: 'agy',
        name: 'Agent-board Master',
        device: 'server-2',
        pane: 'w5:p2',
        status: 'idle',
      },
      { key: DUP_A, session: DUP_A, agent: 'claude', name: 'Dup', pane: 'w1:p3', status: 'idle' },
      { key: DUP_B, session: DUP_B, agent: 'claude', name: 'Dup', pane: 'w1:p4', status: 'idle' },
    ],
    devices: [
      { id: 'server-2', link: { state: 'online' } },
      { id: 'local', link: null, status: { id: 'laptop' } },
    ],
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === '/api/board') return Response.json(boardPayload)
      return new Response(null, { status: 404 })
    },
  })
  const runThread = async (args: string[]) => {
    const proc = Bun.spawn(
      [process.execPath, join(root, 'src/entrypoints/cli.ts'), 'thread', ...args, '--session', ME],
      {
        cwd: root,
        env: { ...box.env, CLAUDE_CODE_SESSION_ID: '', HERDR_PANE_ID: '' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { code: await proc.exited, stdout: stdout.trim(), stderr: stderr.trim() }
  }
  try {
    config(box, { port: server.port, threads: true, nodes: { id: 'laptop' } })
    expect((await runThread(['new', '--lane', 'atlas', 'CLI findNotify'])).code).toBe(0)

    // Pre-/clear session key resolves via chain to Monitor (Claude -> mid-turn, pane/cwd carried);
    // remote agy node target resolves to @server-2:N1 with idle: true.
    const ok = await runThread([
      'post',
      'atlas-1',
      '--notify',
      OLD_MON,
      '--notify',
      'Agent-board Master',
      'chained and remote',
    ])
    expect(ok).toEqual({ code: 0, stdout: 'ok · atlas-1 · next · notified: Monitor, Agent-board Master', stderr: '' })
    const entries = scheduled(box).filter(e => e.by === 'threads-notify')
    expect(entries).toHaveLength(2)
    const monEntry = entries.find(e => e.key === MON)
    expect(monEntry).toMatchObject({ key: MON, pane: 'w1:p2', cwd: 'C:\\Work\\Monitor' })
    expect(monEntry?.noWake).toBeUndefined()
    expect(monEntry?.idle).toBeUndefined()
    const remoteEntry = entries.find(e => e.key === `@server-2:${N1}`)
    expect(remoteEntry).toMatchObject({ key: `@server-2:${N1}`, idle: true })
    expect(remoteEntry?.pane).toBeUndefined()
    expect(remoteEntry?.cwd).toBeUndefined()
    expect(remoteEntry?.noWake).toBeUndefined()

    // Unknown, ambiguous, public hub-peer, and self-notify all refuse with exit 1 and write no entry.
    const countBefore = JSON.parse((await runThread(['show', 'atlas-1', '--json'])).stdout).entries.length
    const missing = await runThread(['post', 'atlas-1', '--notify', 'no-such-session', 'nope'])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('no session "no-such-session"')

    const ambig = await runThread(['post', 'atlas-1', '--notify', 'Dup', 'nope'])
    expect(ambig.code).toBe(1)
    expect(ambig.stderr).toContain('fits more than one session')

    const peer = await runThread(['post', 'atlas-1', '--notify', 'atlas@dmitrii', 'nope'])
    expect(peer.code).toBe(1)
    expect(peer.stderr).toContain('hub peer')
    expect(peer.stderr).not.toContain('no session')

    const selfRes = await runThread(['post', 'atlas-1', '--notify', 'Laptop Work', 'nope'])
    expect(selfRes.code).toBe(1)
    expect(selfRes.stderr).toContain('cannot notify this session itself')

    expect(JSON.parse((await runThread(['show', 'atlas-1', '--json'])).stdout).entries.length).toBe(countBefore)

    // No-nodes path: resolves local panes from herdr snapshot without /api/board (Claude and Codex mid-turn).
    server.stop(true)
    config(box, { threads: true, web: false })
    const CODEX_ID = '56565656-3333-4333-8333-333333333333'
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [
              { pane_id: 'p1', agent: 'claude', agent_session: { value: ME }, agent_status: 'working', cwd: box.dir },
              { pane_id: 'p2', agent: 'claude', agent_session: { value: MON }, agent_status: 'idle', cwd: box.dir },
              {
                pane_id: 'p3',
                agent: 'codex',
                agent_session: { value: CODEX_ID },
                agent_status: 'working',
                cwd: box.dir,
              },
              { pane_id: 'p4', agent: 'claude', agent_session: { value: DUP_A }, agent_status: 'idle', cwd: box.dir },
              { pane_id: 'p5', agent: 'claude', agent_session: { value: DUP_B }, agent_status: 'idle', cwd: box.dir },
            ],
            tabs: [],
            workspaces: [],
          },
        },
      },
    })
    mkdirSync(box.cards, { recursive: true })
    for (const c of [
      { key: ME, name: 'Laptop Work' },
      { key: MON, name: 'Local Claude' },
      { key: CODEX_ID, name: 'Local Codex' },
      { key: DUP_A, name: 'Same Local' },
      { key: DUP_B, name: 'Same Local' },
    ]) {
      writeFileSync(join(box.cards, `${c.key}.json`), JSON.stringify(c))
    }

    const noNodesOk = await runThread([
      'post',
      'atlas-1',
      '--notify',
      'Local Claude',
      '--notify',
      'Local Codex',
      'local only',
    ])
    expect(noNodesOk).toEqual({
      code: 0,
      stdout: 'ok · atlas-1 · next · notified: Local Claude, Local Codex',
      stderr: '',
    })
    const localSched = scheduled(box).filter(e => e.text.includes('local only'))
    const localClaudeEntry = localSched.find(e => e.key === MON)
    expect(localClaudeEntry).toMatchObject({ key: MON, pane: 'p2' })
    expect(localClaudeEntry?.idle).toBeUndefined()
    const localCodexEntry = localSched.find(e => e.key === CODEX_ID)
    expect(localCodexEntry).toMatchObject({ key: CODEX_ID, pane: 'p3' })
    expect(localCodexEntry?.idle).toBeUndefined()
    expect((await runThread(['post', 'atlas-1', '--notify', 'Same Local', 'fail'])).code).toBe(1)
    expect((await runThread(['post', 'atlas-1', '--notify', 'ghost', 'fail'])).code).toBe(1)
  } finally {
    server.stop(true)
  }
})
