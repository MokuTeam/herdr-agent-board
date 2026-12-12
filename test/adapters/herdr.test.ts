// herdr's JSON answers as the board reads them (src/adapters/herdr.ts): narrowed, never cast.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asAgent,
  asPaneProcesses,
  asSnapshot,
  herdr,
  herdrBin,
  quietEscape,
  resolveProcessCwd,
} from '../../src/adapters/herdr.ts'
import { beginPaneInput } from '../../src/adapters/pane-guard.ts'
import { isAgentStatus } from '../../src/core/board.ts'
import { compileFake } from '../support/fake-herdr-bin.ts'
import { HERDR_GUARD_BIN } from '../support/herdr-guard.ts'
import { enterSandbox, sandbox, until } from '../support/sandbox.ts'

test('a snapshot keeps the workspaces, tabs and panes with an id, and the fields of the type the board takes', () => {
  const snap = asSnapshot({
    snapshot: {
      focused_pane_id: 'p1',
      future: { kept: true },
      workspaces: [
        { workspace_id: 'w1', label: 'Acme', extra: 1 },
        { label: 'no id' },
        null,
        { workspace_id: 'w2', label: 7 },
      ],
      tabs: [{ tab_id: 't1', workspace_id: 'w1' }, { tab_id: 't2' }, 'tab'],
      panes: [
        {
          pane_id: 'p1',
          tab_id: 't1',
          workspace_id: 'w1',
          agent: 'claude',
          agent_status: 'working',
          agent_session: { value: 's1' },
          cwd: 'C:\\Acme',
          tokens: { 'herdr-sidebar': 1 },
          extra: 'kept',
        },
        { pane_id: 'p2', agent: 5, cwd: null, agent_session: { value: 9 }, tokens: [] },
        { pane_id: 'p3', agent_session: 'not a token' },
        { agent: 'claude' },
        42,
      ],
    },
  })
  expect(snap.focused_pane_id).toBe('p1')
  expect(snap.future).toEqual({ kept: true })
  expect(snap.workspaces).toEqual([{ workspace_id: 'w1', label: 'Acme', extra: 1 }, { workspace_id: 'w2' }])
  expect(snap.tabs).toEqual([{ tab_id: 't1', workspace_id: 'w1' }])
  expect(snap.panes).toEqual([
    {
      pane_id: 'p1',
      tab_id: 't1',
      workspace_id: 'w1',
      agent: 'claude',
      agent_status: 'working',
      agent_session: { value: 's1' },
      cwd: 'C:\\Acme',
      tokens: { 'herdr-sidebar': 1 },
      extra: 'kept',
    },
    { pane_id: 'p2', agent_session: { value: null } },
    { pane_id: 'p3' },
  ])
})

test('a snapshot without its lists has none; an answer without a snapshot is an error', () => {
  expect(asSnapshot({ snapshot: { focused_pane_id: 3 } })).toEqual({ workspaces: [], tabs: [], panes: [] })
  // Malformed non-array agents is dropped instead of leaking through (#650).
  expect(asSnapshot({ snapshot: { agents: { bad: true } } })).toEqual({ workspaces: [], tabs: [], panes: [] })
  expect(asSnapshot({ snapshot: { agents: 'not-an-array' } })).toEqual({ workspaces: [], tabs: [], panes: [] })
  expect(
    asSnapshot({
      snapshot: {
        tabs: [
          { tab_id: 't1', workspace_id: 'w1', label: 'Gemini-task' },
          { tab_id: 't2', workspace_id: 'w1', label: 99 },
        ],
        panes: [{ pane_id: 'p1', name: 'my-pane', tab_id: 't1' }],
        agents: [{ pane_id: 'p1', name: 'gemini-task' }, { name: 'no-id' }, 7],
      },
    }),
  ).toEqual({
    workspaces: [],
    tabs: [
      { tab_id: 't1', workspace_id: 'w1', label: 'Gemini-task' },
      { tab_id: 't2', workspace_id: 'w1' },
    ],
    panes: [{ pane_id: 'p1', name: 'my-pane', tab_id: 't1' }],
    agents: [{ pane_id: 'p1', name: 'gemini-task' }],
  })
  expect(() => asSnapshot(null)).toThrow(/no snapshot/)
  expect(() => asSnapshot({ snapshot: [] })).toThrow(/no snapshot/)
})

