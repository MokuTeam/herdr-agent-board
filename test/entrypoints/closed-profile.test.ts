// A closed profile (#1642): in others' names, lanes, cards and entries stands a mark, and no command
// or hook run by its session may print it. Every `board` command and MCP tool is named here or in
// core/closed-view.ts CLOSED_COMMANDS; a new one in neither fails the first two tests.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSED_COMMANDS, namesAnother } from '../../src/core/closed-view.ts'
import { HTTP_TOOLS } from '../../src/entrypoints/mcp-http.ts'
import { registerClaude, root, type Sandbox, sandbox } from '../support/sandbox.ts'
import { projectDir, scheduleDir, twoProfiles } from '../support/sleeper-fixtures.ts'

setDefaultTimeout(180_000)

const MARK = 'zq7mark'
const ME = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b'
const MATE = '4f5a6b7c-8d9e-4f0a-9b1c-2d3e4f5a6b7c'
const OTHER = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e'

test('#1642 every board command says what a closed session gets of it', () => {
  const cli = readFileSync(join(root, 'src/entrypoints/cli.ts'), 'utf8')
  const main = cli.slice(cli.indexOf('  switch (cmd) {'), cli.indexOf('      throw new Error(`unknown command'))
  const named = new Set(
    [...cli.matchAll(/(?<![.\w])cmd === '([a-z][a-z-]*)'/g), ...main.matchAll(/^ {4}case '([a-z-]+)':/gm)].map(
      m => m[1],
    ),
  )
  expect(named.size).toBeGreaterThan(40)
  expect([...named].filter(c => !Object.hasOwn(CLOSED_COMMANDS, c as string))).toEqual([])
})

test('#1642 every MCP tool runs a command the table names, or spawn-agent', () => {
  // card, schedule, agents, threads, thread, team, cal and move run `board`; spawn runs spawn-agent,
  // which refuses a closed session itself (below). A new tool is checked and added here.
  expect(HTTP_TOOLS.map(t => String(t.name)).sort()).toEqual(
    ['agents', 'cal', 'card', 'move', 'schedule', 'spawn', 'team', 'thread', 'threads'].sort(),
  )
})

async function world(
  closed: boolean,
  extra: Record<string, unknown> = {},
): Promise<{ box: Sandbox; own: string; work: string; cwd: string }> {
  const box = await sandbox()
  const cwd = projectDir(box)
  const { own, work, list } = twoProfiles(box)
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, 'config.json'),
    JSON.stringify({
      language: 'en',
      web: false,
      wakeUrl: null,
      ...extra,
      profiles: list.map(p => ({ ...p, ...(p.id === 'work' && closed && { closed: true }) })),
      categories: [
        { id: 'minelane', title: 'Mine', color: 'blue', paths: [] },
        { id: `${MARK}lane`, title: `${MARK} title`, color: 'teal', paths: [] },
        { id: 'other', title: 'Other', color: 'gray', paths: [] },
      ],
    }),
  )
  mkdirSync(box.cards, { recursive: true })
  const sessions = [
    { id: ME, dir: work, category: 'minelane', name: 'Mine', pane: 'p1' },
    { id: MATE, dir: work, category: `${MARK}lane`, name: 'Mate', pane: 'p2' },
    { id: OTHER, dir: own, category: `${MARK}lane`, name: `${MARK}name`, pane: 'p3' },
  ]
  for (const s of sessions)
    writeFileSync(
      join(box.cards, `${s.id}.json`),
      JSON.stringify({
        key: s.id,
        profileDir: s.dir,
        category: s.category,
        ...(s.id === OTHER && { doing: `${MARK} doing`, result: `${MARK} done` }),
      }),
    )
  // Claude's registry: one session a process, so the others get pids of their own that live.
  // One session a process: OTHER's is this test's parent. ME's is registered only where a test
  // wants this process to be a closed session's own.
  registerClaude(own, OTHER, { pid: process.ppid })
  const panes = sessions.map(s => ({
    pane_id: s.pane,
    workspace_id: 'w1',
    tab_id: `t-${s.pane}`,
    cwd,
    agent: 'claude',
    agent_session: { value: s.id },
    agent_status: 'idle',
    terminal_title_stripped: s.name,
  }))
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'w' }],
          tabs: panes.map(p => ({ tab_id: p.tab_id, workspace_id: 'w1' })),
          panes,
        },
      },
    },
  })
  mkdirSync(scheduleDir(box), { recursive: true })
  writeFileSync(
    join(scheduleDir(box), 'aaaa11.json'),
    JSON.stringify({ id: 'aaaa11', key: OTHER, text: `${MARK} reminder`, next: Date.now() + 3_600_000 }),
  )
  return { box, own, work, cwd }
}

/**
 * A board command or hook as a session runs it: a closed profile's session is in its registry, which
 * is how the board knows who calls. `unregistered`: the processes say nothing of it.
 */
