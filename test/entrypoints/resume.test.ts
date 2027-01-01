import { expect, setDefaultTimeout, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createClaudeHome } from '../../src/adapters/claude-home.ts'
import { configFile, readProfilesConfig } from '../../src/adapters/config-file.ts'
import { bareShell, memoryTable, nothingUnder, treeBytes } from '../../src/adapters/pane-facts.ts'
import { projectFolderName, reportSeq, resumeCommand } from '../../src/core/resume.ts'
import { agyWakeLine } from '../../src/core/wake/agy.ts'
import { piWakeLine } from '../../src/core/wake/pi.ts'
import { defaultAgyOps, wakeAgy } from '../../src/services/wake/agy.ts'
import { codexWakeLine, defaultCodexOps } from '../../src/services/wake/codex.ts'
import { lineFor, wakeInPane } from '../../src/services/wake/pane-ops.ts'
import { wakePermit } from '../../src/services/wake/permit.ts'
import { defaultPiOps, wakePi } from '../../src/services/wake/pi.ts'
import { fakeClaudeOn } from '../support/fake-claude.ts'
import { fakePiOn } from '../support/fake-pi-program.ts'
import { fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { enterSandbox, inTerminal, registerClaude, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

// After a herdr restart a session in another profile than the default one comes back in it
// (core/resume.ts): its SessionStart hook has the reporter tell herdr `board resume …`
// (test/entrypoints/hook.test.ts), and herdr types that into the restored pane.
const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const COMMAND = ['board', 'resume', SID, '--profile', 'work']

const claudeIn = (session: string) => ({
  result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: session } } },
})

/** herdr's panes, each with the Claude session it names there. */
const panesWith = (panes: Record<string, string>) => ({
  result: {
    snapshot: {
      panes: Object.entries(panes).map(([pane_id, value]) => ({ pane_id, agent: 'claude', agent_session: { value } })),
      tabs: [],
      workspaces: [],
    },
  },
})

/**
 * The reporter as the hook starts it, to its end. Its tries come at a fiftieth of their delays
 * (adapters/pacing.ts): the fake herdr answers at once, and what counts is their order.
 */
async function report(box: Sandbox, command = COMMAND): Promise<void> {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/resume-report.ts'), 'w1:p1', SID, ...command], {
    cwd: root,
    env: { ...box.env, BOARD_TEST_PACE: '0.02' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(await proc.exited).toBe(0)
}

test('the reporter waits until herdr holds the session in the pane, then reports once', async () => {
  const box = await sandbox()
  registerClaude(join(box.env.HOME as string, '.claude'), SID)
  box.state({
    'agent get': { seq: [{ result: { agent: null } }, claudeIn(SID)] },
    'api snapshot': panesWith({ 'w1:p1': SID, 'w1:p2': OTHER }),
    'pane report-agent-session': { result: null },
  })
  const before = Date.now()
  await report(box)
  const calls = box.calls()
  expect(calls.slice(0, 3)).toEqual([
    ['agent', 'get', 'w1:p1'],
    ['agent', 'get', 'w1:p1'],
    ['api', 'snapshot'],
  ])
  expect(calls).toHaveLength(4)
  const sent = calls[3] ?? []
  expect(sent.slice(0, 7)).toEqual([
    'pane',
    'report-agent-session',
    'w1:p1',
    '--source',
    'herdr:claude',
    '--agent',
    'claude',
  ])
  // Newer than herdr's own report, which its hook made at the start, in the hook's unit (#1511).
  expect(sent[7]).toBe('--seq')
  expect(Number(sent[8])).toBeGreaterThan(reportSeq(before))
  expect(Number(sent[8])).toBeLessThanOrEqual(reportSeq())
  expect(sent.slice(9)).toEqual(['--agent-session-id', SID, '--', ...COMMAND])
})

test('#1511 a report is as of when herdr named the session: one that starts before it goes has the greater seq', async () => {
  const box = await sandbox()
  registerClaude(join(box.env.HOME as string, '.claude'), SID)
  const gate = join(box.dir, 'answer')
  box.state({
    'agent get': claudeIn(SID),
    'api snapshot': { ...panesWith({ 'w1:p1': SID }), waitFor: gate },
    'pane report-agent-session': { result: null },
  })
  const before = Date.now()
  const done = report(box)
  await until(() => box.calls().some(c => c[1] === 'snapshot'), 8000)
  const cleared = Date.now()
  writeFileSync(gate, '')
  await done
  const seq = Number(box.calls().at(-1)?.[8])
  expect(seq).toBeGreaterThan(reportSeq(before))
  expect(seq).toBeLessThanOrEqual(reportSeq(cleared))
})

test('#1496 a session herdr names in a pane while it does not run gives the pane no resume command', async () => {
  const box = await sandbox()
  // `claude --resume <id>` from an agent's shell: OTHER is what runs in the pane.
  const claude = join(box.env.HOME as string, '.claude')
  registerClaude(claude, OTHER)
  box.state({ 'agent get': claudeIn(SID), 'pane report-agent-session': { result: null } })
  await report(box)
  // With -p it runs while it answers, but not in the pane.
  registerClaude(claude, SID, { pid: process.ppid, entrypoint: 'sdk-cli' })
  await report(box)
  expect(new Set(box.calls().map(c => c.slice(0, 2).join(' ')))).toEqual(new Set(['agent get']))
  // It runs, in a pane of its own.
  registerClaude(claude, SID, { pid: process.ppid })
  box.state({
    'agent get': claudeIn(SID),
    'api snapshot': panesWith({ 'w1:p1': SID, 'w1:p2': SID }),
    'pane report-agent-session': { result: null },
  })
  await report(box)
  expect(box.calls().filter(c => c[1] === 'report-agent-session')).toEqual([])
})

test('#1795 a Codex session is reported once herdr holds it, never from a pane that shares its id', async () => {
  const box = await sandbox()
  const codexIn = (value: string) => ({ result: { agent: { agent: 'codex', agent_session: { value } } } })
  const codexPanes = (...ids: string[]) => ({
    result: {
      snapshot: {
        panes: ids.map(pane_id => ({ pane_id, agent: 'codex', agent_session: { value: SID } })),
        tabs: [],
        workspaces: [],
      },
    },
  })
  const command = ['board', 'resume', '--codex', SID]
  const sent = () => box.calls().filter(c => c[1] === 'report-agent-session')
  // Claude holds the pane (a `codex exec` in its shell), then herdr names the session in another pane too.
  box.state({ 'agent get': claudeIn(SID), 'pane report-agent-session': { result: null } })
  await report(box, command)
  box.state({
    'agent get': codexIn(SID),
    'api snapshot': codexPanes('w1:p1', 'w1:p2'),
    'pane report-agent-session': { result: null },
  })
  await report(box, command)
  expect(sent()).toEqual([])
  box.state({
    // No session yet, then the one before a `/new`, then this one.
    'agent get': { seq: [{ result: { agent: { agent: 'codex' } } }, codexIn(OTHER), codexIn(SID)] },
    'pane process-info': { result: { process_info: { shell_pid: 1, foreground_processes: [] } } },
    'api snapshot': codexPanes('w1:p1'),
    'pane report-agent-session': { result: null },
  })
  await report(box, command)
  expect(sent()).toHaveLength(1)
  expect(sent()[0]?.slice(3, 7)).toEqual(['--source', 'herdr:codex', '--agent', 'codex'])
  expect(sent()[0]?.slice(9)).toEqual(['--agent-session-id', SID, '--', ...command])
})

test('the reporter tries again when herdr refuses, and says nothing once another session has the pane', async () => {
  const box = await sandbox()
  registerClaude(join(box.env.HOME as string, '.claude'), SID)
  box.state({
    'agent get': { seq: [claudeIn(SID), claudeIn(OTHER)] },
    'api snapshot': panesWith({ 'w1:p1': SID }),
    'pane report-agent-session': {
      error: 'resume_argv requires the reporter to hold the pane',
      code: 'resume_not_accepted',
    },
  })
  await report(box)
  // A /clear since: the pane's session is another one, which this command would not resume.
  expect(box.calls().map(c => c.slice(0, 2).join(' '))).toEqual([
    'agent get',
    'api snapshot',
    'pane report-agent-session',
    'agent get',
  ])
})

/** The board's config and a fake `claude` on PATH; `board resume` as herdr types it into a restored pane. */
function setUp(box: Sandbox, config: Record<string, unknown> = {}): { bin: string; log: string; work: string } {
  const home = box.env.USERPROFILE as string
  const work = join(home, '.claude-work')
  for (const dir of [join(home, '.claude'), work]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), '{}')
  }
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ language: 'en', port: 9, ...config }))
  const bin = join(box.dir, 'bin')
  fakeClaudeOn(bin)
  return { bin, log: join(box.dir, 'claude.json'), work }
}

