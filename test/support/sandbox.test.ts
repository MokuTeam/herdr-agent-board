import { afterAll, describe, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedHome } from './env.ts'
import { HERDR_GUARD_BIN, HERDR_GUARD_SOCKET } from './herdr-guard.ts'
import { enterSandbox, root, sandbox, until } from './sandbox.ts'

let dirs: string[] = []

test('sandbox() lays out the env and the compiled fake herdr answers a canned reply', async () => {
  const box = await sandbox()
  dirs.push(box.dir)
  expect(box.env.HOME).toBe(join(box.dir, 'home'))
  expect(existsSync(box.env.LOCALAPPDATA as string)).toBe(true)
  expect(existsSync(box.env.HERDR_BIN_PATH as string)).toBe(true)

  box.state({
    'agent list': { result: { agents: [] } },
    'agent read': { text: 'two args' },
    'agent read p1': { text: 'three args' },
    'agent send': { seq: [{ result: 1 }, { result: 2 }] },
    'pane close': { error: 'nope', code: 'bad' },
  })
  const herdr = (...args: string[]) => Bun.spawnSync([box.env.HERDR_BIN_PATH as string, ...args], { env: box.env })
  const list = herdr('agent', 'list')
  expect(JSON.parse(list.stdout.toString())).toEqual({ result: { agents: [] } })
  expect(herdr('agent', 'read', 'p9').stdout.toString()).toBe('two args')
  expect(herdr('agent', 'read', 'p1', '--ansi').stdout.toString()).toBe('three args')
  expect(JSON.parse(herdr('agent', 'send').stdout.toString()).result).toBe(1)
  expect(JSON.parse(herdr('agent', 'send').stdout.toString()).result).toBe(2)
  expect(JSON.parse(herdr('agent', 'send').stdout.toString()).result).toBe(2)
  const failed = herdr('pane', 'close')
  expect(failed.exitCode).toBe(1)
  expect(JSON.parse(failed.stderr.toString())).toEqual({ error: { code: 'bad', message: 'nope' } })
  expect(box.calls()[0]).toEqual(['agent', 'list'])
  expect(box.calls()).toHaveLength(7)

  expect(readFileSync(box.env.FAKE_HERDR_LOG as string, 'utf8')).toContain('"agent","list"')
})

