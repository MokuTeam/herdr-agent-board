import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCodexHome } from '../../src/adapters/codex-home.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { clearSpendCache } from '../../src/adapters/spend-reader.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { dateIn, type SpendReport, spendMonth } from '../../src/core/spend.ts'
import type { Config } from '../../src/core/types.ts'
import { SPEND_USAGE, spendCmd } from '../../src/entrypoints/spend-cli.ts'
import { isolatedHome } from '../support/env.ts'

afterEach(() => {
  clearSpendCache()
})

describe('board spend CLI', () => {
  test('December and January follow the report time zone at the year boundary', () => {
    const now = Date.parse('2027-01-01T04:00:00Z')
    const west = dateIn(now, 'America/Los_Angeles')
    const east = dateIn(now, 'Asia/Tokyo')
    expect(west).toBe('2026-12-31')
    expect(spendMonth('2026-12', east)).toEqual({ from: '2026-12-01', to: '2026-12-31' })
    expect(spendMonth('2027-01', east)).toEqual({ from: '2027-01-01', to: '2027-01-01' })
    expect(spendMonth('2027-01', '2027-02-01')).toEqual({ from: '2027-01-01', to: '2027-01-31' })
  })

  test('prints summary, lane filter, --day, --json, --help, and usage errors cleanly', async () => {
    const dir = isolatedHome()
    const home = join(dir, 'home')
    const claudeRoot = join(home, '.claude')
    const workDir = join(home, 'atlas')
    const personalDir = join(home, 'personal')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(personalDir, { recursive: true })

    const p1 = join(claudeRoot, 'projects', projectFolderName(workDir))
    const p2 = join(claudeRoot, 'projects', projectFolderName(personalDir))
    mkdirSync(p1, { recursive: true })
    mkdirSync(p2, { recursive: true })

    writeFileSync(
      join(p1, 's-atlas.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        cwd: workDir,
        timestamp: '2026-11-23T10:00:00Z',
        message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 200 } },
      })}\n`,
    )
    writeFileSync(
      join(p2, 's-pers.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        cwd: personalDir,
        timestamp: '2026-11-22T10:00:00Z',
        message: { id: 'm2', model: 'claude-sonnet-4-6', usage: { input_tokens: 300, output_tokens: 50 } },
      })}\n`,
    )

    const cfg: Config = {
      language: 'en',
      categories: [
        { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [workDir] },
        { id: 'personal', title: 'Personal', color: 'green', paths: [personalDir] },
        { id: 'other', title: 'Other', color: 'gray', paths: [] },
      ],
      placement: 'workspace',
      workspace: 'Board',
      refreshSec: 2,
      wakeUrl: null,
      scheduleWaitMin: 240,
    }
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeRoot, hidden: false, color: 'cyan' }],
      claudeRoot,
    )
    const deps = {
      profiles: () => profiles,
      homes: createProfileHomes(),
      codex: createCodexHome(join(home, 'no-codex')),
    }
    const now = Date.parse('2026-11-23T15:00:00Z')
    const run = async (argv: string[]) => {
      const out: string[] = []
      const err: string[] = []
      const code = await spendCmd(argv, {
        cfg,
        deps,
        now,
        zone: 'UTC',
        codexRoots: [],
        piRoots: [],
        out: l => out.push(l),
        err: l => err.push(l),
      })
      return { code, out: out.join('\n'), err: err.join('\n') }
    }

    const help = await run(['--help'])
    expect(help).toEqual({ code: 0, out: SPEND_USAGE, err: '' })

    const today = await run([])
    expect(today.code).toBe(0)
    expect(today.out).toContain('spend · 2026-11-23 · total 1.2k')
    expect(today.out).toContain('atlas · 1.2k')
    expect(today.out).not.toContain('personal')

    const yesterdayJson = await run(['--day', 'yesterday', '--json'])
    expect(yesterdayJson.code).toBe(0)
    const parsed = JSON.parse(yesterdayJson.out) as SpendReport
    expect(parsed.schemaVersion).toBe(2)
    expect(parsed.breakdown?.profiles[0]).toMatchObject({ name: 'default', tokens: 350 })
    expect(parsed.breakdown?.providers[0]?.models[0]).toMatchObject({ name: 'claude-sonnet-4-6', estimateUsd: 0.00165 })
    expect(parsed.from).toBe('2026-11-22')
    expect(parsed.total.total).toBe(350)
    expect(parsed.lanes.map(l => l.lane)).toEqual(['personal'])

    const filtered = await run(['--from', '2026-11-22', '--to', '2026-11-23', '--lane', 'atlas'])
    expect(filtered.code).toBe(0)
    expect(filtered.out).toContain('lane atlas · total 1.2k')

    const month = await run(['--month', '2026-11', '--json'])
    expect(month.code).toBe(0)
    expect(JSON.parse(month.out)).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-23',
      schemaVersion: 2,
      total: { total: 1550 },
    })
    const leap = await run(['--month', '2024-02'])
    expect(leap.out).toContain('2024-02-01..2024-02-29')
    const quarter = await run(['--from', '2026-08-24', '--to', '2026-12-31', '--lane', 'atlas', '--json'])
    expect(quarter.code).toBe(0)
    expect(JSON.parse(quarter.out)).toMatchObject({
      to: '2026-11-23',
      schemaVersion: 2,
      lane: 'atlas',
      total: { total: 1200 },
    })
    for (const [args, reason] of [
      [['--from', '2026-08-23', '--to', '2026-11-23'], '92 days'],
      [['--from', '2026-02-30'], 'YYYY-MM-DD'],
      [['--from', '2026-11-22', '--to', '2026-11-21'], 'on or after'],
      [['--from', '2026-11-24'], 'future'],
      [['--day', '2026-11-24'], 'future'],
      [['--month', '2026-12'], 'future'],
    ] as const) {
      const rejected = await run([...args, '--json'])
      expect(rejected.code).toBe(1)
      expect(JSON.parse(rejected.out).message.split('\n')[0]).toContain(reason)
    }

    for (const args of [
      ['--month', '2026-13'],
      ['--month', '2026-2'],
      ['--month', '2026-11', '--day', 'today'],
      ['--month', '2026-11', '--from', '2026-11-01'],
      ['--month', '2026-11', '--to', '2026-11-23'],
    ]) {
      const rejected = await run([...args, '--json'])
      expect(rejected.code).toBe(1)
      expect(JSON.parse(rejected.out)).toMatchObject({ ok: false, error: 'usage' })
    }

    const bad = await run(['--day', '2026-11-23', '--from', '2026-11-22', '--json'])
    expect(bad.code).toBe(1)
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, error: 'usage' })
  })

  test('formats multi-device report and handles node/master fallback with localOnly note (#1003)', async () => {
    const dir = isolatedHome()
    const home = join(dir, 'home')
    const claudeRoot = join(home, '.claude')
    const workDir = join(home, 'atlas')
    mkdirSync(workDir, { recursive: true })
    const p1 = join(claudeRoot, 'projects', projectFolderName(workDir))
    mkdirSync(p1, { recursive: true })
    writeFileSync(
      join(p1, 's-local.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        cwd: workDir,
        timestamp: '2026-11-23T10:00:00Z',
        message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } },
      })}\n`,
    )

    const cfg: Config = {
      language: 'en',
      categories: [
        { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [workDir] },
        { id: 'other', title: 'Other', color: 'gray', paths: [] },
      ],
      placement: 'workspace',
      workspace: 'Board',
      refreshSec: 2,
      wakeUrl: null,
      scheduleWaitMin: 240,
    }
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeRoot, hidden: false, color: 'cyan' }],
      claudeRoot,
    )
    const deps = {
      profiles: () => profiles,
      homes: createProfileHomes(),
      codex: createCodexHome(join(home, 'no-codex')),
    }
    const now = Date.parse('2026-11-23T15:00:00Z')

    const boardReport: SpendReport = {
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: 'atlas',
      total: { input: 600, output: 150, cacheRead: 0, cacheWrite: 0, total: 750, responses: 3 },
      lanes: [
        {
          lane: 'atlas',
          counts: { input: 600, output: 150, cacheRead: 0, cacheWrite: 0, total: 750, responses: 3 },
          byDay: { '2026-11-23': { input: 600, output: 150, cacheRead: 0, cacheWrite: 0, total: 750, responses: 3 } },
          sessions: 2,
        },
      ],
      days: [
        {
          day: '2026-11-23',
          counts: { input: 600, output: 150, cacheRead: 0, cacheWrite: 0, total: 750, responses: 3 },
          byLane: { atlas: { input: 600, output: 150, cacheRead: 0, cacheWrite: 0, total: 750, responses: 3 } },
        },
      ],
      sessions: [
        {
          key: '@server-1:s-remote',
          name: 'remote-sess',
          lane: 'atlas',
          agent: 'claude',
          device: 'server-1',
          counts: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 },
          byDay: { '2026-11-23': { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 } },
        },
        {
          key: 's-local',
          name: 'local-sess',
          lane: 'atlas',
          agent: 'claude',
          device: 'laptop',
          counts: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150, responses: 1 },
          byDay: { '2026-11-23': { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150, responses: 1 } },
        },
      ],
      devices: [
        {
          id: 'laptop',
          title: 'Laptop',
          status: 'ok',
          counts: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150, responses: 1 },
          sessions: 1,
        },
        {
          id: 'server-1',
          title: 'Server 1',
          status: 'ok',
          counts: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 },
          sessions: 1,
        },
        { id: 'server-2', title: 'Server 2', status: 'offline' },
        { id: 'server-3', title: 'Server 3', status: 'old' },
        { id: 'server-4', title: 'Server 4', status: 'old', detail: 'range' },
        { id: 'server-5', title: 'Server 5', status: 'error', detail: 'timeout' },
      ],
    }

    const asked: string[] = []
    const nodeOkOut: string[] = []
    const code1 = await spendCmd(['--day', 'today', '--lane', 'atlas'], {
      cfg,
      deps,
      now,
      role: 'node',
      fetchBoard: async (path, ms) => {
        expect(ms).toBe(35_000)
        asked.push(path)
        return { status: 200, body: boardReport as unknown as Record<string, unknown> }
      },
      out: l => nodeOkOut.push(l),
    })
    expect(code1).toBe(0)
    expect(asked).toEqual(['/api/spend?day=today&lane=atlas'])
    const text1 = nodeOkOut.join('\n')
    expect(text1).toContain('spend · 2026-11-23 · lane atlas · total 750')
    expect(text1).toContain('laptop (Laptop) · 150')
    expect(text1).toContain('server-1 (Server 1) · 600')
    expect(text1).toContain('server-2 (Server 2): not counted, offline')
    expect(text1).toContain('server-3 (Server 3): not counted, too old')
    expect(text1).toContain("server-4 (Server 4): This computer's board is too old for ranges over 6 weeks.")
    expect(text1).toContain('server-5 (Server 5): Still counting, try again in a minute.')
    expect(text1).toContain('remote-sess (server-1)')

    // At 04:00 UTC the 23rd is still in the future in Los Angeles.
    const node: string[] = []
    await spendCmd(['--from', '2026-11-23', '--to', '2026-12-31', '--json'], {
      cfg: { ...cfg, time: { on: true, zone: 'America/Los_Angeles' } },
      deps,
      now: Date.parse('2026-11-23T04:00:00Z'),
      role: 'node',
      fetchBoard: async (path, ms) => {
        expect(path).toBe('/api/spend?from=2026-11-23&to=2026-12-31')
        expect(ms).toBe(65_000)
        return { status: 200, body: { ...boardReport } }
      },
      out: l => node.push(l),
    })
    expect(JSON.parse(node.join(''))).toMatchObject({ to: '2026-11-23', total: { total: 750 } })

    // Let the master apply its own today, but don't accept a day from an older master as a month.
    const monthly: string[] = []
    await spendCmd(['--month', '2026-11', '--json'], {
      cfg,
      deps,
      now,
      codexRoots: [],
      piRoots: [],
      role: 'node',
      fetchBoard: async (path, ms) => {
        expect(ms).toBe(65_000)
        asked.push(path)
        return { status: 200, body: { ...boardReport } }
      },
      out: l => monthly.push(l),
    })
    expect(asked.at(-1)).toBe('/api/spend?month=2026-11')
    expect(JSON.parse(monthly.join(''))).toMatchObject({ localOnly: true, from: '2026-11-01', total: { total: 150 } })

    // Node offline fallback -> local only with note
    const offlineOut: string[] = []
    const code2 = await spendCmd(['--json'], {
      cfg,
      deps,
      now,
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
      role: 'node',
      fetchBoard: async () => ({ status: 503, body: { ok: false, error: 'node-master-offline' } }),
      out: l => offlineOut.push(l),
    })
    expect(code2).toBe(0)
    const offlineJson = JSON.parse(offlineOut.join('\n')) as SpendReport
    expect(offlineJson.total.total).toBe(150)
    expect(offlineJson.localOnly).toBe(true)
    expect(offlineJson.localNote).toContain('master is offline')

    // Master fallback when board server is down
    const masterDownOut: string[] = []
    const code3 = await spendCmd([], {
      cfg,
      deps,
      now,
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
      role: 'master',
      fetchBoard: async () => null,
      out: l => masterDownOut.push(l),
    })
    expect(code3).toBe(0)
    expect(masterDownOut.join('\n')).toContain('note: local only: board server is not running')
    expect(masterDownOut.join('\n')).toContain('spend · 2026-11-23 · total 150')
  })
})

describe('board spend --lane with sub-lanes (#1251)', () => {
  test('lane/sub is its lane while they are on: spend stays per lane; off, as typed', async () => {
    const paths: string[] = []
    const run = (subLanes: boolean | undefined, cfgOn = false) =>
      spendCmd(['--lane', 'atlas/ui'], {
        cfg: { language: 'en', categories: [], ...(cfgOn && { subLanes: true }) } as unknown as Config,
        deps: {} as never,
        role: 'node',
        fetchBoard: async path => {
          paths.push(path)
          return { status: 400, body: { error: 'stop here' } }
        },
        out: () => {},
        err: () => {},
        ...(subLanes !== undefined && { subLanes }),
      })
    await run(true)
    await run(false)
    await run(undefined, true)
    await run(false, true)
    expect(paths).toEqual([
      '/api/spend?lane=atlas',
      '/api/spend?lane=atlas%2Fui',
      '/api/spend?lane=atlas',
      '/api/spend?lane=atlas%2Fui',
    ])
  })
})
