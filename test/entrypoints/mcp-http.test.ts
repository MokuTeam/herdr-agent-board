// The board's HTTP MCP (#813, entrypoints/mcp-http.ts): which command each tool call runs, what a
// call can never put before the command's `--` (a flag such as --session would name another
// caller), the caller's variables in the child's env with the board's own taken out, and the
// JSON-RPC around it with the caller passed per call.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addOwnerService,
  authenticateOwnerService,
  revokeOwnerService,
  setLocalAttachmentGrant,
} from '../../src/adapters/owner-services.ts'
import { teamAuditFile } from '../../src/adapters/paths.ts'
import { TOOLS } from '../../src/entrypoints/mcp.ts'
import {
  callerEnv,
  childRunner,
  createHttpMcp,
  HTTP_TOOLS,
  type Runner,
  toolRun,
} from '../../src/entrypoints/mcp-http.ts'
import { isolatedHome } from '../support/env.ts'

const bad = (name: string, args: Record<string, unknown>): string => {
  try {
    toolRun(name, args)
  } catch (err) {
    return (err as Error).message
  }
  throw new Error(`${name} ${JSON.stringify(args)} ran`)
}

describe('the tools', () => {
  test('the list: nine, the threads two as the stdio server has them', () => {
    expect(HTTP_TOOLS.map(t => t.name)).toEqual([
      'card',
      'schedule',
      'agents',
      'threads',
      'thread',
      'team',
      'spawn',
      'cal',
      'move',
    ])
    const [stdioRead, stdioWrite] = TOOLS
    const threadRead = HTTP_TOOLS.find(t => t.name === 'threads')
    expect(threadRead?.inputSchema.properties.op.enum).toEqual([...stdioRead.inputSchema.properties.op.enum, 'file'])
    const { op: _op, ...stdioFields } = stdioRead.inputSchema.properties
    expect(threadRead?.inputSchema.properties).toMatchObject(stdioFields)
    expect(HTTP_TOOLS.find(t => t.name === 'thread')).toEqual(stdioWrite)
    for (const t of HTTP_TOOLS) expect(t.inputSchema.additionalProperties).toBe(false)
  })

  test('card: each op as the board command, the text after --', () => {
    expect(toolRun('card', { op: 'doing', text: '--session x' })).toEqual({
      program: 'board',
      argv: ['doing', '--', '--session x'],
    })
    expect(toolRun('card', { op: 'done' }).argv).toEqual(['done'])
    expect(toolRun('card', { op: 'done', text: 'shipped' }).argv).toEqual(['done', '--', 'shipped'])
    // lane/sub (#1251) goes as typed: the board command reads it by its switch.
    expect(toolRun('card', { op: 'cat', lane: 'atlas/ui' }).argv).toEqual(['cat', 'atlas/ui'])
    expect(toolRun('card', { op: 'cat', lane: 'atlas', text: 'Atlas work' }).argv).toEqual([
      'cat',
      'atlas',
      '--',
      'Atlas work',
    ])
    expect(
      toolRun('card', {
        op: 'ask',
        text: 'Merge it?',
        options: ['yes, merge', 'not yet'],
        recommend: 1,
        default_after: '2h',
      }).argv,
    ).toEqual([
      'ask',
      '--option',
      'yes, merge',
      '--option',
      'not yet',
      '--recommend',
      '1',
      '--default-after',
      '2h',
      '--',
      'Merge it?',
    ])
    expect(
      toolRun('card', { op: 'wait', text: 'CI', probe: 'gh run view 1', every: '10m', timeout: '20s', silence: '3d' })
        .argv,
    ).toEqual(['wait', '--probe', 'gh run view 1', '--every', '10m', '--timeout', '20s', '--silence', '3d', '--', 'CI'])
    expect(toolRun('card', { op: 'wait', text: 'ben' }).argv).toEqual(['wait', '--', 'ben'])
  })

  test('card: refusals, a flag before -- among them', () => {
    expect(bad('card', { op: 'doing' })).toBe('doing needs text')
    expect(bad('card', { op: 'doing', text: '   ' })).toBe('doing needs text')
    expect(bad('card', { op: 'ask', text: 'q', options: ['--session', 'b'] })).toMatch(/not a value for option/)
    expect(bad('card', { op: 'ask', text: 'q', options: ['a\nb', 'c'] })).toMatch(/not a value for option/)
    expect(bad('card', { op: 'ask', text: 'q', recommend: 0 })).toMatch(/recommend/)
    expect(bad('card', { op: 'ask', text: 'q', default_after: '-1h' })).toMatch(/default_after/)
    expect(bad('card', { op: 'wait', text: 'x', probe: '--session other' })).toMatch(/probe/)
    expect(bad('card', { op: 'wait', text: 'x', every: '10m' })).toBe('every goes with probe')
    expect(bad('card', { op: 'cat', lane: '--idle' })).toMatch(/lane/)
    expect(bad('card', { op: 'cat' })).toMatch(/cat needs lane/)
    expect(bad('card', { op: 'clear' })).toMatch(/^op is doing, ask, wait, done, cat/)
  })

  test('schedule: remind, every, list, unschedule', () => {
    expect(toolRun('schedule', { op: 'remind', when: 'in  30m', text: 'check CI' }).argv).toEqual([
      'remind',
      'in',
      '30m',
      '--',
      'check CI',
    ])
    expect(toolRun('schedule', { op: 'remind', when: 'at 15:30', text: 'x', idle: true }).argv).toEqual([
      'remind',
      '--idle',
      'at',
      '15:30',
      '--',
      'x',
    ])
    expect(toolRun('schedule', { op: 'every', cron: '0 9 * * 1-5', text: 'inbox' }).argv).toEqual([
      'every',
      '0 9 * * 1-5',
      '--',
      'inbox',
    ])
    expect(toolRun('schedule', { op: 'list' }).argv).toEqual(['schedule'])
    expect(toolRun('schedule', { op: 'unschedule', id: 'all' }).argv).toEqual(['unschedule', 'all'])
    expect(bad('schedule', { op: 'remind', when: 'in --session x', text: 't' })).toMatch(/when/)
    expect(bad('schedule', { op: 'remind', text: 't' })).toMatch(/remind needs when/)
    expect(bad('schedule', { op: 'every', cron: '0 9 * * *' })).toBe('every needs text')
    expect(bad('schedule', { op: 'unschedule', id: '--all' })).toMatch(/id/)
  })

  test('agents, threads, thread, cal', () => {
    expect(toolRun('agents', { op: 'list' }).argv).toEqual(['agents'])
    expect(toolRun('agents', { op: 'send', to: 'anna [1a2b3c4d]', message: '-- hi' }).argv).toEqual([
      'send',
      '--',
      'anna [1a2b3c4d]',
      '-- hi',
    ])
    expect(toolRun('agents', { op: 'send', to: 'anna', message: 'files', files: ['/a.txt', '/dir'] }).argv).toEqual([
      'send',
      '--file',
      '/a.txt',
      '--file',
      '/dir',
      '--',
      'anna',
      'files',
    ])
    expect(toolRun('agents', { op: 'send', to: 'anna', message: 'urgent', now: true }).argv).toEqual([
      'send',
      '--now',
      '--',
      'anna',
      'urgent',
    ])
    expect(toolRun('agents', { op: 'send', to: 'anna', message: 'normal', now: false }).argv).toEqual([
      'send',
      '--',
      'anna',
      'normal',
    ])
    expect(bad('agents', { op: 'send', to: 'anna', message: 'hi', now: 'yes' })).toBe('now must be a boolean')
    expect(bad('agents', { op: 'send', to: 'anna', message: 'hi', files: [''] })).toMatch(/files must be paths/)
    expect(bad('agents', { op: 'send', to: 'anna', message: 'hi', files: 'x' })).toMatch(/files must be paths/)
    expect(toolRun('agents', { op: 'tail', to: 'anna [1a2b3c4d]' }).argv).toEqual(['tail', '--', 'anna [1a2b3c4d]'])
    expect(toolRun('agents', { op: 'tail', to: 'anna', turns: 4 }).argv).toEqual(['tail', '-n', '4', '--', 'anna'])
    expect(toolRun('agents', { op: 'tail', to: 'anna', lines: 3 }).argv).toEqual(['tail', '-n', '3', '--', 'anna'])
    expect(bad('agents', { op: 'send', to: '--session', message: 'x' })).toMatch(/to/)
    expect(bad('agents', { op: 'send', to: 'ben' })).toMatch(/send needs message/)
    expect(bad('agents', { op: 'tail', to: '--session' })).toMatch(/to/)
    expect(bad('agents', { op: 'tail' })).toMatch(/tail needs to/)
    expect(bad('agents', { op: 'tail', to: 'anna', turns: 0 })).toMatch(/turns is 1 to/)
    expect(bad('agents', { op: 'tail', to: 'anna', turns: 61 })).toMatch(/turns is 1 to/)
    expect(bad('agents', { op: 'tail', to: 'anna', turns: 2, lines: 3 })).toBe('turns or lines, not both')
    expect(bad('agents', { op: 'nope' })).toBe('op is list, send or tail')
    const agentsTool = HTTP_TOOLS.find(t => t.name === 'agents')
    expect(agentsTool?.description).toContain('tail')
    expect(agentsTool?.inputSchema.properties.op.enum).toEqual(['list', 'send', 'tail', 'master'])
    expect(toolRun('threads', { op: 'show', key: 'atlas-12', last: 3 }).argv).toEqual([
      'thread',
      'show',
      'atlas-12',
      '--last',
      '3',
    ])
    expect(toolRun('thread', { op: 'post', key: 'atlas-12', status: 'done', text: 'shipped' }).argv).toEqual([
      'thread',
      'post',
      'atlas-12',
      '--status',
      'done',
      '--',
      'shipped',
    ])
    expect(toolRun('cal', {}).argv).toEqual(['cal', 'list'])
    expect(toolRun('cal', { day: 'tomorrow', days: 2 }).argv).toEqual([
      'cal',
      'list',
      '--day',
      'tomorrow',
      '--days',
      '2',
    ])
    expect(bad('cal', { from: '--json' })).toMatch(/from/)
    expect(bad('nope', {})).toMatch(/^no tool "nope": card, schedule/)
  })

  test('spawn: spawn-agent with its own options', () => {
    expect(
      toolRun('spawn', {
        name: 'cleo',
        cwd: '/work/c d',
        brief: '-start here',
        profile: 'work',
        device: 'server-1',
        lane: 'agent-board',
        agent: 'agy',
        trust: true,
      }),
    ).toEqual({
      program: 'spawn-agent',
      argv: [
        '--name',
        'cleo',
        '--cwd',
        '/work/c d',
        '--brief',
        '-start here',
        '--profile',
        'work',
        '--device',
        'server-1',
        '--lane',
        'agent-board',
        '--agent',
        'agy',
        '--trust',
      ],
    })
    const codex = { name: 'cleo', cwd: '/work/c d', agent: 'codex' }
    expect(bad('spawn', { ...codex, trust: true })).toBe('Codex folder trust is unavailable over MCP')
    expect(toolRun('spawn', codex).argv).toEqual(['--name', 'cleo', '--cwd', '/work/c d', '--agent', 'codex'])
    expect(toolRun('spawn', { name: 'atlas', cwd: 'C:\\Work\\a b' }).argv).toEqual([
      '--name',
      'atlas',
      '--cwd',
      'C:\\Work\\a b',
    ])
    // lane/sub (#1251) goes to spawn-agent as typed: it reads it by the board's switch.
    expect(toolRun('spawn', { name: 'a', cwd: '/w', lane: 'agent-board/ui' }).argv).toEqual([
      '--name',
      'a',
      '--cwd',
      '/w',
      '--lane',
      'agent-board/ui',
    ])
    expect(bad('spawn', { cwd: '/w' })).toBe('spawn needs name')
    expect(bad('spawn', { name: 'a', cwd: '/w', agent: 'gpt' })).toMatch(/agent is claude, pi, agy, codex/)
    expect(bad('spawn', { name: 'a', cwd: '/w', profile: '--keep-env' })).toMatch(/profile/)
    expect(bad('spawn', { name: 'a', cwd: '/w', brief: 'x'.repeat(16_001) })).toMatch(/brief is longer/)
  })

  test('move: board move --json with profile or device, validation and spaces/unicode targets', () => {
    expect(
      toolRun('move', {
        targets: ['Atlas [1a2b3c4d]', 'Проба 50%', 'w1:p2'],
        profile: 'work',
        when_free: true,
      }),
    ).toEqual({
      program: 'board',
      argv: ['move', '--json', '--profile', 'work', '--when-free', '--', 'Atlas [1a2b3c4d]', 'Проба 50%', 'w1:p2'],
    })
    expect(toolRun('move', { targets: ['Atlas'], device: 'server-1', dry_run: true })).toEqual({
      program: 'board',
      argv: ['move', '--json', '--device', 'server-1', '--dry-run', '--', 'Atlas'],
    })
    expect(bad('move', { targets: [] })).toBe('move needs targets: one or more sessions')
    expect(bad('move', { targets: ['a'] })).toBe('move needs profile or device')
    expect(bad('move', { targets: ['a'], profile: 'work', device: 'local' })).toBe('profile or device, not both')
    expect(bad('move', { targets: ['a'], device: 'local', when_free: true })).toBe('when_free goes with profile')
    expect(bad('move', { targets: ['a'], profile: 'work', dry_run: true })).toBe('dry_run goes with device')
    expect(bad('move', { targets: ['--session'], profile: 'work' })).toMatch(/target/)
    expect(bad('move', { targets: ['a'], profile: '--when-free' })).toMatch(/profile/)
  })
})