test('a sandbox child keeps the test process’s clock: the same calendar day for the same instant, at any hour (#349)', async () => {
  const box = await sandbox()
  // 00:30 and 23:30 UTC: a zone that is not UTC puts one of them on another calendar day.
  const instants = [Date.UTC(2026, 10, 10, 0, 30), Date.UTC(2026, 10, 10, 23, 30)]
  const dayOf = (at: number): string => {
    const d = new Date(at)
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  }
  const script = `const dayOf = ${dayOf}; console.log(JSON.stringify(${JSON.stringify(instants)}.map(dayOf)))`
  const child = Bun.spawnSync([process.execPath, '-e', script], { env: box.env })
  expect(child.exitCode).toBe(0)
  expect(JSON.parse(child.stdout.toString())).toEqual(instants.map(dayOf))
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const cutOffRun = fileURLToPath(new URL('./cut-off-run.ts', import.meta.url))
// How a run is cut off: Ctrl+C or a stop button signals the test process alone, or it is killed.
// On Windows each of them is a kill.
const CUTS = process.platform === 'win32' ? (['SIGKILL'] as const) : (['SIGINT', 'SIGTERM', 'SIGKILL'] as const)

test('a test run cut off midway leaves nothing its sandbox started running, a detached program included', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-cut-off-'))
  const started: { dir: string; child: number; detached: number }[] = []
  try {
    await Promise.all(
      CUTS.map(async signal => {
        const out = join(dir, `${signal}.json`)
        const run = Bun.spawn([process.execPath, cutOffRun, out], { cwd: root, stdio: ['ignore', 'ignore', 'ignore'] })
        await until(() => existsSync(out) || run.exitCode !== null, 20_000)
        assert.ok(existsSync(out), `the run stopped before its sandbox was up (${run.exitCode})`)
        const pids = JSON.parse(readFileSync(out, 'utf8')) as { dir: string; child: number; detached: number }
        started.push(pids)
        assert.deepEqual([alive(pids.child), alive(pids.detached)], [true, true], signal)
        run.kill(signal)
        await run.exited
        const deadline = Date.now() + 5000
        while ((alive(pids.child) || alive(pids.detached)) && Date.now() < deadline) await Bun.sleep(25)
        assert.deepEqual(
          { child: alive(pids.child), detached: alive(pids.detached) },
          { child: false, detached: false },
          signal,
        )
      }),
    )
  } finally {
    // A failed check leaves nothing behind either; the cut-off runs could not remove their sandboxes.
    for (const { child, detached } of started)
      for (const pid of [detached, child]) if (alive(pid)) process.kill(pid, 'SIGKILL')
    for (const path of [...started.map(s => s.dir), dir])
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 40_000)

test('until awaits async predicates and still handles sync predicates and timeouts', async () => {
  let asyncCalls = 0
  await until(async () => {
    await Bun.sleep(15)
    return ++asyncCalls >= 3
  }, 2000)
  expect(asyncCalls).toBe(3)

  await expect(until(async () => false, 60)).rejects.toThrow('Timed out waiting for test fixture')

  let syncCalls = 0
  await until(() => ++syncCalls >= 3, 2000)
  expect(syncCalls).toBe(3)

  await expect(until(() => false, 60)).rejects.toThrow('Timed out waiting for test fixture')
})

test('sandbox strips inherited HERDR_* env, routes bare herdr on PATH to fake, and fails loudly without FAKE_HERDR_STATE (#1094)', async () => {
  const box = await sandbox()
  box.state({ 'agent list': { result: { agents: [] } } })

  const herdrKeys = Object.keys(box.env).filter(k => k.startsWith('HERDR_'))
  expect(herdrKeys.sort()).toEqual(['HERDR_BIN_PATH', 'HERDR_SOCKET_PATH'])
  expect(box.env.HERDR_SOCKET_PATH).toBe(join(box.dir, 'no-herdr.sock'))

  // Bare `herdr` on PATH hits the fake even when HERDR_BIN_PATH is empty.
  const viaPath = Bun.spawnSync(['herdr', 'agent', 'list'], { env: { ...box.env, HERDR_BIN_PATH: '' } })
  expect(viaPath.exitCode).toBe(0)
  expect(JSON.parse(viaPath.stdout.toString())).toEqual({ result: { agents: [] } })
  expect(box.calls()).toEqual([['agent', 'list']])

  // Invoking the fake herdr binary without FAKE_HERDR_STATE fails loudly instead of silently reading nothing.
  const noState = Bun.spawnSync(['herdr', 'workspace', 'list'], {
    env: { PATH: box.env.PATH ?? '' },
  })
  expect(noState.exitCode).not.toBe(0)
  expect(noState.stderr.toString()).toContain('FAKE_HERDR_STATE')
})

test('enterSandbox strips inherited HERDR_* vars, routes in-process herdr() and bare herdr to fake, and restores env (#1094)', async () => {
  const box = await sandbox()
  box.state({ 'workspace list': { result: { workspaces: [{ workspace_id: 'w1', label: 'Fake' }] } } })
  const savedBefore = {
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
    HERDR_TAB_ID: process.env.HERDR_TAB_ID,
    HERDR_BIN_PATH: process.env.HERDR_BIN_PATH,
    HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
    TMPDIR: process.env.TMPDIR,
  }
  const hostTmp = process.env.TMPDIR
  process.env.HERDR_ENV = '1'
  process.env.HERDR_PANE_ID = 'w9:p9'
  process.env.HERDR_WORKSPACE_ID = 'w9'
  process.env.HERDR_TAB_ID = 'w9:t9'
  process.env.HERDR_SOCKET_PATH = '/tmp/real-herdr.sock'
  process.env.HERDR_BIN_PATH = '/usr/local/bin/real-herdr'

  let cleanup: (() => void | Promise<void>) | undefined
  try {
    enterSandbox(box, {}, { after: fn => (cleanup = fn) })
    expect(process.env.HERDR_ENV).toBeUndefined()
    expect(process.env.HERDR_PANE_ID).toBeUndefined()
    expect(process.env.HERDR_WORKSPACE_ID).toBeUndefined()
    expect(process.env.HERDR_TAB_ID).toBeUndefined()
    expect(process.env.HERDR_BIN_PATH).toBe(box.env.HERDR_BIN_PATH as string)
    expect(process.env.HERDR_SOCKET_PATH).toBe(box.env.HERDR_SOCKET_PATH as string)
    expect(process.env.TMPDIR).toBe(hostTmp)

    const { herdr } = await import('../../src/adapters/herdr.ts')
    expect(await herdr(['workspace', 'list'])).toEqual({ workspaces: [{ workspace_id: 'w1', label: 'Fake' }] })
    const bare = Bun.spawnSync(['herdr', 'workspace', 'list'], { env: process.env })
    expect(bare.exitCode).toBe(0)
    expect(box.calls()).toEqual([
      ['workspace', 'list'],
      ['workspace', 'list'],
    ])

    await cleanup?.()
    expect(process.env.HERDR_ENV).toBe('1')
    expect(process.env.HERDR_PANE_ID).toBe('w9:p9')
    expect(process.env.HERDR_BIN_PATH).toBe('/usr/local/bin/real-herdr')
    expect(process.env.HERDR_SOCKET_PATH).toBe('/tmp/real-herdr.sock')
  } finally {
    for (const [k, v] of Object.entries(savedBefore)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('preload guard strips inherited HERDR_* and blocks any un-sandboxed herdr call (#1094)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-guard-'))
  try {
    const marker = join(dir, 'canary-ran')
    const canary = join(dir, process.platform === 'win32' ? 'canary.cmd' : 'canary.sh')
    writeFileSync(
      canary,
      process.platform === 'win32' ? `@echo ran > "${marker}"\r\n` : `#!/bin/sh\necho ran > "${marker}"\n`,
    )
    if (process.platform !== 'win32') chmodSync(canary, 0o755)
    const guardPath = fileURLToPath(new URL('./herdr-guard.ts', import.meta.url))
    const script = [
      "import { herdr } from './src/adapters/herdr.ts';",
      'const leaked = Object.keys(process.env).filter(k => k.startsWith("HERDR_") && k !== "HERDR_BIN_PATH" && k !== "HERDR_SOCKET_PATH");',
      'let errMsg = "";',
      'try { await herdr(["workspace", "list"]); } catch (err) { errMsg = err instanceof Error ? err.message : String(err); }',
      'console.log(JSON.stringify({ leaked, bin: process.env.HERDR_BIN_PATH, sock: process.env.HERDR_SOCKET_PATH, errMsg }));',
    ].join(' ')
    const r = Bun.spawnSync([process.execPath, '--preload', guardPath, '-e', script], {
      cwd: root,
      env: {
        ...process.env,
        FAKE_HERDR_STATE: '',
        HERDR_ENV: '1',
        HERDR_PANE_ID: 'w9:p9',
        HERDR_WORKSPACE_ID: 'w9',
        HERDR_TAB_ID: 'w9:t9',
        HERDR_SOCKET_PATH: '/real/herdr.sock',
        HERDR_BIN_PATH: canary,
      },
    })
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    const out = JSON.parse(r.stdout.toString().trim()) as {
      leaked: string[]
      bin: string
      sock: string
      errMsg: string
    }
    expect(out.leaked).toEqual([])
    expect(out.bin).toBe(HERDR_GUARD_BIN)
    expect(out.sock).toBe(HERDR_GUARD_SOCKET)
    expect(out.errMsg).toContain('ENOENT')
    expect(existsSync(marker)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preload guard: git run by a test or its children stays out of the repository GIT_* names (#1421)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-git-guard-'))
  try {
    // The hook's repository is a throwaway one too, made with none of the variables this run has.
    const clean = { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: '1' }
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com']
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...who, '-C', dir, ...args], { env: clean })
      assert.equal(r.exitCode, 0, r.stderr.toString())
      return r.stdout.toString()
    }
    const hooked = join(dir, 'hooked')
    git('init', '--quiet', '-b', 'main', hooked)
    git('-C', hooked, 'commit', '--quiet', '--allow-empty', '-m', 'first')
    git('-C', hooked, 'worktree', 'add', '--quiet', '-b', 'side', join(dir, 'side'))
    const state = () => [
      git('-C', hooked, 'for-each-ref'),
      readFileSync(join(hooked, '.git', 'config'), 'utf8'),
      git('-C', hooked, 'worktree', 'list'),
    ]
    const before = state()

    // What a test does: a bare repository, a checkout with a commit, by each way to start a program.
    const script = `
      import { execFileSync } from 'node:child_process'
      import { mkdirSync } from 'node:fs'
      const who = ${JSON.stringify(who)}
      const ways = {
        inherited: (cwd, args) => Bun.spawnSync(['git', ...who, ...args], { cwd }),
        object: (cwd, args) => Bun.spawnSync({ cmd: ['git', ...who, ...args], cwd }),
        copied: (cwd, args) => Bun.spawnSync(['git', ...who, ...args], { cwd, env: { ...process.env } }),
        async: (cwd, args) => Bun.spawn(['git', ...who, ...args], { cwd }).exited,
        node: (cwd, args) => execFileSync('git', [...who, ...args], { cwd, stdio: 'ignore' }),
        child: (cwd, args) => Bun.spawnSync([process.execPath, '-e',
          'Bun.spawnSync(["git", ...JSON.parse(process.argv[1])])', JSON.stringify([...who, ...args])], { cwd }),
      }
      const heads = {}
      for (const [way, git] of Object.entries(ways)) {
        const at = ${JSON.stringify(dir)} + '/' + way
        mkdirSync(at + '/bare', { recursive: true })
        mkdirSync(at + '/repo')
        await git(at + '/bare', ['init', '--bare', '--quiet'])
        await git(at + '/repo', ['init', '--quiet', '-b', 'atlas'])
        await git(at + '/repo', ['commit', '--quiet', '--allow-empty', '-m', way])
        heads[way] = await Bun.file(at + '/repo/.git/refs/heads/atlas').exists()
      }
      console.log(JSON.stringify({ left: Object.keys(process.env).filter(k => k.startsWith('GIT_')), heads }))`
    const guardPath = fileURLToPath(new URL('./herdr-guard.ts', import.meta.url))
    // As git starts a hook of a linked worktree.
    const own = join(hooked, '.git', 'worktrees', 'side')
    const r = Bun.spawnSync([process.execPath, '--preload', guardPath, '-e', script], {
      cwd: root,
      env: {
        ...clean,
        GIT_DIR: own,
        GIT_WORK_TREE: join(dir, 'side'),
        GIT_INDEX_FILE: join(own, 'index'),
        GIT_COMMON_DIR: join(hooked, '.git'),
        GIT_PREFIX: '',
      },
    })
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    expect(state()).toEqual(before)
    expect(JSON.parse(r.stdout.toString())).toEqual({
      left: [],
      heads: { inherited: true, object: true, copied: true, async: true, node: true, child: true },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test('preload guard: Bun.spawn without an env passes the guarded environment, not what is set later (#1421)', () => {
  const script =
    'const e = process.env; console.log(JSON.stringify([e.BOARD_TEST_LATE ?? null, e.HERDR_BIN_PATH, e.XDG_STATE_HOME]))'
  const seen = (r: { stdout: Buffer }): unknown => JSON.parse(r.stdout.toString())
  const { HERDR_BIN_PATH, XDG_STATE_HOME } = process.env
  process.env.BOARD_TEST_LATE = '1'
  try {
    // As in production, where such a child gets what the board itself was started with.
    expect(seen(Bun.spawnSync([process.execPath, '-e', script]))).toEqual([null, HERDR_BIN_PATH, XDG_STATE_HOME])
    expect(seen(Bun.spawnSync({ cmd: [process.execPath, '-e', script] }))).toEqual([
      null,
      HERDR_BIN_PATH,
      XDG_STATE_HOME,
    ])
    expect(seen(Bun.spawnSync([process.execPath, '-e', script], { env: process.env }))).toEqual([
      '1',
      HERDR_BIN_PATH,
      XDG_STATE_HOME,
    ])
  } finally {
    delete process.env.BOARD_TEST_LATE
  }
})

test('preload guard points board state dirs and wakeLog at a temp dir (#1295)', () => {
  const guardPath = fileURLToPath(new URL('./herdr-guard.ts', import.meta.url))
  const fakeReal = join(tmpdir(), 'agent-board-fake-real-home')
  const script = [
    "import { wakeLog, wakeLogFile } from './src/adapters/wake-files.ts';",
    "wakeLog('guard-check');",
    'console.log(JSON.stringify({ local: process.env.LOCALAPPDATA, app: process.env.APPDATA, xdg: process.env.XDG_STATE_HOME, log: wakeLogFile() }));',
  ].join(' ')
  const r = Bun.spawnSync([process.execPath, '--preload', guardPath, '-e', script], {
    cwd: root,
    env: {
      ...process.env,
      FAKE_HERDR_STATE: '',
      HOME: fakeReal,
      USERPROFILE: fakeReal,
      LOCALAPPDATA: join(fakeReal, 'local'),
      APPDATA: join(fakeReal, 'roaming'),
      XDG_STATE_HOME: join(fakeReal, 'xdg'),
    },
  })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  const out = JSON.parse(r.stdout.toString().trim()) as {
    local: string
    app: string
    xdg: string
    log: string
  }
  expect(out.local.startsWith(tmpdir())).toBe(true)
  expect(out.app.startsWith(tmpdir())).toBe(true)
  expect(out.xdg.startsWith(tmpdir())).toBe(true)
  expect(out.log.startsWith(out.local)).toBe(true)
  expect(out.log.startsWith(fakeReal)).toBe(false)
})

describe('isolatedHome() and enterSandbox() unwind in LIFO order in both nesting orders (#1094)', () => {
  const snapshot = () => ({
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    HERDR_BIN_PATH: process.env.HERDR_BIN_PATH,
    HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
    BOARD_SSH_BIN_PATH: process.env.BOARD_SSH_BIN_PATH,
    PATH: process.env.PATH,
    FAKE_HERDR_STATE: process.env.FAKE_HERDR_STATE,
    FAKE_HERDR_LOG: process.env.FAKE_HERDR_LOG,
    homedir: homedir(),
  })
  const before = snapshot()

  test('isolatedHome() then enterSandbox() restores pre-test env and homedir', async () => {
    const isoDir = isolatedHome()
    const box = await sandbox()
    enterSandbox(box)
    expect(process.env.HOME).toBe(join(box.dir, 'home'))
    expect(process.env.HERDR_BIN_PATH).toBe(box.env.HERDR_BIN_PATH as string)
    expect(existsSync(isoDir)).toBe(true)
  })

  test('enterSandbox() then isolatedHome() restores pre-test env and homedir', async () => {
    const box = await sandbox()
    enterSandbox(box)
    const isoDir = isolatedHome()
    expect(process.env.HOME).toBe(join(isoDir, 'home'))
    expect(process.env.HERDR_BIN_PATH).toBe(join(isoDir, 'no-herdr.exe'))
  })

  afterAll(() => {
    expect(snapshot()).toEqual(before)
    expect(process.env.HERDR_BIN_PATH).toBe(HERDR_GUARD_BIN)
  })
})

afterAll(() => {
  // Registered by onTestFinished: the directory is gone once the test ended.
  expect(dirs.length).toBe(1)
  for (const dir of dirs) expect(existsSync(dir)).toBe(false)
  dirs = []
})
