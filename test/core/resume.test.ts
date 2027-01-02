import { expect, test } from 'bun:test'
import { claudeProgram } from '../../src/core/launch/spawn-args.ts'
import type { Profile } from '../../src/core/profiles.ts'
import {
  giveBackArgs,
  herdrWakeResumes,
  parseResume,
  projectFolderName,
  type ResumeFacts,
  reportArgs,
  reportSeq,
  resumeCommand,
  resumeDir,
  resumePlan,
  sessionReportArgs,
} from '../../src/core/resume.ts'

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const H = 'C:\\Users\\me'
const DEFAULT: Profile = { id: 'default', title: 'Default', dir: `${H}\\.claude`, color: 'indigo', hidden: false }
const WORK: Profile = {
  id: 'work',
  title: 'Work',
  dir: `${H}\\.claude-work`,
  color: 'teal',
  hidden: false,
  args: ['--model', 'opus'],
}
const LIST = [DEFAULT, WORK]

/** A SessionStart in herdr pane, on Windows, in `dir`. */
const start = (dir: string, more: Partial<ResumeFacts> = {}): ResumeFacts => ({
  event: 'SessionStart',
  session: SID,
  dir,
  home: H,
  platform: 'win32',
  profiles: LIST,
  env: { HERDR_ENV: '1' },
  ...more,
})

test('a session in another profile than the default one comes back through board resume in it', () => {
  expect(resumeCommand(start(WORK.dir))).toEqual(['board', 'resume', SID, '--profile', 'work'])
  // However the folder is spelled.
  expect(resumeCommand(start('c:/users/me/.claude-work/'))).toEqual(['board', 'resume', SID, '--profile', 'work'])
  // On Linux and macOS too.
  const posix = start('/home/me/.claude-work', {
    home: '/home/me',
    platform: 'linux',
    profiles: [{ ...WORK, dir: '/home/me/.claude-work' }],
  })
  expect(resumeCommand(posix)).toEqual(['board', 'resume', SID, '--profile', 'work'])
})

test('a folder with spaces, another alphabet or % never goes into the command: only the profile’s id', () => {
  const home = 'C:\\Users\\Имя Фамилия 100%'
  const work: Profile = { ...WORK, dir: `${home}\\.claude-work` }
  const facts = start(`${home}\\.claude-work`, { home, profiles: [{ ...DEFAULT, dir: `${home}\\.claude` }, work] })
  expect(resumeCommand(facts)).toEqual(['board', 'resume', SID, '--profile', 'work'])
  expect(resumeCommand({ ...facts, dir: `${home}\\.claude` })).toBeNull()
  // An id that is not a plain word (config.json can name one so) stays out; the card has the folder.
  for (const id of ['работа', 'work 2', '100%']) {
    expect(resumeCommand({ ...facts, profiles: [{ ...work, id }] })).toEqual(['board', 'resume', SID])
  }
  // A board key that is no Claude session id (a bare pane's, pi's file) gets no command.
  expect(resumeCommand({ ...facts, session: 'pane-w1:p2' })).toBeNull()
})

test('a folder no profile has: board resume finds it on the card, no --profile', () => {
  expect(resumeCommand(start('D:\\claude homes\\odd'))).toEqual(['board', 'resume', SID])
  // An id herdr would not take as a plain word stays out of the command.
  const odd: Profile = { ...WORK, id: "o'brien" }
  expect(resumeCommand(start(WORK.dir, { profiles: [DEFAULT, odd] }))).toEqual(['board', 'resume', SID])
})

test('the default folder, however spelled, is left to herdr: no command', () => {
  for (const dir of [DEFAULT.dir, `${H}\\.claude\\`, 'c:/users/me/.claude', 'C:/Users/me/.claude/']) {
    expect(resumeCommand(start(dir))).toBeNull()
  }
  expect(resumeCommand(start('/home/me/.claude', { home: '/home/me', platform: 'linux' }))).toBeNull()
})

