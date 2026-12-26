// Node housekeeping pure rules (#652): off by default, binding memory-guard safety rules,
// longest-idle ordering, warning hysteresis, and browser tab sweep safety rules (host-only logging).
import { describe, expect, test } from 'bun:test'
import {
  formatDryRun,
  formatMb,
  formatMemoryActionNotice,
  formatSleptNotice,
  formatStatus,
  housekeepingConfig,
  planClaudeTmpSweep,
  planMemoryGuard,
  planProfileIdleClose,
  planTabSweep,
  profileHeldByAwakeSession,
  resolveMemoryThresholds,
  tabHost,
} from '../../src/core/housekeeping.ts'
import { localOnly } from '../../src/core/remote.ts'
import type { Item } from '../../src/core/types.ts'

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
    activity: NOW - 30 * MIN,
    ...over,
  }) as Item

describe('housekeepingConfig & thresholds', () => {
  test('off by default; absent, false, or malformed fails closed', () => {
    for (const raw of [undefined, null, false, true, 'on', 42, [], { memory: 'yes', tabs: 1, profiles: 1 }]) {
      const cfg = housekeepingConfig(raw)
      expect(cfg.memory.on).toBe(false)
      expect(cfg.tabs.on).toBe(false)
      expect(cfg.profiles.on).toBe(false)
      expect(cfg.claudeTmp.on).toBe(false)
      expect(cfg.memory.intervalSec).toBe(60)
      expect(cfg.tabs.idleMinutes).toBe(120)
      expect(cfg.tabs.intervalMin).toBe(30)
      expect(cfg.profiles.idleMinutes).toBe(60)
      expect(cfg.profiles.intervalMin).toBe(15)
      expect(cfg.claudeTmp.maxAgeDays).toBe(3)
    }
  })

  test('resolves thresholds: explicit config > node placer minFreeMemMb > hardware default, warn >= action', () => {
    const hw = { memTotalMb: 16_000, cpus: 8 }
    expect(resolveMemoryThresholds({ warnMb: null, actionMb: null }, hw)).toEqual({ actionMb: 2400, warnMb: 3424 })
    expect(resolveMemoryThresholds({ warnMb: null, actionMb: null }, hw, 3000)).toEqual({
      actionMb: 3000,
      warnMb: 4024,
    })
    // warnMb below actionMb is clamped up to actionMb.
    expect(resolveMemoryThresholds({ warnMb: 1500, actionMb: 2500 }, hw, 3000)).toEqual({
      actionMb: 2500,
      warnMb: 2500,
    })
  })
})