async function run(
  box: Sandbox,
  file: string,
  args: string[],
  env: Record<string, string>,
  input?: unknown,
  unregistered = false,
) {
  const dir = env.CLAUDE_CONFIG_DIR
  const sid = env.CLAUDE_CODE_SESSION_ID ?? (input as { session_id?: string } | undefined)?.session_id
  const own = dir && sid && !env.BOARD_VIA_MCP && !unregistered ? join(dir, 'sessions', `${process.pid}.json`) : null
  if (own) registerClaude(dir as string, sid as string)
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints', file), ...args], {
    cwd: projectDir(box),
    env: { ...box.env, ...env },
    stdin: input === undefined ? 'ignore' : new Blob([JSON.stringify(input)]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  if (own) rmSync(own, { force: true })
  return { code, text: `${out}${err}` }
}

/** Every command with words that would reach the others. */
const PROBES: string[][] = [
  ['cats'],
  ['list'],
  ['agents'],
  ['agents', '--json'],
  ['show'],
  ['show', '--session', OTHER],
  ['tail', OTHER],
  ['tail', `${MARK}name`],
  ['cat', `${MARK}lane`],
  ['cat', 'other'],
  ['doing', 'work'],
  ['wait', 'CI'],
  ['ask', 'which'],
  ['done'],
  ['clear'],
  ['favorite'],
  ['remind', 'in 30m', 'look'],
  ['remind', 'in 30m', 'look', '--session', OTHER],
  ['every', '0 9 * * *', 'look'],
  ['schedule'],
  ['schedule', '--all'],
  ['schedule', '--session', OTHER],
  ['unschedule', 'aaaa11'],
  ['todo', 'list'],
  ['compact'],
  ['presence'],
  ['sleep', OTHER],
  ['wait', 'CI', '--probe', 'true'],
  ['mcp'],
  ...Object.entries(CLOSED_COMMANDS)
    .filter(([, kind]) => kind === 'refused')
    .map(([cmd]) => [cmd, OTHER]),
]

test('#1642 no command of a closed session prints anything of another profile', async () => {
  const { box, work } = await world(true)
  const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const seen: string[] = []
  for (const args of PROBES) {
    const r = await run(box, 'cli.ts', args, env)
    // A word the command was given may come back in its refusal.
    let text = r.text
    for (const a of args) text = text.replaceAll(a, '')
    if (text.toLowerCase().includes(MARK)) seen.push(`board ${args.join(' ')}: ${r.text}`)
  }
  expect(seen).toEqual([])
  // Another profile's session, and another lane, answer as ones that do not exist.
  const tail = await run(box, 'cli.ts', ['tail', OTHER], env)
  const none = await run(box, 'cli.ts', ['tail', 'nobody'], env)
  expect(tail.text.replace(OTHER, 'X')).toBe(none.text.replace('nobody', 'X'))
  const lane = await run(box, 'cli.ts', ['cat', `${MARK}lane`], env)
  const made = await run(box, 'cli.ts', ['cat', 'nosuch'], env)
  expect(lane.text.replace(`${MARK}lane`, 'X')).toBe(made.text.replace('nosuch', 'X'))
  expect(lane.code).toBe(1)
  // Its own card and its profile's sessions are there.
  expect((await run(box, 'cli.ts', ['list'], env)).text).toContain('Mine')
  expect((await run(box, 'cli.ts', ['agents'], env)).text).toContain('Mate')
  expect((await run(box, 'cli.ts', ['show'], env)).text).toContain('minelane')
  // Refused: a start, and the entry another session set is still there.
  const args = ['--name', 'x', '--cwd', projectDir(box), '--profile', 'default']
  const spawn = await run(box, 'spawn-agent.ts', args, env)
  expect(spawn.text).toContain('not available to sessions of this profile')
  expect(readFileSync(join(scheduleDir(box), 'aaaa11.json'), 'utf8')).toContain(MARK)
})

test('#1647 a closed session asks for no confirmation, and others hear of the flag only with the grant', async () => {
  const { box, work, own } = await world(true, { decisions: true })
  const closed = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const ask = ['ask', '--option', 'Release', '--option', 'No', '--service-confirm', 'Release it?']
  const r = await run(box, 'cli.ts', ask, closed)
  expect([r.code, r.text]).toEqual([1, expect.stringContaining('a closed profile cannot ask for a confirmation')])
  // Nothing new in the help without the grant.
  const help = await run(box, 'cli.ts', ['nothing', '--help'], { CLAUDE_CONFIG_DIR: own })
  expect(help.text).not.toContain('--service-')
})

test('#1642 what a command drops of itself does not open it', async () => {
  const { box, work } = await world(true)
  for (const env of [
    // No session id, the folder left; and as the board's MCP server runs it, with no folder or caller.
    { CLAUDE_CONFIG_DIR: work },
    { CLAUDECODE: '1' },
    { CLAUDE_CODE_SESSION_ID: ME, BOARD_VIA_MCP: '1' },
    { BOARD_VIA_MCP: '1' },
    // Another session's id borrowed: the closed folder still closes.
    { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: work },
  ] as Record<string, string>[]) {
    const r = await run(box, 'cli.ts', ['schedule', '--all'], env)
    if (env.CLAUDECODE && !env.BOARD_VIA_MCP) continue
    expect(`${JSON.stringify(env)} ${r.text}`).not.toContain(`${MARK} reminder`)
  }
  // The owner's own terminal sees everything, as before.
  expect((await run(box, 'cli.ts', ['schedule', '--all'], {})).text).toContain(MARK)
})

test('#1642 a process started by a closed session stays closed with its environment dropped', async () => {
  if (process.platform === 'win32') return
  const { box, work } = await world(true)
  // This test's process is the registered Claude session of the closed profile.
  registerClaude(work, ME)
  const r = await run(box, 'cli.ts', ['schedule', '--all'], {})
  expect(r.text).not.toContain(MARK)
  expect(r.text).toContain('not available')
})

test('#1642 the brief names a closed session its own lane alone; others read as before', async () => {
  const { box, own, work, cwd } = await world(true)
  const start = (session: string, dir: string) =>
    run(
      box,
      'hook.ts',
      [],
      { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: session, HERDR_PANE_ID: 'p1' },
      {
        hook_event_name: 'SessionStart',
        session_id: session,
        cwd,
        source: 'startup',
      },
    )
  const closed = await start(ME, work)
  expect(closed.text).toContain('minelane')
  expect(closed.text.toLowerCase()).not.toContain(MARK)
  expect((await start(OTHER, own)).text).toContain(`${MARK}lane`)
})

test('#1642 without a closed profile nothing changes', async () => {
  const { box, work } = await world(false)
  const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  expect((await run(box, 'cli.ts', ['cats'], env)).text).toContain(`${MARK}lane`)
  expect((await run(box, 'cli.ts', ['agents'], env)).text).toContain(`${MARK}name`)
  expect((await run(box, 'cli.ts', ['schedule', '--all'], env)).text).toContain(`${MARK} reminder`)
})

test('#1642 the wake hook lists and reaches a closed session its own profile alone', async () => {
  let own = ''
  let work = ''
  const sleeper = (name: string, dir: string, id: string) => ({
    name,
    pane: `p-${name}`,
    session: id,
    workspace: 'w',
    slept_at: new Date(Date.now() - 600_000).toISOString(),
    profile: { dir, id },
  })
  const wake = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: req => {
      const path = new URL(req.url).pathname
      if (path === '/sleeping') return Response.json([sleeper(`${MARK}name`, own, OTHER), sleeper('Mate', work, MATE)])
      if (path === '/awake') return Response.json([])
      return Response.json({ ok: true })
    },
  })
  try {
    const w = await world(true, { wake: { port: wake.port } })
    ;({ own, work } = w)
    const hook = (mode: string, input: unknown) =>
      run(w.box, 'wake-hook.ts', [mode], { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }, input)
    const list = await hook('post-list', { session_id: ME, hook_event_name: 'PostToolUse', tool_name: 'ListAgents' })
    expect(list.text).toContain('Mate')
    expect(list.text).not.toContain(MARK)
    // Another profile's name is Claude Code's to answer, as one nobody has: nothing said, nothing queued.
    const send = await hook('pre-send', {
      session_id: ME,
      tool_name: 'SendMessage',
      tool_input: { to: `${MARK}name`, message: 'hi' },
    })
    expect(send.text).toBe('')
    expect(readdirSync(scheduleDir(w.box))).toEqual(['aaaa11.json'])
  } finally {
    wake.stop(true)
  }
})

