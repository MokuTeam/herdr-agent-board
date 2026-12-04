// How the board would start MokuPilot (adapters/setup-facts.ts mokupilotCommand) and the command
// line of a call (core/mokupilot.ts callCommand): upstream's test/mokupilot.test.mjs (#44), its
// first two tests, with the platform's own paths whatever system runs them.
import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mokupilotCommand } from '../../src/adapters/setup-facts.ts'
import { useLanguage } from '../../src/core/lang.ts'
import { callCommand } from '../../src/core/mokupilot.ts'

beforeEach(() => {
  useLanguage('en')
})
const ID = '0b3f8c2e-5d1a-4c6b-9e7f-1a2b3c4d5e6f'
const has =
  (...files: string[]) =>
  (f: string) =>
    files.includes(f)

/** The launcher, when it was found. */
function found(launcher: ReturnType<typeof mokupilotCommand>) {
  if (launcher.state !== 'ok') throw new Error(`not found: ${JSON.stringify(launcher)}`)
  return launcher
}

test('MokuPilot on Windows: the installed MokuPilot.exe first, else the checkout of meet.cmd on PATH, run by its own Python', () => {
  const local = 'C:\\Users\\u\\AppData\\Local'
  const exe = `${local}\\Programs\\MokuPilot\\MokuPilot.exe`
  const win = (exists: (f: string) => boolean, over: Record<string, string> = {}) =>
    mokupilotCommand(
      {},
      {
        platform: 'win32',
        env: { LOCALAPPDATA: local, PATH: 'C:\\Windows;C:\\src\\MokuPilot', PATHEXT: '.EXE;.CMD', ...over },
        exists,
      },
    )
  assert.deepEqual(win(has(exe, 'C:\\src\\MokuPilot\\meet.cmd')), {
    state: 'ok',
    configured: false,
    file: exe,
    args: [],
  })
  // meet.cmd stands for its checkout: Bun runs no .cmd without a shell, so its .venv's pythonw runs run.py.
  const repo = ['C:\\src\\MokuPilot\\meet.cmd', 'C:\\src\\MokuPilot\\run.py']
  assert.deepEqual(win(has(...repo, 'C:\\src\\MokuPilot\\.venv\\Scripts\\pythonw.exe')), {
    state: 'ok',
    configured: false,
    file: 'C:\\src\\MokuPilot\\.venv\\Scripts\\pythonw.exe',
    args: ['C:\\src\\MokuPilot\\run.py'],
  })
  assert.equal(
    found(win(has(...repo, 'C:\\src\\MokuPilot\\.venv\\Scripts\\python.exe'))).file,
    'C:\\src\\MokuPilot\\.venv\\Scripts\\python.exe',
  )
  // No .venv: the Python on PATH, as meet.cmd falls back to it.
  assert.equal(
    found(win(has(...repo, 'C:\\Python\\python.exe'), { PATH: 'C:\\Python;C:\\src\\MokuPilot' })).file,
    'C:\\Python\\python.exe',
  )
  assert.deepEqual(win(has()), { state: 'missing', configured: false, file: 'MokuPilot.exe, meet.cmd' })
  // A folder in config.json.
  const dir = mokupilotCommand(
    { mokupilot: { dir: 'D:\\MokuPilot' } },
    {
      platform: 'win32',
      env: { PATH: '' },
      exists: has('D:\\MokuPilot\\run.py', 'D:\\MokuPilot\\.venv\\Scripts\\pythonw.exe'),
    },
  )
  assert.deepEqual(dir, {
    state: 'ok',
    configured: true,
    file: 'D:\\MokuPilot\\.venv\\Scripts\\pythonw.exe',
    args: ['D:\\MokuPilot\\run.py'],
  })
  assert.deepEqual(
    mokupilotCommand({ mokupilot: { dir: 'D:\\Nope' } }, { platform: 'win32', env: { PATH: '' }, exists: has() }),
    { state: 'missing', configured: true, file: 'D:\\Nope\\run.py' },
  )
})

