// Node housekeeping service, browser profile discovery, dry-run, and config editing (#652).
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeHome } from '../../src/adapters/claude-home.ts'
import { editHousekeeping, loadConfig } from '../../src/adapters/config-file.ts'
import { dbFile, openDb } from '../../src/adapters/db.ts'
import { discoverBrowserProfiles, readProfileState } from '../../src/adapters/housekeeping-browser.ts'
import { pace } from '../../src/adapters/pacing.ts'
import { linuxPressure } from '../../src/adapters/sysload.ts'
import { appendEntry, createThread } from '../../src/adapters/work-thread-store.ts'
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

  test('memory guard reads the threads: holders of doing and held dones and running verifiers stay awake', async () => {
    isolatedHome()
    const me = (key: string) => ({ kind: 'session' as const, key, name: key })
    const db = openDb({ create: true })
    if (!db) throw new Error('no db')
    db.write('test', tx => {
      const make = (status: 'next' | 'doing' | 'waiting', who: string) =>
        createThread(tx, { lane: 'atlas', title: who, status, author: me('lead'), assignee: me(who), at: NOW }).head
      make('doing', 'anna')
      make('waiting', 'dora')
      const held = make('next', 'ben')
      appendEntry(tx, held.id, { at: NOW, author: me('cara'), type: 'note', set: { status: 'done', hold: true } })
      appendEntry(tx, held.id, {
        at: NOW,
        author: me('vera'),
        type: 'system',
        set: { verifier: { key: 'vera', name: 'verify-atlas-3', at: NOW, until: NOW + 30 * MIN } },
      })
    })
    db.close()

    const guard = (threads: boolean) =>
      createHousekeeping({
        deps: { cfg: { ...(threads && { threads: true }), housekeeping: { memory: { on: true } } } } as unknown as Deps,
        items: () => ['anna', 'ben', 'cara', 'vera', 'dora'].map(k => item(k)),
        log: () => {},
        claudeTmpRoots: [],
        timers: false,
        load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 1000, load: [0, 0, 0] }),
        inspect: async () => ({ reachable: false, leasesKnown: false, leases: [], profiles: [] }),
      })
    const plan = async (threads: boolean) => {
      const hk = guard(threads)
      const { memory } = await hk.dryRun()
      hk.close()
      return memory
    }

    const on = await plan(true)
    expect(on.candidates.map(c => c.name)).toEqual(['dora'])
    expect(on.skipped.map(s => [s.name, s.reason])).toEqual([
      ['anna', 'thread-doing'],
      ['ben', 'thread-verify'],
      ['cara', 'thread-verify'],
      ['vera', 'verifier'],
    ])
    // The round that sleeps keeps the same holders, and looks again before each sleep.
    const ago = (min: number) => ({ activity: NOW - min * MIN })
    let items = [item('anna'), item('vera'), item('dora', ago(120)), item('erik', ago(90)), item('finn', ago(60))]
    const slept: string[] = []
    const round = createHousekeeping({
      deps: { cfg: { threads: true, housekeeping: { memory: { on: true } } } } as unknown as Deps,
      items: () => items,
      log: () => {},
      claudeTmpRoots: [],
      timers: false,
      clock: { now: () => NOW, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {} },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 1000, load: [0, 0, 0] }),
      sendNotice: async () => {},
      sleep: async (_deps, _items, targets): Promise<SleepOutcome[]> => {
        const target = targets[0] as string
        slept.push(target)
        // erik takes a turn while dora is put to sleep.
        items = items.map(i => (i.key === 'erik' ? { ...i, activity: NOW } : i))
        return [{ target, result: 'asleep' }]
      },
    })
    await round.checkMemory()
    round.close()
    expect(slept).toEqual(['dora', 'finn'])
    // Threads off: nothing is read, as before.
    expect((await plan(false)).candidates).toHaveLength(5)
    // A database that cannot be read protects everyone.
    writeFileSync(dbFile(), 'not a database, '.repeat(300))
    for (const tail of ['-wal', '-shm']) rmSync(dbFile() + tail, { force: true })
    expect((await plan(true)).candidates).toEqual([])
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
    expect(editHousekeeping({ memory: { psiSomeAvg10: 0 } }).ok).toBe(false)
    expect(editHousekeeping({ memory: { loadFactor: 0.2 } }).ok).toBe(false)
    expect(
      editHousekeeping({
        memory: {
          on: true,
          warnMb: 3500,
          actionMb: 2500,
          swapMb: 2048,
          psiSomeAvg10: 25,
          loadFactor: 2.5,
          pressureMinIdleMin: 3,
          pressureMaxSleepPerRound: 5,
          pressureIntervalSec: 15,
        },
        tabs: { on: true, idleMinutes: 90 },
        profiles: { on: true, idleMinutes: 45, users: { pf: ['powerfactors'], bsd: ['centium', 'avid'] } },
        claudeTmp: { on: true, maxAgeDays: 5 },
      }).ok,
    ).toBe(true)
    expect(loadConfig().housekeeping).toEqual({
      memory: {
        on: true,
        warnMb: 3500,
        actionMb: 2500,
        swapMb: 2048,
        psiSomeAvg10: 25,
        loadFactor: 2.5,
        pressureMinIdleMin: 3,
        pressureMaxSleepPerRound: 5,
        pressureIntervalSec: 15,
      },
      tabs: { on: true, idleMinutes: 90 },
      profiles: { on: true, idleMinutes: 45, users: { pf: ['powerfactors'], bsd: ['centium', 'avid'] } },
      claudeTmp: { on: true, maxAgeDays: 5 },
    })
    expect(editHousekeeping({ claudeTmp: { maxAgeDays: 0 } }).ok).toBe(false)
    // Turning everything back off and clearing overrides prunes empty housekeeping section.
    expect(
      editHousekeeping({
        memory: {
          on: false,
          warnMb: null,
          actionMb: null,
          swapMb: null,
          psiSomeAvg10: null,
          loadFactor: null,
          pressureMinIdleMin: null,
          pressureMaxSleepPerRound: null,
          pressureIntervalSec: null,
        },
        tabs: { on: false, idleMinutes: null },
        profiles: { on: false, idleMinutes: null, users: null },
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

  test('discoverBrowserProfiles parses optional USERS without altering profiles that omit it', () => {
    const home = makeDir('hk-lanes-')
    const profDir = join(home, 'browser', 'profiles')
    mkdirSync(profDir, { recursive: true })
    writeFileSync(
      join(profDir, 'bsd.env'),
      "PROFILE=bsd\nCDP_PORT=9223\nUSERS='centium,avid,work'\nLANES=ignored\nSESSIONS=ignored\n",
    )
    expect(discoverBrowserProfiles(home)).toEqual([{ name: 'bsd', cdpPort: 9223, users: ['centium', 'avid', 'work'] }])
  })

  test('idle profile sweep stops idle managed profiles cleanly, keeps leased/awake ones, and restarts on next use', async () => {
    const dir = makeDir('hk-prof-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    const closedProfiles: string[] = []
    const startedProfiles: string[] = []
    let awakeUser = false
    let pfRunning = true
    let bbRunning = true

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: { on: true, idleMinutes: 60 },
          },
        },
      } as unknown as Deps,
      items: () => [
        item('bb-session', { category: 'bb', status: awakeUser ? 'idle' : 'sleeping', sleeping: !awakeUser }),
      ],
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [
        { name: 'pf', cdpPort: 9225 },
        { name: 'bb', cdpPort: 9224 },
      ],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 8000, load: [0.1, 0.1, 0.1] }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [{ profile: 'pf', tabId: 1 }],
        profiles: [
          ...(pfRunning
            ? [
                {
                  name: 'pf',
                  cdpPort: 9225,
                  managed: true,
                  tabs: [
                    {
                      tabId: 1,
                      windowId: 1,
                      url: 'https://leased.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: now - 120 * MIN,
                    },
                  ],
                },
              ]
            : []),
          ...(bbRunning
            ? [
                {
                  name: 'bb',
                  cdpPort: 9224,
                  managed: true,
                  tabs: [
                    {
                      tabId: 2,
                      windowId: 1,
                      url: 'https://mail.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: now - 120 * MIN,
                    },
                  ],
                },
              ]
            : []),
        ],
      }),
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        if (name === 'bb') bbRunning = false
        if (name === 'pf') pfRunning = false
        return { closed: true, method: 'cdp' }
      },
      startProfile: async ({ name }) => {
        startedProfiles.push(name)
        if (name === 'bb') bbRunning = true
        return { started: true }
      },
    })

    // First sweep: pf is leased (kept), bb has no lease and no awake session -> bb is closed cleanly!
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual(['bb'])
    expect(bbRunning).toBe(false)
    expect(pfRunning).toBe(true)

    // Session wakes up holding bb -> ensureActiveProfiles restarts bb on next use!
    awakeUser = true
    await hk.ensureActiveProfiles()
    expect(startedProfiles).toEqual(['bb'])
    expect(bbRunning).toBe(true)

    // While awakeUser is true, bb is never closed even with old tab lastAccessed.
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual(['bb'])

    // Even if user goes back to sleep immediately after restart, startedAt protects bb until idleMinutes pass.
    awakeUser = false
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual(['bb'])

    // Explicit ensureProfile starts a stopped profile on demand.
    now += 90 * MIN
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual(['bb', 'bb'])
    expect(bbRunning).toBe(false)
    expect(await hk.ensureProfile('bb')).toEqual({ started: true })
    expect(bbRunning).toBe(true)

    hk.close()
  })

  test('mid-sweep lease aborts remaining close, concurrent ensureProfile preserves state, multi-user profiles stay/restart, and failed start backs off', async () => {
    const dir = makeDir('hk-prof-races-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    const closedProfiles: string[] = []
    const startedProfiles: string[] = []
    const leases: { profile: string; tabId: number }[] = []
    let awakeAvid = false
    let failStart = false
    let pfRunning = true
    let legacyRunning = true
    let bsdRunning = true

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: {
              on: true,
              idleMinutes: 60,
              users: {
                bsd: ['centium', 'avid', 'work'],
                legacy: ['centium', 'avid'],
              },
            },
          },
        },
      } as unknown as Deps,
      items: () => [
        item('avid-session', { category: 'avid', status: awakeAvid ? 'idle' : 'sleeping', sleeping: !awakeAvid }),
      ],
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [
        { name: 'pf', cdpPort: 9225 },
        { name: 'legacy', cdpPort: 9226 },
        { name: 'bsd', cdpPort: 9223 },
      ],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 8000, load: [0.1, 0.1, 0.1] }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [...leases],
        profiles: [
          ...(pfRunning
            ? [
                {
                  name: 'pf',
                  cdpPort: 9225,
                  managed: true,
                  tabs: [
                    {
                      tabId: 1,
                      windowId: 1,
                      url: 'https://pf.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: now - 180 * MIN,
                    },
                  ],
                },
              ]
            : []),
          ...(legacyRunning
            ? [
                {
                  name: 'legacy',
                  cdpPort: 9226,
                  managed: true,
                  tabs: [
                    {
                      tabId: 2,
                      windowId: 1,
                      url: 'https://leg.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: now - 120 * MIN,
                    },
                  ],
                },
              ]
            : []),
          ...(bsdRunning
            ? [
                {
                  name: 'bsd',
                  cdpPort: 9223,
                  managed: true,
                  tabs: [
                    {
                      tabId: 3,
                      windowId: 1,
                      url: 'https://ns.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: now - 90 * MIN,
                    },
                  ],
                },
              ]
            : []),
        ],
      }),
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        if (name === 'pf') {
          pfRunning = false
          // A lease is acquired on legacy and bsd is started on demand while pf is closing!
          leases.push({ profile: 'legacy', tabId: 2 })
          await hk.ensureProfile('bsd')
        }
        if (name === 'legacy') legacyRunning = false
        if (name === 'bsd') bsdRunning = false
        return { closed: true, method: 'cdp' }
      },
      startProfile: async ({ name }) => {
        startedProfiles.push(name)
        if (failStart) return { started: false, reason: 'error', detail: 'systemd down' }
        if (name === 'legacy') legacyRunning = true
        if (name === 'bsd') bsdRunning = true
        return { started: true }
      },
    })

    // 1. Mid-sweep lease on legacy stops legacy from closing; ensureProfile('bsd') during pf close keeps bsd started!
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual(['pf'])
    expect(legacyRunning).toBe(true)
    expect(startedProfiles).toEqual(['bsd'])

    // 2. Clear lease and close legacy and bsd; then awake avid restarts BOTH multi-consumer profiles!
    leases.length = 0
    now += 90 * MIN
    await hk.sweepProfiles()
    expect(legacyRunning).toBe(false)
    expect(bsdRunning).toBe(false)

    // Failing start backs off across repeated ensureActiveProfiles() calls until clock advances.
    awakeAvid = true
    failStart = true
    startedProfiles.length = 0
    await hk.ensureActiveProfiles()
    await hk.ensureActiveProfiles()
    await hk.ensureActiveProfiles()
    // legacy held a lease at NOW, so both bsd (started at NOW) and legacy became idle at NOW and
    // closed in alphabetical tie-break order (bsd, then legacy).
    expect(startedProfiles).toEqual(['bsd', 'legacy'])

    // After backoff expires and start succeeds, both multi-consumer profiles start.
    now += 60_000
    failStart = false
    await hk.ensureActiveProfiles()
    expect(startedProfiles).toEqual(['bsd', 'legacy', 'bsd', 'legacy'])
    expect(legacyRunning).toBe(true)
    expect(bsdRunning).toBe(true)

    hk.close()
  })

  test('memory guard with cgroup slice headroom stops idle managed profiles first before sleeping sessions', async () => {
    const dir = makeDir('hk-mem-slice-prof-')
    let sliceCurrentMb = 11_300
    const sliceLimitMb = 11_500
    const running = new Set(['pf', 'legacy'])
    const closedProfiles: string[] = []
    const sleptTargets: string[] = []
    const notices: [string, string][] = []

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            memory: { on: true, warnMb: 1500, actionMb: 500 },
            profiles: { on: true, idleMinutes: 60 },
          },
        },
      } as unknown as Deps,
      items: () => [item('anna', { status: 'idle', category: 'other', activity: NOW - 120 * MIN })],
      log: () => {},
      seenFile: join(dir, 'tabs-seen.json'),
      profileStateFile: join(dir, 'profiles-state.json'),
      hostName: 'server-2',
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      // Host still has 4 GB free, but cgroup slice headroom is only 200 MB < actionMb (500 MB).
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 4000, load: [0.3, 0.3, 0.3] }),
      cgroup: async () => ({
        limitKind: 'high',
        limitMb: sliceLimitMb,
        currentMb: sliceCurrentMb,
        headroomMb: sliceLimitMb - sliceCurrentMb,
      }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [],
        profiles: [
          ...(running.has('pf')
            ? [
                {
                  name: 'pf',
                  cdpPort: 9225,
                  managed: true,
                  tabs: [
                    {
                      tabId: 1,
                      windowId: 1,
                      url: 'https://idle.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: NOW - 120 * MIN,
                    },
                  ],
                },
              ]
            : []),
          ...(running.has('legacy')
            ? [
                {
                  name: 'legacy',
                  cdpPort: 9226,
                  managed: true,
                  tabs: [
                    {
                      tabId: 2,
                      windowId: 1,
                      url: 'https://idle2.example.com',
                      pinned: false,
                      active: true,
                      lastAccessed: NOW - 90 * MIN,
                    },
                  ],
                },
              ]
            : []),
        ],
      }),
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        running.delete(name)
        sliceCurrentMb -= 400
        return { closed: true, method: 'cdp' }
      },
      sleep: async (_deps, _items, targets) => {
        sleptTargets.push(targets[0] as string)
        sliceCurrentMb -= 400
        return [{ target: targets[0] as string, result: 'asleep' }]
      },
      sendNotice: async (title, body) => {
        notices.push([title, body])
      },
    })

    // Stopping pf frees 400 MB -> slice headroom 600 MB >= 500 MB actionMb, so legacy and anna are untouched!
    await hk.checkMemory()
    expect(closedProfiles).toEqual(['pf'])
    expect(sleptTargets).toEqual([])
    expect(notices[0]?.[1]).toContain('closed idle profiles pf')
    expect(notices[0]?.[1]).toContain('slice headroom')
    hk.close()
  })

  test('throwing startProfile is caught in ensureProfile and respects backoff across ensureActiveProfiles calls', async () => {
    const dir = makeDir('hk-throw-start-')
    const profileStateFile = join(dir, 'profiles-state.json')
    writeFileSync(profileStateFile, JSON.stringify({ seen: {}, started: {}, stopped: { pf: NOW - 10 * MIN } }))
    let now = NOW
    let attempts = 0

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: { on: true, users: { pf: ['powerfactors'] } },
          },
        },
      } as unknown as Deps,
      items: () => [item('pf-session', { category: 'powerfactors', status: 'idle', sleeping: false })],
      log: () => {},
      seenFile: join(dir, 'tabs-seen.json'),
      profileStateFile,
      discoverProfiles: () => [{ name: 'pf', cdpPort: 9225 }],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      startProfile: async () => {
        attempts++
        throw new Error('EACCES: permission denied')
      },
    })

    const out = await hk.ensureProfile('pf')
    expect(out).toEqual({ started: false, reason: 'error', detail: 'EACCES: permission denied' })
    expect(attempts).toBe(1)

    // Subsequent refresh ticks must not retry during backoff (30s).
    await hk.ensureActiveProfiles()
    await hk.ensureActiveProfiles()
    expect(attempts).toBe(1)

    // Once backoff expires, it retries once and catches again cleanly.
    now += 31_000
    await hk.ensureActiveProfiles()
    expect(attempts).toBe(2)

    hk.close()
  })

  test('idle clock starts when last lease or awake session ends (stale tabs and pinned-only)', async () => {
    const dir = makeDir('hk-idle-clock-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    let leased = true
    let awakeUser = true
    const closedProfiles: string[] = []
    const closedMemProfiles: string[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            memory: { on: true, actionMb: 4000, warnMb: 5000 },
            profiles: { on: true, idleMinutes: 60, users: { bsd: ['centium'] } },
          },
        },
      } as unknown as Deps,
      items: () =>
        awakeUser ? [item('centium-worker', { category: 'centium', status: 'idle', sleeping: false })] : [],
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [
        { name: 'pf', cdpPort: 9225 },
        { name: 'pinned', cdpPort: 9226 },
        { name: 'bsd', cdpPort: 9227, users: ['centium'] },
      ],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 2000, load: [0.5, 0.5, 0.5] }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: leased
          ? [
              { profile: 'pf', tabId: 1 },
              { profile: 'pinned', tabId: 2 },
            ]
          : [],
        profiles: [
          {
            name: 'pf',
            cdpPort: 9225,
            managed: true,
            tabs: [
              {
                tabId: 1,
                windowId: 1,
                url: 'https://stale.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 120 * MIN,
              },
            ],
          },
          {
            name: 'pinned',
            cdpPort: 9226,
            managed: true,
            tabs: [
              {
                tabId: 2,
                windowId: 1,
                url: 'https://app.example.com',
                pinned: true,
                active: true,
                lastAccessed: null,
              },
            ],
          },
          {
            name: 'bsd',
            cdpPort: 9227,
            managed: true,
            users: ['centium'],
            tabs: [
              {
                tabId: 3,
                windowId: 1,
                url: 'https://old.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 120 * MIN,
              },
            ],
          },
        ].filter(p => !closedProfiles.includes(p.name)),
      }),
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        closedMemProfiles.push(name)
        return { closed: true, method: 'cdp' }
      },
      sleep: async () => [],
      sendNotice: async () => {},
    })

    // 5h of sweeps while pf & pinned are leased and bsd has an awake user (recorded via both
    // sweepProfiles and item refreshes). Nothing closes while held.
    for (let h = 0; h < 5; h++) {
      now += 60 * MIN
      await hk.ensureActiveProfiles()
      await hk.sweepProfiles()
    }
    expect(closedProfiles).toEqual([])

    // Release lease and put bsd user to sleep, then run refresh + sweep + memory guard 1 min later:
    // idle clock started on release/sleep, so nothing closes at +1m despite ancient tab timestamps.
    now += 1 * MIN
    leased = false
    awakeUser = false
    await hk.ensureActiveProfiles()
    await hk.sweepProfiles()
    await hk.checkMemory()
    expect(closedProfiles).toEqual([])
    expect(closedMemProfiles).toEqual([])

    // Still under 60m after release (+59m total -> 58m since last held): still kept.
    now += 58 * MIN
    await hk.sweepProfiles()
    expect(closedProfiles).toEqual([])

    // Past 60m after release (+1m total -> 60m since release): all three close cleanly.
    now += 1 * MIN
    await hk.sweepProfiles()
    expect(closedProfiles.sort()).toEqual(['bsd', 'pf', 'pinned'])

    hk.close()
  })

  test('closeProfile timeout keeps stopped mark on already-running while exiting, then restarts once stopped', async () => {
    const dir = makeDir('hk-close-timeout-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    let awakeUser = false
    let startMode: 'already-running' | 'started' = 'already-running'
    const started: string[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: { on: true, idleMinutes: 60, users: { pf: ['powerfactors'] } },
          },
        },
      } as unknown as Deps,
      items: () => (awakeUser ? [item('pf-user', { category: 'powerfactors', status: 'idle', sleeping: false })] : []),
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [{ name: 'pf', cdpPort: 9225, users: ['powerfactors'] }],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      },
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [],
        profiles: [
          {
            name: 'pf',
            cdpPort: 9225,
            managed: true,
            users: ['powerfactors'],
            tabs: [
              {
                tabId: 1,
                windowId: 1,
                url: 'https://idle.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 120 * MIN,
              },
            ],
          },
        ],
      }),
      closeProfile: async () => ({
        closed: false,
        reason: 'timeout',
        detail: 'browser process still exiting after Browser.close',
      }),
      startProfile: async ({ name }) => {
        started.push(`${name}:${startMode}`)
        return startMode === 'already-running' ? { started: false, reason: 'already-running' } : { started: true }
      },
    })

    await hk.sweepProfiles()
    expect(readProfileState(profileStateFile).stopped.pf).toBe(NOW)

    // User wakes while Chrome is still shutting down -> already-running must NOT clear stopped mark.
    awakeUser = true
    now += 5_000
    await hk.ensureActiveProfiles()
    expect(started).toEqual(['pf:already-running'])
    expect(readProfileState(profileStateFile).stopped.pf).toBe(NOW)

    // Once Chrome finishes exiting and re-check backoff passes, ensureActiveProfiles restarts it cleanly.
    startMode = 'started'
    now += 11_000
    await hk.ensureActiveProfiles()
    expect(started).toEqual(['pf:already-running', 'pf:started'])
    expect(readProfileState(profileStateFile).stopped.pf).toBeUndefined()

    hk.close()
  })

  test('short-lived lease between 15m sweeps moves idle clock via 60s poll timer (stale tab and empty profile)', async () => {
    const dir = makeDir('hk-lease-between-sweeps-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    const intervals: { id: number; ms: number; fn: () => void }[] = []
    let nextTimerId = 1
    let leased = false
    let inspectCalls = 0
    let leasePollCalls = 0
    const closedProfiles: string[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: { on: true, idleMinutes: 60, intervalMin: 15 },
          },
        },
      } as unknown as Deps,
      items: () => [],
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [
        { name: 'pf', cdpPort: 9225 },
        { name: 'empty', cdpPort: 9226 },
      ],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: (fn, ms) => {
          const id = nextTimerId++
          intervals.push({ id, ms, fn })
          return id
        },
        clearInterval: () => {},
      },
      inspectLeases: async () => {
        leasePollCalls++
        return {
          reachable: true,
          leasesKnown: true,
          leases: leased
            ? [
                { profile: 'pf', tabId: 1 },
                { profile: 'empty', tabId: 2 },
              ]
            : [],
        }
      },
      inspect: async () => {
        inspectCalls++
        return {
          reachable: true,
          leasesKnown: true,
          leases: leased
            ? [
                { profile: 'pf', tabId: 1 },
                { profile: 'empty', tabId: 2 },
              ]
            : [],
          profiles: [
            {
              name: 'pf',
              cdpPort: 9225,
              managed: true,
              tabs: [
                {
                  tabId: 1,
                  windowId: 1,
                  url: 'https://work.example.com',
                  pinned: false,
                  active: true,
                  lastAccessed: NOW,
                },
              ],
            },
            {
              name: 'empty',
              cdpPort: 9226,
              managed: true,
              tabs: [],
            },
          ].filter(p => !closedProfiles.includes(p.name)),
        }
      },
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        return { closed: true, method: 'cdp' }
      },
    })

    const leasePoll = intervals.find(t => t.ms === Math.max(20, Math.round(60_000 * pace())))
    const sweepTimer = intervals.find(t => t.ms === Math.max(20, Math.round(15 * 60_000 * pace())))
    expect(leasePoll).toBeDefined()
    expect(sweepTimer).toBeDefined()
    const runPoll = async () => {
      leasePoll?.fn()
      await new Promise(r => setTimeout(r, 15))
    }
    const runSweep = async () => {
      sweepTimer?.fn()
      await new Promise(r => setTimeout(r, 15))
    }

    // Sweeps at 0m, 15m, 30m, 45m: neither profile hits 60m yet.
    await runSweep()
    now = NOW + 45 * MIN
    await runSweep()
    expect(closedProfiles).toEqual([])
    const sweepsBeforePoll = inspectCalls

    // A short lease starts at minute 46 and ends at minute 59 (entirely between the 45m and 60m sweeps).
    now = NOW + 46 * MIN
    leased = true
    await runPoll()
    now = NOW + 59 * MIN
    await runPoll()
    leased = false
    await runPoll()
    expect(inspectCalls).toBe(sweepsBeforePoll)
    expect(leasePollCalls).toBe(3)

    // Minute 60 sweep (1 minute after release): without lease polling both would be 60m idle and close.
    // With activeAt = 59m, both remain kept at 1m idle.
    now = NOW + 60 * MIN
    await runSweep()
    expect(closedProfiles).toEqual([])

    // Minute 105 (46m after release): still kept.
    now = NOW + 105 * MIN
    await runSweep()
    expect(closedProfiles).toEqual([])

    // Minute 120 (61m after release): both close cleanly.
    now = NOW + 120 * MIN
    await runSweep()
    expect(closedProfiles.sort()).toEqual(['empty', 'pf'])

    hk.close()
  })

  test('sweepProfiles, dryRun, and pollProfileLeases respect mokutab call/watch fields only when inventorySession is true (#1269)', async () => {
    const dir = makeDir('hk-bridge-calls-')
    const seenFile = join(dir, 'tabs-seen.json')
    const profileStateFile = join(dir, 'profiles-state.json')
    let now = NOW
    const intervals: { id: number; ms: number; fn: () => void }[] = []
    let nextTimerId = 1
    let inventorySession = true
    let activeWatches: Record<string, number> = {}
    let lastCallAt: Record<string, number> = { pf: NOW - 10 * MIN }
    let lastCallSince = NOW - 10 * MIN
    const closedProfiles: string[] = []

    const hk = createHousekeeping({
      deps: {
        cfg: {
          housekeeping: {
            profiles: { on: true, idleMinutes: 60, intervalMin: 15 },
          },
        },
      } as unknown as Deps,
      items: () => [],
      log: () => {},
      seenFile,
      profileStateFile,
      discoverProfiles: () => [
        { name: 'pf', cdpPort: 9225 },
        { name: 'watched', cdpPort: 9226 },
        { name: 'unknown', cdpPort: 9227 },
      ],
      clock: {
        now: () => now,
        setTimeout,
        clearTimeout,
        setInterval: (fn, ms) => {
          const id = nextTimerId++
          intervals.push({ id, ms, fn })
          return id
        },
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 8000, load: [0.1, 0.1, 0.1] }),
      inspectLeases: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [],
        inventorySession,
        lastCallAt,
        lastCallSince,
        activeWatches,
      }),
      inspect: async () => ({
        reachable: true,
        leasesKnown: true,
        leases: [],
        inventorySession,
        lastCallAt,
        lastCallSince,
        activeWatches,
        profiles: [
          {
            name: 'pf',
            cdpPort: 9225,
            managed: true,
            tabs: [
              {
                tabId: 1,
                windowId: 1,
                url: 'https://pf.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 180 * MIN,
              },
            ],
          },
          {
            name: 'watched',
            cdpPort: 9226,
            managed: true,
            tabs: [
              {
                tabId: 2,
                windowId: 1,
                url: 'https://w.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 180 * MIN,
              },
            ],
          },
          {
            name: 'unknown',
            cdpPort: 9227,
            managed: true,
            tabs: [
              {
                tabId: 3,
                windowId: 1,
                url: 'https://u.example.com',
                pinned: false,
                active: true,
                lastAccessed: NOW - 180 * MIN,
              },
            ],
          },
        ].filter(p => !closedProfiles.includes(p.name)),
      }),
      closeProfile: async ({ name }) => {
        closedProfiles.push(name)
        return { closed: true, method: 'cdp' }
      },
    })

    const leasePoll = intervals.find(t => t.ms === Math.max(20, Math.round(60_000 * pace())))
    const sweepTimer = intervals.find(t => t.ms === Math.max(20, Math.round(15 * 60_000 * pace())))
    expect(leasePoll).toBeDefined()
    expect(sweepTimer).toBeDefined()
    const runPoll = async () => {
      leasePoll?.fn()
      await new Promise(r => setTimeout(r, 15))
    }
    const runSweep = async () => {
      sweepTimer?.fn()
      await new Promise(r => setTimeout(r, 15))
    }

    // dryRun sees recent call for pf & unknown (via lastCallSince) and active-watch for watched.
    activeWatches = { watched: 1 }
    const dryWithInv = await hk.dryRun()
    expect(dryWithInv.profiles?.close).toEqual([])
    expect(dryWithInv.profiles?.kept).toEqual([
      { profile: 'pf', reason: 'recent' },
      { profile: 'watched', reason: 'active-watch' },
      { profile: 'unknown', reason: 'recent' },
    ])

    // Sweep keeps all three with inventorySession=true.
    await runSweep()
    expect(closedProfiles).toEqual([])

    // Short watch between sweeps updates activeAt via pollProfileLeases so watched stays kept 60m after watch ends.
    lastCallAt = { pf: NOW - 180 * MIN }
    lastCallSince = NOW - 180 * MIN
    now = NOW + 10 * MIN
    await runPoll()
    now = NOW + 11 * MIN
    activeWatches = {}
    await runPoll()

    now = NOW + 20 * MIN
    await runSweep()
    // pf and unknown are now 200m / 200m idle -> closed; watched had active watch at NOW+10m (10m ago) -> kept!
    expect(closedProfiles.sort()).toEqual(['pf', 'unknown'])

    now = NOW + 71 * MIN
    await runSweep()
    expect(closedProfiles.sort()).toEqual(['pf', 'unknown', 'watched'])

    // Without inventorySession, even recent lastCallAt and activeWatches are ignored.
    closedProfiles.length = 0
    now = NOW + 200 * MIN
    inventorySession = false
    lastCallAt = { pf: now - 1 * MIN, watched: now - 1 * MIN, unknown: now - 1 * MIN }
    lastCallSince = now - 1 * MIN
    activeWatches = { watched: 1 }
    await runPoll()
    await runSweep()
    expect(closedProfiles.sort()).toEqual(['pf', 'unknown', 'watched'])

    hk.close()
  })

  test('Linux pressure from swap growth or PSI triggers sleep longest-idle first (up to 6, min idle 2m) and speeds timer to 20s (#1208)', async () => {
    isolatedHome()
    const me = (key: string) => ({ kind: 'session' as const, key, name: key })
    const db = openDb({ create: true })
    if (!db) throw new Error('no db')
    db.write('test', tx => {
      createThread(tx, {
        lane: 'atlas',
        title: 'work',
        status: 'doing',
        author: me('lead'),
        assignee: me('holder'),
        at: NOW,
      })
      const held = createThread(tx, {
        lane: 'atlas',
        title: 'verify',
        status: 'next',
        author: me('lead'),
        assignee: me('other'),
        at: NOW,
      }).head
      appendEntry(tx, held.id, { at: NOW, author: me('other'), type: 'note', set: { status: 'done', hold: true } })
      appendEntry(tx, held.id, {
        at: NOW,
        author: me('vera'),
        type: 'system',
        set: { verifier: { key: 'vera', name: 'vera', at: NOW, until: NOW + 30 * MIN } },
      })
    })
    db.close()

    const fixDir = join(import.meta.dir, '..', 'fixtures', 'sysload')
    const procDir = makeDir('proc-pressure-')
    const meminfoFile = join(procDir, 'meminfo')
    const psiFile = join(procDir, 'psi-memory')
    const loadFile = join(procDir, 'loadavg')
    const writeProc = (swapUsedMb: number, psiSome: number, load1m: number) => {
      const swapTotalKb = 8192 * 1024
      const swapFreeKb = Math.max(0, 8192 - swapUsedMb) * 1024
      writeFileSync(
        meminfoFile,
        `MemTotal:       16384000 kB\nMemAvailable:    6144000 kB\nSwapTotal:       ${swapTotalKb} kB\nSwapFree:        ${swapFreeKb} kB\n`,
      )
      writeFileSync(psiFile, `some avg10=${psiSome.toFixed(2)} avg60=1.00 avg300=0.50 total=100\n`)
      writeFileSync(loadFile, `${load1m.toFixed(2)} 0.80 0.50 1/200 1000\n`)
    }
    writeProc(1100, 1.0, 1.0)

    const items: Item[] = [
      item('day-1', { day: true, activity: NOW - 240 * MIN }),
      item('keep-1', { name: 'keep-me', activity: NOW - 200 * MIN }),
      item('working-1', { status: 'working', activity: NOW - 200 * MIN }),
      item('blocked-1', { status: 'blocked', activity: NOW - 200 * MIN }),
      item('holder', { activity: NOW - 200 * MIN }),
      item('vera', { activity: NOW - 200 * MIN }),
      item('too-fresh', { activity: NOW - 60_000 }),
      item('s7', { activity: NOW - 3 * MIN }),
      item('s6', { activity: NOW - 4 * MIN }),
      item('s5', { activity: NOW - 6 * MIN }),
      item('s4', { activity: NOW - 8 * MIN }),
      item('s3', { status: 'done', activity: NOW - 15 * MIN }),
      item('s2', { activity: NOW - 30 * MIN }),
      item('s1', { activity: NOW - 60 * MIN }),
    ]

    const slept: string[] = []
    const logs: string[] = []
    const intervalChanges: number[] = []
    let nextTimerId = 1

    const hk = createHousekeeping({
      deps: {
        cfg: {
          threads: true,
          wake: { reaper: { exclude: ['keep-me'] } },
          housekeeping: { memory: { on: true, warnMb: 3500, actionMb: 2500 } },
        },
      } as unknown as Deps,
      items: () => items,
      log: l => logs.push(l),
      platform: 'linux',
      hostName: 'server-2',
      claudeTmpRoots: [],
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: (_fn, ms) => {
          intervalChanges.push(ms)
          return nextTimerId++
        },
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 6000, load: [1.0, 0.8, 0.5] }),
      pressure: () => linuxPressure('linux', { meminfo: meminfoFile, psiMemory: psiFile, loadavg: loadFile }),
      sleep: async (_deps, _items, targets): Promise<SleepOutcome[]> => {
        const target = targets[0] as string
        slept.push(target)
        const it = items.find(x => x.key === target)
        if (it) it.sleeping = true
        // Simulate swap staying high until all 6 sleep; PSI clears only later.
        return [{ target, result: 'asleep' }]
      },
    })

    // Initial timer is 60s * pace().
    expect(intervalChanges).toEqual([Math.max(20, Math.round(60_000 * pace()))])

    // Tick 1: swap is 1100 MB with no previous sample -> does not trigger sleep, records baseline.
    await hk.checkMemory()
    expect(slept).toEqual([])

    // status() and dryRun() are read-only and must NOT advance prevSwapUsedMb.
    writeProc(1400, 1.0, 1.0)
    const st = await hk.status()
    expect(st.pressure?.triggered).toEqual(['swap'])
    expect(st.sleepOrder?.map(c => c.name)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7'])
    const dr = await hk.dryRun()
    expect(dr.memory.pressure?.triggered).toEqual(['swap'])

    // Tick 2: swap grew from 1100 -> 1400 MB (> 1024 MB and growing) -> sleeps 6 longest-idle (s1..s6), leaving s7!
    await hk.checkMemory()
    expect(slept).toEqual(['s1', 's2', 's3', 's4', 's5', 's6'])
    expect(logs.some(l => l.includes('[pressure: swap 1.4 GB (+300 MB) (> 1.0 GB & growing)]'))).toBe(true)
    // Because swap stayed > 1024 and grew (1100 -> 1400) across the round, timer sped up to 20s * pace().
    expect(intervalChanges.at(-1)).toBe(Math.max(20, Math.round(20_000 * pace())))

    // Tick 3: swap flat (1400 -> 1400) and PSI low -> pressure cleared, timer returns to 60s * pace().
    await hk.checkMemory()
    expect(slept).toEqual(['s1', 's2', 's3', 's4', 's5', 's6'])
    expect(intervalChanges.at(-1)).toBe(Math.max(20, Math.round(60_000 * pace())))

    // Tick 4: PSI memory fixture alone triggers sleep of remaining eligible session s7 (3m idle).
    const psiHigh = join(fixDir, 'psi-memory-high.txt')
    const loadLow = join(fixDir, 'loadavg-low.txt')
    writeFileSync(psiFile, await Bun.file(psiHigh).text())
    writeFileSync(loadFile, await Bun.file(loadLow).text())
    await hk.checkMemory()
    expect(slept).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(logs.some(l => l.includes('[pressure: psi 28.4% (> 20%)]'))).toBe(true)

    hk.close()
  })

  test('non-Linux platform keeps warn-only below warnMb, max 4 per round, and 60s interval (#1208)', async () => {
    const items = Array.from({ length: 6 }, (_, i) => item(`s${i + 1}`, { activity: NOW - (60 - i * 5) * MIN }))
    const slept: string[] = []
    const intervals: number[] = []
    const hk = createHousekeeping({
      deps: { cfg: { housekeeping: { memory: { on: true, warnMb: 3500, actionMb: 2500 } } } } as unknown as Deps,
      items: () => items,
      log: () => {},
      platform: 'darwin',
      claudeTmpRoots: [],
      clock: {
        now: () => NOW,
        setTimeout,
        clearTimeout,
        setInterval: (_fn, ms) => {
          intervals.push(ms)
          return intervals.length
        },
        clearInterval: () => {},
      },
      load: async () => ({ cpus: 8, memTotalMb: 16_000, memAvailableMb: 3000, load: [25, 20, 15] }),
      sleep: async (_deps, _items, targets) => {
        const target = targets[0] as string
        slept.push(target)
        return [{ target, result: 'asleep' }]
      },
    })
    // Between actionMb and warnMb on darwin with high load -> warn only, no sleep, 60s timer unchanged.
    await hk.checkMemory()
    expect(slept).toEqual([])
    expect(hk.view().warned).toBe(true)
    expect(hk.view().pressure).toBeUndefined()
    expect(intervals).toEqual([Math.max(20, Math.round(60_000 * pace()))])
    hk.close()
  })
})