test('#1642 messages: a closed session reads no name, answers once, and writes to its own profile alone', async () => {
  const { box, own, work } = await world(true)
  const item = { key: ME, profile: 'work' }
  const closedEnv = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const veil = await run(
    box,
    '../../test/support/closed-veil-run.ts',
    [],
    {},
    {
      item,
      entry: {
        id: 'x',
        key: ME,
        text: 'please look',
        next: Date.now(),
        from: { key: OTHER, name: `${MARK}name` },
        fromProfile: 'Default',
        replyTo: `${MARK}name`,
      },
    },
  )
  expect(veil.text).toContain('please look')
  expect(veil.text.toLowerCase()).not.toContain(MARK)
  expect(veil.text).not.toContain(OTHER)
  const token = /reply-[0-9a-f]{16}/.exec(veil.text)?.[0] ?? ''
  expect(token).not.toBe('')
  const code = /S-[0-9a-z]{5}/.exec(veil.text)?.[0] ?? ''
  // A code opens and sends nothing: the answer of a name nobody has, word for word.
  for (const cmd of [['tail'], ['show', '--session']]) {
    const a = await run(box, 'cli.ts', [...cmd, code], closedEnv)
    const b = await run(box, 'cli.ts', [...cmd, 'nobody'], closedEnv)
    expect(a.text.replace(code, 'X')).toBe(b.text.replace('nobody', 'X'))
  }
  // By name or key another profile is not there, and nothing is queued.
  for (const to of [OTHER, `${MARK}name`, code]) {
    const r = await run(box, 'cli.ts', ['send', to, 'hi'], closedEnv)
    expect(r.code).toBe(1)
  }
  expect(readdirSync(scheduleDir(box))).toEqual(['aaaa11.json'])
  expect(own).not.toBe(work)
})

test('#1642 threads: its own lane where its profile takes part, others named by a code', async () => {
  const { box, own, work } = await world(true, { threads: { enabled: true, agents: true } })
  const closedEnv = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const openEnv = { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own }
  const make = async (args: string[]) => {
    const r = await run(box, 'cli.ts', ['thread', 'new', ...args], openEnv)
    expect(r.code, r.text).toBe(0)
  }
  await make(['--lane', 'minelane', '--to', ME, 'shared work'])
  await make(['--lane', 'minelane', `${MARK} untaken`])
  await make(['--lane', `${MARK}lane`, '--to', ME, `${MARK} elsewhere`])
  const texts: string[] = []
  const closed = async (...args: string[]) => {
    const r = await run(box, 'cli.ts', ['thread', ...args], closedEnv)
    // A word the command was given may come back in its refusal.
    texts.push(args.reduce((t, a) => t.replaceAll(a, ''), r.text))
    return r
  }
  expect((await closed('show', 'minelane-1')).text).toContain('shared work')
  expect((await closed('show', 'minelane-1', '--json')).code).toBe(0)
  expect((await closed('list')).text).toContain('minelane-1')
  await closed('list', '--all')
  await closed('list', '--mine', '--json')
  await closed('list', '--lane', `${MARK}lane`)
  await closed('changes', '--json')
  expect((await closed('post', 'minelane-1', '--status', 'doing', 'on it')).text).toContain('ok · minelane-1')
  // The same answer as for a thread that is not there.
  const missing = (await closed('show', 'minelane-99')).text.replace('minelane-99', 'X')
  for (const key of ['minelane-2', `${MARK}lane-1`]) {
    const r = await closed('show', key)
    expect(r.text.replace(key, 'X')).toBe(missing)
    expect((await closed('post', key, 'x')).code).toBe(1)
  }
  // Another lane, another profile's session, a share: each as something that is not there.
  expect((await closed('new', '--lane', `${MARK}lane`, 'x')).text).toContain('no lane')
  expect((await closed('new', '--to', OTHER, 'x')).text).toContain('no session')
  expect((await closed('set', 'minelane-1', '--assignee', OTHER)).code).toBe(1)
  expect((await closed('post', 'minelane-1', '--notify', OTHER, 'x')).code).toBe(1)
  expect((await closed('watch', '--lane', `${MARK}lane`)).text).toContain('no lane')
  for (const args of [
    ['share', 'minelane-1', 'x'],
    ['watch', '--owner'],
    ['new', '--verify', 'x'],
  ])
    expect((await closed(...args)).text).toContain('not available')
  const printed = texts.join('\n').replaceAll(`${MARK}lane`, '')
  expect(printed.toLowerCase()).not.toContain(`${MARK} `)
  expect(printed).not.toContain(`${MARK}name`)
  expect(printed).not.toContain(OTHER)
})