function putCard(box: Sandbox, key: string, card: Record<string, unknown>): void {
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${key}.json`), JSON.stringify({ key, ...card }))
}

async function boardResume(
  box: Sandbox,
  args: string[],
  { bin, log }: { bin: string; log: string },
  env: Record<string, string> = {},
  cwd: string = box.dir,
  terminal = inTerminal,
): Promise<{
  code: number
  out: string
  pid: number
  claude: { args: string[]; configDir: string | null; cwd: string; pid?: number; ppid?: number } | null
}> {
  const proc = Bun.spawn([process.execPath, ...terminal, join(root, 'src/entrypoints/cli.ts'), 'resume', ...args], {
    cwd,
    env: { ...box.env, PATH: `${bin}${delimiter}${box.env.PATH}`, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_EXIT: '7', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const claude = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : null
  return { code, out: `${stdout}${stderr}`.trim(), pid: proc.pid, claude }
}

test('#1689 only the board can resume a closed sleeper once in its shell', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const work = join(box.env.USERPROFILE as string, '.claude-work')
  const s = setUp(box, { profiles: [{ id: 'work', dir: work, closed: true }] })
  putCard(box, OTHER, { profile: 'work', profileDir: work })
  putCard(box, SID, { profile: 'work', profileDir: work })
  const pane = 'w1:p1'
  const env = { HERDR_PANE_ID: pane, CLAUDE_CONFIG_DIR: work }
  const args = [SID, '--profile', 'work']
  const denied = 'board: board resume: not available to sessions of this profile'
  const hint = `${denied}. Use Wake on its card.`
  const shell = (pid: number) =>
    box.state({
      'pane process-info': { result: { process_info: { shell_pid: pid } } },
      'agent get': { result: { agent: null } },
    })
  const io = fakeWakeHerdr({ panes: [{ pane_id: pane }] })
  shell(process.pid)
  expect((await boardResume(box, args, s, env)).out).toBe(hint)
  io.run = async (at, line) => {
    expect([at, line]).toEqual([pane, COMMAND.join(' ')])
    // An agent cannot use the pending wake even when it knows the exact line and pane.
    registerClaude(work, OTHER)
    for (const words of [
      [OTHER, '--profile', 'work'],
      args,
      ['b9b314a7-650b-4325-923d-c862da9c94cd', '--profile', 'default'],
    ])
      expect((await boardResume(box, words, s, { ...env, CLAUDE_CODE_SESSION_ID: OTHER })).out).toBe(denied)
    expect((await boardResume(box, args, s, { HERDR_PANE_ID: pane })).out).toBe(denied)
    rmSync(join(work, 'sessions', `${process.pid}.json`))
    expect((await boardResume(box, args, s, { ...env, HERDR_PANE_ID: 'w1:p2' })).out).toBe(hint)
    for (const wrong of [
      [SID, '--profile', 'default'],
      ['--codex', SID],
      [OTHER, '--profile', 'work'],
      [...args, '--idle'],
    ])
      expect((await boardResume(box, wrong, s, env)).out).toBe(hint)
    expect((await boardResume(box, args, s, env, box.dir, [])).out).toBe(hint)
    shell(7)
    expect((await boardResume(box, args, s, env)).out).toBe(hint)
    shell(process.pid)
    const result = await boardResume(box, args, s, env)
    expect(result.out).toBe('')
    expect(result.claude).toMatchObject({ args: ['--resume', SID], configDir: work })
    expect((await boardResume(box, args, s, env)).out).toBe(hint)
    Object.assign(io.panes[0] ?? {}, { agent: 'claude', agent_status: 'idle' })
  }
  const opts = { timeoutMs: 5000, closedProfiles: true }
  expect(await wakeInPane(io, { pane, session: SID, profile: 'work' }, opts)).toEqual({ ok: true })
})

for (const pane of ['', 'w1:p1'])
  test(`#1689 broken config on an open board resumes with defaults ${pane ? 'in a pane' : 'outside herdr'}`, async () => {
    const box = await sandbox()
    enterSandbox(box)
    const s = setUp(box)
    writeFileSync(configFile(), '{')
    box.state({ 'agent get': { result: { agent: null } } })
    const r = await boardResume(box, [SID], s, pane ? { HERDR_PANE_ID: pane } : {})
    expect(r.code, r.out).toBe(7)
    expect(r.claude?.args).toEqual(['--resume', SID])
    expect(box.calls()).toEqual(pane ? [['agent', 'get', pane]] : [])
  })