describe('planMemoryGuard (binding safe rules)', () => {
  const cfg = housekeepingConfig({ memory: { on: true, actionMb: 2500, warnMb: 3500, exclude: ['/^keep-/'] } }).memory

  test('never touches working, blocked, unknown, running-helpers, waiting-on-owner, day-master, keep-awake, or sleeping', () => {
    const plan = planMemoryGuard({
      memAvailableMb: 1800,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      warned: false,
      now: NOW,
      wakeExclude: ['Agent-board Master'],
      items: [
        item('working-1', { status: 'working', activity: NOW - 120 * MIN }),
        item('dialog-1', { status: 'blocked', activity: NOW - 120 * MIN }),
        item('unknown-1', { status: 'unknown', activity: NOW - 120 * MIN }),
        item('helpers-1', {
          status: 'idle',
          activity: NOW - 120 * MIN,
          helpers: { running: 1, total: 1, workflows: 0, live: [], at: NOW },
        }),
        item('asking-1', { status: 'idle', attention: 'ask', activity: NOW - 120 * MIN }),
        item('question-1', { status: 'idle', attention: 'question', activity: NOW - 120 * MIN }),
        // Pinned, so its card is not `access`: it still waits for its usage limit.
        item('limit-1', {
          status: 'idle',
          agent: 'claude',
          lostAccess: { kind: 'limit', resetsAt: null, at: NOW },
          activity: NOW - 120 * MIN,
        }),
        item('call-1', {
          status: 'idle',
          call: { phase: 'on', since: NOW, parent: null, helpers: null, tasks: [] },
          activity: NOW - 120 * MIN,
        }),
        item('day-1', { status: 'idle', day: true, activity: NOW - 180 * MIN }),
        item('master-1', { name: 'Agent-board Master', status: 'idle', activity: NOW - 180 * MIN }),
        item('keep-regex', { name: 'keep-important', status: 'idle', activity: NOW - 180 * MIN }),
        item('sleeping-1', { status: 'sleeping', sleeping: true, activity: NOW - 300 * MIN }),
        item('no-pane', { status: 'idle', pane: null, activity: NOW - 180 * MIN }),
        item('ben', { status: 'idle', activity: NOW - 45 * MIN }),
        item('anna', { status: 'done', activity: NOW - 90 * MIN }),
        item('cara', { status: 'idle', activity: 0 }),
      ],
    })

    expect(plan.level).toBe('action')
    expect(plan.shouldWarn).toBe(true)
    // Eligible idle sessions ordered longest idle first; one with no known idle time is not eligible.
    expect(plan.candidates.map(c => c.name)).toEqual(['anna', 'ben'])
    expect(plan.skipped.map(s => [s.name, s.reason])).toEqual([
      ['working-1', 'working'],
      ['dialog-1', 'dialog'],
      ['unknown-1', 'unknown-status'],
      ['helpers-1', 'running-helpers'],
      ['asking-1', 'waiting-on-owner'],
      ['question-1', 'waiting-on-owner'],
      ['limit-1', 'waiting-on-owner'],
      ['call-1', 'call'],
      ['day-1', 'day-master'],
      ['Agent-board Master', 'keep-awake'],
      ['keep-important', 'keep-awake'],
      ['no-pane', 'no-session'],
      ['cara', 'recent'],
    ])
  })

  test('minimum idle: 10 minutes by default, so a session between two turns is never slept', () => {
    const plan = (memory: object) =>
      planMemoryGuard({
        memAvailableMb: 1800,
        memTotalMb: 16_000,
        cpus: 8,
        cfg: housekeepingConfig({ memory: { on: true, actionMb: 2500, ...memory } }).memory,
        warned: false,
        now: NOW,
        items: [
          item('between', { activity: NOW - 1 * MIN }),
          item('almost', { activity: NOW - 10 * MIN + 1000 }),
          item('ten', { activity: NOW - 10 * MIN }),
          item('unknown', { activity: 0 }),
          item('woken', { activity: NOW - 90 * MIN, since: NOW - 2 * MIN }),
        ],
      })
    expect(plan({}).candidates.map(c => c.name)).toEqual(['ten'])
    expect(plan({}).skipped.map(s => [s.name, s.reason])).toEqual([
      ['between', 'recent'],
      ['almost', 'recent'],
      ['unknown', 'recent'],
      ['woken', 'recent'],
    ])
    expect(plan({ minIdleMin: 1 }).candidates.map(c => c.name)).toEqual(['ten', 'almost', 'woken', 'between'])
    // 0 turns the rule off; unknown idle time then goes last.
    expect(plan({ minIdleMin: 0 }).candidates.map(c => c.name)).toEqual([
      'ten',
      'almost',
      'woken',
      'between',
      'unknown',
    ])
    expect(housekeepingConfig({ memory: { minIdleMin: -1 } }).memory.minIdleMin).toBe(10)
  })

  test('never sleeps a session the threads hold, and none when the threads cannot be read', () => {
    const input = {
      memAvailableMb: 1800,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      warned: false,
      now: NOW,
      items: [item('worker'), item('proposer'), item('pane-1', { session: 'run-id' }), item('free')],
    }
    const plan = planMemoryGuard({
      ...input,
      holds: new Map([
        ['worker', 'thread-doing'],
        ['proposer', 'thread-verify'],
        ['run-id', 'verifier'],
      ] as const),
    })
    expect(plan.candidates.map(c => c.name)).toEqual(['free'])
    expect(plan.skipped.map(s => [s.name, s.reason])).toEqual([
      ['worker', 'thread-doing'],
      ['proposer', 'thread-verify'],
      ['pane-1', 'verifier'],
    ])
    const blind = planMemoryGuard({ ...input, holds: null })
    expect(blind.candidates).toEqual([])
    expect(blind.skipped.map(s => s.reason)).toEqual(Array(4).fill('threads-unknown'))
  })

  test('warning fires once until recovery; null memAvailableMb stays unknown (never 0)', () => {
    const warn1 = planMemoryGuard({ memAvailableMb: 3000, memTotalMb: 16_000, cpus: 8, cfg, items: [], warned: false })
    expect([warn1.level, warn1.shouldWarn, warn1.recovered]).toEqual(['warn', true, false])

    const warn2 = planMemoryGuard({ memAvailableMb: 2900, memTotalMb: 16_000, cpus: 8, cfg, items: [], warned: true })
    expect([warn2.level, warn2.shouldWarn, warn2.recovered]).toEqual(['warn', false, false])

    const back = planMemoryGuard({ memAvailableMb: 4000, memTotalMb: 16_000, cpus: 8, cfg, items: [], warned: true })
    expect([back.level, back.shouldWarn, back.recovered]).toEqual(['ok', false, true])

    const unk = planMemoryGuard({ memAvailableMb: null, memTotalMb: 16_000, cpus: 8, cfg, items: [], warned: false })
    expect([unk.level, unk.shouldWarn]).toEqual(['unknown', false])
  })

  test('formats freed memory and dry-run text cleanly', () => {
    expect(formatMb(1126)).toBe('1.1 GB')
    expect(formatMb(450)).toBe('450 MB')
    expect(formatSleptNotice(['anna', 'ben'], 1126, 3200)).toBe('slept anna, ben to free 1.1 GB (3.1 GB available)')
  })

  test('uses binding headroom min(host, slice) and names which one bound', () => {
    const slice = { limitMb: 11_776, headroomMb: 100 }
    const sliceBound = planMemoryGuard({
      memAvailableMb: 3686,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      slice,
      items: [],
      warned: false,
    })
    expect(sliceBound.level).toBe('action')
    expect(sliceBound.bound).toBe('slice')
    expect(sliceBound.memAvailableMb).toBe(100)
    const sliceLine = formatDryRun({
      at: NOW,
      config: housekeepingConfig({ memory: { on: true } }),
      memory: sliceBound,
      tabs: { profiles: [] },
    })[0]
    expect(sliceLine).toContain('slice headroom 100 MB of 11.5 GB')

    const noLimit = planMemoryGuard({
      memAvailableMb: 3686,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      slice: null,
      items: [],
      warned: false,
    })
    expect(noLimit.level).toBe('ok')
    expect(noLimit.bound).toBe('host')
    const noLimitLine = formatDryRun({
      at: NOW,
      config: housekeepingConfig({ memory: { on: true } }),
      memory: noLimit,
      tabs: { profiles: [] },
    })[0]
    expect(noLimitLine).toContain('3.6 GB available / 15.6 GB total')
    expect(noLimitLine).not.toContain('slice headroom')

    const hostBound = planMemoryGuard({
      memAvailableMb: 1800,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      slice: { limitMb: 11_776, headroomMb: 4000 },
      items: [],
      warned: false,
    })
    expect(hostBound.level).toBe('action')
    expect(hostBound.bound).toBe('host')
    expect(hostBound.memAvailableMb).toBe(1800)
    const hostLine = formatDryRun({
      at: NOW,
      config: housekeepingConfig({ memory: { on: true } }),
      memory: hostBound,
      tabs: { profiles: [] },
    })[0]
    expect(hostLine).toContain('host 1.8 GB available / 15.6 GB total')
  })
})