test('agent get: the kind, a status herdr may not know yet, the session and name; none without an agent', () => {
  expect(
    asAgent({ agent: { agent: 'claude', agent_status: 'blocked', agent_session: { value: 's1' }, name: 'acme' } }),
  ).toEqual({ kind: 'claude', status: 'blocked', session: 's1', name: 'acme' })
  expect(asAgent({ agent: { agent_status: 'thinking', agent_session: { value: 3 }, name: null } })).toEqual({
    kind: null,
    status: 'unknown',
    session: null,
    name: null,
  })
  expect(asAgent({ agent: null })).toBe(null)
  expect(asAgent(null)).toBe(null)
  expect(asAgent('claude')).toBe(null)
})

test("herdr's agent statuses, and nothing else", () => {
  for (const s of ['idle', 'working', 'blocked', 'done', 'unknown', 'sleeping']) expect(isAgentStatus(s)).toBe(true)
  for (const s of ['thinking', '', 'Idle', null, undefined, 1, {}]) expect(isAgentStatus(s)).toBe(false)
})

test('pane process-info (herdr 0.9.5): the pane’s own process, and the foreground ones with their command line', () => {
  // The board's pane on Windows, as herdr answers it.
  expect(
    asPaneProcesses({
      type: 'pane_process_info',
      process_info: {
        foreground_process_group_id: 61104,
        foreground_processes: [
          {
            argv: ['C:\\Users\\me\\.bun\\bin\\bun.EXE', 'src/entrypoints/run.ts'],
            argv0: 'C:\\Users\\me\\.bun\\bin\\bun.EXE',
            cmdline: 'C:\\Users\\me\\.bun\\bin\\bun.EXE src/entrypoints/run.ts',
            cwd: 'C:\\Users\\me\\herdr-agent-board\\',
            name: 'bun.exe',
            pid: 61104,
          },
        ],
        pane_id: 'w1C:p2',
        shell_pid: 61104,
      },
    }),
  ).toEqual({
    shell: 61104,
    foreground: [{ pid: 61104, args: ['C:\\Users\\me\\.bun\\bin\\bun.EXE', 'src/entrypoints/run.ts'] }],
  })
  // The command line when there is no argv; none when neither is there; a process without a pid dropped.
  expect(
    asPaneProcesses({
      process_info: {
        shell_pid: 13800,
        foreground_processes: [
          { pid: 13800, cmdline: 'bash.exe -l', argv: 'bash.exe' },
          { pid: 13801, argv: [3, 'vim'] },
          { pid: 13802 },
          { pid: '13803', argv: ['x'] },
          { pid: 0 },
          null,
        ],
      },
    }),
  ).toEqual({
    shell: 13800,
    foreground: [
      { pid: 13800, args: ['bash.exe -l'] },
      { pid: 13801, args: ['vim'] },
      { pid: 13802, args: [] },
    ],
  })
  expect(asPaneProcesses({ process_info: { shell_pid: 13800 } })).toEqual({ shell: 13800, foreground: [] })
  // Without the pane's own process herdr says nothing to go by.
  for (const answer of [null, {}, { process_info: null }, { process_info: { shell_pid: null } }, 'x'])
    expect(asPaneProcesses(answer)).toBe(null)
})

test('herdr() reads HERDR_BIN_PATH at call time even after the module was imported (#1094)', async () => {
  const box = await sandbox()
  box.state({
    'workspace list': { result: { workspaces: [{ workspace_id: 'w1', label: 'FakeWS', focused: true }] } },
  })
  enterSandbox(box)
  expect(herdrBin()).toBe(box.env.HERDR_BIN_PATH as string)
  const answer = await herdr(['workspace', 'list'])
  expect(answer).toEqual({ workspaces: [{ workspace_id: 'w1', label: 'FakeWS', focused: true }] })
  expect(box.calls()).toEqual([['workspace', 'list']])
})