test('#1689 broken config with a remembered closed profile restricts only its own callers', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const home = box.env.USERPROFILE as string
  const work = join(home, '.claude-work')
  const s = setUp(box, { profiles: [{ id: 'work', dir: work, closed: true }] })
  readProfilesConfig()
  writeFileSync(configFile(), '{')
  const pane = 'w1:p1'
  const env = { HERDR_PANE_ID: pane, BOARD_TEST_PACE: '0.02' }
  box.state({ 'api snapshot': panesWith({}), 'agent get': { result: { agent: null } } })
  const blocked = await boardResume(box, [SID], s, { ...env, CLAUDE_CONFIG_DIR: work })
  expect(blocked.code).toBe(1)
  expect(blocked.out).toContain('could not verify')
  expect(blocked.claude).toBeNull()
  const open = await boardResume(box, [SID], s, { ...env, CLAUDE_CONFIG_DIR: join(home, '.claude') })
  expect(open.code, open.out).toBe(7)
  expect(open.claude?.args).toEqual(['--resume', SID])
})

test('#1689 a verified closed wake uses launch settings recovered after a partial write', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const work = join(box.env.USERPROFILE as string, '.claude-work')
  const s = setUp(box, { profiles: [{ id: 'work', dir: work, closed: true, args: ['--verbose'] }] })
  readProfilesConfig()
  const original = readFileSync(configFile(), 'utf8')
  writeFileSync(configFile(), '{')
  const pane = 'w1:p1'
  const gate = join(box.dir, 'config-ready')
  box.state({
    'api snapshot': { ...panesWith({}), waitFor: gate },
    'pane process-info': { result: { process_info: { shell_pid: process.pid } } },
    'agent get': { result: { agent: null } },
  })
  using permit = wakePermit(COMMAND.join(' '), 120_000)
  await permit.arm(fakeWakeHerdr({ panes: [{ pane_id: pane }] }), pane)
  const pending = boardResume(box, COMMAND.slice(2), s, {
    HERDR_PANE_ID: pane,
    CLAUDE_CONFIG_DIR: work,
    BOARD_TEST_PACE: '0.02',
  })
  await until(() => box.calls().some(c => c[1] === 'snapshot'))
  writeFileSync(configFile(), original)
  writeFileSync(gate, '')
  const r = await pending
  expect(r.code, r.out).toBe(7)
  expect(r.claude?.args).toEqual(['--verbose', '--resume', SID])
})

test('#1689 a pending wake retries missing evidence and never starts on an unknown answer', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const work = join(box.env.USERPROFILE as string, '.claude-work')
  const s = setUp(box, { profiles: [{ id: 'work', dir: work, closed: true }] })
  const pane = 'w1:p1'
  const io = fakeWakeHerdr({ panes: [{ pane_id: pane }] })
  const env = { CLAUDE_CONFIG_DIR: work, HERDR_PANE_ID: pane, BOARD_TEST_PACE: '0.02' }
  const shell = { result: { process_info: { shell_pid: process.pid, foreground_processes: [] } } }
  const missing = { result: { process_info: {} } }
  const run = () => boardResume(box, COMMAND.slice(2), s, env)
  const checkUnknown = async () => {
    const r = await run()
    expect(r.code).toBe(1)
    expect(r.out).toContain('could not verify')
    expect(r.out).not.toContain('not available to sessions of this profile')
    expect(r.claude).toBeNull()
  }
  using permit = wakePermit(COMMAND.join(' '), 120_000)
  await permit.arm(io, pane)
  box.state({ 'pane process-info': missing })
  await checkUnknown()
  expect(box.calls().filter(c => c[1] === 'process-info').length).toBeGreaterThan(1)
  const cfg = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  const original = readFileSync(cfg, 'utf8')
  writeFileSync(cfg, '{')
  box.state({ 'pane process-info': shell })
  await checkUnknown()
  writeFileSync(cfg, original)
  box.state({
    'pane process-info': { seq: [{ error: 'not ready' }, missing, shell] },
    'agent get': { result: { agent: null } },
  })
  const before = box.calls().length
  const r = await run()
  expect(r.code, r.out).toBe(7)
  expect(r.claude?.configDir).toBe(work)
  expect(
    box
      .calls()
      .slice(before)
      .filter(c => c[1] === 'process-info'),
  ).toHaveLength(3)
  expect((await run()).out).toContain('Use Wake on its card')
})