describe('the caller in the env', () => {
  const board = {
    PATH: '/bin',
    CLAUDE_CODE_SESSION_ID: 'board-own',
    HERDR_PANE_ID: 'w1:p1',
    HERDR_TAB_ID: 't1',
    HERDR_WORKSPACE_ID: 'w1',
    CODEX_THREAD_ID: 'codex-own',
    ANTIGRAVITY_CONVERSATION_ID: 'agy-own',
    CLAUDE_CONFIG_DIR: '/home/anna/.claude-work',
    AGENT_BOARD_PATHCONV: '1',
    BOARD_MCP_CALLER: '1',
    HERDR_ENV: '1',
    APPDATA: '/cfg',
    EMPTY: undefined,
  }

  test("no caller: none of the board's own identity, the rest as it was", () => {
    expect(callerEnv(board, null)).toEqual({ PATH: '/bin', HERDR_ENV: '1', APPDATA: '/cfg' })
  })

  test('a pane, a session, both', () => {
    // BOARD_MCP_CALLER (#815): a named caller is a session to spawn-agent's limits, a pane alone too.
    expect(callerEnv(board, { pane: 'w2:p7' })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      HERDR_PANE_ID: 'w2:p7',
      BOARD_MCP_CALLER: '1',
    })
    expect(callerEnv(board, { session: 'pane-w2:p7', cwd: '/x' })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      CLAUDE_CODE_SESSION_ID: 'pane-w2:p7',
      BOARD_MCP_CALLER: '1',
    })
    expect(callerEnv(board, { pane: '3', session: 'ünïcødé 100%' })).toMatchObject({
      HERDR_PANE_ID: '3',
      CLAUDE_CODE_SESSION_ID: 'ünïcødé 100%',
    })
  })

  test("the caller's Claude folder and workspace replace the board's", () => {
    expect(callerEnv(board, { pane: 'w2:p7', configDir: 'C:\\Users\\anna\\.claude-work', workspace: 'w2' })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      HERDR_PANE_ID: 'w2:p7',
      BOARD_MCP_CALLER: '1',
      CLAUDE_CONFIG_DIR: 'C:\\Users\\anna\\.claude-work',
      HERDR_WORKSPACE_ID: 'w2',
    })
  })

  test('workspace alone does not mark BOARD_MCP_CALLER', () => {
    expect(callerEnv(board, { workspace: 'w12' })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      HERDR_WORKSPACE_ID: 'w12',
    })
  })

  test('a pane-less Codex day caller gets CODEX_THREAD_ID, while non-day/pane Codex keeps main env', () => {
    expect(callerEnv(board, { session: 'codex-day-1', agent: 'codex', day: true })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      CODEX_THREAD_ID: 'codex-day-1',
      BOARD_MCP_CALLER: '1',
    })
    expect(callerEnv(board, { session: 'codex-sleep-1', agent: 'codex' })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      CLAUDE_CODE_SESSION_ID: 'codex-sleep-1',
      BOARD_MCP_CALLER: '1',
    })
    expect(callerEnv(board, { pane: 'p1', session: 'codex-pane-1', agent: 'codex', day: true })).toEqual({
      PATH: '/bin',
      HERDR_ENV: '1',
      APPDATA: '/cfg',
      HERDR_PANE_ID: 'p1',
      CLAUDE_CODE_SESSION_ID: 'codex-pane-1',
      BOARD_MCP_CALLER: '1',
    })
  })
})