test('un-sandboxed herdr() in tests fails loudly against the guard path (#1094)', async () => {
  expect(herdrBin()).toBe(HERDR_GUARD_BIN)
  await expect(herdr(['workspace', 'list'])).rejects.toThrow(/ENOENT/)
})

test('resolveProcessCwd strips trailing " (deleted)" on Linux only when the folder exists again (#1106)', () => {
  const root = mkdtempSync(join(tmpdir(), 'board-deleted-cwd-'))
  try {
    const dir = join(root, 'worktree')
    mkdirSync(dir)
    expect(resolveProcessCwd(`${dir} (deleted)`, { platform: 'linux' })).toBe(dir)

    rmSync(dir, { recursive: true, force: true })
    expect(resolveProcessCwd(`${dir} (deleted)`, { platform: 'linux' })).toBe(`${dir} (deleted)`)

    const file = join(root, 'file')
    writeFileSync(file, 'not a dir')
    expect(resolveProcessCwd(`${file} (deleted)`, { platform: 'linux' })).toBe(`${file} (deleted)`)

    const literal = join(root, 'real')
    mkdirSync(literal)
    mkdirSync(`${literal} (deleted)`)
    expect(resolveProcessCwd(`${literal} (deleted)`, { platform: 'linux' })).toBe(`${literal} (deleted)`)

    expect(resolveProcessCwd(' (deleted)', { platform: 'linux' })).toBe(' (deleted)')

    const neverCalled = () => {
      throw new Error('isDir should not be called')
    }
    expect(resolveProcessCwd(root, { platform: 'linux', isDir: neverCalled })).toBe(root)
    expect(resolveProcessCwd(`${root} (deleted)`, { platform: 'win32', isDir: neverCalled })).toBe(`${root} (deleted)`)
    expect(resolveProcessCwd(`${root} (deleted)`, { platform: 'darwin', isDir: neverCalled })).toBe(`${root} (deleted)`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')(
  'asSnapshot resolves recreated " (deleted)" pane and agent cwds and keeps missing ones (#1106)',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'board-snap-cwd-'))
    try {
      const recreated = join(root, 'recreated')
      const gone = join(root, 'gone')
      mkdirSync(recreated)
      const snap = asSnapshot({
        snapshot: {
          panes: [
            { pane_id: 'p1', cwd: `${recreated} (deleted)` },
            { pane_id: 'p2', cwd: `${gone} (deleted)` },
          ],
          agents: [{ pane_id: 'p1', cwd: `${recreated} (deleted)` }],
        },
      })
      expect(snap.panes.map(p => p.cwd)).toEqual([recreated, `${gone} (deleted)`])
      expect(snap.agents?.map(a => a.cwd)).toEqual([recreated])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test('quiet Escape waits for slow overlapping input across processes and two seconds after its completion', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const pane = 'wTest:p1'
  const neighbor = 'wTest:p2'
  const release = join(box.dir, 'release')
  box.state({
    [`agent send-keys ${pane} tab`]: { waitFor: release, result: null },
    [`agent send-keys ${pane} left`]: { error: 'write failed' },
    'agent send-keys': { result: null },
  })
  const writer = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { herdr } from './src/adapters/herdr.ts'; await herdr(['agent', 'send-keys', '${pane}', 'tab'])`,
    ],
    { env: box.env },
  )
  const exited = writer.exited
  await until(() => box.calls().some(args => args[3] === 'tab'))
  await expect(herdr(['agent', 'send-keys', pane, 'left'])).rejects.toThrow('write failed')
  await Bun.sleep(2100)
  let inFlight = false
  await quietEscape(pane, async () => {
    inFlight = true
    return false
  })
  const nextPane = await quietEscape(neighbor, async () => true)
  writeFileSync(release, '')
  expect(await exited).toBe(0)
  const justFinished = await quietEscape(pane, async () => true)
  expect({ inFlight, nextPane, justFinished }).toEqual({ inFlight: false, nextPane: true, justFinished: false })

  await Bun.sleep(2050)
  expect(await quietEscape(pane, async () => true)).toBe(true)
  expect(
    box
      .calls()
      .filter(args => args[3] === 'esc')
      .map(args => args[2]),
  ).toEqual([neighbor, pane])
}, 10_000)

test('quiet Escape cools down after a timed-out key and recovers a dead writer claim', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const pane = 'wTest:p1'
  const other = 'wTest:p2'
  box.state({
    [`agent send-keys ${pane} tab`]: { waitFor: join(box.dir, 'never'), result: null },
    'agent send-keys': { result: null },
  })
  const writer = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { beginPaneInput } from './src/adapters/pane-guard.ts'; if (!beginPaneInput('${other}', 200, false)) process.exit(1)`,
    ],
    { env: box.env },
  )
  expect(await writer.exited).toBe(0)
  await expect(herdr(['agent', 'send-keys', pane, 'tab'], 150)).rejects.toThrow()
  expect(await quietEscape(pane, async () => true)).toBe(false)
  expect(await quietEscape(other, async () => true)).toBe(false)
  await Bun.sleep(2250)
  expect(await quietEscape(pane, async () => true)).toBe(true)
  expect(await quietEscape(other, async () => true)).toBe(true)
  expect(
    box
      .calls()
      .filter(args => args[3] === 'esc')
      .map(args => args[2]),
  ).toEqual([pane, other])
}, 10_000)