test('#1642 a paired computer: its closed session is veiled by its own word, and an older board types no name into it', async () => {
  const { box } = await world(false)
  const veil = async (item: Record<string, unknown>) =>
    (
      await run(
        box,
        '../../test/support/closed-veil-run.ts',
        [],
        {},
        {
          item,
          entry: { id: 'x', key: item.key, text: 'hi', next: Date.now(), from: { key: OTHER, name: `${MARK}name` } },
        },
      )
    ).text
  // Without any closed profile of its own, the main board goes by what the node says of the session.
  expect(await veil({ key: `@n:${ME}`, device: 'n', closed: true })).not.toContain(MARK)
  expect(await veil({ key: `@n:${ME}`, device: 'n' })).toContain(MARK)
  expect(namesAnother(`[board reminder from ${MARK}name] hi`)).toBe(true)
  expect(namesAnother('[board reminder from threads] x')).toBe(true)
  expect(namesAnother(`[board schedule a1 from ${MARK}name: 0 9 * * *] hi`)).toBe(true)
  for (const own of ['[board reminder] hi', '[board reminder from the board (S-00abc); answer] hi', 'plain words'])
    expect(namesAnother(own)).toBe(false)
})

test('#1642 no variable, flag or id of its own opens a closed session', async () => {
  const { box, own, work } = await world(true)
  const asClosed = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const clean = async (args: string[], env: Record<string, string>, file = 'cli.ts') => {
    const r = await run(box, file, args, env)
    expect(r.text, `${args.join(' ')} ${JSON.stringify(env)}`).not.toContain(MARK)
    return r
  }
  // An owner service's key, by its shape alone.
  await clean(['list'], {
    CLAUDE_CODE_SESSION_ID: 'owner-service-00000000-0000-0000-0000-000000000000',
    CLAUDE_CONFIG_DIR: work,
  })
  // The relay: as another session, by a flag or by the env.
  for (const args of [
    ['mcp', '--http'],
    ['mcp', '--http', '--session', OTHER],
    ['mcp', '--session', 'x'],
  ])
    expect((await clean(args, asClosed)).text).toContain('not available')
  // Through the MCP server an id no card goes by is closed.
  await clean(['list'], { CLAUDE_CODE_SESSION_ID: 'x', BOARD_VIA_MCP: '1' })
  // The board's own start marks, set by hand.
  for (const mark of ['BOARD_OWNER_START', 'BOARD_SPAWN_CHILD']) {
    const r = await clean(
      ['--name', 'x', '--cwd', box.dir, '--profile', 'default'],
      { ...asClosed, [mark]: '1' },
      'spawn-agent.ts',
    )
    expect(r.text).toContain('not available')
  }
  // A process of a closed session: neither another agent's mark nor another session's id opens it.
  registerClaude(work, ME)
  await clean(['list'], { BOARD_VIA_MCP: 'codex' })
  await clean(['list'], { CODEX_THREAD_ID: 'x' })
  await clean(['list'], { CLAUDE_CODE_SESSION_ID: OTHER })
  await clean(['list'], { CLAUDE_CODE_SESSION_ID: OTHER, BOARD_VIA_MCP: '1' })
  await clean(['list'], { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own })
})

test('#1642 an answer that was not sent keeps its address and names nobody', async () => {
  // A stand-in for the running board: a send needs its list of sessions.
  const items = [
    { key: ME, session: ME, agent: 'claude', name: 'Mine', pane: 'p1', status: 'idle', profile: 'work', closed: true },
    {
      key: OTHER,
      session: OTHER,
      agent: 'claude',
      name: `${MARK}name`,
      pane: 'p3',
      status: 'idle',
      profile: 'default',
    },
  ]
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ items }) })
  const { box, work } = await world(true, { web: true, port: server.port })
  const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const veil = async (from: string) => {
    const r = await run(
      box,
      '../../test/support/closed-veil-run.ts',
      [],
      {},
      {
        item: { key: ME, profile: 'work' },
        entry: { id: 'x', key: ME, text: 'q', next: Date.now(), from: { key: from, name: `${MARK}name` } },
      },
    )
    return r.text.match(/reply-[0-9a-f]{16}/)?.[0] as string
  }
  const send = (to: string, text: string) => run(box, 'cli.ts', ['send', to, text], env)
  const gone = '0f0f0f0f-1111-4222-8333-444455556666'
  const lost = await veil(gone)
  for (const r of [await send(lost, 'hello'), await send(lost, 'again')]) {
    expect(r.code).toBe(1)
    expect(r.text).not.toContain(gone)
    expect(r.text).toContain('the address still works')
  }
  const there = await veil(OTHER)
  // The same pair keeps one address while it is unused.
  expect(await veil(OTHER)).toBe(there)
  expect((await send(there, 'x'.repeat(2001))).code).toBe(1)
  expect((await send(there, 'short')).text).toContain('ok · reply queued')
  expect((await send(there, 'twice')).code).toBe(1)
  server.stop(true)
})

test('#1642 a share asked for names nobody to a closed session', async () => {
  const { box, own, work } = await world(true, { threads: { enabled: true, agents: true } })
  const closedEnv = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const openEnv = { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own }
  const thread = (args: string[], env: Record<string, string>) => run(box, 'cli.ts', ['thread', ...args], env)
  expect((await thread(['new', '--lane', 'minelane', '--to', ME, 'shared work'], openEnv)).code).toBe(0)
  const asked = await thread(['share', 'minelane-1', `${MARK}person`], openEnv)
  expect(asked.code, asked.text).toBe(0)
  for (const args of [
    ['show', 'minelane-1'],
    ['show', 'minelane-1', '--json'],
    ['list', '--json'],
    ['changes', '--json'],
  ]) {
    const r = await thread(args, closedEnv)
    expect(r.code, r.text).toBe(0)
    expect(r.text).not.toContain(`${MARK}person`)
  }
})

const EXEC = '9a9a9a9a-1111-4222-8333-444455556666'

test('#1642 a closed session of a node asks the main board, saying it is closed, only one that holds it to that', async () => {
  const calls: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      calls.push((await req.json()) as Record<string, unknown>)
      return Response.json({ state: 'answered', code: 0, out: ['ok'], err: [] })
    },
  })
  const { box, work } = await world(true, {
    port: server.port,
    node: { id: 'server-2', port: 12430 },
    threads: { enabled: true },
  })
  const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const commands = [
    ['thread', 'list'],
    ['send', 'Mate', 'hi'],
  ]
  for (const args of commands) expect((await run(box, 'cli.ts', args, env)).text).toContain('cannot hold')
  expect(calls).toEqual([])
  const node = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/node')
  mkdirSync(node, { recursive: true })
  writeFileSync(
    join(node, 'master-flags.json'),
    JSON.stringify({ master: 'hub', on: ['threads'], closedRule: true, at: 1 }),
  )
  for (const args of commands) expect((await run(box, 'cli.ts', args, env)).code).toBe(0)
  expect(calls.map(c => [c.cmd, c.closed])).toEqual([
    ['thread', true],
    ['send', true],
  ])
  server.stop(true)
})