describe('planTabSweep (binding safe rules & host-only logging)', () => {
  test('never closes pinned, leased, beforeunload, recent, or last tab in a window; logs host only', () => {
    expect(tabHost('https://secret.example.com/private/path?token=xyz#frag')).toBe('secret.example.com')
    expect(tabHost('chrome://extensions')).toBe('chrome')
    expect(tabHost('not a url')).toBe('(other)')

    const plan = planTabSweep({
      profile: 'bsd',
      now: NOW,
      idleMinutes: 120,
      leasesKnown: true,
      leases: [{ profile: 'bsd', tabId: 2 }],
      seenAt: {},
      tabs: [
        // Window 1: 6 tabs — pinned (1), leased (2), beforeunload (3), recent (4), old eligible (5),
        // duplicate URL of pinned tab (9) MUST be skipped as duplicate-url!
        {
          tabId: 1,
          windowId: 1,
          url: 'https://pinned.example.com/a',
          pinned: true,
          active: false,
          lastAccessed: NOW - 300 * MIN,
        },
        {
          tabId: 9,
          windowId: 1,
          url: 'https://pinned.example.com/a',
          pinned: false,
          active: false,
          lastAccessed: NOW - 300 * MIN,
        },
        {
          tabId: 2,
          windowId: 1,
          url: 'https://leased.example.com/b',
          pinned: false,
          active: false,
          lastAccessed: NOW - 300 * MIN,
        },
        {
          tabId: 3,
          windowId: 1,
          url: 'https://form.example.com/c',
          pinned: false,
          active: false,
          lastAccessed: NOW - 300 * MIN,
          beforeUnload: true,
        },
        {
          tabId: 4,
          windowId: 1,
          url: 'https://fresh.example.com/d',
          pinned: false,
          active: true,
          lastAccessed: NOW - 30 * MIN,
        },
        {
          tabId: 5,
          windowId: 1,
          url: 'https://stale.example.com/secret?k=1',
          pinned: false,
          active: false,
          lastAccessed: NOW - 180 * MIN,
        },
        // Window 2: 2 old eligible tabs — oldest (6) closes, newest (7) MUST stay as last tab of window 2!
        {
          tabId: 6,
          windowId: 2,
          url: 'https://older.example.com/1',
          pinned: false,
          active: false,
          lastAccessed: NOW - 240 * MIN,
        },
        {
          tabId: 7,
          windowId: 2,
          url: 'https://newer.example.com/2',
          pinned: false,
          active: false,
          lastAccessed: NOW - 150 * MIN,
        },
        // Window 3: 1 old tab — MUST stay as last tab of window 3!
        {
          tabId: 8,
          windowId: 3,
          url: 'https://only.example.com/3',
          pinned: false,
          active: true,
          lastAccessed: NOW - 400 * MIN,
        },
      ],
    })

    expect(plan.close.map(c => [c.tabId, c.host])).toEqual([
      [6, 'older.example.com'],
      [5, 'stale.example.com'],
    ])
    // Public plan NEVER exposes full URLs (query strings / paths).
    expect(JSON.stringify(plan)).not.toContain('secret?k=1')
    expect(plan.kept.map(k => [k.tabId, k.reason])).toEqual([
      [8, 'last-tab'],
      [1, 'pinned'],
      [2, 'leased'],
      [3, 'beforeunload'],
      [9, 'duplicate-url'],
      [7, 'last-tab'],
      [4, 'recent'],
    ])

    // Dry run report never includes query strings / paths.
    const lines = formatDryRun({
      at: NOW,
      config: housekeepingConfig(undefined),
      memory: planMemoryGuard({
        memAvailableMb: 6000,
        memTotalMb: 16_000,
        cpus: 8,
        cfg: housekeepingConfig(undefined).memory,
        items: [],
        warned: false,
      }),
      tabs: { profiles: [plan] },
    }).join('\n')
    expect(lines).toContain('stale.example.com')
    expect(lines).not.toContain('secret?k=1')
  })

  test('fails closed and skips entire profile whenever leases are unknown', () => {
    const plan = planTabSweep({
      profile: 'bb',
      now: NOW,
      idleMinutes: 120,
      leasesKnown: false,
      leases: [],
      seenAt: {},
      tabs: [
        {
          tabId: 1,
          windowId: 1,
          url: 'https://a.example.com',
          pinned: false,
          active: false,
          lastAccessed: NOW - 300 * MIN,
        },
        {
          tabId: 2,
          windowId: 1,
          url: 'https://b.example.com',
          pinned: false,
          active: false,
          lastAccessed: NOW - 300 * MIN,
        },
      ],
    })
    expect(plan.skippedReason).toBe('leases-unknown')
    expect(plan.close).toEqual([])
  })

  test('/api/housekeeping is strictly local-only', () => {
    expect(localOnly('/api/housekeeping')).toBe(true)
  })
})