test('a regular file instead of pane-input preserves prompt delivery but refuses quiet Escape', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const pane = 'wTest:p2'
  const dir = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'pane-input'), 'fixture')
  box.state({ 'agent prompt': { result: {} }, 'agent send-keys': { result: {} } })

  expect(await quietEscape(pane, async () => true)).toBe(false)
  expect(await herdr(['agent', 'prompt', pane, 'fixture'], 5000)).toEqual({})
  rmSync(join(dir, 'pane-input'))
  expect(await quietEscape(pane, async () => true)).toBe(false)
  expect(await quietEscape('wTest:p1', async () => true)).toBe(true)
  await Bun.sleep(2050)
  expect(await quietEscape(pane, async () => true)).toBe(true)
  expect(box.calls()).toEqual([
    ['agent', 'prompt', pane, 'fixture'],
    ['agent', 'send-keys', 'wTest:p1', 'esc'],
    ['agent', 'send-keys', pane, 'esc'],
  ])
})

test('quiet Escape refuses damaged state and an expired live claim no longer holds the pane', async () => {
  const box = await sandbox()
  enterSandbox(box, { BOARD_LOCK_TIMEOUT_MS: '15' })
  const pane = 'wTest:p2'
  box.state({ 'agent prompt': { result: {} }, 'agent send-keys': { result: {} } })
  expect(beginPaneInput(pane, 1000, true)).toBeTruthy()
  const dir = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/pane-input')
  const file = join(dir, readdirSync(dir)[0] as string)
  mkdirSync(`${file}.lock`)
  await expect(herdr(['agent', 'prompt', pane, 'blocked'])).rejects.toThrow('busy')
  rmSync(`${file}.lock`, { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      until: 0,
      pending: [{ pid: process.pid, token: 'missing-finish', until: Date.now() - 1, quiet: true }],
    }),
  )
  expect(await herdr(['agent', 'prompt', pane, 'expired'])).toEqual({})
  mkdirSync(`${file}.lock`)
  expect(await herdr(['agent', 'prompt', pane, 'locked'])).toEqual({})
  expect(await quietEscape(pane, async () => true)).toBe(false)
  rmSync(`${file}.lock`, { recursive: true })
  writeFileSync(file, '{broken')
  expect(await quietEscape(pane, async () => true)).toBe(false)
  expect(await herdr(['agent', 'prompt', pane, 'damaged'])).toEqual({})
  expect(box.calls().map(args => args[3])).toEqual(['expired', 'locked', 'damaged'])
})

