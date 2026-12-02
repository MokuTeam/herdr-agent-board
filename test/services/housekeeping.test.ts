// Node housekeeping service, browser profile discovery, dry-run, and config editing (#652).
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeHome } from '../../src/adapters/claude-home.ts'
import { editHousekeeping, loadConfig } from '../../src/adapters/config-file.ts'
import { discoverBrowserProfiles } from '../../src/adapters/housekeeping-browser.ts'
import type { Item } from '../../src/core/types.ts'
import { createHerdrWake } from '../../src/integrations/herdr-wake.ts'
import type { Deps } from '../../src/services/deps.ts'
import { createHousekeeping } from '../../src/services/housekeeping.ts'
import type { SleepOutcome } from '../../src/services/sleep.ts'
import { oldPluginInstalled } from '../../src/services/wake/start.ts'
import { isolatedHome } from '../support/env.ts'

const dirs: string[] = []
function makeDir(prefix = 'hk-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const NOW = 1_780_000_000_000
const MIN = 60_000

const item = (key: string, over: Partial<Item> = {}): Item =>
  ({
    key,
    session: key,
    pane: `w1:p-${key}`,
    workspace: 'Work',
    cwd: '/work',
    status: 'idle',
    name: key,
    autoName: key,
    category: 'work',
    categorySet: false,
    column: 'idle',
    attention: '',
    agent: 'claude',
    activity: NOW - 60 * MIN,
    ...over,
  }) as Item

describe('createHousekeeping', () => {
  test('off by default: schedules zero timers and runs nothing', async () => {
    let intervals = 0
    let loadCalls = 0
    let inspectCalls = 0
    const hk = createHousekeeping({
      deps: { cfg: {} } as unknown as Deps,
      items: () => [],
      log: () => {},
      claudeTmpRoots: [],
      clock: {
        now: () => NOW,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: () => {
          intervals++
          return 1
        },
        clearInterval: () => {},
      },
      load: async () => {
        loadCalls++
        return { cpus: 8, memTotalMb: 16_000, memAvailableMb: 1000, load: [0.5, 0.5, 0.5] }
      },
      inspect: async () => {
        inspectCalls++
        return { reachable: true, leasesKnown: true, leases: [], profiles: [] }
      },
    })
    await hk.checkMemory()
    await hk.sweepTabs()
    await hk.sweepClaudeTmp()
    hk.close()
    expect(intervals).toBe(0)
    expect(loadCalls).toBe(0)
    expect(inspectCalls).toBe(0)
  })

  test('timers: false (offline --dry-run) arms zero timers even when enabled in config.json', () => {
    let intervals = 0
    const hk = createHousekeeping({
      deps: {
        cfg: { housekeeping: { memory: { on: true }, tabs: { on: true }, claudeTmp: { on: true } } },
      } as unknown as Deps,
      items: () => [],
      log: () => {},
      claudeTmpRoots: [],
      timers: false,
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: () => {
          intervals++
          return 1
        },
        clearInterval: () => {},
      },
    })
    hk.sync({ memory: { on: true }, tabs: { on: true } })
    hk.close()
    expect(intervals).toBe(0)
  })

  test('memory guard warns once until recovery, delivers to day session + notifyTo, skips kept sessions, and sleeps longest-idle until above actionMb', async () => {
    let availMb = 3100
    const sleptTargets: string[] = []
    const notices: [string, string][] = []
    const delivered: [string, string][] = []
    const remoteNotices: [string, string][] = []
    const logs: string[] = []
    const items = [
      item('day-1', { status: 'idle', day: true, activity: NOW - 240 * MIN }),
      item('working', { status: 'working', activity: NOW - 200 * MIN }),
      item('codex-old', { status: 'idle', agent: 'codex', activity: NOW - 150 * MIN }),
      item('anna', { status: 'idle', activity: NOW - 120 * MIN }),
      item('ben', { status: 'idle', activity: NOW - 90 * MIN }),
      item('cara', { status: 'idle', activity: NOW - 30 * MIN }),
    ]

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            memory: { on: true, warnMb: 3500, actionMb: 2500, maxSleepPerRound: 2, notifyTo: 'Master-Remote' },
          },
        },
      } as unknown as Deps,
      items: () => items,
      log: l => logs.push(l),
      hostName: 'server-2',
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: availMb, load: [0.4, 0.4, 0.4] }),
      sleep: async (_deps, _items, targets): Promise<SleepOutcome[]> => {
        const target = targets[0] as string
        // codex-old is kept (notClaude) and must not count toward maxSleepPerRound!
        if (target === 'codex-old') return [{ target, result: 'kept', why: 'notClaude' }]
        sleptTargets.push(target)
        availMb += 550
        return [{ target, result: 'asleep' }]
      },
      sendNotice: async (title, body) => {
        notices.push([title, body])
      },
      deliverToSession: (target, text) => {
        delivered.push([target.key, text])
      },
      notifyRemote: async (target, text) => {
        remoteNotices.push([target, text])
      },
    })

    // 1. Below warning threshold: warns once, delivers to desktop + day session + remote notifyTo.
    await hk.checkMemory()
    await hk.checkMemory()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.[1]).toContain('Low memory on server-2')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.[0]).toBe('day-1')
    expect(remoteNotices).toHaveLength(1)
    expect(remoteNotices[0]?.[0]).toBe('Master-Remote')
    expect(sleptTargets).toEqual([])

    // 2. Drops below action threshold (1600 MB < 2500 MB): codex-old kept, sleeps anna (+550 -> 2150) then ben (+550 -> 2700 >= 2500), stops before cara!
    availMb = 1600
    await hk.checkMemory()
    expect(sleptTargets).toEqual(['anna', 'ben'])
    expect(notices).toHaveLength(2)
    expect(notices[1]?.[1]).toContain('slept anna, ben to free 1.1 GB')
    expect(delivered).toHaveLength(2)

    // 3. Recovers above warnMb -> clears warned state, logs recovery.
    availMb = 4200
    await hk.checkMemory()
    expect(hk.view().warned).toBe(false)
    hk.close()
  })

  test('slice headroom binds when host MemAvailable is higher, names slice headroom, and stays unchanged without a limit', async () => {
    let headroomMb = 100
    const notices: string[] = []
    const sleptTargets: string[] = []
    let items: Item[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: { housekeeping: { memory: { on: true, warnMb: 3500, actionMb: 2500, maxSleepPerRound: 2 } } },
      } as unknown as Deps,
      items: () => items,
      log: () => {},
      claudeTmpRoots: [],
      hostName: 'server-2',
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 3686, load: [0.4, 0.4, 0.4] }),
      cgroup: async () => ({ limitMb: 11_776, headroomMb }),
      sleep: async (_deps, _items, targets): Promise<SleepOutcome[]> => {
        const target = targets[0] as string
        sleptTargets.push(target)
        headroomMb += 2500
        return [{ target, result: 'asleep' }]
      },
      sendNotice: async (_title, body) => {
        notices.push(body)
      },
    })

    // Host has 3.6 GB, slice headroom is 100 MB (11.4 GB of 11.5 GB) -> action level, message names slice headroom.
    await hk.checkMemory()
    expect(notices[0]).toContain('slice headroom 100 MB of 11.5 GB')
    expect(hk.view().lastMemBound).toBe('slice')
    expect(hk.view().lastSliceLimitMb).toBe(11_776)

    // With an eligible idle session, sleeps it and checks slice headroom (not host 3.6 GB) in the loop.
    items = [item('anna', { status: 'idle', activity: NOW - 120 * MIN })]
    await hk.checkMemory()
    expect(sleptTargets).toEqual(['anna'])
    expect(notices[1]).toContain('slice headroom 2.5 GB of 11.5 GB')
    hk.close()

    // No cgroup limit with host 3.6 GB -> ok, no notices.
    const noLimitNotices: string[] = []
    const hkNoLimit = createHousekeeping({
      deps: { cfg: { housekeeping: { memory: { on: true, warnMb: 3500, actionMb: 2500 } } } } as unknown as Deps,
      items: () => items,
      log: () => {},
      claudeTmpRoots: [],
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 3686, load: [0.4, 0.4, 0.4] }),
      cgroup: async () => null,
      sendNotice: async (_t, b) => {
        noLimitNotices.push(b)
      },
    })
    await hkNoLimit.checkMemory()
    expect(noLimitNotices).toEqual([])
    expect(hkNoLimit.view().lastMemBound).toBe('host')
    hkNoLimit.close()
  })

  test('tab sweep closes only eligible tabs, keeps beforeunload/error tabs with logs, logs host only, and dryRun touches nothing', async () => {
    const dir = makeDir()
    const seenFile = join(dir, 'tabs-seen.json')
    const closedUrls: string[] = []
    const logs: string[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: { housekeeping: { tabs: { on: true, idleMinutes: 120 } } },
      } as unknown as Deps,
      items: () => [item('worker', { status: 'working' })],
      log: l => logs.push(l),
      seenFile,
      claudeTmpRoots: [],
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 7000, load: [0.2, 0.2, 0.2] }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [{ profile: 'bsd', tabId: 1 }],
        profiles: [
          {
            name: 'bsd',
            cdpPort: 9223,
            tabs: [
              {
                tabId: 1,
                windowId: 1,
                url: 'https://leased.example.com/secret',
                pinned: false,
                active: false,
                lastAccessed: NOW - 300 * MIN,
              },
              {
                tabId: 2,
                windowId: 1,
                url: 'https://close-me.example.com/private?token=abc',
                pinned: false,
                active: false,
                lastAccessed: NOW - 200 * MIN,
              },
              {
                tabId: 3,
                windowId: 1,
                url: 'https://unsaved.example.com/edit',
                pinned: false,
                active: false,
                lastAccessed: NOW - 250 * MIN,
              },
              {
                tabId: 4,
                windowId: 1,
                url: 'https://keep.example.com/home',
                pinned: true,
                active: true,
                lastAccessed: NOW - 300 * MIN,
              },
            ],
          },
        ],
      }),
      closeTab: async ({ url }) => {
        if (url.includes('unsaved.example.com')) return { closed: false, reason: 'beforeunload' }
        closedUrls.push(url)
        return { closed: true }
      },
    })

    // Dry run first: closes NOTHING and exposes NO full URLs in JSON.
    const dry = await hk.dryRun()
    expect(closedUrls).toEqual([])
    expect(dry.tabs.profiles[0]?.close.map(c => c.host)).toEqual(['unsaved.example.com', 'close-me.example.com'])
    expect(JSON.stringify(dry)).not.toContain('token=abc')

    // Real sweep: closes close-me, respects beforeunload on unsaved, logs hosts only (no query/token!).
    await hk.sweepTabs()
    expect(closedUrls).toEqual(['https://close-me.example.com/private?token=abc'])
    expect(logs.join('\n')).toContain('host: close-me.example.com')
    expect(logs.join('\n')).toContain('beforeunload')
    expect(logs.join('\n')).not.toContain('token=abc')
    hk.close()
  })

  test('discoverBrowserProfiles parses ~/browser/profiles/*.env and editHousekeeping validates and prunes settings', () => {
    const home = makeDir('hk-home-')
    const profDir = join(home, 'browser', 'profiles')
    mkdirSync(profDir, { recursive: true })
    writeFileSync(join(profDir, 'bsd.env'), 'PROFILE=bsd\nCDP_PORT=9223\nMOKUTAB_PORT=12306\n')
    writeFileSync(join(profDir, 'bb.env'), 'PROFILE=bb\nCDP_PORT=9224\n')
    expect(discoverBrowserProfiles(home)).toEqual([
      { name: 'bb', cdpPort: 9224 },
      { name: 'bsd', cdpPort: 9223, mokutabPort: 12306 },
    ])

    isolatedHome()
    expect(editHousekeeping({ memory: { on: 'yes' } }).ok).toBe(false)
    expect(editHousekeeping({ memory: { warnMb: 50 } }).ok).toBe(false)
    expect(editHousekeeping({ memory: { warnMb: 1500, actionMb: 2500 } }).ok).toBe(false)
    expect(
      editHousekeeping({
        memory: { on: true, warnMb: 3500, actionMb: 2500 },
        tabs: { on: true, idleMinutes: 90 },
        claudeTmp: { on: true, maxAgeDays: 5 },
      }).ok,
    ).toBe(true)
    expect(loadConfig().housekeeping).toEqual({
      memory: { on: true, warnMb: 3500, actionMb: 2500 },
      tabs: { on: true, idleMinutes: 90 },
      claudeTmp: { on: true, maxAgeDays: 5 },
    })
    expect(editHousekeeping({ claudeTmp: { maxAgeDays: 0 } }).ok).toBe(false)
    // Turning everything back off and clearing overrides prunes empty housekeeping section.
    expect(
      editHousekeeping({
        memory: { on: false, warnMb: null, actionMb: null },
        tabs: { on: false, idleMinutes: null },
        claudeTmp: { on: false, maxAgeDays: null },
      }).ok,
    ).toBe(true)
    expect(loadConfig().housekeeping).toBeUndefined()
  })

  test('claudeTmp sweep removes only unknown old dirs across roots, fails closed on stale board, wake errors, or mode-000 sessions, and skips win32', async () => {
    const base = makeDir('hk-claude-tmp-')
    const rootTmp = join(base, 'tmp', 'claude-1001')
    const rootCache = join(base, 'cache', 'claude-1001')
    const claudeDir = join(base, '.claude')
    const sessionsDir = join(claudeDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ sessionId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', kind: 'interactive', pid: process.pid }),
    )
    const realHome = createClaudeHome(claudeDir)

    const DAY = 86_400_000
    const S_BOARD = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const S_LIVE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const S_RECENT = '11111111-1111-4111-8111-111111111111'
    const S_OLD_SOLE = '22222222-2222-4222-8222-222222222222'
    const S_OLD_SHARED = '33333333-3333-4333-8333-333333333333'
    const S_OLD_CACHE = '44444444-4444-4444-8444-444444444444'

    const mk = (root: string, proj: string, sid: string, mtime: number) => {
      const p = join(root, proj, sid)
      mkdirSync(p, { recursive: true })
      writeFileSync(join(p, 'out.txt'), 'data')
      utimesSync(join(p, 'out.txt'), new Date(mtime), new Date(mtime))
      utimesSync(p, new Date(mtime), new Date(mtime))
      return p
    }
    const boardDir = mk(rootTmp, '-proj-shared', S_BOARD, NOW - 10 * DAY)
    const oldSharedDir = mk(rootTmp, '-proj-shared', S_OLD_SHARED, NOW - 5 * DAY)
    const liveDir = mk(rootTmp, '-proj-live', S_LIVE, NOW - 10 * DAY)
    const recentDir = mk(rootTmp, '-proj-recent', S_RECENT, NOW - 1 * DAY)
    const oldSoleDir = mk(rootTmp, '-proj-sole', S_OLD_SOLE, NOW - 6 * DAY)
    const oldCacheDir = mk(rootCache, '-proj-cache', S_OLD_CACHE, NOW - 4 * DAY)

    const wakeDown = createHerdrWake('http://127.0.0.1:12421', (() =>
      Promise.reject(new Error('timeout'))) as unknown as typeof fetch)
    await wakeDown.sleepers()
    const wakeOk = createHerdrWake(
      'http://127.0.0.1:12421',
      (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch,
    )
    await wakeOk.sleepers()

    let stale = true
    let firstDelayArmed = 0
    let firstDelayCleared = 0
    const logs: string[] = []
    const hkDeps = {
      cfg: { housekeeping: { claudeTmp: { on: true, maxAgeDays: 3 } } },
      claude: realHome,
      profiles: () => ({ list: [], inherited: null, inheritedDir: base }),
      wake: wakeDown,
    } as unknown as Deps
    const hk = createHousekeeping({
      deps: hkDeps,
      items: () => (stale ? [] : [item(S_BOARD)]),
      stale: () => stale,
      log: l => logs.push(l),
      claudeTmpRoots: [rootTmp, rootCache],
      platform: 'linux',
      clock: {
        now: () => NOW,
        setTimeout: () => {
          firstDelayArmed++
          return 1
        },
        clearTimeout: () => {
          firstDelayCleared++
        },
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 7000, load: [0.2, 0.2, 0.2] }),
      inspect: async () => ({ reachable: true, leasesKnown: true, leases: [], profiles: [] }),
    })

    expect(firstDelayArmed).toBe(1)

    // 1. Stale board refuses sweep and removes nothing.
    expect((await hk.dryRun()).claudeTmp?.skippedReason).toBe('stale-board')
    await hk.sweepClaudeTmp()
    expect(existsSync(oldSoleDir)).toBe(true)

    // 2. Failed herdr-wake sleepers() fetch refuses sweep and removes nothing.
    stale = false
    expect((await hk.dryRun()).claudeTmp?.skippedReason).toBe('wake-unknown')
    await hk.sweepClaudeTmp()
    expect(existsSync(oldSoleDir)).toBe(true)

    // 3. Unreadable sessions/ (mode 000) with real ClaudeHome fails closed and removes nothing.
    hkDeps.wake = wakeOk
    chmodSync(sessionsDir, 0o000)
    try {
      expect((await hk.dryRun()).claudeTmp?.skippedReason).toBe('live-unknown')
      await hk.sweepClaudeTmp()
      expect(existsSync(oldSoleDir)).toBe(true)
    } finally {
      chmodSync(sessionsDir, 0o755)
    }

    // 4. Dry run identifies only the 3 unknown old dirs across both roots and deletes nothing.
    const dry = await hk.dryRun()
    expect(dry.claudeTmp?.remove.map(r => r.sessionId)).toEqual([S_OLD_SOLE, S_OLD_SHARED, S_OLD_CACHE])
    expect(existsSync(oldSoleDir)).toBe(true)
    expect(existsSync(oldSharedDir)).toBe(true)
    expect(existsSync(oldCacheDir)).toBe(true)

    // 5. Real sweep deletes only the 3 unknown old dirs across both roots and empty project dirs.
    await hk.sweepClaudeTmp()
    expect(existsSync(oldSoleDir)).toBe(false)
    expect(existsSync(join(rootTmp, '-proj-sole'))).toBe(false)
    expect(existsSync(oldSharedDir)).toBe(false)
    expect(existsSync(join(rootTmp, '-proj-shared'))).toBe(true)
    expect(existsSync(oldCacheDir)).toBe(false)
    expect(existsSync(join(rootCache, '-proj-cache'))).toBe(false)
    expect(existsSync(boardDir)).toBe(true)
    expect(existsSync(liveDir)).toBe(true)
    expect(existsSync(recentDir)).toBe(true)
    expect(logs.join('\n')).toContain('removed 3 stale Claude temp dirs (older than 3d)')
    hk.close()
    expect(firstDelayCleared).toBe(1)

    // 6. Windows skips the sweep completely.
    const winDir = mk(rootTmp, '-proj-win', S_OLD_SOLE, NOW - 6 * DAY)
    const hkWin = createHousekeeping({
      deps: { cfg: { housekeeping: { claudeTmp: { on: true, maxAgeDays: 3 } } } } as unknown as Deps,
      items: () => [],
      log: () => {},
      claudeTmpRoots: [rootTmp],
      platform: 'win32',
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
    })
    await hkWin.sweepClaudeTmp()
    expect(existsSync(winDir)).toBe(true)
    hkWin.close()
  })

  test('claudeTmp sweep re-reads live sessions per deletion (mid-scan) and runs when wake is false with no herdr-wake', async () => {
    const base = makeDir('hk-midscan-')
    const root = join(base, 'claude-1001')
    const claudeDir = join(base, '.claude')
    const sessionsDir = join(claudeDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const realHome = createClaudeHome(claudeDir)
    const DAY = 86_400_000
    const oldMs = NOW - 30 * DAY
    const oldDate = new Date(oldMs)

    const S_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const S_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const fillOld = (proj: string, sid: string) => {
      const dir = join(root, proj, sid)
      mkdirSync(dir, { recursive: true })
      for (let i = 0; i < 1500; i++) {
        const f = join(dir, `f${i}`)
        writeFileSync(f, '')
        utimesSync(f, oldDate, oldDate)
      }
      utimesSync(dir, oldDate, oldDate)
      return dir
    }
    const dirA = fillOld('-proj-a', S_A)
    const dirB = fillOld('-proj-b', S_B)

    const wakeRefused = createHerdrWake('http://127.0.0.1:9', (() =>
      Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch)
    await wakeRefused.sleepers()

    // 1. "wake": false + herdr-wake plugin installed + failing /sleeping keeps the dirs.
    const hkWithPlugin = createHousekeeping({
      deps: {
        cfg: {
          wake: false,
          wakeUrl: 'http://127.0.0.1:9',
          housekeeping: { claudeTmp: { on: true, maxAgeDays: 3 } },
        },
        claude: realHome,
        profiles: () => ({ list: [], inherited: null, inheritedDir: base }),
        wake: wakeRefused,
      } as unknown as Deps,
      items: () => [],
      stale: () => false,
      oldWakePlugin: () =>
        oldPluginInstalled({ herdr: async <T = unknown>() => ({ plugins: [{ plugin_id: 'herdr-wake' }] }) as T }),
      log: () => {},
      claudeTmpRoots: [root],
      platform: 'linux',
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 7000, load: [0.2, 0.2, 0.2] }),
      inspect: async () => ({ reachable: true, leasesKnown: true, leases: [], profiles: [] }),
    })
    expect((await hkWithPlugin.dryRun()).claudeTmp?.skippedReason).toBe('wake-unknown')
    await hkWithPlugin.sweepClaudeTmp(true)
    expect(existsSync(dirA)).toBe(true)
    expect(existsSync(dirB)).toBe(true)
    hkWithPlugin.close()

    // 2. herdr-wake failing mid-scan aborts and keeps the sleeper's dir.
    let wakeHealthy = true
    const wakeFlip = createHerdrWake('http://127.0.0.1:9', (async () => {
      if (!wakeHealthy) throw new Error('wake down')
      return new Response(JSON.stringify([{ session: S_A }]), { status: 200 })
    }) as unknown as typeof fetch)
    await wakeFlip.sleepers()
    let boardItems: Item[] = [item(S_A)]
    const hkFlip = createHousekeeping({
      deps: {
        cfg: { wakeUrl: 'http://127.0.0.1:9', housekeeping: { claudeTmp: { on: true, maxAgeDays: 3 } } },
        claude: realHome,
        profiles: () => ({ list: [], inherited: null, inheritedDir: base }),
        wake: wakeFlip,
      } as unknown as Deps,
      items: () => boardItems,
      stale: () => false,
      log: () => {},
      claudeTmpRoots: [root],
      platform: 'linux',
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 7000, load: [0.2, 0.2, 0.2] }),
      inspect: async () => ({ reachable: true, leasesKnown: true, leases: [], profiles: [] }),
    })
    const flipSweep = hkFlip.sweepClaudeTmp(true)
    wakeHealthy = false
    wakeFlip.forget()
    await wakeFlip.sleepers()
    boardItems = []
    await flipSweep
    expect(existsSync(dirA)).toBe(true)
    expect(existsSync(dirB)).toBe(true)
    hkFlip.close()

    // 3. With "wake": false and NO herdr-wake plugin, sweep still runs and re-reads live sessions per deletion.
    const hk = createHousekeeping({
      deps: {
        cfg: {
          wake: false,
          wakeUrl: 'http://127.0.0.1:9',
          housekeeping: { claudeTmp: { on: true, maxAgeDays: 3 } },
        },
        claude: realHome,
        profiles: () => ({ list: [], inherited: null, inheritedDir: base }),
        wake: wakeRefused,
      } as unknown as Deps,
      items: () => [],
      stale: () => false,
      oldWakePlugin: () => oldPluginInstalled({ herdr: async <T = unknown>() => ({ plugins: [] }) as T }),
      log: () => {},
      claudeTmpRoots: [root],
      platform: 'linux',
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 7000, load: [0.2, 0.2, 0.2] }),
      inspect: async () => ({ reachable: true, leasesKnown: true, leases: [], profiles: [] }),
    })

    const dry = await hk.dryRun()
    expect(dry.claudeTmp?.skippedReason).toBeUndefined()
    expect(dry.claudeTmp?.remove.map(r => r.sessionId).sort()).toEqual([S_A, S_B])

    // Start sweep, then register S_B as live while the chunked async scan yields.
    const sweep = hk.sweepClaudeTmp(true)
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ sessionId: S_B, kind: 'interactive', pid: process.pid, status: 'idle' }),
    )
    await sweep
    expect(existsSync(dirA)).toBe(false)
    expect(existsSync(dirB)).toBe(true)
    hk.close()
  }, 20_000)
})