test('with the owner’s secrets here, the default folder comes back through board resume too, for its MCP servers', () => {
  const secrets = { secrets: true }
  for (const dir of [DEFAULT.dir, 'c:/users/me/.claude/'])
    expect(resumeCommand(start(dir, secrets))).toEqual(['board', 'resume', SID])
  expect(resumeCommand(start('/home/me/.claude', { home: '/home/me', platform: 'linux', ...secrets }))).toEqual([
    'board',
    'resume',
    SID,
  ])
  // Another profile as without them.
  expect(resumeCommand(start(WORK.dir, secrets))).toEqual(['board', 'resume', SID, '--profile', 'work'])
  // A launcher of the owner's (claude-tg) without wake's Telegram router: herdr's own resume, as without them.
  expect(resumeCommand(start(DEFAULT.dir, { ...secrets, launchProgram: 'claude-tg' }))).toBeNull()
  // Not a SessionStart in herdr: none, secrets or not.
  expect(resumeCommand(start(DEFAULT.dir, { ...secrets, env: {} }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { ...secrets, agentId: 'agent-1' }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { secrets: false }))).toBeNull()
})

test('only a SessionStart of a pane’s own Claude session in herdr gets a command', () => {
  expect(resumeCommand(start(WORK.dir, { event: 'UserPromptSubmit' }))).toBeNull()
  expect(resumeCommand(start(WORK.dir, { event: undefined }))).toBeNull()
  // Outside herdr, or herdr not saying so.
  expect(resumeCommand(start(WORK.dir, { env: {} }))).toBeNull()
  expect(resumeCommand(start(WORK.dir, { env: { HERDR_ENV: '0' } }))).toBeNull()
  // A subagent's SessionStart is not the pane's session.
  expect(resumeCommand(start(WORK.dir, { agentId: 'agent-1' }))).toBeNull()
  // pi's bridge: pi reports its own resume (pi --session), never a Claude one.
  expect(resumeCommand(start(WORK.dir, { env: { HERDR_ENV: '1', PI_CODING_AGENT: 'true' } }))).toBeNull()
  // Not a Claude session id, or a folder named relative to wherever Claude runs.
  expect(resumeCommand(start(WORK.dir, { session: 'not-an-id' }))).toBeNull()
  expect(resumeCommand(start('.claude-work'))).toBeNull()
})

test('the report: herdr’s own Claude source, a newer seq, the session, then the command after --', () => {
  expect(sessionReportArgs('w1:p2', SID, 1_760_000_000_123)).toEqual([
    'pane',
    'report-agent-session',
    'w1:p2',
    '--source',
    'herdr:claude',
    '--agent',
    'claude',
    '--seq',
    '1760000000123',
    '--agent-session-id',
    SID,
  ])
  expect(reportArgs('w1:p2', SID, 1_760_000_000_123, ['board', 'resume', SID, '--profile', 'work'])).toEqual([
    'pane',
    'report-agent-session',
    'w1:p2',
    '--source',
    'herdr:claude',
    '--agent',
    'claude',
    '--seq',
    '1760000000123',
    '--agent-session-id',
    SID,
    '--',
    'board',
    'resume',
    SID,
    '--profile',
    'work',
  ])
})

test("#1511 a report's seq: the unit herdr's own hook counts in there, greater than what a pane holds in either unit", () => {
  const at = 1_760_000_000_123
  expect(reportSeq(at, 'win32')).toBe(at)
  for (const platform of ['linux', 'darwin']) {
    expect(String(reportSeq(at, platform))).toBe('1760000000123000000')
    // The hook's own (time.time_ns()) a moment before, and one the board made in milliseconds.
    for (const last of [1_760_000_000_122_999_999n, 1_760_000_000_122n])
      expect(BigInt(reportSeq(at, platform))).toBeGreaterThan(last)
    // A session that started since keeps the pane.
    expect(BigInt(reportSeq(at, platform))).toBeLessThan(1_760_000_000_124_000_000n)
  }
})

test("#1795 herdr's Codex hook counts .NET ticks in Windows, and as Claude's everywhere else", () => {
  const at = 1_760_000_000_123
  expect(String(reportSeq(at, 'win32', 'codex'))).toBe('638955968001230000')
  // A session that started since keeps the pane.
  expect(reportSeq(at, 'win32', 'codex')).toBeLessThan(reportSeq(at + 1, 'win32', 'codex'))
  for (const platform of ['linux', 'darwin']) expect(reportSeq(at, platform, 'codex')).toBe(reportSeq(at, platform))
})