test('pane run shares cooldown with another process on the same socket only', async () => {
  const box = await sandbox()
  enterSandbox(box)
  delete process.env.HERDR_SOCKET_PATH
  const pane = 'wTest:p2'
  box.state({ 'pane run': { result: {} }, 'agent send-keys': { result: {} } })
  expect(await herdr(['pane', 'run', pane, 'fixture'])).toEqual({})
  const escapeFrom = (socket: string) =>
    Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { quietEscape } from './src/adapters/herdr.ts';
      process.exit(await quietEscape('${pane}', async () => true) ? 0 : 1)`,
      ],
      { env: { ...box.env, HERDR_SOCKET_PATH: socket } },
    ).exited
  expect(await escapeFrom(box.env.FAKE_HERDR_STATE as string)).toBe(1)
  expect(await escapeFrom(join(box.dir, 'other.sock'))).toBe(0)
  expect(box.calls().map(args => args.slice(0, 2))).toEqual([
    ['pane', 'run'],
    ['agent', 'send-keys'],
  ])
})

test('Herdr input reuses a discovered socket when neither the environment nor disk names it', async () => {
  const box = await sandbox()
  const source = join(box.dir, 'status-fake.ts')
  writeFileSync(
    source,
    String.raw`
    import { appendFileSync, readFileSync } from 'node:fs'
    import { dirname, join } from 'node:path'
    const args = process.argv.slice(2)
    const log = process.env.FAKE_HERDR_LOG
    appendFileSync(log, JSON.stringify(args) + '\n')
    if (args[0] === 'status') console.log(readFileSync(join(dirname(log), 'status.json'), 'utf8'))
    else console.log(JSON.stringify({ result: {} }))
  `,
  )
  const bin = await compileFake(source, 'herdr-status-input-test')
  enterSandbox(box, {
    HERDR_BIN_PATH: bin,
    HERDR_SOCKET_PATH: undefined,
    HERDR_SESSION: undefined,
    FAKE_HERDR_STATE: undefined,
    XDG_CONFIG_HOME: join(box.dir, 'no-socket-here'),
  })
  const statusFile = join(box.dir, 'status.json')
  const discovered = join(box.dir, 'discovered.sock')
  const changed = join(box.dir, 'changed.sock')
  const status = (socket: string) => writeFileSync(statusFile, JSON.stringify({ server: { socket } }))
  const statusCalls = () => box.calls().filter(args => args[0] === 'status').length
  status(discovered)
  const prompt = (input: string) => herdr(['agent', 'prompt', 'wTest:p1', input])
  expect(await prompt('one')).toEqual({})
  expect(await prompt('two')).toEqual({})
  expect(box.calls()).toEqual([
    ['status', '--json'],
    ['agent', 'prompt', 'wTest:p1', 'one'],
    ['agent', 'prompt', 'wTest:p1', 'two'],
  ])

  // Switch endpoints without changing the environment. Expiry forces a new discovery.
  status(changed)
  await Bun.sleep(2050)
  expect(await prompt('refreshed')).toEqual({})
  expect(statusCalls()).toBe(2)
  process.env.HERDR_SOCKET_PATH = discovered
  expect(await quietEscape('wTest:p1', async () => true)).toBe(true)
  expect(statusCalls()).toBe(2)

  delete process.env.HERDR_SOCKET_PATH
  process.env.HERDR_SESSION = 'another-session'
  rmSync(statusFile)
  expect(await prompt('missing status')).toEqual({})
  expect(statusCalls()).toBe(3)
  status(discovered)
  expect(await prompt('recovered')).toEqual({})
  expect(statusCalls()).toBe(4)
})