describe('the child', () => {
  test("herdr is asked for the pane's workspace for spawn only, and only with a pane", async () => {
    // Stand-ins for the two programs: each prints what it got.
    const root = mkdtempSync(join(tmpdir(), 'mcp-child-'))
    try {
      const dir = join(root, 'src', 'entrypoints')
      mkdirSync(dir, { recursive: true })
      const print =
        "console.log([process.env.HERDR_PANE_ID, process.env.HERDR_WORKSPACE_ID, process.env.CLAUDE_CONFIG_DIR, process.argv.slice(2).join(' ')].join('|'), ...(process.env.BOARD_MCP_CALLER > '1' ? [process.env.BOARD_MCP_CALLER] : []))"
      writeFileSync(join(dir, 'cli.ts'), print)
      writeFileSync(join(dir, 'spawn-agent.ts'), print)
      const asked: string[] = []
      const run = childRunner({
        root,
        env: () => ({ PATH: process.env.PATH, HERDR_WORKSPACE_ID: 'board-own', CLAUDE_CONFIG_DIR: '/board' }),
        cwd: root,
        exists: () => false,
        paneOf: async pane => {
          asked.push(pane)
          if (pane === 'p3') return { workspace: 'wA', session: 'anna-1' }
          return pane === 'p1' ? { workspace: 'wA' } : {}
        },
        fallbackWorkspace: async c => (c.session === 'day-1' ? 'w12' : undefined),
      })
      const spawn = { program: 'spawn-agent' as const, argv: ['--name', 'cleo'] }
      const caller = { pane: 'p1', configDir: '/home/anna/.claude-work' }
      expect((await run(spawn, caller)).out).toEqual(['p1|wA|/home/anna/.claude-work|--name cleo'])
      // Pane caller prefers the live workspace of its pane over a stale header workspace, falling back only when undefined.
      expect((await run(spawn, { pane: 'p1', workspace: 'w0' })).out).toEqual(['p1|wA||--name cleo'])
      expect((await run(spawn, { pane: 'p2', workspace: 'w0' })).out).toEqual(['p2|w0||--name cleo'])
      expect((await run({ program: 'board', argv: ['agents'] }, caller)).out).toEqual([
        'p1||/home/anna/.claude-work|agents',
      ])
      // Headless session caller keeps its header workspace or falls back via fallbackWorkspace.
      expect((await run(spawn, { session: 'day-1', workspace: 'w12' })).out).toEqual(['|w12||--name cleo'])
      expect((await run(spawn, { session: 'day-1' })).out).toEqual(['|w12||--name cleo'])
      expect((await run(spawn, { session: 'ben-1' })).out).toEqual(['|||--name cleo'])
      expect((await run(spawn, null)).out).toEqual(['|||--name cleo'])
      expect(asked).toEqual(['p1', 'p1', 'p2'])
      // The session herdr shows in the pane goes along for spawn-agent's limits (#829), for no other command.
      expect((await run(spawn, { pane: 'p3' })).out).toEqual(['p3|wA||--name cleo anna-1'])
      expect((await run({ program: 'board', argv: ['agents'] }, { pane: 'p3' })).out).toEqual(['p3|||agents'])
      expect(asked).toHaveLength(4)

      // The caller is read again for spawn only (#1552); one nobody knows goes on only with a profile named.
      const reads: unknown[] = []
      const early = childRunner({
        root,
        env: () => ({ PATH: process.env.PATH }),
        cwd: root,
        exists: () => false,
        readCaller: async c => {
          reads.push(c)
          return c.pane === 'p1' ? { ...c, configDir: '/home/anna/.claude-work' } : null
        },
      })
      expect((await early(spawn, { pane: 'p1' })).out).toEqual(['p1||/home/anna/.claude-work|--name cleo'])
      const refused = await early(spawn, { pane: 'p2' })
      expect([refused.code, refused.out]).toEqual([1, []])
      expect(refused.err[0]).toContain('nothing was started')
      const named = { ...spawn, argv: [...spawn.argv, '--profile', 'work'] }
      expect((await early(named, { pane: 'p2' })).out).toEqual(['p2|||--name cleo --profile work'])
      expect((await early({ program: 'board', argv: ['agents'] }, { pane: 'p2' })).out).toEqual(['p2|||agents'])
      expect((await early(spawn, null)).out).toEqual(['|||--name cleo'])
      expect(reads).toEqual([{ pane: 'p1' }, { pane: 'p2' }, { pane: 'p2' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('JSON-RPC', () => {
  function server() {
    const runs: { argv: string[]; caller: unknown }[] = []
    const run: Runner = async (r, caller) => {
      runs.push({ argv: [r.program, ...r.argv], caller })
      await Bun.sleep(caller && typeof caller === 'object' && 'pane' in caller && caller.pane === 'slow' ? 30 : 0)
      return r.argv[0] === 'doing'
        ? { code: 0, out: [`ok · ${JSON.stringify(caller)}`], err: [] }
        : {
            code: 1,
            out: [],
            err: ['board: cannot tell which session this is: run it from a Claude session, or pass --session'],
          }
    }
    return { mcp: createHttpMcp({ version: '9.9.9', run }), runs }
  }
  const call = (id: number, name: string, args: unknown) =>
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

  test('initialize, tools/list, a notification', async () => {
    const { mcp } = server()
    const init = JSON.parse(
      (await mcp.handle(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
        null,
      )) ?? '',
    )
    expect(init.result).toEqual({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-board', version: '9.9.9' },
    })
    expect(await mcp.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)).toBeNull()
    const list = JSON.parse(
      (await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), null)) ?? '',
    )
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(HTTP_TOOLS.map(t => t.name))
  })

  test('a regular MCP caller cannot persist Codex project trust through spawn (#1309)', async () => {
    const { mcp, runs } = server()
    const args = { name: 'Helper', cwd: '/work/repo', agent: 'codex', trust: true }
    const refused = JSON.parse((await mcp.handle(call(1, 'spawn', args), { pane: 'p1', agent: 'codex' })) ?? '')
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0].text).toBe('Codex folder trust is unavailable over MCP')
    expect(runs).toEqual([])
  })

  test('two callers at once each get their own, in their own answer', async () => {
    const { mcp, runs } = server()
    const [a, b] = await Promise.all([
      mcp.handle(call(1, 'card', { op: 'doing', text: 'a' }), { pane: 'slow' }),
      mcp.handle(call(2, 'card', { op: 'doing', text: 'b' }), { session: 'ben-key' }),
    ])
    expect(JSON.parse(a ?? '').result.content[0].text).toBe('ok · {"pane":"slow"}')
    expect(JSON.parse(b ?? '').result.content[0].text).toBe('ok · {"session":"ben-key"}')
    expect(runs.map(r => r.caller)).toEqual([{ pane: 'slow' }, { session: 'ben-key' }])
  })

  test("the command's own line as a tool error; a refused call runs nothing", async () => {
    const { mcp, runs } = server()
    const failed = JSON.parse((await mcp.handle(call(3, 'card', { op: 'done' }), null)) ?? '')
    expect(failed.result).toEqual({
      content: [
        {
          type: 'text',
          text: 'board: cannot tell which session this is: run it from a Claude session, or pass --session',
        },
      ],
      isError: true,
    })
    const refused = JSON.parse(
      (await mcp.handle(call(4, 'card', { op: 'ask', text: 'q', options: ['--session', 'x'] }), null)) ?? '',
    )
    expect(refused.result.isError).toBe(true)
    expect(runs).toHaveLength(1)
  })

  test('move tool returns board move JSON and stays off owner services', async () => {
    const { mcp, runs } = server()
    const ok = JSON.parse(
      (await mcp.handle(call(5, 'move', { targets: ['Atlas'], profile: 'work' }), { pane: 'p1' })) ?? '',
    )
    expect(runs.at(-1)?.argv).toEqual(['board', 'move', '--json', '--profile', 'work', '--', 'Atlas'])
    expect(ok.result.isError).toBe(true)
    const serviceDenied = JSON.parse(
      (await mcp.handle(call(6, 'move', { targets: ['Atlas'], profile: 'work' }), {
        session: 'svc-1',
        ownerService: { key: 'svc-1', name: 'svc' },
      })) ?? '',
    )
    expect(serviceDenied.result).toEqual({
      content: [{ type: 'text', text: 'Tool unavailable to owner services' }],
      isError: true,
    })
    const sendFileDenied = JSON.parse(
      (await mcp.handle(call(7, 'agents', { op: 'send', to: 'anna', message: 'hi', files: ['/etc/passwd'] }), {
        session: 'svc-1',
        ownerService: { key: 'svc-1', name: 'svc' },
      })) ?? '',
    )
    expect(sendFileDenied.result).toEqual({
      content: [{ type: 'text', text: 'Owner services can attach files from board uploads only' }],
      isError: true,
    })
  })
})

test('threads/file refuses mismatched scopes before invoking the local attachment reader', async () => {
  const thread = '6506fb34-85ed-410b-98b0-a8317c5677de'
  const entry = '7d149904-081c-46c1-8bd5-3d3b3dbbb048'
  const attachment = '22c4db45-d06e-4e5e-8f02-dbc748a2b05e'
  const scope = { thread, entry, attachment }
  let reads = 0
  const mcp = createHttpMcp({
    version: 'test',
    run: async () => {
      throw new Error('must not dispatch')
    },
    readLocalAttachment: async () => {
      reads++
      return 'attachment unavailable'
    },
  })
  const ownerService = { key: 'fixture', name: 'Fixture', localAttachments: [scope] }
  const input = (overrides = {}) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'threads', arguments: { op: 'file', ...scope, offset: 0, ...overrides } },
    })
  for (const response of [
    await mcp.handle(input(), null),
    await mcp.handle(input(), { ownerService: { ...ownerService, localAttachments: [] } }),
    await mcp.handle(input({ thread: entry }), { ownerService }),
    await mcp.handle(input({ entry: thread }), { ownerService }),
    await mcp.handle(input({ attachment: entry }), { ownerService }),
    await mcp.handle(input({ path: '/irrelevant' }), { ownerService }),
  ])
    expect(JSON.parse(response ?? '').result).toEqual({ isError: true, content: [{ type: 'text', text: 'not found' }] })
  expect(reads).toBe(0)
  await mcp.handle(input(), { ownerService })
  expect(reads).toBe(1)
})