test("#1496 a pane given back: a start by resume, in the unit herdr's own hook counts its seq in there", () => {
  const at = 1_760_000_000_123
  const more = ['--agent-session-id', SID, '--session-start-source', 'resume']
  expect(giveBackArgs('w1:p2', SID, at, 'linux').slice(7)).toEqual(['--seq', '1760000000123000000', ...more])
  expect(giveBackArgs('w1:p2', SID, at, 'darwin').slice(7)).toEqual(['--seq', '1760000000123000000', ...more])
  expect(giveBackArgs('w1:p2', SID, at, 'win32').slice(7)).toEqual(['--seq', '1760000000123', ...more])
})

const wakeHook = (path: string) => ({
  hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "${path}" session-start` }] }] },
})

test('herdr-wake keeps its own report where its hook is in the profile and its wakeCommand is its own', () => {
  const hooked = wakeHook('C:\\Users\\me\\AppData\\Roaming\\herdr\\plugins\\config\\herdr-wake\\hook.mjs')
  expect(herdrWakeResumes(hooked, { wakeCommand: 'claude-tg --resume {session}' })).toBe(true)
  expect(herdrWakeResumes(hooked, { wakeCommand: 'board resume {session}' })).toBe(true)
  // Its default it does not report: herdr resumes that way itself.
  expect(herdrWakeResumes(hooked, { wakeCommand: 'claude --resume {session}' })).toBe(false)
  expect(herdrWakeResumes(hooked, {})).toBe(false)
  expect(herdrWakeResumes(hooked, null)).toBe(false)
  // One it would not report (a path, quotes).
  expect(herdrWakeResumes(hooked, { wakeCommand: 'C:\\bin\\claude.exe --resume {session}' })).toBe(false)
  expect(herdrWakeResumes(hooked, { wakeCommand: "claude --name 'x' --resume {session}" })).toBe(false)
  // Its hook not in this profile (it installs into ~/.claude only), or another hook.
  expect(herdrWakeResumes({}, { wakeCommand: 'claude-tg --resume {session}' })).toBe(false)
  expect(herdrWakeResumes(null, { wakeCommand: 'claude-tg --resume {session}' })).toBe(false)
  const other = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "/x/other/hook.mjs" go' }] }] } }
  expect(herdrWakeResumes(other, { wakeCommand: 'claude-tg --resume {session}' })).toBe(false)
})

test('board resume takes a session id and, if given, a profile id', () => {
  expect(parseResume([SID])).toEqual({ session: SID })
  expect(parseResume([SID, '--profile', 'work'])).toEqual({ session: SID, profile: 'work' })
  expect(parseResume(['--profile', 'work', SID])).toEqual({ session: SID, profile: 'work' })
  expect(() => parseResume([])).toThrow(/which session/)
  expect(() => parseResume(['abc'])).toThrow(/not a session id/)
  expect(() => parseResume([SID, '--profile'])).toThrow(/--profile needs/)
  expect(() => parseResume([SID, SID])).toThrow(/unexpected/)
  expect(() => parseResume([SID, '--fast'])).toThrow(/unexpected/)
})

const plan = (more: Partial<Parameters<typeof resumePlan>[0]> = {}) =>
  resumePlan({
    session: SID,
    card: { profileDir: WORK.dir },
    profiles: LIST,
    launch: { claude: ['claude', '--allow-dangerously-skip-permissions'] },
    env: { PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: '/c/Users/me/.claude' },
    home: H,
    platform: 'win32',
    ...more,
  })

test('board resume: the folder from the card, launch.claude with the profile’s args, --resume', () => {
  const p = plan()
  expect(p.argv).toEqual(['claude', '--allow-dangerously-skip-permissions', '--model', 'opus', '--resume', SID])
  // The restored shell's default folder (as the owner's .bashrc exports it) gives way to work's.
  expect(p.env).toEqual({ PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: WORK.dir })
  expect(p.dir).toBe(WORK.dir)
  // Spelled as the profile has it, however the card spells it.
  expect(plan({ card: { profileDir: 'c:/users/me/.claude-work/' } }).env.CLAUDE_CONFIG_DIR).toBe(WORK.dir)
})

test('board resume: a folder the env points to already leaves the env as it is', () => {
  const env = { PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: 'c:/users/me/.claude-work' }
  expect(plan({ env }).env).toBe(env)
  // The default folder, set or unset in the env, and the session's.
  const set = { CLAUDE_CONFIG_DIR: `${H}\\.claude` }
  expect(plan({ env: set, card: { profileDir: DEFAULT.dir } }).env).toBe(set)
  const unset = { PATH: 'C:\\bin' }
  expect(plan({ env: unset, card: { profileDir: DEFAULT.dir } }).env).toBe(unset)
})

test('board resume: the default folder unsets a variable that points elsewhere', () => {
  const p = plan({ env: { PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: WORK.dir }, card: { profileDir: DEFAULT.dir } })
  expect(p.env).toEqual({ PATH: 'C:\\bin' })
  expect(p.argv).toEqual(['claude', '--allow-dangerously-skip-permissions', '--resume', SID])
})

test('board resume: without a card, the profile named; without either, the env as it is', () => {
  const named = plan({ card: null, profile: 'work' })
  expect(named.env.CLAUDE_CONFIG_DIR).toBe(WORK.dir)
  expect(named.argv).toContain('opus')
  // The card decides over the profile named.
  const carded = plan({ card: { profileDir: DEFAULT.dir }, profile: 'work' })
  expect(carded.dir).toBe(DEFAULT.dir)
  expect(carded.env.CLAUDE_CONFIG_DIR).toBe('/c/Users/me/.claude')
  // A folder no profile has, from the card, as it is.
  expect(plan({ card: { profileDir: 'D:\\odd' } }).env.CLAUDE_CONFIG_DIR).toBe('D:\\odd')
  const env = { PATH: 'C:\\bin' }
  const none = plan({ card: null, env })
  expect(none.env).toBe(env)
  expect(none.dir).toBeNull()
  expect(plan({ card: null, profile: 'gone', env }).env).toBe(env)
  // A relative folder on the card is no folder to set.
  expect(plan({ card: { profileDir: '.claude-work' }, env }).env).toBe(env)
  // A folder with spaces, another alphabet or % is set as it is: no shell reads it.
  const odd = 'C:\\Users\\Имя Фамилия 100%\\.claude-work'
  expect(plan({ card: { profileDir: odd }, env }).env).toEqual({ PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: odd })
})

test('board resume: launch.claude unset is claude with launch.args; one that picks its session is refused', () => {
  expect(plan({ launch: undefined, card: null }).argv).toEqual(['claude', '--resume', SID])
  expect(plan({ launch: { args: ['--verbose'] }, card: null }).argv).toEqual(['claude', '--verbose', '--resume', SID])
  expect(plan({ launch: { claude: 'claude-tg' }, card: null }).argv).toEqual(['claude-tg', '--resume', SID])
  expect(() => plan({ launch: { claude: ['claude', '--continue'] } })).toThrow(/picks its own session/)
  // The profile's own start command (an alias, say) is not run: board resume sets its folder itself.
  const aliased = plan({ profiles: [DEFAULT, { ...WORK, command: 'cld-work' }] })
  expect(aliased.argv[0]).toBe('claude')
})

test('board resume on Linux and macOS', () => {
  const work: Profile = { ...WORK, dir: '/home/me/.claude-work', args: [] }
  const p = resumePlan({
    session: SID,
    card: { profileDir: '/home/me/.claude-work' },
    profiles: [{ ...DEFAULT, dir: '/home/me/.claude' }, work],
    launch: undefined,
    env: { HOME: '/home/me' },
    home: '/home/me',
    platform: 'darwin',
  })
  expect(p).toEqual({
    argv: ['claude', '--resume', SID],
    env: { HOME: '/home/me', CLAUDE_CONFIG_DIR: '/home/me/.claude-work' },
    dir: '/home/me/.claude-work',
  })
})

test('the project folder’s name: a root keeps its separator, any other folder loses a trailing one', () => {
  for (const [cwd, name] of [
    ['/', '-'],
    ['C:\\', 'C--'],
    ['c:/', 'c--'],
    ['/srv/a b/', '-srv-a-b'],
    ['/srv/a:/', '-srv-a-'],
    ['C:\\Work\\', 'C--Work'],
    ['C:\\Work', 'C--Work'],
    ['', ''],
  ] as const)
    expect(projectFolderName(cwd), cwd).toBe(name)
})

test('board resume’s folder: the pane’s when the transcript is there, else the one the transcript recorded, else as today', () => {
  expect(projectFolderName('C:\\Work\\Проект x 50%\\')).toBe('C--Work--------x-50-')
  expect(
    resumeDir({ cwd: 'C:\\Work\\Acme', transcriptHere: true, recorded: 'C:\\Elsewhere', recordedExists: true }),
  ).toBeNull()
  expect(
    resumeDir({
      cwd: 'C:\\Users\\me',
      transcriptHere: false,
      recorded: 'C:\\Work\\Проект x 50%',
      recordedExists: true,
    }),
  ).toBe('C:\\Work\\Проект x 50%')
  expect(
    resumeDir({ cwd: 'C:\\Users\\me', transcriptHere: false, recorded: 'C:\\Gone', recordedExists: false }),
  ).toBeNull()
  expect(resumeDir({ cwd: 'C:\\Users\\me', transcriptHere: false, recorded: null, recordedExists: false })).toBeNull()
  expect(
    resumeDir({ cwd: 'c:/work/acme/', transcriptHere: false, recorded: 'C:\\Work\\Acme', recordedExists: true }),
  ).toBeNull()
})

// Call 21: one SessionStart report. herdr-wake's own hook reported its wakeCommand for sessions in
// ~/.claude when that was a launcher (claude-tg); the board's report takes that over while wake's
// Telegram router is on and launch.claude's program is a launcher. Everything else is main's.
const DEFAULT_SPELLINGS = [DEFAULT.dir, `${H}\\.claude\\`, 'c:/users/me/.claude', 'C:/Users/me/.claude/']

test('with Telegram off, every setup’s report is main’s', () => {
  for (const wakeTelegram of [undefined, false]) {
    for (const launchProgram of [undefined, 'claude', 'claude-tg']) {
      const off = { ...(wakeTelegram !== undefined && { wakeTelegram }), ...(launchProgram && { launchProgram }) }
      for (const dir of DEFAULT_SPELLINGS) expect(resumeCommand(start(dir, off))).toBeNull()
      expect(resumeCommand(start(WORK.dir, off))).toEqual(['board', 'resume', SID, '--profile', 'work'])
      expect(resumeCommand(start('D:\\claude homes\\odd', off))).toEqual(['board', 'resume', SID])
    }
  }
})

test('Telegram on and a launcher in launch.claude: board resume in the default folder', () => {
  const on: Partial<ResumeFacts> = { wakeTelegram: true, launchProgram: 'claude-tg' }
  for (const dir of DEFAULT_SPELLINGS) expect(resumeCommand(start(dir, on))).toEqual(['board', 'resume', SID])
  // On Linux and macOS too, and in a home with spaces, another alphabet or %: no folder in the command.
  const posix = start('/home/me/.claude', { ...on, home: '/home/me', platform: 'linux' })
  expect(resumeCommand(posix)).toEqual(['board', 'resume', SID])
  const home = 'C:\\Users\\Имя Фамилия 100%'
  expect(resumeCommand(start(`${home}\\.claude`, { ...on, home }))).toEqual(['board', 'resume', SID])
  // Other folders as ever.
  expect(resumeCommand(start(WORK.dir, on))).toEqual(['board', 'resume', SID, '--profile', 'work'])
  expect(resumeCommand(start('D:\\claude homes\\odd', on))).toEqual(['board', 'resume', SID])
  // Only a SessionStart of a pane's own Claude session in herdr, as ever.
  expect(resumeCommand(start(DEFAULT.dir, { ...on, event: 'UserPromptSubmit' }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { ...on, env: {} }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { ...on, agentId: 'agent-1' }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { ...on, env: { HERDR_ENV: '1', PI_CODING_AGENT: 'true' } }))).toBeNull()
  expect(resumeCommand(start(DEFAULT.dir, { ...on, session: 'pane-w1:p2' }))).toBeNull()
})

test('Telegram on and plain claude: nothing', () => {
  for (const launchProgram of [undefined, 'claude', 'Claude', 'claude.exe', 'CLAUDE.CMD']) {
    const facts = start(DEFAULT.dir, { wakeTelegram: true, ...(launchProgram && { launchProgram }) })
    expect(resumeCommand(facts)).toBeNull()
  }
})

// herdr-wake's resumeArgs test (herdr-wake/test/launcher.test.mjs), as launch.claude's program.
// The command is board resume now, which runs launch.claude itself, so only whether one is
// reported is ported: a launcher by its name; never claude, nor what herdr-wake did not take.
test('after a herdr restart, a session in ~/.claude comes back through launch.claude when that is a launcher', () => {
  const tg = (claude: unknown) =>
    resumeCommand(start(DEFAULT.dir, { wakeTelegram: true, launchProgram: claudeProgram(claude) }))
  expect(tg(['claude-tg', '--dangerously-skip-permissions'])).toEqual(['board', 'resume', SID])
  expect(tg('claude-tg')).toEqual(['board', 'resume', SID])
  expect(tg('claude')).toBeNull() // herdr does that already
  expect(tg(undefined)).toBeNull()
  expect(tg(42)).toBeNull() // not valid: board resume could not run it
  expect(tg('cd x; claude')).toBeNull() // shell syntax: not a plain command
  expect(tg('"C:\\Program Files\\c.exe"')).toBeNull()
  // A path, as herdr-wake did not take one: herdr resumes with its own claude, as before.
  for (const path of ['./claude-tg', 'C:\\bin\\claude-tg', '~/bin/claude-tg']) expect(tg(path)).toBeNull()
})

test('board resume sets CLAUDE_CODE_AUTO_COMPACT_WINDOW from card compactAt or config compact.at', () => {
  const baseEnv = { PATH: 'C:\\bin' }
  const cardOnly = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir, compactAt: '300k' },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: baseEnv,
    home: H,
    platform: 'win32',
  })
  expect(cardOnly.env).toEqual({ PATH: 'C:\\bin', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' })

  const byDefault = resumePlan({
    session: SID,
    card: { profileDir: WORK.dir },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: baseEnv,
    home: H,
    platform: 'win32',
  })
  expect(byDefault.env).toEqual({
    PATH: 'C:\\bin',
    CLAUDE_CONFIG_DIR: WORK.dir,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
  })

  const neverCard = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir, compactAt: 'never' },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: baseEnv,
    home: H,
    platform: 'win32',
  })
  expect(neverCard.env).toBe(baseEnv)

  const neither = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir },
    profiles: LIST,
    launch: undefined,
    env: baseEnv,
    home: H,
    platform: 'win32',
  })
  expect(neither.env).toBe(baseEnv)
})

test('board resume drops stale CLAUDE_CODE_AUTO_COMPACT_WINDOW after never or clear', () => {
  const paneEnv = { PATH: 'C:\\bin', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }

  const neverWithDefault = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir, compactAt: 'never' },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: paneEnv,
    home: H,
    platform: 'win32',
  })
  expect(neverWithDefault.env).toEqual({ PATH: 'C:\\bin' })
  expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in neverWithDefault.env).toBe(false)

  const clearedWithoutDefault = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir },
    profiles: LIST,
    launch: undefined,
    env: paneEnv,
    home: H,
    platform: 'win32',
  })
  expect(clearedWithoutDefault.env).toEqual({ PATH: 'C:\\bin' })
  expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in clearedWithoutDefault.env).toBe(false)

  const clearedWithDefault = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: paneEnv,
    home: H,
    platform: 'win32',
  })
  expect(clearedWithDefault.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000')

  const changedCard = resumePlan({
    session: SID,
    card: { profileDir: DEFAULT.dir, compactAt: '500k' },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: paneEnv,
    home: H,
    platform: 'win32',
  })
  expect(changedCard.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('500000')

  const workNever = resumePlan({
    session: SID,
    card: { profileDir: WORK.dir, compactAt: 'never' },
    profiles: LIST,
    launch: undefined,
    compact: { at: '400k' },
    env: paneEnv,
    home: H,
    platform: 'win32',
  })
  expect(workNever.env).toEqual({ PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: WORK.dir })
  expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in workNever.env).toBe(false)
})