test('#1689 herdr restore without a profile env: an empty shell passes, a closed card still needs Wake', async () => {
  const box = await sandbox()
  const work = join(box.env.USERPROFILE as string, '.claude-work')
  const s = setUp(box, { profiles: [{ id: 'work', dir: work, closed: true }] })
  putCard(box, SID, { profile: 'work', profileDir: work })
  const env = { HERDR_PANE_ID: 'w1:p1' }
  box.state({ 'api snapshot': panesWith({ 'w1:p1': SID }) })
  const refused = await boardResume(box, COMMAND.slice(2), s, env)
  expect(refused.out).toContain('Use Wake on its card')
  expect(refused.claude).toBeNull()
  box.state({ 'api snapshot': panesWith({}) })
  expect((await boardResume(box, COMMAND.slice(2), s, env)).claude?.configDir).toBe(work)
})

for (const agent of ['codex', 'pi', 'agy'] as const)
  test(`#1689 a board wake into a new tab runs ${agent} from a closed shell`, async () => {
    const box = await sandbox()
    enterSandbox(box)
    const home = box.env.HOME as string
    const work = join(home, '.claude-work')
    const fake = join(box.dir, 'agent.ts')
    writeFileSync(fake, "console.log(process.argv.slice(2).join(' '))")
    const codexHome = join(home, '.codex')
    const s = setUp(box, {
      profiles: [{ id: 'work', dir: work, closed: true }],
      codexHome,
      launch: { codex: [process.execPath, fake], agy: ['claude'] },
    })
    const dir =
      agent === 'pi'
        ? join(home, '.pi', 'agent', 'sessions', '--project--')
        : agent === 'codex'
          ? join(codexHome, 'sessions', '2026', '01', '01')
          : join(home, 'conversations')
    mkdirSync(dir, { recursive: true })
    const file = join(
      dir,
      agent === 'pi'
        ? `2026-01-01_${SID}.jsonl`
        : agent === 'codex'
          ? `rollout-2026-01-01T00-00-00-${SID}.jsonl`
          : `${SID}.db`,
    )
    writeFileSync(
      file,
      agent === 'agy' ? '' : `${JSON.stringify({ type: 'session_meta', payload: { id: SID, cwd: home } })}\n`,
    )
    if (agent === 'pi') fakePiOn(s.bin)
    const pane = 'w1:p2'
    const io = fakeWakeHerdr({ workspaces: [{ workspace_id: 'w1' }] })
    const snap = await io.snapshot()
    const newTab = async () => {
      io.panes.push({ pane_id: pane })
      return pane
    }
    const sleeper = {
      session: agent === 'pi' ? file : SID,
      pane: 'w1:p1',
      name: 'Test',
      cwd: home,
      workspace: 'w1',
      argv: [],
      slept_at: 1,
    }
    box.state({
      'pane process-info': { result: { process_info: { shell_pid: process.pid } } },
      'agent get': { result: { agent: null } },
    })
    io.run = async (at, line) => {
      expect([at, line]).toEqual([pane, `board resume --${agent} ${SID}`])
      const result = await boardResume(box, line.split(' ').slice(2), s, {
        CLAUDE_CONFIG_DIR: work,
        HERDR_PANE_ID: pane,
        ANTIGRAVITY_APP_DATA_DIR: home,
        FAKE_PI_LOG: s.log,
      })
      // For agy, launch.agy points to the same argv recorder as the Claude tests above.
      expect(result.code, result.out).toBe(agent === 'agy' ? 7 : 0)
      if (agent === 'codex') expect(result.out).toContain(`resume ${SID}`)
      else expect(result.claude?.args).toEqual(agent === 'pi' ? ['--session', file] : ['--conversation', SID])
      Object.assign(io.panes[0] ?? {}, { agent, agent_status: 'idle', agent_session: { value: sleeper.session } })
    }
    const opts = { timeoutMs: 5000, closedProfiles: true }
    const result =
      agent === 'pi'
        ? await wakePi({ ...defaultPiOps(io), newTab }, sleeper, snap, opts)
        : await wakeAgy(
            { ...(agent === 'codex' ? defaultCodexOps(io) : defaultAgyOps(io)), hasConversation: () => true, newTab },
            sleeper,
            snap,
            opts,
          )
    expect(result).toEqual({ ok: true, pane })
  })