test('#1642 a closed master runs its own: a thread, an executor, its report, and nothing of the others', async () => {
  const { box, work, cwd } = await world(true, { threads: { enabled: true, agents: true } })
  const master = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work, BOARD_TEST_PACE: '0.02' }
  const worker = { CLAUDE_CODE_SESSION_ID: EXEC, CLAUDE_CONFIG_DIR: work }
  const seen: string[] = []
  const as = async (env: Record<string, string>, file: string, ...args: string[]) => {
    const r = await run(box, file, args, env)
    seen.push(args.reduce((t, a) => t.replaceAll(a, ''), r.text))
    return r
  }
  const pane = {
    pane_id: 'wA:p9',
    tab_id: 'wA:t9',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: EXEC },
  }
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8')) as Record<string, unknown>
  box.state({
    ...state,
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, { result: { pane } }] },
    'agent list': { result: { agents: [{ pane_id: 'wA:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: `Session renamed to: Worker\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}` },
    'pane send-keys': { result: null },
  })
  expect((await as(master, 'cli.ts', 'thread', 'new', 'the task')).text).toContain('ok · minelane-1')
  // Another profile or lane is no start of its own.
  for (const more of [
    ['--profile', 'default'],
    ['--lane', `${MARK}lane`],
    ['--agent', 'codex'],
  ])
    expect((await as(master, 'spawn-agent.ts', '--name', 'W', '--cwd', cwd, ...more)).text).toContain('not available')
  const started = await as(master, 'spawn-agent.ts', '--name', 'Worker', '--cwd', cwd, '--workspace', 'w1')
  expect(started.code, started.text).toBe(0)
  expect(
    box
      .calls()
      .map(c => c.join(' '))
      .filter(c => c.startsWith('tab create'))
      .join(),
  ).toContain('CLAUDE_CONFIG_DIR')
  // Closed from its first turn, before the board has a card of it.
  const start = { hook_event_name: 'SessionStart', session_id: EXEC, cwd, source: 'startup' }
  const hook = await run(box, 'hook.ts', [], { ...worker, HERDR_PANE_ID: 'wA:p9' }, start)
  expect(hook.text).toContain('profile is closed')
  seen.push(hook.text)
  writeFileSync(join(box.cards, `${EXEC}.json`), JSON.stringify({ key: EXEC, profileDir: work, category: 'minelane' }))
  const set = await as(master, 'cli.ts', 'thread', 'set', 'minelane-1', '--assignee', EXEC)
  expect(set.text).toContain('minelane-1')
  expect((await as(worker, 'cli.ts', 'thread', 'show', 'minelane-1')).text).toContain('the task')
  const report = ['thread', 'post', 'minelane-1', '--status', 'done', '--summary', 'all done']
  expect((await as(worker, 'cli.ts', ...report)).code).toBe(0)
  expect((await as(master, 'cli.ts', 'thread', 'changes')).text).toContain('all done')
  expect((await as(master, 'cli.ts', 'sleep', `${MARK}name`)).text).toContain('no session')
  const printed = seen.join('\n').toLowerCase()
  expect(printed).not.toContain(MARK)
  expect(printed).not.toContain(OTHER)
})

test("#1642 another session's id or pane in the env gets a closed session nothing of it", async () => {
  const { box, work } = await world(true)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8')) as Record<string, unknown>
  const pane = { pane_id: 'p3', agent: 'claude', agent_session: { value: OTHER } }
  box.state({ ...state, 'pane get': { result: { pane } } })
  const card = () => readFileSync(join(box.cards, `${OTHER}.json`), 'utf8')
  const before = card()
  // This process is the closed session's own; only the env claims otherwise.
  registerClaude(work, ME)
  const probes = [['show'], ['schedule'], ['doing', 'hijack'], ['unschedule', 'all']]
  for (const env of [
    { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: OTHER },
    { CLAUDE_CONFIG_DIR: work, HERDR_PANE_ID: 'p3' },
  ])
    for (const args of probes) {
      const r = await run(box, 'cli.ts', args, env, undefined, true)
      expect(r.text.toLowerCase()).not.toContain(MARK)
      expect(r.text).toContain('not available')
    }
  expect(card()).toBe(before)
  expect(readFileSync(join(scheduleDir(box), 'aaaa11.json'), 'utf8')).toContain(MARK)
  // Its own id, as Claude Code sets it, still works.
  const own = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  expect((await run(box, 'cli.ts', ['show'], own, undefined, true)).code).toBe(0)
  // A hook fed another session's input does nothing with it.
  const input = { hook_event_name: 'UserPromptSubmit', session_id: OTHER, cwd: box.dir, prompt: 'hi' }
  await run(box, 'hook.ts', [], { ...own, HERDR_PANE_ID: 'p1' }, input, true)
  expect(card()).toBe(before)
})

test('#1642 a closed session the processes do not name is refused', async () => {
  const { box, work } = await world(true)
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  const r = await run(box, 'cli.ts', ['list'], env, undefined, true)
  expect(r.text).toContain('not available')
})