describe('planClaudeTmpSweep (#1048)', () => {
  const DAY = 86_400_000
  const S_BOARD = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const S_LIVE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const S_RECENT = '11111111-1111-4111-8111-111111111111'
  const S_OLD1 = '22222222-2222-4222-8222-222222222222'
  const S_OLD2 = '33333333-3333-4333-8333-333333333333'

  test('removes only unknown dirs untouched for maxAgeDays and preserves on-board, live, and recent dirs', () => {
    const plan = planClaudeTmpSweep({
      roots: ['/tmp/claude-1001', '/home/user/.cache/tmp/claude-1001'],
      now: NOW,
      maxAgeDays: 3,
      boardSessions: new Set([S_BOARD]),
      liveSessions: new Set([S_LIVE]),
      entries: [
        { root: '/tmp/claude-1001', project: '-proj-a', sessionId: S_BOARD, lastTouchedAt: NOW - 10 * DAY },
        { root: '/tmp/claude-1001', project: '-proj-a', sessionId: S_LIVE, lastTouchedAt: NOW - 10 * DAY },
        { root: '/tmp/claude-1001', project: '-proj-b', sessionId: S_RECENT, lastTouchedAt: NOW - 2 * DAY },
        {
          root: '/home/user/.cache/tmp/claude-1001',
          project: '-proj-b',
          sessionId: S_OLD2,
          lastTouchedAt: NOW - 4 * DAY,
        },
        { root: '/tmp/claude-1001', project: '-proj-c', sessionId: S_OLD1, lastTouchedAt: NOW - 7 * DAY },
      ],
    })

    expect(plan.remove).toEqual([
      { root: '/tmp/claude-1001', project: '-proj-c', sessionId: S_OLD1, ageDays: 7 },
      { root: '/home/user/.cache/tmp/claude-1001', project: '-proj-b', sessionId: S_OLD2, ageDays: 4 },
    ])
    expect(plan.kept).toEqual([
      { project: '-proj-a', sessionId: S_BOARD, reason: 'on-board' },
      { project: '-proj-a', sessionId: S_LIVE, reason: 'live' },
      { project: '-proj-b', sessionId: S_RECENT, reason: 'recent' },
    ])

    const lines = formatDryRun({
      at: NOW,
      config: housekeepingConfig(undefined),
      memory: planMemoryGuard({
        memAvailableMb: 6000,
        memTotalMb: 16_000,
        cpus: 8,
        cfg: housekeepingConfig(undefined).memory,
        items: [],
        warned: false,
      }),
      tabs: { profiles: [] },
      claudeTmp: plan,
    }).join('\n')
    expect(lines).toContain(
      'claude temp dirs (off): older than 3d · /tmp/claude-1001, /home/user/.cache/tmp/claude-1001',
    )
    expect(lines).toContain(`would remove 2 (-proj-c/${S_OLD1} (7d old), -proj-b/${S_OLD2} (4d old)); keeping 3`)
  })

  test('reports skippedReason and omits claudeTmp lines on unsupported-platform (Windows)', () => {
    const plan = planClaudeTmpSweep({
      roots: [],
      entries: [],
      boardSessions: new Set(),
      maxAgeDays: 3,
      skippedReason: 'unsupported-platform',
    })
    expect(plan).toEqual({ roots: [], skippedReason: 'unsupported-platform', remove: [], kept: [] })
    const winLines = formatDryRun({
      at: NOW,
      config: housekeepingConfig(undefined),
      memory: planMemoryGuard({
        memAvailableMb: 6000,
        memTotalMb: 16_000,
        cpus: 8,
        cfg: housekeepingConfig(undefined).memory,
        items: [],
        warned: false,
      }),
      tabs: { profiles: [] },
      claudeTmp: plan,
    }).join('\n')
    expect(winLines).not.toContain('claude temp dirs')
  })
})