test('board resume: Claude in the profile the card names, with launch.claude and the profile’s args', async () => {
  const box = await sandbox()
  const s = setUp(box, {
    launch: { claude: ['claude', '--allow-dangerously-skip-permissions'] },
    profiles: [
      { id: 'work', title: 'Work', dir: join(box.env.USERPROFILE as string, '.claude-work'), args: ['--verbose'] },
    ],
  })
  putCard(box, SID, { profile: 'work', profileDir: s.work })
  // The restored shell's env: the default profile, as the owner's .bashrc exports it.
  const r = await boardResume(box, [SID, '--profile', 'work'], s, {
    CLAUDE_CONFIG_DIR: join(box.env.USERPROFILE as string, '.claude'),
  })
  // Claude's exit code is board resume's.
  expect(r.code).toBe(7)
  expect(r.claude).toMatchObject({
    args: ['--allow-dangerously-skip-permissions', '--verbose', '--resume', SID],
    configDir: s.work,
  })
  expect(box.calls()).toEqual([])
})

test('board resume: no card, the profile named; neither, the env as it is', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const named = await boardResume(box, [SID, '--profile', 'work'], s)
  expect(named.code).toBe(7)
  expect(named.claude?.args).toEqual(['--resume', SID])
  expect(named.claude?.configDir).toBe(s.work)
  const none = await boardResume(box, [SID], s)
  expect(none.claude?.configDir).toBeNull()
})

test('#1207 board resume hands the terminal to Claude: no bun stays as its parent (Linux, macOS)', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const r = await boardResume(box, [SID, '--profile', 'work'], s, { FAKE_CLAUDE_PIDS: '1' })
  // Claude's exit code is board resume's, its arguments and profile as before.
  expect(r.code).toBe(7)
  expect(r.claude).toMatchObject({ args: ['--resume', SID], configDir: s.work })
  if (process.platform === 'win32') {
    // No exec on Windows: Claude runs as a child, under the bun that runs board resume.
    expect(r.claude?.pid).not.toBe(r.pid)
    return
  }
  // The fake claude is the process the test started (it took bun's place), and its parent is the test.
  expect(r.claude?.pid).toBe(r.pid)
  expect(r.claude?.ppid).toBe(process.pid)
  expect(box.calls()).toEqual([])
})

test.skipIf(process.platform === 'win32')(
  '#1207 after the handover the session is found as before: the agent right under the pane’s shell, its registration live, a bare shell once it exits',
  async () => {
    const box = await sandbox()
    const s = setUp(box)
    const hold = join(box.dir, 'let-go')
    // The pane's shell: board resume typed as a command, the shell still there after it (read).
    const shell = Bun.spawn(
      [
        '/bin/sh',
        '-c',
        '"$0" "$@"; read _',
        process.execPath,
        ...inTerminal,
        join(root, 'src/entrypoints/cli.ts'),
        'resume',
        SID,
        '--profile',
        'work',
      ],
      {
        cwd: box.dir,
        env: {
          ...box.env,
          PATH: `${s.bin}${delimiter}${box.env.PATH}`,
          FAKE_CLAUDE_LOG: s.log,
          FAKE_CLAUDE_PIDS: '1',
          FAKE_CLAUDE_REGISTER: '1',
          FAKE_CLAUDE_HOLD: hold,
        },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )
    try {
      // Until the log is there whole (it is written after the file is opened).
      const logged = (): { pid: number; ppid: number } | null => {
        try {
          return JSON.parse(readFileSync(s.log, 'utf8'))
        } catch {
          return null
        }
      }
      await until(() => logged() !== null, 10_000)
      const claude = logged() as { pid: number; ppid: number }
      const running = (await memoryTable()) ?? []
      // What finds a session by its pane's processes (wake on a restored pane, board doctor, a tab
      // spawn-agent may close): the agent itself is the shell's one child, no bun between them.
      expect(claude.ppid).toBe(shell.pid)
      expect(running.filter(r => r.ppid === shell.pid).map(r => r.pid)).toEqual([claude.pid])
      expect(nothingUnder(running, shell.pid)).toBe(false)
      expect(bareShell(running, shell.pid)).toBe(false)
      expect(treeBytes(running, shell.pid)).toBeGreaterThan(running.find(r => r.pid === shell.pid)?.bytes ?? 0)
      const args = Bun.spawnSync(['ps', '-o', 'args=', '-p', String(claude.pid)]).stdout.toString()
      expect(args).not.toContain('cli.ts')
      // Claude Code's own registration names that process: the board and wake find the session live.
      expect(createClaudeHome(s.work).liveSessions().get(SID)?.pid).toBe(claude.pid)

      // It exits: the pane is its bare shell again (wake's exited-session look), the registration dead.
      writeFileSync(hold, '')
      await until(async () => nothingUnder((await memoryTable()) ?? [], shell.pid) === true, 10_000)
      expect(bareShell((await memoryTable()) ?? [], shell.pid)).toBe(true)
      expect(createClaudeHome(s.work).liveSessions().has(SID)).toBe(false)
    } finally {
      writeFileSync(hold, '')
      shell.stdin.end()
      await shell.exited
    }
  },
)

test('board resume refuses what is not a session id, and says so', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const r = await boardResume(box, ['nope'], s)
  expect(r.code).toBe(1)
  expect(r.out).toMatch(/^board: "nope" is not a session id/)
  expect(r.claude).toBeNull()
})

// An agent that runs `board resume` from its own shell (#1496): Claude would end at once there, its
// start hooks run by then with the agent's HERDR_PANE_ID.
const INSTEAD = `Use spawn-agent --resume ${SID} --name "<name>" --cwd "<folder>"`