test('MokuPilot on macOS and Linux: `meet` on PATH or in the configured checkout; off, and a command of its own', () => {
  assert.deepEqual(
    mokupilotCommand(
      {},
      { platform: 'darwin', env: { PATH: '/usr/bin:/usr/local/bin' }, exists: has('/usr/local/bin/meet') },
    ),
    { state: 'ok', configured: false, file: '/usr/local/bin/meet', args: [] },
  )
  assert.deepEqual(mokupilotCommand({}, { platform: 'linux', env: { PATH: '/usr/bin' }, exists: has() }), {
    state: 'missing',
    configured: false,
    file: 'meet',
  })
  assert.deepEqual(
    mokupilotCommand(
      { mokupilot: { dir: '/home/u/mokupilot' } },
      { platform: 'linux', env: { PATH: '' }, exists: has('/home/u/mokupilot/meet') },
    ),
    { state: 'ok', configured: true, file: '/home/u/mokupilot/meet', args: [] },
  )
  assert.deepEqual(
    mokupilotCommand({ mokupilot: false }, { platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true }),
    { state: 'off', configured: true },
  )

  const own = mokupilotCommand(
    { mokupilot: { command: ['/opt/mp/MokuPilot', '--profile', 'work'] } },
    { platform: 'linux', env: { PATH: '' }, exists: has('/opt/mp/MokuPilot') },
  )
  assert.deepEqual(own, {
    state: 'ok',
    configured: true,
    file: '/opt/mp/MokuPilot',
    args: ['--profile', 'work'],
    template: null,
  })
  assert.deepEqual(callCommand(found(own), { session: ID, cwd: '/w/acme' }), {
    file: '/opt/mp/MokuPilot',
    args: ['--profile', 'work', 'call', '--claude-session', ID, '--cwd', '/w/acme'],
  })
  assert.deepEqual(callCommand(found(own), { session: ID }).args.slice(2), ['call', '--claude-session', ID])
  // With values in it, the command is the whole line; a group without its value is left out.
  const line = mokupilotCommand(
    { mokupilot: { command: ['mp', 'start', '--fork={session}', ['--in', '{cwd}']] } },
    { platform: 'linux', env: { PATH: '/opt/bin' }, exists: has('/opt/bin/mp') },
  )
  assert.deepEqual(callCommand(found(line), { session: ID, cwd: '/w/acme' }), {
    file: '/opt/bin/mp',
    args: ['start', `--fork=${ID}`, '--in', '/w/acme'],
  })
  assert.deepEqual(callCommand(found(line), { session: ID, cwd: '' }).args, ['start', `--fork=${ID}`])
  const unknown = mokupilotCommand(
    { mokupilot: { command: ['mp', '{name}'] } },
    { platform: 'linux', env: { PATH: '/opt/bin' }, exists: has('/opt/bin/mp') },
  )
  assert.throws(() => callCommand(found(unknown), { session: ID }), /\{name\}/)
  // Never a shell: cmd and .cmd files are refused, as for launch.command.
  const shell = mokupilotCommand(
    { mokupilot: { command: ['C:\\src\\MokuPilot\\meet.cmd'] } },
    { platform: 'win32', env: { PATH: '' }, exists: () => true },
  )
  assert.match(shell.state === 'missing' ? (shell.error ?? '') : '', /not cmd/)
  const notList = mokupilotCommand(
    { mokupilot: { command: 'meet' } },
    { platform: 'linux', env: { PATH: '' }, exists: () => true },
  )
  assert.match(notList.state === 'missing' ? (notList.error ?? '') : '', /a list/)
})

test('a .cmd or .bat found on PATH is not started either: a command by its name is refused plainly, a Python shim passed over', () => {
  const win = (cfg: Parameters<typeof mokupilotCommand>[0], exists: (f: string) => boolean, PATH: string) =>
    mokupilotCommand(cfg, { platform: 'win32', env: { PATH, PATHEXT: '.EXE;.BAT;.CMD' }, exists })
  // ["meet"] is meet.cmd on PATH: the same words as for one written so, not Windows' EINVAL at the start.
  const meet = 'C:\\src\\MokuPilot\\meet.cmd'
  assert.deepEqual(win({ mokupilot: { command: ['meet'] } }, has(meet), 'C:\\src\\MokuPilot'), {
    state: 'missing',
    configured: true,
    file: meet,
    error: 'mokupilot.command in config.json: a program, not cmd or a .cmd or .bat file',
  })
  // A program by its name on PATH still is one.
  const exe = 'D:\\mp\\MokuPilot.exe'
  assert.equal(found(win({ mokupilot: { command: ['MokuPilot'] } }, has(exe), 'D:\\mp')).file, exe)
  // A checkout without its .venv runs the Python on PATH, but not pyenv's python.bat shim.
  const repo = { mokupilot: { dir: 'D:\\MokuPilot' } }
  const run = 'D:\\MokuPilot\\run.py'
  const shims = 'C:\\pyenv\\shims'
  assert.deepEqual(win(repo, has(run, `${shims}\\pythonw.bat`, `${shims}\\python.bat`), shims), {
    state: 'missing',
    configured: true,
    file: 'D:\\MokuPilot\\.venv\\Scripts\\pythonw.exe',
  })
  const python = 'C:\\Python\\python.exe'
  assert.equal(found(win(repo, has(run, `${shims}\\pythonw.bat`, python), `${shims};C:\\Python`)).file, python)
})