describe('planProfileIdleClose (binding safe rules)', () => {
  const profCfg = housekeepingConfig({
    profiles: {
      on: true,
      idleMinutes: 60,
      exclude: ['/^keep-/'],
      users: {
        pf: ['powerfactors'],
        legacy: ['centium', 'avid'],
      },
    },
  }).profiles

  test('closes managed idle profiles longest-idle first, never leased/awake/recent/unmanaged', () => {
    const plan = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: true,
      leases: [{ profile: 'leased', tabId: 1 }],
      seenAt: {},
      profileSeenAt: {
        'pinned-idle': NOW - 90 * MIN,
      },
      startedAt: {
        'just-started': NOW - 10 * MIN,
      },
      items: [
        item('awake-bb', { category: 'bb', status: 'idle', sleeping: false }),
        item('sleeping-pf', { category: 'powerfactors', status: 'sleeping', sleeping: true }),
        item('awake-pat', { category: 'centium', name: 'Centium Worker', status: 'working', sleeping: false }),
      ],
      profiles: [
        {
          name: 'pf',
          cdpPort: 9225,
          managed: true,
          tabs: [
            {
              tabId: 1,
              windowId: 1,
              url: 'https://a.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 120 * MIN,
            },
          ],
        },
        {
          name: 'legacy',
          cdpPort: 9226,
          managed: true,
          tabs: [
            {
              tabId: 2,
              windowId: 1,
              url: 'https://b.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 80 * MIN,
            },
          ],
        },
        {
          name: 'work',
          cdpPort: 9231,
          managed: true,
          tabs: [
            {
              tabId: 7,
              windowId: 1,
              url: 'https://w.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 80 * MIN,
            },
          ],
        },
        {
          name: 'pinned-idle',
          cdpPort: 9227,
          managed: true,
          tabs: [
            {
              tabId: 3,
              windowId: 1,
              url: 'https://pin.example.com',
              pinned: true,
              active: true,
              lastAccessed: NOW - 5 * MIN,
            },
          ],
        },
        {
          name: 'leased',
          cdpPort: 9228,
          managed: true,
          tabs: [
            {
              tabId: 4,
              windowId: 1,
              url: 'https://l.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 200 * MIN,
            },
          ],
        },
        {
          name: 'bb',
          cdpPort: 9224,
          managed: true,
          tabs: [
            {
              tabId: 5,
              windowId: 1,
              url: 'https://mail.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 200 * MIN,
            },
          ],
        },
        {
          name: 'bsd',
          cdpPort: 9223,
          managed: true,
          users: ['centium', 'avid', 'work'],
          tabs: [
            {
              tabId: 6,
              windowId: 1,
              url: 'https://ns.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 200 * MIN,
            },
          ],
        },
        {
          name: 'recent',
          cdpPort: 9229,
          managed: true,
          tabs: [
            {
              tabId: 8,
              windowId: 1,
              url: 'https://r.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 15 * MIN,
            },
          ],
        },
        {
          name: 'just-started',
          cdpPort: 9230,
          managed: true,
          tabs: [
            {
              tabId: 9,
              windowId: 1,
              url: 'https://old-restored.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 200 * MIN,
            },
          ],
        },
        { name: 'keep-me', cdpPort: 9233, managed: true, tabs: [] },
        { name: 'laptop', cdpPort: 9234, managed: false, tabs: [] },
        { name: 'no-port', managed: true, tabs: [] },
      ],
    })

    // pf has only a sleeping powerfactors user -> eligible; legacy & bsd both have awake centium -> kept.
    expect(plan.close.map(c => c.profile)).toEqual(['pf', 'pinned-idle', 'work'])
    expect(plan.kept).toEqual([
      { profile: 'legacy', reason: 'awake-session' },
      { profile: 'leased', reason: 'leased' },
      { profile: 'bb', reason: 'awake-session' },
      { profile: 'bsd', reason: 'awake-session' },
      { profile: 'recent', reason: 'recent' },
      { profile: 'just-started', reason: 'recent' },
      { profile: 'keep-me', reason: 'excluded' },
      { profile: 'laptop', reason: 'not-managed' },
      { profile: 'no-port', reason: 'no-cdp-port' },
    ])
    expect(
      profileHeldByAwakeSession('legacy', ['centium', 'avid'], [item('s', { category: 'centium', sleeping: true })]),
    ).toBe(false)
    expect(
      profileHeldByAwakeSession('legacy', ['centium', 'avid'], [item('s', { category: 'avid', sleeping: false })]),
    ).toBe(true)
    expect(formatMemoryActionNotice(['pf', 'legacy'], [], 800, 3200)).toBe(
      'closed idle profiles pf, legacy to free 800 MB (3.1 GB available)',
    )
    expect(formatMemoryActionNotice(['pf'], ['anna'], 800, 3200)).toBe(
      'closed idle profiles pf; slept anna to free 800 MB (3.1 GB available)',
    )
    expect(formatMemoryActionNotice(['pf'], ['anna'], 800, 1200, 'slice', 11500)).toBe(
      'closed idle profiles pf; slept anna to free 800 MB (slice headroom 1.2 GB of 11.2 GB)',
    )
  })

  test('fails closed when leasesKnown is false', () => {
    const plan = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: false,
      leases: [],
      seenAt: {},
      items: [],
      profiles: [{ name: 'pf', cdpPort: 9225, managed: true, tabs: [] }],
    })
    expect(plan.skippedReason).toBe('leases-unknown')
    expect(plan.close).toEqual([])
    expect(plan.kept).toEqual([{ profile: 'pf', reason: 'leases-unknown' }])
  })

  test('respects activeAt in both non-pinned and pinned-only branches', () => {
    const recentActive = { pf: NOW - 1 * MIN, 'pinned-idle': NOW - 1 * MIN }
    const staleProfiles = [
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
            lastAccessed: NOW - 180 * MIN,
          },
        ],
      },
      {
        name: 'pinned-idle',
        cdpPort: 9226,
        managed: true,
        tabs: [
          { tabId: 2, windowId: 1, url: 'https://app.example.com', pinned: true, active: true, lastAccessed: null },
        ],
      },
    ]

    const keptPlan = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: true,
      leases: [],
      seenAt: {},
      profileSeenAt: { 'pinned-idle': NOW - 180 * MIN },
      activeAt: recentActive,
      items: [],
      profiles: staleProfiles,
    })
    expect(keptPlan.close).toEqual([])
    expect(keptPlan.kept).toEqual([
      { profile: 'pf', reason: 'recent' },
      { profile: 'pinned-idle', reason: 'recent' },
    ])

    const closePlan = planProfileIdleClose({
      now: NOW + 59 * MIN,
      cfg: profCfg,
      leasesKnown: true,
      leases: [],
      seenAt: {},
      profileSeenAt: { 'pinned-idle': NOW - 180 * MIN },
      activeAt: recentActive,
      items: [],
      profiles: staleProfiles,
    })
    expect(closePlan.close.map(c => c.profile)).toEqual(['pf', 'pinned-idle'])
  })

  test('counts mokutab lastCallAt, lastCallSince, and activeWatches only when inventorySession is true (#1269)', () => {
    const baseProfiles = [
      {
        name: 'recent-call',
        cdpPort: 9225,
        managed: true,
        tabs: [
          {
            tabId: 1,
            windowId: 1,
            url: 'https://a.example.com',
            pinned: false,
            active: true,
            lastAccessed: NOW - 120 * MIN,
          },
        ],
      },
      {
        name: 'pinned-call',
        cdpPort: 9226,
        managed: true,
        tabs: [
          { tabId: 2, windowId: 1, url: 'https://pin.example.com', pinned: true, active: true, lastAccessed: null },
        ],
      },
      {
        name: 'watched',
        cdpPort: 9227,
        managed: true,
        tabs: [
          {
            tabId: 3,
            windowId: 1,
            url: 'https://w.example.com',
            pinned: false,
            active: true,
            lastAccessed: NOW - 120 * MIN,
          },
        ],
      },
      {
        name: 'unknown-since',
        cdpPort: 9228,
        managed: true,
        tabs: [
          {
            tabId: 4,
            windowId: 1,
            url: 'https://u.example.com',
            pinned: false,
            active: true,
            lastAccessed: NOW - 120 * MIN,
          },
        ],
      },
      {
        name: 'stale-call',
        cdpPort: 9229,
        managed: true,
        tabs: [
          {
            tabId: 5,
            windowId: 1,
            url: 'https://s.example.com',
            pinned: false,
            active: true,
            lastAccessed: NOW - 120 * MIN,
          },
        ],
      },
    ]

    const withBridge = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: true,
      leases: [],
      seenAt: {},
      profileSeenAt: { 'pinned-call': NOW - 180 * MIN },
      startedAt: {
        'recent-call': NOW - 180 * MIN,
        watched: NOW - 180 * MIN,
        'unknown-since': NOW - 180 * MIN,
        'stale-call': NOW - 180 * MIN,
      },
      items: [],
      profiles: baseProfiles,
      inventorySession: true,
      lastCallAt: {
        'recent-call': NOW - 10 * MIN,
        'pinned-call': NOW - 10 * MIN,
        'stale-call': NOW - 90 * MIN,
      },
      lastCallSince: NOW - 10 * MIN,
      activeWatches: {
        watched: 2,
        'stale-call': 0,
      },
    })

    expect(withBridge.close).toEqual([{ profile: 'stale-call', cdpPort: 9229, idleMin: 90 }])
    expect(withBridge.kept).toEqual([
      { profile: 'recent-call', reason: 'recent' },
      { profile: 'pinned-call', reason: 'recent' },
      { profile: 'watched', reason: 'active-watch' },
      { profile: 'unknown-since', reason: 'recent' },
    ])

    const dryText = formatDryRun({
      at: NOW,
      config: housekeepingConfig({ profiles: { on: true } }),
      memory: planMemoryGuard({
        memAvailableMb: 8000,
        memTotalMb: 16_000,
        cpus: 8,
        cfg: housekeepingConfig(undefined).memory,
        items: [],
        warned: false,
        now: NOW,
      }),
      tabs: { profiles: [] },
      profiles: withBridge,
    }).join('\n')
    expect(dryText).toContain('watched (active-watch)')

    // Missing from lastCallAt with an old bridge start (90m ago) closes cleanly.
    const oldBridge = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: true,
      leases: [],
      seenAt: {},
      items: [],
      profiles: [
        {
          name: 'unknown-old',
          cdpPort: 9230,
          managed: true,
          tabs: [
            {
              tabId: 6,
              windowId: 1,
              url: 'https://old.example.com',
              pinned: false,
              active: true,
              lastAccessed: NOW - 200 * MIN,
            },
          ],
        },
      ],
      inventorySession: true,
      lastCallAt: {},
      lastCallSince: NOW - 90 * MIN,
      activeWatches: {},
    })
    expect(oldBridge.close).toEqual([{ profile: 'unknown-old', cdpPort: 9230, idleMin: 90 }])

    // leasesKnown: false still fails closed even when inventorySession is true.
    const unknownLeases = planProfileIdleClose({
      now: NOW,
      cfg: profCfg,
      leasesKnown: false,
      leases: [],
      seenAt: {},
      items: [],
      profiles: baseProfiles,
      inventorySession: true,
      lastCallAt: { 'recent-call': NOW - 1 * MIN },
      lastCallSince: NOW - 1 * MIN,
      activeWatches: { watched: 1 },
    })
    expect(unknownLeases.skippedReason).toBe('leases-unknown')
    expect(unknownLeases.close).toEqual([])

    // Without inventorySession === true (omitted or false), ignore all new fields and close as on main.
    for (const flag of [undefined, false] as const) {
      const legacy = planProfileIdleClose({
        now: NOW,
        cfg: profCfg,
        leasesKnown: true,
        leases: [],
        seenAt: {},
        profileSeenAt: { 'pinned-call': NOW - 180 * MIN },
        startedAt: {
          'recent-call': NOW - 180 * MIN,
          watched: NOW - 180 * MIN,
          'unknown-since': NOW - 180 * MIN,
          'stale-call': NOW - 180 * MIN,
        },
        items: [],
        profiles: baseProfiles,
        ...(flag !== undefined && { inventorySession: flag }),
        lastCallAt: {
          'recent-call': NOW - 10 * MIN,
          'pinned-call': NOW - 10 * MIN,
          'stale-call': NOW - 90 * MIN,
        },
        lastCallSince: NOW - 10 * MIN,
        activeWatches: { watched: 2 },
      })
      expect(legacy.close.map(c => c.profile).sort()).toEqual([
        'pinned-call',
        'recent-call',
        'stale-call',
        'unknown-since',
        'watched',
      ])
      expect(legacy.kept).toEqual([])
    }
  })
})

