// Dedicated systemd user scopes for the board's web and wake processes (#1208).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateProcessScope } from '../../src/adapters/process-scope.ts'
import {
  alreadyInOwnScope,
  BOARD_SCOPE_CPU_WEIGHT,
  BOARD_SCOPE_MEMORY_LOW_MB,
  scopeBusctlArgs,
  scopeUnitName,
} from '../../src/core/process-scope.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

describe('process-scope pure helpers (#1208)', () => {
  test('scopeUnitName and alreadyInOwnScope detect role-matched scopes only', () => {
    expect(scopeUnitName('web', 1234)).toBe('agent-board-web-1234.scope')
    expect(scopeUnitName('wake', 5678)).toBe('agent-board-wake-5678.scope')
    expect(alreadyInOwnScope('0::/user.slice/user-1001.slice/user@1001.service/app.slice/herdr.service\n', 'web')).toBe(
      false,
    )
    expect(
      alreadyInOwnScope(
        '0::/user.slice/user-1001.slice/user@1001.service/app.slice/agent-board-web-1234.scope\n',
        'web',
      ),
    ).toBe(true)
    expect(
      alreadyInOwnScope(
        '0::/user.slice/user-1001.slice/user@1001.service/app.slice/agent-board-web-1234.scope\n',
        'wake',
      ),
    ).toBe(false)
  })

  test('scopeBusctlArgs builds StartTransientUnit call with CPUWeight and MemoryLow', () => {
    expect(scopeBusctlArgs({ role: 'web', pid: 0 })).toBeNull()
    expect(scopeBusctlArgs({ role: 'web', pid: -5 })).toBeNull()
    const args = scopeBusctlArgs({ role: 'wake', pid: 4321 })
    expect(args).toEqual([
      '--user',
      'call',
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      'StartTransientUnit',
      'ssa(sv)a(sa(sv))',
      'agent-board-wake-4321.scope',
      'fail',
      '4',
      'PIDs',
      'au',
      '1',
      '4321',
      'CPUWeight',
      't',
      String(BOARD_SCOPE_CPU_WEIGHT),
      'MemoryLow',
      't',
      String(BOARD_SCOPE_MEMORY_LOW_MB * 1024 * 1024),
      'Description',
      's',
      'agent-board wake',
      '0',
    ])
  })
})

describe('isolateProcessScope (#1208)', () => {
  test('skips outside Linux and under BOARD_NO_SCOPE / BOARD_TEST_PACE', async () => {
    expect(await isolateProcessScope({ role: 'web', platform: 'darwin' })).toEqual({
      ok: false,
      skipped: 'non-linux',
    })
    expect(await isolateProcessScope({ role: 'wake', platform: 'win32' })).toEqual({
      ok: false,
      skipped: 'non-linux',
    })
    expect(
      await isolateProcessScope({
        role: 'web',
        platform: 'linux',
        env: { BOARD_NO_SCOPE: '1', XDG_RUNTIME_DIR: '/run/user/1000' },
      }),
    ).toEqual({ ok: false, skipped: 'disabled' })
    expect(
      await isolateProcessScope({
        role: 'wake',
        platform: 'linux',
        env: { BOARD_TEST_PACE: '0.02', XDG_RUNTIME_DIR: '/run/user/1000' },
      }),
    ).toEqual({ ok: false, skipped: 'disabled' })
  })

  test('skips busctl when already in own scope and never throws on busctl failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scope-cg-'))
    dirs.push(dir)
    const cgFile = join(dir, 'cgroup')
    writeFileSync(cgFile, '0::/user.slice/app.slice/agent-board-web-999.scope\n')

    let called = 0
    const already = await isolateProcessScope({
      role: 'web',
      platform: 'linux',
      procCgroup: cgFile,
      runBusctl: async () => {
        called++
        return { ok: true }
      },
    })
    expect(already).toEqual({ ok: true, skipped: 'already-in-scope' })
    expect(called).toBe(0)

    writeFileSync(cgFile, '0::/user.slice/app.slice/herdr.service\n')
    const logs: string[] = []
    const okRes = await isolateProcessScope({
      role: 'wake',
      platform: 'linux',
      procCgroup: cgFile,
      log: m => logs.push(m),
      runBusctl: async args => {
        expect(args).toContain(`agent-board-wake-${process.pid}.scope`)
        return { ok: true }
      },
    })
    expect(okRes).toEqual({ ok: true, unit: `agent-board-wake-${process.pid}.scope` })
    expect(logs[0]).toContain(`isolated wake pid ${process.pid}`)

    const failLogs: string[] = []
    const failRes = await isolateProcessScope({
      role: 'web',
      platform: 'linux',
      procCgroup: cgFile,
      log: m => failLogs.push(m),
      runBusctl: async () => ({ ok: false, stderr: 'dbus unavailable' }),
    })
    expect(failRes).toEqual({ ok: false, skipped: 'busctl-failed' })
    expect(failLogs[0]).toContain('dbus unavailable')
  })

  const hasUserBus =
    process.platform === 'linux' &&
    Boolean(process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS) &&
    existsSync('/usr/bin/busctl')

  if (hasUserBus) {
    test('real Linux child moves into agent-board-web-<pid>.scope with CPUWeight=500 and MemoryLow=128M', async () => {
      const adapterPath = join(import.meta.dir, '..', '..', 'src', 'adapters', 'process-scope.ts')
      const cleanEnv = { ...process.env }
      delete cleanEnv.BOARD_NO_SCOPE
      delete cleanEnv.BOARD_TEST_PACE
      const script = `
        import { readFileSync } from 'node:fs';
        import { isolateProcessScope } from ${JSON.stringify(adapterPath)};
        const res = await isolateProcessScope({ role: 'web' });
        let cg = '';
        for (let i = 0; i < 15; i++) {
          cg = readFileSync('/proc/self/cgroup', 'utf8').trim().replace(/^0::/, '');
          if (cg.endsWith('agent-board-web-' + process.pid + '.scope')) break;
          await Bun.sleep(20);
        }
        const cpuWeight = readFileSync('/sys/fs/cgroup' + cg + '/cpu.weight', 'utf8').trim();
        const memLow = readFileSync('/sys/fs/cgroup' + cg + '/memory.low', 'utf8').trim();
        console.log(JSON.stringify({ pid: process.pid, res, cg, cpuWeight, memLow }));
      `
      const proc = Bun.spawn([process.execPath, '-e', script], {
        env: cleanEnv,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      const out = JSON.parse(stdout.trim()) as {
        pid: number
        res: { ok: boolean; unit?: string }
        cg: string
        cpuWeight: string
        memLow: string
      }
      expect(out.res).toEqual({ ok: true, unit: `agent-board-web-${out.pid}.scope` })
      expect(out.cg).toContain(`agent-board-web-${out.pid}.scope`)
      expect(out.cpuWeight).toBe('500')
      expect(out.memLow).toBe(String(128 * 1024 * 1024))
    })
  }
})