test('{ link: true }: a link for the viewer’s browser, nothing looked for here, before command and dir', () => {
  const nothing = () => false
  for (const platform of ['linux', 'win32', 'darwin']) {
    const opts = { platform, env: { PATH: '' }, exists: nothing }
    assert.deepEqual(mokupilotCommand({ mokupilot: { link: true } }, opts), { state: 'link', configured: true })
    assert.deepEqual(mokupilotCommand({ mokupilot: { link: true, command: ['/opt/mp/MokuPilot'] } }, opts), {
      state: 'link',
      configured: true,
    })
    assert.deepEqual(mokupilotCommand({ mokupilot: { link: true, dir: '/opt/mp' } }, opts), {
      state: 'link',
      configured: true,
    })
    // Anything but true is no link: the setting as it was without it.
    for (const link of [false, 'true', 1, null])
      assert.deepEqual(
        mokupilotCommand({ mokupilot: { link, command: ['/opt/mp/MokuPilot'] } }, opts),
        mokupilotCommand({ mokupilot: { command: ['/opt/mp/MokuPilot'] } }, opts),
      )
    assert.deepEqual(mokupilotCommand({ mokupilot: false }, opts), { state: 'off', configured: true })
  }
})

test('mode: link is a link before command and dir; auto and local look here, `link: true` beside them or not', () => {
  const nothing = () => false
  for (const platform of ['linux', 'win32', 'darwin']) {
    const opts = { platform, env: { PATH: '' }, exists: nothing }
    const plain = mokupilotCommand({ mokupilot: { command: ['/opt/mp/MokuPilot'] } }, opts)
    assert.equal(plain.state, 'missing')
    for (const set of [{ mode: 'link' }, { mode: 'link', command: ['/opt/mp/MokuPilot'] }, { mode: 'link', dir: '/x' }])
      assert.deepEqual(mokupilotCommand({ mokupilot: set }, opts), { state: 'link', configured: true })
    // The panel's mode wins over the older key.
    for (const mode of ['auto', 'local'])
      for (const link of [true, false, undefined])
        assert.deepEqual(
          mokupilotCommand({ mokupilot: { mode, link, command: ['/opt/mp/MokuPilot'] } }, opts),
          plain,
          `${platform} ${mode} ${link}`,
        )
    // A mode the board does not know: as if none were written.
    assert.deepEqual(mokupilotCommand({ mokupilot: { mode: 'remote', link: true } }, opts), {
      state: 'link',
      configured: true,
    })
    assert.deepEqual(mokupilotCommand({ mokupilot: { mode: 'remote', command: ['/opt/mp/MokuPilot'] } }, opts), plain)
  }
})