describe('Linux memory and load pressure (#1208)', () => {
  const cfg = housekeepingConfig({ memory: { on: true, actionMb: 2500, warnMb: 3500, exclude: ['/^keep-/'] } }).memory
  const okPressure = { swapUsedMb: 200, psiMemSomeAvg10: 1.5, load1m: 1.2 }

  test('pressure defaults and invalid fallback', () => {
    const def = housekeepingConfig(undefined).memory
    expect(def.swapMb).toBe(1024)
    expect(def.psiSomeAvg10).toBe(20)
    expect(def.loadFactor).toBe(2)
    expect(def.pressureMinIdleMin).toBe(2)
    expect(def.pressureMaxSleepPerRound).toBe(6)
    expect(def.pressureIntervalSec).toBe(20)

    const bad = housekeepingConfig({
      memory: {
        swapMb: 0,
        psiSomeAvg10: 150,
        loadFactor: 0.1,
        pressureMinIdleMin: -1,
        pressureMaxSleepPerRound: 99,
        pressureIntervalSec: 1,
      },
    }).memory
    expect(bad.swapMb).toBe(1024)
    expect(bad.psiSomeAvg10).toBe(20)
    expect(bad.loadFactor).toBe(2)
    expect(bad.pressureMinIdleMin).toBe(2)
    expect(bad.pressureMaxSleepPerRound).toBe(6)
    expect(bad.pressureIntervalSec).toBe(20)
  })

  test('headroom below warnMb, swap growth, PSI memory some avg10, and load > 2x CPUs each trigger action', () => {
    const underWarn = planMemoryGuard({
      memAvailableMb: 3200,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: okPressure,
      prevSwapUsedMb: 200,
      items: [],
      warned: false,
    })
    expect(underWarn.level).toBe('action')
    expect(underWarn.pressure?.triggered).toEqual(['headroom'])

    // Swap > 1024 MB triggers only when growing, not flat/shrinking/first-read.
    const swapFirst = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, swapUsedMb: 1500 },
      prevSwapUsedMb: null,
      items: [],
      warned: false,
    })
    expect(swapFirst.level).toBe('ok')
    expect(swapFirst.pressure?.triggered).toEqual([])

    const swapFlat = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, swapUsedMb: 1500 },
      prevSwapUsedMb: 1500,
      items: [],
      warned: false,
    })
    expect(swapFlat.level).toBe('ok')

    const swapGrowing = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, swapUsedMb: 1500 },
      prevSwapUsedMb: 1200,
      items: [],
      warned: false,
    })
    expect(swapGrowing.level).toBe('action')
    expect(swapGrowing.pressure?.triggered).toEqual(['swap'])

    const psiHigh = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, psiMemSomeAvg10: 25.4 },
      prevSwapUsedMb: 200,
      items: [],
      warned: false,
    })
    expect(psiHigh.level).toBe('action')
    expect(psiHigh.pressure?.triggered).toEqual(['psi'])

    const loadHigh = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, load1m: 16.5 },
      prevSwapUsedMb: 200,
      items: [],
      warned: false,
    })
    expect(loadHigh.level).toBe('action')
    expect(loadHigh.pressure?.triggered).toEqual(['load'])

    // At exactly 2x CPUs (16.00 on 8 CPUs), load does not trigger.
    const loadAtLimit = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, load1m: 16 },
      prevSwapUsedMb: 200,
      items: [],
      warned: false,
    })
    expect(loadAtLimit.level).toBe('ok')
  })

  test('minimum idle drops to 2 min only under pressure; longest idle first; protected sessions never slept', () => {
    const items = [
      item('day-1', { day: true, activity: NOW - 300 * MIN }),
      item('keep-1', { name: 'keep-me', activity: NOW - 240 * MIN }),
      item('working-1', { status: 'working', activity: NOW - 200 * MIN }),
      item('blocked-1', { status: 'blocked', activity: NOW - 200 * MIN }),
      item('holder-1', { activity: NOW - 200 * MIN }),
      item('verifier-1', { activity: NOW - 200 * MIN }),
      item('too-fresh', { activity: NOW - 90_000 }),
      item('three-min', { activity: NOW - 3 * MIN }),
      item('five-min', { activity: NOW - 5 * MIN }),
      item('twenty-min', { status: 'done', activity: NOW - 20 * MIN }),
    ]
    const holds = new Map([
      ['holder-1', 'thread-doing' as const],
      ['verifier-1', 'verifier' as const],
    ])

    // Without pressure, minIdleMin stays 10 min.
    const calm = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: okPressure,
      prevSwapUsedMb: 200,
      items,
      holds,
      warned: false,
      now: NOW,
    })
    expect(calm.level).toBe('ok')
    expect(calm.minIdleMin).toBe(10)
    expect(calm.candidates.map(c => c.name)).toEqual(['twenty-min'])

    // Under PSI pressure, minIdleMin drops to 2 min and order is longest idle first.
    const pressured = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { ...okPressure, psiMemSomeAvg10: 30 },
      prevSwapUsedMb: 200,
      items,
      holds,
      warned: false,
      now: NOW,
    })
    expect(pressured.level).toBe('action')
    expect(pressured.minIdleMin).toBe(2)
    expect(pressured.candidates.map(c => c.name)).toEqual(['twenty-min', 'five-min', 'three-min'])
    expect(pressured.skipped.map(s => [s.name, s.reason])).toEqual([
      ['day-1', 'day-master'],
      ['keep-me', 'keep-awake'],
      ['working-1', 'working'],
      ['blocked-1', 'dialog'],
      ['holder-1', 'thread-doing'],
      ['verifier-1', 'verifier'],
      ['too-fresh', 'recent'],
    ])

    // Non-Linux (pressure omitted/null) stays unchanged: warn level between actionMb and warnMb, minIdle 10m.
    const nonLinux = planMemoryGuard({
      memAvailableMb: 3200,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: null,
      items,
      holds,
      warned: false,
      now: NOW,
    })
    expect(nonLinux.level).toBe('warn')
    expect(nonLinux.pressure).toBeUndefined()
    expect(nonLinux.candidates.map(c => c.name)).toEqual(['twenty-min'])
  })

  test('formatDryRun and formatStatus show pressure signals, over-threshold markers, and sleep order', () => {
    const plan = planMemoryGuard({
      memAvailableMb: 6000,
      memTotalMb: 16_000,
      cpus: 8,
      cfg,
      pressure: { swapUsedMb: 1536, psiMemSomeAvg10: 28.4, load1m: 1.5 },
      prevSwapUsedMb: 1200,
      items: [item('anna', { activity: NOW - 30 * MIN }), item('ben', { activity: NOW - 5 * MIN })],
      warned: false,
      now: NOW,
    })
    const dryText = formatDryRun({
      at: NOW,
      config: housekeepingConfig({ memory: { on: true } }),
      memory: plan,
      tabs: { profiles: [] },
    }).join('\n')
    expect(dryText).toContain('pressure: active (over: swap, psi)')
    expect(dryText).toContain('signal swap: 1.5 GB (+336 MB) (threshold > 1.0 GB & growing) [OVER]')
    expect(dryText).toContain('signal psi: 28.4% (threshold > 20%) [OVER]')
    expect(dryText).toContain('signal load: 1.50 (threshold > 16.00 (2x 8 CPUs)) [ok]')
    expect(dryText).toContain('would sleep (longest idle first): anna (30m idle), ben (5m idle)')

    const statusText = formatStatus(
      {
        config: housekeepingConfig({ memory: { on: true } }),
        lastMemAvailableMb: 6000,
        lastMemBound: 'host',
        lastSliceLimitMb: null,
        pressure: plan.pressure,
        sleepOrder: plan.candidates,
        log: [],
      },
      'linux',
    ).join('\n')
    expect(statusText).toContain('pressure: active (over: swap, psi)')
    expect(statusText).toContain('signal psi: 28.4% (threshold > 20%) [OVER]')
    expect(statusText).toContain('sleep order (longest idle first): anna (30m idle), ben (5m idle)')
  })
})