test('#1496 board resume without a terminal starts nothing, asks herdr nothing and names spawn-agent --resume', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const r = await boardResume(box, [SID], s, { HERDR_PANE_ID: 'w1:p1' }, box.dir, [])
  expect(r.code).toBe(1)
  expect(r.out).toBe(`board: board resume needs a terminal to run the session in, nothing was started. ${INSTEAD}`)
  expect(r.claude).toBeNull()
  expect(box.calls()).toEqual([])
  // The other agents' too; spawn-agent resumes no pi and no Codex session.
  const agy = await boardResume(box, ['--agy', SID], s, {}, box.dir, [])
  expect([agy.code, agy.out.split('Use ')[1]]).toEqual([
    1,
    `spawn-agent --agent agy --resume ${SID} --name "<name>" --cwd "<folder>"`,
  ])
  for (const kind of ['--pi', '--codex']) {
    const other = await boardResume(box, [kind, SID], s, {}, box.dir, [])
    expect([other.code, other.out]).toEqual([
      1,
      expect.stringMatching(/^board: board resume needs a terminal .* board send/),
    ])
  }
})

test('#1496 board resume in a pane where another session still runs starts nothing and says whose it is', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const pane = { HERDR_PANE_ID: 'w1:p1' }
  // In whichever profile it runs.
  registerClaude(s.work, OTHER)
  box.state({ 'agent get': claudeIn(OTHER) })
  const r = await boardResume(box, [SID], s, pane)
  expect(r.code).toBe(1)
  expect(r.out).toBe(`board: ${OTHER.slice(0, 8)} still runs in this pane (w1:p1), nothing was started. ${INSTEAD}`)
  expect(r.claude).toBeNull()
  expect(box.calls()).toEqual([['agent', 'get', 'w1:p1']])
  // Codex keeps no registry: it runs while something else than this command is in front.
  const codex = { agent: 'codex', agent_status: 'working', agent_session: { value: OTHER } }
  const front = (foreground_processes: unknown[]) => ({
    'agent get': { result: { agent: codex } },
    'pane process-info': { result: { process_info: { shell_pid: 7, foreground_processes } } },
  })
  box.state(front([{ pid: 8, argv: ['codex'] }]))
  expect((await boardResume(box, [SID], s, pane)).out).toStartWith('board: a session of codex still runs in this pane')
  // This command in front of the shell (its parent here): the agent herdr names has ended.
  box.state(front([{ pid: 7 }, { pid: process.pid, argv: ['board'] }]))
  expect((await boardResume(box, [SID], s, pane)).code).toBe(7)
})

test('#1496 a pane that is free resumes as before: its session ended, the same one, none, or herdr silent', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const gone = Bun.spawnSync([process.execPath, '-e', ''])
  registerClaude(s.work, OTHER, { pid: gone.pid })
  registerClaude(join(box.env.USERPROFILE as string, '.claude'), SID)
  for (const [what, state] of [
    ['a wake into a pane whose Claude has just ended', { 'agent get': claudeIn(OTHER) }],
    ['a pane herdr restored with this session', { 'agent get': claudeIn(SID) }],
    ['a shell', { 'agent get': { result: { agent: null } } }],
    ['herdr does not know the pane', { 'agent get': { error: 'pane not found', code: 'pane_not_found' } }],
  ] as const) {
    rmSync(s.log, { force: true })
    box.state(state)
    const r = await boardResume(box, [SID], s, { HERDR_PANE_ID: 'w1:p1' })
    expect([what, r.code, r.out, r.claude?.args]).toEqual([what, 7, '', ['--resume', SID]])
  }
})

// Which folder Claude resumes in (spec call 29): herdr restores a pane in its folder, where the
// session's transcript is; a wake may type `board resume` into a pane in another folder.