test('#1642 folders moved by the env do not take the closed profile away', async () => {
  const { box, own, work } = await world(true)
  const usual = JSON.stringify({
    HOME: box.env.HOME,
    APPDATA: box.env.APPDATA,
    LOCALAPPDATA: box.env.LOCALAPPDATA,
  })
  // Another config folder, with no closed profile; it names no service of this computer's.
  const nowhere = join(box.dir, 'nowhere')
  const fake = join(nowhere, 'herdr/plugins/config/agent-board')
  mkdirSync(fake, { recursive: true })
  writeFileSync(join(fake, 'config.json'), JSON.stringify({ web: false, wakeUrl: null }))
  const me = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME, BOARD_TEST_USUAL: usual }
  for (const moved of [
    { APPDATA: nowhere },
    { LOCALAPPDATA: nowhere },
    { HERDR_BOARD_CARDS_DIR: nowhere },
    { HOME: nowhere, APPDATA: nowhere },
  ]) {
    for (const args of [['list'], ['agents'], ['schedule', '--all']]) {
      const r = await run(box, 'cli.ts', args, { ...me, ...moved })
      expect(r.text.toLowerCase()).not.toContain(MARK)
    }
    const list = await run(box, 'cli.ts', ['list'], { ...me, ...moved })
    expect(list.text).toContain('Mine')
    const args = ['--name', 'x', '--cwd', projectDir(box), '--profile', 'default']
    const spawn = await run(box, 'spawn-agent.ts', args, { ...me, ...moved })
    expect(spawn.text).toContain('not available')
  }
  expect(box.calls().filter(c => c[0] === 'tab' && c[1] === 'create')).toEqual([])
  // Another profile's session keeps the folders it was given.
  const other = { CLAUDE_CONFIG_DIR: own, CLAUDE_CODE_SESSION_ID: OTHER, BOARD_TEST_USUAL: usual }
  const lanes = await run(box, 'cli.ts', ['cats'], { ...other, APPDATA: nowhere, LOCALAPPDATA: nowhere })
  expect(lanes.text).not.toContain('minelane')
})

test('#1642 a closed session sets no watch: the board would run its command outside its sandbox', async () => {
  const { box, work } = await world(true, { watches: true })
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  const r = await run(box, 'cli.ts', ['wait', 'CI', '--probe', 'true'], env)
  expect(r.text).toContain('not available')
})

test('#1642 an address takes one of two sends made at once', async () => {
  const items = [
    { key: ME, session: ME, agent: 'claude', name: 'Mine', pane: 'p1', status: 'idle', profile: 'work', closed: true },
    { key: OTHER, session: OTHER, agent: 'claude', name: 'Them', pane: 'p3', status: 'idle', profile: 'default' },
  ]
  // The running board answers late, so both sends are under way at once.
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      await Bun.sleep(400)
      return Response.json({ items })
    },
  })
  const { box, work } = await world(true, { web: true, port: server.port })
  const veil = await run(
    box,
    '../../test/support/closed-veil-run.ts',
    [],
    {},
    {
      item: { key: ME, profile: 'work' },
      entry: { id: 'x', key: ME, text: 'q', next: Date.now(), from: { key: OTHER, name: 'Them' } },
    },
  )
  const address = veil.text.match(/reply-[0-9a-f]{16}/)?.[0] as string
  registerClaude(work, ME)
  const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const both = await Promise.all(
    ['one', 'two'].map(text => run(box, 'cli.ts', ['send', address, text], env, undefined, true)),
  )
  expect(both.map(r => r.code).sort(), both.map(r => r.text).join()).toEqual([0, 1])
  server.stop(true)
})

test('#1642 a move into a closed profile from a terminal takes an explicit yes', async () => {
  const { box, own } = await world(true)
  const env = { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own }
  for (const args of [
    ['move', OTHER, '--profile', 'work'],
    ['switch', '--to', 'claude:work'],
    ['handoff', '--to=claude:work'],
  ]) {
    const r = await run(box, 'cli.ts', args, env)
    expect(r.code, r.text).toBe(1)
    expect(r.text).toContain('--into-closed')
    const yes = await run(box, 'cli.ts', [...args, '--into-closed'], env)
    expect(yes.text).not.toContain('is a closed profile')
    expect(yes.text).not.toContain('unknown option')
  }
})

test('#1642 a config.json that stops reading keeps a closed profile closed until it reads again', async () => {
  const { box, work } = await world(true)
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  expect((await run(box, 'cli.ts', ['list'], env)).code).toBe(0)
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  const good = readFileSync(config, 'utf8')
  writeFileSync(config, `${good.slice(0, -1)},}`)
  const broken = await run(box, 'cli.ts', ['list'], env)
  expect(broken.code, broken.text).toBe(1)
  expect(broken.text).not.toContain(MARK)
  writeFileSync(config, good)
  expect((await run(box, 'cli.ts', ['list'], env)).code).toBe(0)
})

test('#1642 show of another session of its profile leaves out a lane not its own', async () => {
  const { box, work } = await world(true)
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  const r = await run(box, 'cli.ts', ['show', '--session', MATE], env)
  expect(r.code, r.text).toBe(0)
  expect(r.text).toContain('Mate')
  expect(r.text).not.toContain(MARK)
})

test('#1642 a command on another session of its profile ends without that session’s other lane', async () => {
  const { box, work } = await world(true)
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  for (const args of [['doing', 'x'], ['wait', 'ci'], ['done'], ['ask', 'which'], ['clear'], ['favorite']]) {
    const r = await run(box, 'cli.ts', [...args, '--session', MATE], env)
    expect(r.code, r.text).toBe(0)
    expect(r.text).not.toContain(MARK)
  }
})

test('#1642 start marks nobody took are removed when the board starts', async () => {
  const { box } = await world(true)
  const script = `const { mintStart } = await import('${root}/src/services/closed-profile.ts')
    const { removeLeftoverMessages } = await import('${root}/src/services/launch/launcher.ts')
    const { launchDir } = await import('${root}/src/adapters/paths.ts')
    mintStart(); removeLeftoverMessages()
    console.log((await import('node:fs')).readdirSync(launchDir()).length)`
  const proc = Bun.spawn([process.execPath, '-e', script], { env: box.env, stdout: 'pipe' })
  expect((await new Response(proc.stdout).text()).trim()).toBe('0')
})

test('#1642 the home of a Linux user is read from the passwd file', async () => {
  const { passwdHome } = await import('../../src/services/held-folders.ts')
  const text = '# comment\nroot:x:0:0:root:/root:/bin/sh\nann:x:1001:1001::/srv/ann:/bin/bash\n'
  expect(passwdHome(text, 1001)).toBe('/srv/ann')
  expect(passwdHome(text, 7)).toBe('')
})