test('launcher.json discovery: after config command/dir, before MokuPilot.exe/meet; refuses unknown v', () => {
  const home = '/home/u'
  const winHome = 'C:\\Users\\u'
  const local = `${winHome}\\AppData\\Local`
  const exe = `${local}\\Programs\\MokuPilot\\MokuPilot.exe`
  const winLauncher = `${winHome}\\.meeting-copilot\\launcher.json`
  const nixLauncher = `${home}/.meeting-copilot/launcher.json`
  const devPy = 'C:\\src\\MokuPilot\\.venv\\Scripts\\pythonw.exe'
  const devRun = 'C:\\src\\MokuPilot\\run.py'

  // Windows dev launcher.json wins over MokuPilot.exe and meet.cmd, and strips trailing "ui" for call args.
  const winDev = mokupilotCommand(
    {},
    {
      platform: 'win32',
      home: winHome,
      env: { LOCALAPPDATA: local, PATH: '' },
      exists: has(winLauncher, devPy, exe),
      read: f =>
        f === winLauncher
          ? JSON.stringify({
              v: 1,
              version: '0.9.1',
              repo: 'C:\\src\\MokuPilot',
              platform: 'win32',
              argv: [devPy, devRun, 'ui'],
              cwd: 'C:\\src\\MokuPilot',
              updated: 1795000000,
            })
          : null,
    },
  )
  assert.deepEqual(winDev, {
    state: 'ok',
    configured: false,
    file: devPy,
    args: [devRun],
    launchArgv: [devPy, devRun, 'ui'],
    launchCwd: 'C:\\src\\MokuPilot',
    version: '0.9.1',
  })
  assert.deepEqual(callCommand(found(winDev), { session: ID, cwd: 'C:\\work\\proj' }), {
    file: devPy,
    args: [devRun, 'call', '--claude-session', ID, '--cwd', 'C:\\work\\proj'],
  })

  // Frozen build launcher.json.
  const frozenExe = 'C:\\Program Files\\MokuPilot\\MokuPilot.exe'
  const frozen = mokupilotCommand(
    {},
    {
      platform: 'win32',
      home: winHome,
      env: { PATH: '' },
      exists: has(winLauncher, frozenExe),
      read: f =>
        f === winLauncher
          ? JSON.stringify({
              v: 1,
              version: '1.2.0',
              repo: 'C:\\Program Files\\MokuPilot',
              platform: 'win32',
              argv: [frozenExe, 'ui'],
              cwd: 'C:\\Program Files\\MokuPilot',
              updated: 1795000000,
            })
          : null,
    },
  )
  assert.deepEqual(frozen, {
    state: 'ok',
    configured: false,
    file: frozenExe,
    args: [],
    launchArgv: [frozenExe, 'ui'],
    launchCwd: 'C:\\Program Files\\MokuPilot',
    version: '1.2.0',
  })

  // macOS ["open", MokuPilot.app].
  const mac = mokupilotCommand(
    {},
    {
      platform: 'darwin',
      home,
      env: { PATH: '/usr/bin' },
      exists: has(nixLauncher, '/usr/bin/open'),
      read: f =>
        f === nixLauncher
          ? JSON.stringify({
              v: 1,
              version: '1.0.0',
              repo: '/Applications/MokuPilot.app',
              platform: 'darwin',
              argv: ['open', '/Applications/MokuPilot.app'],
              cwd: '/Applications/MokuPilot.app',
              updated: 1795000000,
            })
          : null,
    },
  )
  assert.deepEqual(mac, {
    state: 'ok',
    configured: false,
    file: '/usr/bin/open',
    args: ['/Applications/MokuPilot.app'],
    launchArgv: ['/usr/bin/open', '/Applications/MokuPilot.app'],
    launchCwd: '/Applications/MokuPilot.app',
    version: '1.0.0',
  })

  // config.json dir/command overrides launcher.json; mokupilot:false stays off.
  const overridden = mokupilotCommand(
    { mokupilot: { dir: '/opt/mp' } },
    {
      platform: 'linux',
      home,
      env: { PATH: '' },
      exists: has(nixLauncher, '/opt/mp/meet', '/usr/bin/mp'),
      read: () => JSON.stringify({ v: 1, argv: ['/usr/bin/mp', 'ui'], cwd: '/usr/bin' }),
    },
  )
  assert.deepEqual(overridden, { state: 'ok', configured: true, file: '/opt/mp/meet', args: [] })
  assert.deepEqual(
    mokupilotCommand(
      { mokupilot: false },
      {
        platform: 'linux',
        home,
        env: { PATH: '' },
        exists: has(nixLauncher, '/usr/bin/mp'),
        read: () => JSON.stringify({ v: 1, argv: ['/usr/bin/mp', 'ui'], cwd: '/usr/bin' }),
      },
    ),
    { state: 'off', configured: true },
  )

  // Unknown v is refused.
  for (const badV of [2, 0, '1', undefined]) {
    const refused = mokupilotCommand(
      {},
      {
        platform: 'linux',
        home,
        env: { PATH: '/usr/bin' },
        exists: has(nixLauncher, '/usr/bin/meet'),
        read: () => JSON.stringify({ ...(badV !== undefined && { v: badV }), argv: ['/usr/bin/meet', 'ui'] }),
      },
    )
    assert.equal(refused.state, 'missing')
    assert.match(refused.state === 'missing' ? (refused.error ?? '') : '', /Unsupported MokuPilot launcher\.json/)
  }

  // Missing binary in launcher.json falls back to meet on PATH; shell binary is ignored too.
  const fallback = mokupilotCommand(
    {},
    {
      platform: 'linux',
      home,
      env: { PATH: '/usr/bin' },
      exists: has(nixLauncher, '/usr/bin/meet'),
      read: () => JSON.stringify({ v: 1, argv: ['/gone/MokuPilot', 'ui'] }),
    },
  )
  assert.deepEqual(fallback, { state: 'ok', configured: false, file: '/usr/bin/meet', args: [] })

  const shellFallback = mokupilotCommand(
    {},
    {
      platform: 'win32',
      home: winHome,
      env: { LOCALAPPDATA: local, PATH: '' },
      exists: has(winLauncher, exe),
      read: () => JSON.stringify({ v: 1, argv: ['C:\\src\\MokuPilot\\meet.cmd', 'ui'] }),
    },
  )
  assert.deepEqual(shellFallback, { state: 'ok', configured: false, file: exe, args: [] })
})