for (const revoke of ['attachment', 'service'] as const) {
  test(`threads/file withholds bytes and success audit when ${revoke} is revoked during the read`, async () => {
    isolatedHome()
    const result = addOwnerService('Fixture')
    if (!result.ok) throw new Error(result.error)
    const scope = {
      thread: '6506fb34-85ed-410b-98b0-a8317c5677de',
      entry: '7d149904-081c-46c1-8bd5-3d3b3dbbb048',
      attachment: '22c4db45-d06e-4e5e-8f02-dbc748a2b05e',
    }
    const sibling = { ...scope, attachment: 'bb74e800-611f-4f12-82f7-e2c1622f4271' }
    const { key } = result.service
    expect(setLocalAttachmentGrant(key, scope, true)).toBe(true)
    expect(setLocalAttachmentGrant(key, sibling, true)).toBe(true)
    const ownerService = authenticateOwnerService(result.token)
    if (!ownerService) throw new Error('fixture authentication failed')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const mcp = createHttpMcp({
      version: 'test',
      run: async () => {
        throw new Error('must not dispatch')
      },
      readLocalAttachment: async request => {
        if (request.attachment === scope.attachment) {
          entered.resolve()
          await release.promise
        }
        return { size: 4, sha256: 'a'.repeat(64), mime: 'audio/mpeg', offset: 0, bytes_b64: '//uQAA==' }
      },
    })
    const call = (attachment: string) =>
      mcp.handle(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'threads', arguments: { op: 'file', ...scope, attachment, offset: 0 } },
        }),
        { ownerService },
      )
    const pending = call(scope.attachment)
    await entered.promise
    try {
      expect(revoke === 'attachment' ? setLocalAttachmentGrant(key, scope, false) : revokeOwnerService(key)).toBe(true)
    } finally {
      release.resolve()
    }
    const response = JSON.parse((await pending) ?? '').result
    const reads = readFileSync(teamAuditFile(), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .filter(entry => entry.op === 'local-attachment-read')
    expect({ response, reads }).toEqual({
      response: { isError: true, content: [{ type: 'text', text: 'not found' }] },
      reads: [],
    })
    if (revoke === 'attachment')
      expect(JSON.parse((await call(sibling.attachment)) ?? '').result.isError).toBeUndefined()
  })
}

test('category addresses and assignments have separate MCP arguments', () => {
  expect(toolRun('agents', { op: 'master', lane: 'atlas/art', master: 'A B', backup: '-', force: true }).argv).toEqual([
    'lane-master',
    'atlas/art',
    '--master',
    'A B',
    '--backup',
    '-',
    '--force',
  ])
  expect(toolRun('agents', { op: 'send', lane: 'atlas', message: '--session' }).argv).toEqual([
    'send',
    '--lane',
    'atlas',
    '--',
    '--session',
  ])
  expect(() => toolRun('agents', { op: 'send', lane: 'atlas', to: 'somebody', message: 'hi' })).toThrow()
})