/** The line a session gets for an entry, as the scheduler makes it, in the sandbox's own state. */
const typed = async (box: Sandbox, item: object, entry: object, continuation = false) =>
  (
    await run(
      box,
      '../../test/support/closed-veil-run.ts',
      [],
      {},
      { item, entry: { id: 'x', next: Date.now(), ...entry }, continuation },
    )
  ).text

test('#1642 a line about others reaches a closed session without their names; the board’s own stays', async () => {
  const { box } = await world(true)
  const item = { key: ME, profile: 'work' }
  const from = { key: OTHER, name: `${MARK}name` }
  for (const by of ['lost-access', 'threads-notify', 'ns-sessions', 'housekeeping', 'a-new-kind']) {
    const line = await typed(box, item, { key: ME, text: `${MARK}name lost access`, by, from })
    expect(line, by).not.toContain(MARK)
  }
  const answer = await typed(box, item, {
    key: ME,
    text: 'no answer in 2h: going by the recommended one',
    by: 'decisions',
    from: { key: 'decisions', name: 'decisions' },
  })
  expect(answer).toContain('recommended one')
  expect(answer).not.toContain('reply-')
  const next = await typed(
    box,
    item,
    { key: ME, text: 'atlas-1 checkpoint rev 2. Read board thread brief atlas-1 and continue.', from },
    true,
  )
  expect(next).toContain('board thread show atlas-1')
  expect(next).toMatch(/Authorized by the board \(S-[0-9a-z]{5}\)/)
  expect(next).not.toContain(MARK)
})

test('#1642 a session with no profile on its card is told by where Claude keeps it, and its address works', async () => {
  const items: object[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ items }) })
  const { box, own } = await world(true, { web: true, port: server.port })
  const X = '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d'
  items.push(
    { key: X, session: X, agent: 'claude', name: 'Plain', pane: 'p9', status: 'idle' },
    { key: OTHER, session: OTHER, agent: 'claude', name: 'Them', pane: 'p3', status: 'idle', profile: 'default' },
  )
  const entry = { key: X, text: 'q', from: { key: OTHER, name: 'Them' } }
  // Nothing says the profile: taken as closed, so the sender is a code, and the address answers.
  const unknown = await typed(box, { key: X }, entry)
  const address = unknown.match(/reply-[0-9a-f]{16}/)?.[0] as string
  expect(address).toBeDefined()
  const sent = await run(box, 'cli.ts', ['send', address, 'yes'], {
    CLAUDE_CONFIG_DIR: own,
    CLAUDE_CODE_SESSION_ID: X,
  })
  expect(sent.code, sent.text).toBe(0)
  // Its transcript is in the open profile: an ordinary session.
  mkdirSync(join(own, 'projects', 'p'), { recursive: true })
  writeFileSync(join(own, 'projects', 'p', `${X}.jsonl`), '')
  expect(await typed(box, { key: X }, entry)).toContain('Them')
  server.stop(true)
})

test('#1642 an address answers from the session it was given to alone, whatever --session says', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () =>
      Response.json({
        items: [ME, MATE].map(key => ({ key, session: key, agent: 'claude', name: key.slice(0, 2), profile: 'work' })),
      }),
  })
  const { box, work } = await world(true, { web: true, port: server.port })
  const address = (
    await typed(box, { key: ME, profile: 'work' }, { key: ME, text: 'q', from: { key: OTHER, name: 'x' } })
  ).match(/reply-[0-9a-f]{16}/)?.[0] as string
  const env = { CLAUDE_CONFIG_DIR: work, CLAUDE_CODE_SESSION_ID: ME }
  // The sender is gone: what the refusal says names nobody.
  for (const extra of [[], ['--session', MATE]]) {
    const r = await run(box, 'cli.ts', ['send', address, 'hi', ...extra], env)
    expect(r.code, r.text).toBe(1)
    expect(r.text).not.toContain(OTHER)
  }
  server.stop(true)
})

test('#1642 unschedule says no name that schedule hides', async () => {
  const { box, work } = await world(true)
  mkdirSync(scheduleDir(box), { recursive: true })
  writeFileSync(
    join(scheduleDir(box), 'bbbb22.json'),
    JSON.stringify({
      id: 'bbbb22',
      key: ME,
      text: `${MARK}name did it`,
      next: Date.now() + 3_600_000,
      by: 'lost-access',
    }),
  )
  const r = await run(box, 'cli.ts', ['unschedule', 'bbbb22'], {
    CLAUDE_CONFIG_DIR: work,
    CLAUDE_CODE_SESSION_ID: ME,
  })
  expect(r.code, r.text).toBe(0)
  expect(r.text).not.toContain(MARK)
})

test('#1693 a visible thread gives its file to the closed session once, never another upload', async () => {
  const { box, own, work, cwd } = await world(true, { threads: { enabled: true, agents: true } })
  const mine = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const open = { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own }
  const thread = (env: Record<string, string>, ...args: string[]) => run(box, 'cli.ts', ['thread', ...args], env)
  const folder = join(scheduleDir(box), '..', 'uploads')
  mkdirSync(folder)
  const other = join(folder, 'private.png')
  writeFileSync(other, 'private')
  const shot = join(cwd, 'тест 50%.png')
  writeFileSync(shot, 'test')
  expect((await thread(open, 'new', '--lane', 'minelane', '--to', ME, 'job')).code).toBe(0)
  expect((await thread(open, 'post', 'minelane-1', '--file', shot)).code).toBe(0)
  const show = async (env: Record<string, string>) => {
    const r = await thread(env, 'show', 'minelane-1', '--json')
    expect(r.code, r.text).toBe(0)
    return JSON.parse(r.text).entries.at(-1).files[0].path as string
  }
  expect(await show(open)).toContain('thread-files')
  const copy = await show(mine)
  expect(copy).toContain(join(cwd, '.board-incoming'))
  expect(readFileSync(copy, 'utf8')).toBe('test')
  expect(await show(mine)).toBe(copy)
  rmSync(copy)
  expect(await show(mine)).toBe(copy)
  expect(readFileSync(copy, 'utf8')).toBe('test')
  for (const env of [mine, { ...mine, BOARD_VIA_MCP: '1' }])
    expect((await thread(env, 'post', 'minelane-1', '--file', other)).code).toBe(1)
  expect((await thread(mine, 'post', 'minelane-1', '--file', shot)).code).toBe(0)
})