/** The session's transcript under the profile's projects/<folder>, its first line recording `cwd`. */
function putTranscript(profileDir: string, folder: string, session: string, cwd: string): void {
  const dir = join(profileDir, 'projects', folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${session}.jsonl`), `${JSON.stringify({ cwd })}\n{"type":"user"}\n`)
}

/** `board resume` started in `cwd`; what Claude saw, never a log left from an earlier run. */
function resumeIn(
  box: Sandbox,
  s: { bin: string; log: string },
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  rmSync(s.log, { force: true })
  return boardResume(box, args, s, env, cwd)
}

test('#1353 wake, restart and restore leave [1m] out of the shell and pass it to Claude as one word', async () => {
  const box = await sandbox()
  const home = box.env.USERPROFILE as string
  const project = join(box.dir, 'Проект 50%')
  mkdirSync(project)
  const s = setUp(box, { node: { id: 'target', workRoot: project, folders: 'strict' } })
  const settings = join(s.work, 'settings.json')
  const original = '{"model":"opus[1m]","keep":true}\n'
  writeFileSync(settings, original)
  writeFileSync(join(home, '.claude', 'settings.json'), '{"model":"opus"}')
  putCard(box, SID, { profileDir: s.work, modelWant: 'sonnet' })
  putTranscript(s.work, projectFolderName(project), SID, project)
  const context = join(box.cards, '..', 'context')
  mkdirSync(context, { recursive: true })
  const status = join(context, `${SID}.json`)
  writeFileSync(status, '{"model":"Opus 5.5"}')

  // A scheduled restart wakes through the same lineFor as a direct wake.
  const wake = lineFor(SID, 'work')
  const restore = resumeCommand({
    event: 'SessionStart',
    session: SID,
    env: { HERDR_ENV: '1' },
    home,
    dir: s.work,
    profiles: [{ id: 'work', dir: s.work, title: 'Work', color: '#888888', hidden: false }],
  })
  expect(wake).toEqual({ line: COMMAND.join(' ') })
  expect(restore).toEqual(COMMAND)
  if (!('line' in wake) || !restore) throw new Error('missing resume command')
  const commands = [
    [wake.line.split(' '), home],
    [restore, project],
  ] as const
  for (const [command, cwd] of commands) {
    const r = await resumeIn(box, s, command.slice(2), cwd)
    expect(r.code, r.out).toBe(7)
    expect(r.claude?.args).toEqual(['--model', 'opus[1m]', '--resume', SID])
    expect(r.claude?.configDir).toBe(s.work)
    expect(realpathSync(r.claude?.cwd ?? '')).toBe(realpathSync(project))
  }
  writeFileSync(status, '{"model":"Sonnet 5","size":1000000}')
  const changed = await resumeIn(box, s, [SID, '--profile', 'default'], home)
  expect(changed.claude?.args).toEqual(['--model', 'sonnet', '--resume', SID])
  expect(changed.claude?.configDir).toBe(s.work)
  expect(readFileSync(settings, 'utf8')).toBe(original)
  expect(box.calls()).toEqual([])
})

test('#1353 a transcript supplies the family without a status line, even with missing or broken settings', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const settings = join(s.work, 'settings.json')
  rmSync(settings)
  const folder = join(s.work, 'projects', projectFolderName(box.dir))
  mkdirSync(folder, { recursive: true })
  const message = { model: 'claude-sonnet-5-5[1m]', content: [] }
  writeFileSync(join(folder, `${SID}.jsonl`), JSON.stringify({ type: 'assistant', message }))
  const run = async (...extra: string[]) => (await resumeIn(box, s, [SID, ...extra], box.dir)).claude?.args
  putCard(box, SID, { profileDir: s.work })
  expect(await run()).toEqual(['--model', 'sonnet[1m]', '--resume', SID])
  expect(existsSync(settings)).toBe(false)
  writeFileSync(settings, '{')
  expect(await run()).toEqual(['--model', 'sonnet[1m]', '--resume', SID])
  expect(readFileSync(settings, 'utf8')).toBe('{')
  putCard(box, SID, { profileDir: s.work, modelWant: 'claude-sonnet-5-5' })
  expect(await run()).toEqual(['--model', 'claude-sonnet-5-5', '--resume', SID])
  expect(await run('--model', 'haiku')).toEqual(['--model', 'haiku', '--resume', SID])
})

test("#1178 the first start of a session a move writes: the model asked for comes from the move's record, [1m] too; its card, once there, decides", async () => {
  const box = await sandbox()
  const s = setUp(box)
  putTranscript(s.work, projectFolderName(box.dir), SID, box.dir)
  const dir = join(box.cards, '..', 'switches')
  mkdirSync(dir, { recursive: true })
  const move = (key: string, target: Record<string, unknown>) =>
    writeFileSync(
      join(dir, `${key}.json`),
      JSON.stringify({ v: 1, pid: 0, phase: 'starting', key, pane: '', log: '', source: { session: key }, target }),
    )
  const run = async () => (await resumeIn(box, s, [SID, '--profile', 'work'], box.dir)).claude?.args
  move('a', { session: OTHER, want: 'claude-haiku-4-5' })
  expect(await run()).toEqual(['--resume', SID])
  move('b', { session: SID, want: 'claude-opus-4-6[1m]' })
  expect(await run()).toEqual(['--model', 'claude-opus-4-6[1m]', '--resume', SID])
  putCard(box, SID, { profileDir: s.work })
  expect(await run()).toEqual(['--resume', SID])
})

test('#1353 other agents keep their own resume commands', () => {
  expect(lineFor('pane-w1:p1', 'work')).toHaveProperty('error')
  expect(agyWakeLine(SID)).toBe(`board resume --agy ${SID}`)
  expect(codexWakeLine(SID)).toBe(`board resume --codex ${SID}`)
  expect(piWakeLine(`C:\\Проект 50%\\t_${SID}.jsonl`)).toBe(`board resume --pi ${SID}`)
})

test('board resume stays in the pane’s folder when the transcript is there (a restored pane)', async () => {
  const box = await sandbox()
  const s = setUp(box)
  putTranscript(s.work, projectFolderName(box.dir), SID, box.dir)
  const r = await resumeIn(box, s, [SID, '--profile', 'work'], box.dir)
  expect(r.code).toBe(7)
  expect(r.claude).toEqual({ args: ['--resume', SID], configDir: s.work, cwd: realpathSync(box.dir) })
  // Nothing printed, herdr asked nothing.
  expect(r.out).toBe('')
  expect(box.calls()).toEqual([])
})

test('in a folder that is not the project, it goes to the folder the transcript recorded', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const home = box.env.USERPROFILE as string
  // A Windows path on Windows; other alphabets, spaces and `%` everywhere.
  for (const project of [join(box.dir, 'Проект x 50%'), join(box.dir, 'a b')]) {
    mkdirSync(project, { recursive: true })
    const session = randomUUID()
    putTranscript(s.work, projectFolderName(project), session, project)
    const r = await resumeIn(box, s, [session, '--profile', 'work'], home)
    expect(r.code).toBe(7)
    expect(r.claude).toEqual({ args: ['--resume', session], configDir: s.work, cwd: realpathSync(project) })
    expect(r.out).toBe('')
  }
  expect(box.calls()).toEqual([])
})

test('a session moved here from another computer goes to its folder here, the other one there or not (#689)', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const home = box.env.USERPROFILE as string
  const here = join(box.dir, 'Проект x 50%')
  const same = join(box.dir, 'atlas')
  for (const dir of [here, same]) mkdirSync(dir, { recursive: true })
  for (const source of ['C:\\Work\\atlas', '/srv/no-such/atlas', same]) {
    const session = randomUUID()
    const dir = join(s.work, 'projects', projectFolderName(here))
    mkdirSync(dir, { recursive: true })
    const lines = [{ cwd: source }, { type: 'user' }, { type: 'user', cwd: here }]
    writeFileSync(join(dir, `${session}.jsonl`), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    const r = await resumeIn(box, s, [session, '--profile', 'work'], home)
    expect(r.code).toBe(7)
    expect([source, r.claude]).toEqual([
      source,
      { args: ['--resume', session], configDir: s.work, cwd: realpathSync(here) },
    ])
  }
  expect(box.calls()).toEqual([])
})

test('found nowhere, or that folder gone: the current folder, as today', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const home = box.env.USERPROFILE as string
  const stays = async (session: string): Promise<void> => {
    const r = await resumeIn(box, s, [session, '--profile', 'work'], home)
    expect(r.code).toBe(7)
    expect(r.claude).toEqual({ args: ['--resume', session], configDir: s.work, cwd: realpathSync(home) })
  }
  // No transcript at all.
  await stays(SID)
  // The folder it recorded is gone.
  const gone = randomUUID()
  putTranscript(s.work, projectFolderName(join(box.dir, 'gone')), gone, join(box.dir, 'gone'))
  await stays(gone)
  // It recorded no folder.
  const blank = randomUUID()
  mkdirSync(join(s.work, 'projects', 'x'), { recursive: true })
  writeFileSync(join(s.work, 'projects', 'x', `${blank}.jsonl`), '{"type":"user"}\n')
  await stays(blank)
  // Only in another profile than the session's: not this session's transcript.
  const elsewhere = randomUUID()
  const project = join(box.dir, 'project')
  mkdirSync(project)
  putTranscript(join(home, '.claude'), projectFolderName(project), elsewhere, project)
  await stays(elsewhere)
  expect(box.calls()).toEqual([])
})

test('the same in every profile: the default one, Work, and a listed profile with spaces and Cyrillic in its folder', async () => {
  const box = await sandbox()
  const home = box.env.USERPROFILE as string
  const listed = join(box.dir, 'Иван Петров', '.claude-work 100%')
  mkdirSync(listed, { recursive: true })
  writeFileSync(join(listed, 'settings.json'), '{}')
  const s = setUp(box, { profiles: [{ id: 'ivan', title: 'Иван', dir: listed }] })
  const project = join(box.dir, 'Проект x 50%')
  mkdirSync(project)
  const profiles: [id: string, dir: string, configDir: string | null][] = [
    ['default', join(home, '.claude'), null],
    ['work', s.work, s.work],
    ['ivan', listed, listed],
  ]
  for (const [id, dir, configDir] of profiles) {
    const session = randomUUID()
    putCard(box, session, { profileDir: dir })
    putTranscript(dir, projectFolderName(project), session, project)
    // The pane herdr restored, in the project: it stays.
    const here = await resumeIn(box, s, [session, '--profile', id], project)
    expect(here.claude).toEqual({ args: ['--resume', session], configDir, cwd: realpathSync(project) })
    // A pane in another folder: it goes to the project.
    const away = await resumeIn(box, s, [session, '--profile', id], home)
    expect(away.code).toBe(7)
    expect(away.claude).toEqual({ args: ['--resume', session], configDir, cwd: realpathSync(project) })
  }
  expect(box.calls()).toEqual([])
})

test('no card and no profile named: the transcript is looked for in the folder the env gives (unset: the default one)', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const home = box.env.USERPROFILE as string
  const project = join(box.dir, 'a b')
  mkdirSync(project)
  const plain = randomUUID()
  putTranscript(join(home, '.claude'), projectFolderName(project), plain, project)
  const unset = await resumeIn(box, s, [plain], home)
  expect(unset.claude).toEqual({ args: ['--resume', plain], configDir: null, cwd: realpathSync(project) })
  const work = randomUUID()
  putTranscript(s.work, projectFolderName(project), work, project)
  const set = await resumeIn(box, s, [work], home, { CLAUDE_CONFIG_DIR: s.work })
  expect(set.claude).toEqual({ args: ['--resume', work], configDir: s.work, cwd: realpathSync(project) })
  expect(box.calls()).toEqual([])
})

test('a profile folder named from the pane’s folder (a relative CLAUDE_CONFIG_DIR) keeps Claude there, as today', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const home = box.env.USERPROFILE as string
  const project = join(box.dir, 'a b')
  mkdirSync(project)
  // `.claude-work` from home is Work, where the transcript is; from the project it is no folder.
  const session = randomUUID()
  putTranscript(s.work, projectFolderName(project), session, project)
  const r = await resumeIn(box, s, [session], home, { CLAUDE_CONFIG_DIR: '.claude-work' })
  expect(r.code).toBe(7)
  expect(r.claude).toEqual({ args: ['--resume', session], configDir: '.claude-work', cwd: realpathSync(home) })
  expect(box.calls()).toEqual([])
})

test('#1145 strict Claude resume requires a recorded local folder and never starts in the caller’s folder', async () => {
  const box = await sandbox()
  const project = join(box.dir, 'Project % с пробелами')
  const s = setUp(box, { node: { id: 'target', workRoot: project, folders: 'strict' } })
  mkdirSync(project)
  const unknown = await boardResume(box, [SID], s, {}, project)
  expect(unknown.code).toBe(1)
  expect(unknown.out).toContain('working folder is unknown')
  expect(unknown.claude).toBeNull()

  const projectDir = join(box.env.USERPROFILE as string, '.claude', 'projects', projectFolderName(project))
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, `${SID}.jsonl`), `${JSON.stringify({ cwd: project, sessionId: SID })}\n`)
  const resumed = await boardResume(box, [SID], s)
  expect(resumed.code).toBe(7)
  expect(realpathSync(resumed.claude?.cwd ?? '')).toBe(realpathSync(project))
})