test('#1693 closed callers cannot send a foreign upload by CLI or MCP', async () => {
  const items = [ME, MATE].map(key => ({
    key,
    session: key,
    name: key.slice(0, 5),
    pane: key,
    agent: 'claude',
    closed: true,
    profile: 'work',
  }))
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ items }) })
  try {
    const { box, work } = await world(true, { web: true, port: server.port })
    const dir = join(scheduleDir(box), '..', 'uploads')
    mkdirSync(dir)
    const other = join(dir, 'other.png')
    writeFileSync(other, 'private')
    for (const via of ['', '1']) {
      const r = await run(box, 'cli.ts', ['send', MATE, 'hi', '--file', other], {
        CLAUDE_CODE_SESSION_ID: ME,
        CLAUDE_CONFIG_DIR: work,
        BOARD_VIA_MCP: via,
      })
      expect(r.code, r.text).toBe(1)
    }
    expect(readdirSync(scheduleDir(box))).toEqual(['aaaa11.json'])
  } finally {
    server.stop(true)
  }
})

test('#1693 a missing file keeps the thread text and the other attachment readable', async () => {
  const { box, own, work, cwd } = await world(true, { threads: { enabled: true, agents: true } })
  const mine = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
  const open = { CLAUDE_CODE_SESSION_ID: OTHER, CLAUDE_CONFIG_DIR: own }
  const thread = (env: Record<string, string>, ...args: string[]) => run(box, 'cli.ts', ['thread', ...args], env)
  const missing = join(cwd, 'missing.png')
  const kept = join(cwd, 'kept.png')
  writeFileSync(missing, 'lost')
  writeFileSync(kept, 'kept')
  expect((await thread(open, 'new', '--lane', 'minelane', '--to', ME, 'job')).code).toBe(0)
  expect((await thread(open, 'post', 'minelane-1', 'read these words', '--file', missing, '--file', kept)).code).toBe(0)
  const original = await thread(open, 'show', 'minelane-1', '--json')
  rmSync(JSON.parse(original.text).entries.at(-1).files[0].path)
  const plain = await thread(mine, 'show', 'minelane-1')
  expect(plain.code, plain.text).toBe(0)
  expect(plain.text).toContain('read these words')
  expect(plain.text).toContain('attachment unavailable')
  expect(plain.text).not.toContain('thread-files')
  const json = await thread(mine, 'show', 'minelane-1', '--json')
  expect(json.code, json.text).toBe(0)
  const entry = JSON.parse(json.text).entries.at(-1)
  expect(entry.text).toBe('read these words')
  expect(entry.files[0].path).toBe('attachment unavailable')
  expect(readFileSync(entry.files[1].path, 'utf8')).toBe('kept')
})

test('#1715 a thread-stop line never gives a closed recipient the original text or sender and move details', async () => {
  const { box } = await world(true)
  const entry = {
    key: ME,
    by: 'thread-stop',
    text: `${MARK}text ${OTHER}`,
    from: { key: OTHER, name: `${MARK}sender` },
    movedFrom: { key: `${MARK}previous-key`, name: `${MARK}previous` },
    fromProfile: MARK,
    replyTo: OTHER,
  }
  const local = await typed(box, { key: ME, profile: 'work' }, entry)
  const remote = await typed(box, { key: `@n:${ME}`, device: 'n', closed: true }, entry)
  for (const line of [local, remote]) {
    expect(line).not.toContain(MARK)
    expect(line).not.toContain(OTHER)
    expect(line).not.toContain('reply-')
    expect(namesAnother(line)).toBe(false)
    expect(line).toContain('No report this turn.')
  }
  const open = await typed(box, { key: `@n:${ME}`, device: 'n' }, entry)
  expect(open).toContain(entry.text)
  expect(open).toContain(entry.from.name)
})

test('#1747 held send keeps the closed warning, stages files locally and gives a neutral one-use reply', async () => {
  const items = [
    { key: ME, session: ME, agent: 'claude', name: 'Mine', pane: 'p1', status: 'idle', profile: 'work', closed: true },
    { key: OTHER, session: OTHER, agent: 'claude', name: 'Them', pane: 'p3', status: 'idle', profile: 'default' },
  ]
  let uploads = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      if (req.method === 'POST') uploads++
      return Response.json({ items })
    },
  })
  try {
    const { box, work, own } = await world(true, { web: true, port: server.port, codexOnly: {} })
    const file = join(box.dir, 'note.txt')
    writeFileSync(file, 'private file')
    const sent = await run(box, 'cli.ts', ['send', '--file', file, ME, 'private note'], {
      CLAUDE_CODE_SESSION_ID: OTHER,
      CLAUDE_CONFIG_DIR: own,
    })
    expect(sent.text).toContain('Message held')
    expect(sent.text).toContain("recipient's profile is closed")
    expect(uploads).toBe(0)
    const queued = readdirSync(scheduleDir(box)).filter(f => f.endsWith('.json') && f !== 'aaaa11.json')
    expect(queued).toHaveLength(1)
    const entry = JSON.parse(readFileSync(join(scheduleDir(box), queued[0] ?? ''), 'utf8'))
    expect(entry.key).toBe(ME)
    expect(entry.text).not.toContain(file)
    expect(readFileSync(entry.attachments[0], 'utf8')).toBe('private file')
    const veil = await run(
      box,
      '../../test/support/closed-veil-run.ts',
      [],
      {},
      {
        item: { key: ME, profile: 'work' },
        entry: { id: 'x', key: ME, text: 'q', next: Date.now(), from: { key: OTHER, name: 'Them' } },
      },
    )
    const address = veil.text.match(/reply-[0-9a-f]{16}/)?.[0] ?? ''
    const env = { CLAUDE_CODE_SESSION_ID: ME, CLAUDE_CONFIG_DIR: work }
    const reply = await run(box, 'cli.ts', ['send', address, 'answer'], env)
    expect(reply.text.trim()).toBe('ok · reply queued')
    expect((await run(box, 'cli.ts', ['send', address, 'again'], env)).code).toBe(1)
  } finally {
    server.stop(true)
  }
})
