// Housekeeping service (#652): periodic memory guard (every minute) and leftover browser tab sweep
// (every 30 minutes), both strictly OFF by default. Safe rules are enforced at runtime:
// - Never kills a process: sleeps idle sessions only through the existing safe sleep path (sleepMany).
// - Never touches working/blocked/day/keep-awake sessions.
// - Never closes pinned, leased, last-in-window, recent, or beforeunload tabs; logs URL host only.

import { hostname } from 'node:os'
import { isProjectMaster } from '../adapters/cards.ts'
import {
  liveClaudeSessions,
  removeClaudeTempEntry,
  resolveClaudeTempRoots,
  scanClaudeTempDirs,
} from '../adapters/claude-tmp.ts'
import { herdr, notify } from '../adapters/herdr.ts'
import {
  type BrowserInspection,
  type BrowserLeaseInspection,
  closeBrowserTabSafely,
  closeProfileViaCdp,
  type DiscoveredProfile,
  discoverBrowserProfiles,
  housekeepingProfilesFile,
  housekeepingTabsFile,
  inspectBrowserLeases,
  inspectBrowsers,
  type ProfileCloseOutcome,
  type ProfileStartOutcome,
  readProfileState,
  readTabSeen,
  startBrowserProfile,
  type TabCloseOutcome,
  updateProfileSeen,
  updateProfileState,
  updateTabSeen,
} from '../adapters/housekeeping-browser.ts'
import { pace } from '../adapters/pacing.ts'
import { addEntry } from '../adapters/schedule-store.ts'
import {
  cgroupMemory,
  type LinuxPressure,
  linuxPressure,
  memoryReading,
  type SysLoad,
  sysLoad,
} from '../adapters/sysload.ts'
import { heldThreads, listThreads, verifyingThreads } from '../adapters/work-thread-store.ts'
import {
  type CgroupMemory,
  CLAUDE_TMP_FIRST_DELAY_MS,
  CLAUDE_TMP_INTERVAL_MIN,
  type ClaudeTmpSweepPlan,
  evaluatePressure,
  formatMb,
  formatMemoryActionNotice,
  formatMemoryHeadroom,
  formatTriggeredSignals,
  type HousekeepingConfig,
  type HousekeepingDryRun,
  type HousekeepingLogEntry,
  housekeepingConfig,
  type MemoryBound,
  type MemoryCandidate,
  type MemoryPressure,
  PROFILE_LEASE_POLL_SEC,
  planClaudeTmpSweep,
  planMemoryGuard,
  planProfileIdleClose,
  planTabSweep,
  profileHeldByAwakeSession,
  type ThreadHold,
} from '../core/housekeeping.ts'
import { isRunningDay } from '../core/mokupilot-day.ts'
import { localMinFreeMb, parseNodeKey } from '../core/nodes.ts'
import { SESSION_ID } from '../core/resume.ts'
import type { Config, Item } from '../core/types.ts'
import { wakeConfig } from '../core/wake/config.ts'
import { wakeOffByKey } from '../core/wake/mode.ts'
import { threadsConfig } from '../core/work-threads.ts'
import type { Deps } from './deps.ts'
import { type SleepOutcome, sleepMany } from './sleep.ts'
import { type Clock, realClock } from './tunnel.ts'
import { oldPluginInstalled } from './wake/start.ts'
import { withThreadsDb } from './work-threads.ts'

export interface HousekeepingView {
  config: HousekeepingConfig
  warned: boolean
  lastMemoryAt: number | null
  lastTabsAt: number | null
  lastProfilesAt: number | null
  lastClaudeTmpAt?: number | null
  lastMemAvailableMb: number | null
  lastMemTotalMb: number | null
  lastMemBound?: MemoryBound | null
  lastSliceLimitMb?: number | null
  pressure?: MemoryPressure | null
  sleepOrder?: MemoryCandidate[]
  log: HousekeepingLogEntry[]
}

export interface Housekeeping {
  /**
   * Reload timers when config.json changes (zero timers when all switches are off).
   * Pass `next` after writing config.json directly so `sync()` and `view()` see the update at once
   * without waiting for the config watcher debounce.
   */
  sync(next?: Config['housekeeping']): void
  /** Run one memory-guard check now (no-op unless `force` or `config.memory.on`). */
  checkMemory(force?: boolean): Promise<void>
  /** Run one browser-tab sweep now (no-op unless `force` or `config.tabs.on`). */
  sweepTabs(force?: boolean): Promise<void>
  /** Run one idle-browser-profile sweep now (no-op unless `force` or `config.profiles.on`). */
  sweepProfiles(force?: boolean): Promise<void>
  /** Start a stopped managed browser profile on demand (or no-op if already running). */
  ensureProfile(name: string): Promise<ProfileStartOutcome>
  /** Start any stopped managed browser profile now held by an awake session. */
  ensureActiveProfiles(): Promise<void>
  /** Poll active mokutab leases so short-lived leases between sweeps move the profile idle clock. */
  pollProfileLeases(force?: boolean): Promise<void>
  /** Run one Claude temp dir sweep now (no-op unless `force` or `config.claudeTmp.on`). */
  sweepClaudeTmp(force?: boolean): Promise<void>
  /** Read-only dry run of memory guard, tab sweep, idle profile close, and Claude temp dir sweep (never sleeps or deletes anything). */
  dryRun(): Promise<HousekeepingDryRun>
  /** Read-only live status with current pressure signals and sleep order. */
  status(): Promise<HousekeepingView>
  view(): HousekeepingView
  close(): void
}

export interface HousekeepingOptions {
  deps: Deps
  items(): Item[]
  log(text: string): void
  /** Set false for one-shot read-only callers (`board housekeeping --dry-run`) so no timers arm. */
  timers?: boolean
  clock?: Clock
  load?: () => Promise<SysLoad>
  cgroup?: () => Promise<CgroupMemory | null>
  pressure?: () => Promise<LinuxPressure | null>
  sleep?: (deps: Deps, items: readonly Item[], targets: readonly string[]) => Promise<SleepOutcome[]>
  sendNotice?: (title: string, body: string) => Promise<void>
  /** Queue a reminder onto a local session card (e.g. MokuPilot day session / away channel). */
  deliverToSession?: (item: Item, text: string, now: number) => void
  /** Forward a notice to `notifyTo` on the master over node uplink when not matched locally. */
  notifyRemote?: (target: string, text: string) => Promise<void>
  inspect?: (opts: {
    mokutabPort: number
    configuredProfiles: HousekeepingConfig['tabs']['profiles']
  }) => Promise<BrowserInspection>
  inspectLeases?: (opts: { mokutabPort: number }) => Promise<BrowserLeaseInspection>
  closeTab?: (opts: { cdpPort?: number; url: string }) => Promise<TabCloseOutcome>
  closeProfile?: (opts: { name: string; cdpPort: number }) => Promise<ProfileCloseOutcome>
  startProfile?: (opts: { name: string; cdpPort?: number }) => Promise<ProfileStartOutcome>
  discoverProfiles?: () => DiscoveredProfile[]
  seenFile?: string
  profileStateFile?: string
  hostName?: string
  stale?: () => boolean
  oldWakePlugin?: () => Promise<boolean>
  claudeTmpRoots?: readonly string[] | null
  platform?: string
}

const LOG_MAX = 40

/**
 * Default placer minFreeMemMb from config.json when present:
 * - On a master: `nodes.devices.local.minFreeMemMb`.
 * - On a standalone node whose config.json holds only `node` (not the master's `nodes` table):
 *   returns `null`, so `resolveMemoryThresholds` falls back to `defaultThresholds(hw).minFreeMemMb`
 *   (the same default formula the placer uses) unless `housekeeping.memory.actionMb` is explicitly set.
 */
function placerMinFreeOf(cfg: Config): number | null {
  return localMinFreeMb(cfg.nodes)
}

/**
 * The sessions this board's threads keep the memory guard off, by card key: the holder of a thread
 * in doing or of a done held for verification (and who proposed it), and a verifier running. Empty
 * while threads are off; null when they could not be read.
 */
// shortcut: a node's sessions hold threads at its master, so a node's guard has only minIdleMin for
// them; send the holders down with the master's flags if a node's guard sleeps one.
function threadHoldsOf(cfg: Config, log: (text: string) => void): Map<string, ThreadHold> | null {
  const holds = new Map<string, ThreadHold>()
  if (!threadsConfig(cfg.threads)) return holds
  try {
    withThreadsDb(false, db => {
      if (!db) return
      for (const h of listThreads(db, { status: 'doing' }))
        if (h.assignee?.kind === 'session') holds.set(h.assignee.key, 'thread-doing')
      for (const h of heldThreads(db))
        for (const p of [h.assignee, h.proposed?.by]) if (p?.kind === 'session') holds.set(p.key, 'thread-verify')
      for (const h of verifyingThreads(db)) if (h.verify?.run) holds.set(h.verify.run.key, 'verifier')
    })
  } catch (err) {
    log(`housekeeping threads: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
  return holds
}

function matchNotifyItem(items: readonly Item[], target: string): Item | undefined {
  const low = target.trim().toLowerCase()
  if (!low) return undefined
  return items.find(
    i =>
      i.key.toLowerCase() === low ||
      i.session?.toLowerCase() === low ||
      (i.name && i.name.toLowerCase() === low) ||
      (i.autoName && i.autoName.toLowerCase() === low),
  )
}

export function createHousekeeping(o: HousekeepingOptions): Housekeeping {
  const clock = o.clock ?? realClock
  const armTimers = o.timers !== false
  const platform = o.platform ?? process.platform
  const load = o.load ?? (() => sysLoad(platform))
  const readCgroup = o.cgroup ?? (o.load ? async () => null : () => cgroupMemory(platform))
  const readPressure = o.pressure ?? (o.load ? async () => null : () => linuxPressure(platform))
  const sleep = o.sleep ?? ((deps, items, targets) => sleepMany(deps, items, targets, { by: 'housekeeping' }))
  const sendDesktopNotice = o.sendNotice ?? ((title, body) => notify(title, body).catch(() => {}))
  const deliverToSession =
    o.deliverToSession ??
    ((item, text, now) => {
      const local = !parseNodeKey(item.key)
      addEntry({
        key: item.key,
        name: item.name || item.autoName || item.key.slice(0, 8),
        ...(local && item.pane && { pane: item.pane }),
        ...(local && item.cwd && { cwd: item.cwd }),
        text,
        at: now,
        next: now,
        by: 'housekeeping',
        from: { key: 'housekeeping', name: 'housekeeping' },
      })
    })
  const inspect = o.inspect ?? (opts => inspectBrowsers(opts))
  const inspectLeases =
    o.inspectLeases ??
    (o.inspect
      ? async (opts: { mokutabPort: number }): Promise<BrowserLeaseInspection> => {
          const r = await o.inspect?.({
            mokutabPort: opts.mokutabPort,
            configuredProfiles: cfgNow().tabs.profiles,
          })
          return {
            reachable: r?.reachable ?? false,
            leasesKnown: r?.leasesKnown ?? false,
            leases: r?.leases ?? [],
            ...(r?.inventorySession !== undefined && { inventorySession: r.inventorySession }),
            ...(r?.lastCallAt !== undefined && { lastCallAt: r.lastCallAt }),
            ...(r?.lastCallSince !== undefined && { lastCallSince: r.lastCallSince }),
            ...(r?.activeWatches !== undefined && { activeWatches: r.activeWatches }),
          }
        }
      : (opts: { mokutabPort: number }) => inspectBrowserLeases(opts))
  const closeTab = o.closeTab ?? closeBrowserTabSafely
  const closeProfile = o.closeProfile ?? (opts => closeProfileViaCdp(opts.cdpPort, { profileName: opts.name }))
  const startProfile =
    o.startProfile ??
    (opts =>
      startBrowserProfile({
        name: opts.name,
        ...(opts.cdpPort !== undefined && { cdpPort: opts.cdpPort }),
        log: o.log,
      }))
  const discoverProfiles = o.discoverProfiles ?? (() => discoverBrowserProfiles())
  const seenFile = o.seenFile ?? housekeepingTabsFile()
  const profileStateFile = o.profileStateFile ?? housekeepingProfilesFile()
  const host = o.hostName ?? hostname()
  const checkOldWakePlugin = o.oldWakePlugin ?? (() => oldPluginInstalled({ herdr }).catch(() => true))

  let memTimer: unknown = null
  let tabTimer: unknown = null
  let profileTimer: unknown = null
  let leaseTimer: unknown = null
  let tmpTimer: unknown = null
  let tmpFirstTimer: unknown = null
  let memIntervalMs = 0
  let tabIntervalMs = 0
  let profileIntervalMs = 0
  let leaseIntervalMs = 0
  let tmpIntervalMs = 0
  let memBusy = false
  let tabBusy = false
  let profileBusy = false
  let leaseBusy = false
  let tmpBusy = false
  let closed = false

  let warned = false
  let lastMemoryAt: number | null = null
  let lastTabsAt: number | null = null
  let lastProfilesAt: number | null = null
  let lastClaudeTmpAt: number | null = null
  let lastMemAvailableMb: number | null = null
  let lastMemTotalMb: number | null = null
  let lastMemBound: MemoryBound | null = null
  let lastSliceLimitMb: number | null = null
  let prevSwapUsedMb: number | null = null
  let lastPressure: MemoryPressure | null = null
  let lastSleepOrder: MemoryCandidate[] | undefined
  let inPressure = false
  let nextEntryId = 1
  const entries: HousekeepingLogEntry[] = []
  let stoppedSeeded = false
  const stoppedNames = new Set<string>()
  const stoppingTimeout = new Set<string>()
  const knownProfiles = new Set<string>()
  const activeMem = new Map<string, number>()
  const activeDiskAt = new Map<string, number>()
  let prevLeased = new Set<string>()
  const startingNames = new Set<string>()
  const startingInFlight = new Map<string, Promise<ProfileStartOutcome>>()
  const startFailures = new Map<string, number>()
  const startBackoffUntil = new Map<string, number>()

  function seedStoppedNames(): void {
    if (stoppedSeeded) return
    stoppedSeeded = true
    const st = readProfileState(profileStateFile)
    for (const name of Object.keys(st.stopped)) stoppedNames.add(name)
    for (const name of [...Object.keys(st.seen), ...Object.keys(st.started), ...Object.keys(st.active)]) {
      knownProfiles.add(name)
    }
    for (const [name, ts] of Object.entries(st.active)) {
      activeMem.set(name, Math.max(activeMem.get(name) ?? 0, ts))
      activeDiskAt.set(name, Math.max(activeDiskAt.get(name) ?? 0, ts))
    }
  }

  const sampleMemory = async () => {
    const [measured, pressure] = await Promise.all([memoryReading(load, readCgroup), readPressure()])
    return { ...measured, pressure }
  }

  function updateMemTimer(cfg: HousekeepingConfig): void {
    if (!armTimers || closed) return
    if (!cfg.memory.on) inPressure = false
    const sec = inPressure ? Math.min(cfg.memory.intervalSec, cfg.memory.pressureIntervalSec) : cfg.memory.intervalSec
    const wantMemMs = cfg.memory.on ? Math.max(20, Math.round(sec * 1000 * pace())) : 0
    if (wantMemMs !== memIntervalMs) {
      if (memTimer !== null) {
        clock.clearInterval(memTimer)
        memTimer = null
      }
      memIntervalMs = wantMemMs
      if (wantMemMs > 0) memTimer = clock.setInterval(() => void checkMemory(), wantMemMs)
    }
  }

  const cfgNow = (): HousekeepingConfig => housekeepingConfig(o.deps.cfg.housekeeping)

  function record(kind: HousekeepingLogEntry['kind'], text: string): void {
    entries.unshift({ id: nextEntryId++, at: clock.now(), kind, text })
    if (entries.length > LOG_MAX) entries.length = LOG_MAX
    o.log(`housekeeping: ${text}`)
  }

  /**
   * Deliver one notice to the owner:
   * 1. Local herdr desktop notification (best-effort; harmless on headless nodes).
   * 2. Card of the board's master/day session (`item.day`, which MokuPilot also relays when away)
   *    and/or an explicitly configured `housekeeping.memory.notifyTo` session (local or via node uplink).
   */
  async function notifyOwner(title: string, body: string, cfg: HousekeepingConfig, now: number): Promise<void> {
    await sendDesktopNotice(title, body)
    const items = o.items()
    const delivered = new Set<string>()
    const day = items.find(isRunningDay)
    if (day) {
      try {
        deliverToSession(day, body, now)
        delivered.add(day.key)
      } catch (err) {
        o.log(`housekeeping notice (day): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const targetName = cfg.memory.notifyTo
    if (targetName) {
      const localTarget = matchNotifyItem(items, targetName)
      if (localTarget && !delivered.has(localTarget.key)) {
        try {
          deliverToSession(localTarget, body, now)
          delivered.add(localTarget.key)
        } catch (err) {
          o.log(`housekeeping notice (${targetName}): ${err instanceof Error ? err.message : String(err)}`)
        }
      } else if (!localTarget && o.notifyRemote) {
        await o.notifyRemote(targetName, body).catch(err => {
          o.log(`housekeeping notice (remote ${targetName}): ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }
  }

  function profileMeta(cfg: HousekeepingConfig): Map<string, { cdpPort?: number; users?: string[] }> {
    const map = new Map<string, { cdpPort?: number; users?: string[] }>()
    for (const d of discoverProfiles()) {
      map.set(d.name, {
        ...(d.cdpPort !== undefined && { cdpPort: d.cdpPort }),
        ...(d.users && { users: d.users }),
      })
    }
    for (const [name, list] of Object.entries(cfg.profiles.users)) {
      const prev = map.get(name)
      const users = [...new Set([...(prev?.users ?? []), ...list])]
      map.set(name, {
        ...(prev?.cdpPort !== undefined && { cdpPort: prev.cdpPort }),
        ...(users.length > 0 && { users }),
      })
    }
    return map
  }

  async function ensureProfile(name: string): Promise<ProfileStartOutcome> {
    const clean = name.trim()
    const inFlight = startingInFlight.get(clean)
    if (inFlight) return inFlight

    const run = (async (): Promise<ProfileStartOutcome> => {
      startingNames.add(clean)
      try {
        const meta = profileMeta(cfgNow()).get(clean)
        let outcome: ProfileStartOutcome
        try {
          outcome = await startProfile({
            name: clean,
            ...(meta?.cdpPort !== undefined && { cdpPort: meta.cdpPort }),
          })
        } catch (err) {
          outcome = {
            started: false,
            reason: 'error',
            detail: err instanceof Error ? err.message : String(err),
          }
        }
        if (!outcome.started && outcome.reason === 'already-running' && stoppingTimeout.has(clean)) {
          // Chrome was still listening right after Browser.close timed out; keep stoppedNames
          // intact and re-check shortly in case it finishes exiting.
          startBackoffUntil.set(clean, clock.now() + 10_000)
          return outcome
        }
        if (outcome.started || outcome.reason === 'already-running') {
          startFailures.delete(clean)
          startBackoffUntil.delete(clean)
          stoppingTimeout.delete(clean)
          stoppedNames.delete(clean)
          knownProfiles.add(clean)
          activeMem.delete(clean)
          activeDiskAt.delete(clean)
          const startedAt = clock.now()
          updateProfileState(st => {
            const stopped = { ...st.stopped }
            const active = { ...st.active }
            delete stopped[clean]
            delete active[clean]
            return { ...st, stopped, active, started: { ...st.started, [clean]: startedAt } }
          }, profileStateFile)
          if (outcome.started) record('profile-start', `started browser profile ${clean} on use`)
        } else {
          const fails = (startFailures.get(clean) ?? 0) + 1
          startFailures.set(clean, fails)
          startBackoffUntil.set(clean, clock.now() + Math.min(15 * 60_000, 30_000 * 2 ** (fails - 1)))
          o.log(`housekeeping profile start ${clean}: ${outcome.reason}${outcome.detail ? ` (${outcome.detail})` : ''}`)
        }
        return outcome
      } finally {
        startingNames.delete(clean)
        startingInFlight.delete(clean)
      }
    })()

    startingInFlight.set(clean, run)
    return run
  }

  async function ensureActiveProfiles(): Promise<void> {
    const cfg = cfgNow()
    if (closed || !cfg.profiles.on) return
    seedStoppedNames()
    const now = clock.now()
    const items = o.items()
    const meta = profileMeta(cfg)
    const names = new Set([...stoppedNames, ...meta.keys(), ...knownProfiles])
    const toPersist = new Map<string, number>()

    for (const name of names) {
      if (closed) break
      const held = profileHeldByAwakeSession(name, meta.get(name)?.users, items)
      if (stoppedNames.has(name)) {
        if (held && !startingNames.has(name) && now >= (startBackoffUntil.get(name) ?? 0)) {
          await ensureProfile(name)
        }
        continue
      }
      if (held) {
        activeMem.set(name, Math.max(activeMem.get(name) ?? 0, now))
        const diskAt = activeDiskAt.get(name) ?? 0
        if (diskAt === 0 || now - diskAt >= 30_000) toPersist.set(name, activeMem.get(name) as number)
      } else {
        const memAt = activeMem.get(name) ?? 0
        const diskAt = activeDiskAt.get(name) ?? 0
        if (memAt > diskAt) toPersist.set(name, memAt)
      }
    }

    if (toPersist.size > 0 && !closed) {
      const updated = updateProfileState(st => {
        const active = { ...st.active }
        for (const [name, ts] of toPersist) {
          active[name] = Math.max(active[name] ?? 0, ts)
        }
        return { ...st, active }
      }, profileStateFile)
      for (const name of toPersist.keys()) {
        if (updated.active[name] !== undefined) activeDiskAt.set(name, updated.active[name])
      }
    }
  }

  function watchedProfilesOf(src: { inventorySession?: boolean; activeWatches?: Record<string, number> }): Set<string> {
    const out = new Set<string>()
    if (src.inventorySession !== true || !src.activeWatches) return out
    for (const [name, count] of Object.entries(src.activeWatches)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) out.add(name)
    }
    return out
  }

  async function pollProfileLeases(force = false): Promise<void> {
    if (closed || leaseBusy) return
    const cfg = cfgNow()
    if (!force && !cfg.profiles.on) return
    leaseBusy = true
    try {
      seedStoppedNames()
      const res = await inspectLeases({ mokutabPort: cfg.tabs.mokutabPort })
      if (closed || !res.reachable || !res.leasesKnown) return
      const now = clock.now()
      const items = o.items()
      const meta = profileMeta(cfg)
      const busy = new Set(res.leases.map(l => l.profile))
      for (const name of watchedProfilesOf(res)) busy.add(name)
      const toPersist = new Map<string, number>()

      const activeNames = new Set(busy)
      for (const name of new Set([...meta.keys(), ...knownProfiles])) {
        if (stoppedNames.has(name)) continue
        if (profileHeldByAwakeSession(name, meta.get(name)?.users, items)) activeNames.add(name)
      }

      for (const name of activeNames) {
        knownProfiles.add(name)
        activeMem.set(name, Math.max(activeMem.get(name) ?? 0, now))
        const diskAt = activeDiskAt.get(name) ?? 0
        if (diskAt === 0 || now - diskAt >= 30_000) toPersist.set(name, activeMem.get(name) as number)
      }
      for (const name of new Set([...prevLeased, ...activeMem.keys()])) {
        if (activeNames.has(name)) continue
        const memAt = activeMem.get(name) ?? 0
        const diskAt = activeDiskAt.get(name) ?? 0
        if (memAt > diskAt) toPersist.set(name, memAt)
      }
      prevLeased = busy

      if (toPersist.size > 0 && !closed) {
        const updated = updateProfileState(st => {
          const active = { ...st.active }
          for (const [name, ts] of toPersist) {
            active[name] = Math.max(active[name] ?? 0, ts)
          }
          return { ...st, active }
        }, profileStateFile)
        for (const name of toPersist.keys()) {
          if (updated.active[name] !== undefined) activeDiskAt.set(name, updated.active[name])
        }
      }
    } catch (err) {
      o.log(`housekeeping leases: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      leaseBusy = false
    }
  }

  async function closeEligibleIdleProfiles(
    cfg: HousekeepingConfig,
    opts?: {
      logEach?: boolean
      stopAfterAvailCheck?: () => Promise<boolean>
    },
  ): Promise<{ closed: string[] }> {
    const closedList: string[] = []
    const attempted = new Set<string>()
    let loggedSkip = false

    for (;;) {
      if (closed) break
      const browser = await inspect({
        mokutabPort: cfg.tabs.mokutabPort,
        configuredProfiles: cfg.tabs.profiles,
      })
      const now = clock.now()
      const seenAt = readTabSeen(seenFile)

      if (!browser.reachable) {
        if (opts?.logEach && !loggedSkip) {
          loggedSkip = true
          record('profile-skip', `profiles: skipped (${browser.note || 'mokutab-bridge unreachable'})`)
        }
        break
      }

      const items = o.items()
      const leasedProfiles = new Set(browser.leases.map(l => l.profile))
      const watchedProfiles = watchedProfilesOf(browser)
      const activeNow = new Set<string>()
      for (const p of browser.profiles) {
        knownProfiles.add(p.name)
        const users = [...new Set([...(p.users ?? []), ...(cfg.profiles.users[p.name] ?? [])])]
        if (
          leasedProfiles.has(p.name) ||
          watchedProfiles.has(p.name) ||
          profileHeldByAwakeSession(p.name, users, items)
        ) {
          activeNow.add(p.name)
          activeMem.set(p.name, Math.max(activeMem.get(p.name) ?? 0, now))
        }
      }

      const settledAfterTimeout: string[] = []
      const profileState = updateProfileState(st => {
        const active = { ...st.active }
        const stopped = { ...st.stopped }
        for (const [name, ts] of activeMem) {
          if (ts > (active[name] ?? 0)) active[name] = ts
        }
        for (const name of activeNow) {
          active[name] = Math.max(active[name] ?? 0, now)
        }
        for (const p of browser.profiles) {
          if (stoppingTimeout.has(p.name) && now - (stopped[p.name] ?? now) >= 60_000) {
            settledAfterTimeout.push(p.name)
            delete stopped[p.name]
          }
        }
        return { ...st, seen: updateProfileSeen(st.seen, browser.profiles, now, true), active, stopped }
      }, profileStateFile)
      for (const name of settledAfterTimeout) {
        stoppingTimeout.delete(name)
        stoppedNames.delete(name)
      }
      for (const [name, ts] of Object.entries(profileState.active)) {
        activeDiskAt.set(name, Math.max(activeDiskAt.get(name) ?? 0, ts))
      }

      const plan = planProfileIdleClose({
        profiles: browser.profiles.map(p => ({
          name: p.name,
          ...(p.cdpPort !== undefined && { cdpPort: p.cdpPort }),
          managed: p.managed === true,
          tabs: p.tabs,
          ...(p.error !== undefined && { error: p.error }),
          ...(p.users && { users: p.users }),
        })),
        leases: browser.leases,
        leasesKnown: browser.leasesKnown,
        items,
        cfg: cfg.profiles,
        seenAt,
        profileSeenAt: profileState.seen,
        startedAt: profileState.started,
        activeAt: profileState.active,
        ...(browser.inventorySession !== undefined && { inventorySession: browser.inventorySession }),
        ...(browser.lastCallAt !== undefined && { lastCallAt: browser.lastCallAt }),
        ...(browser.lastCallSince !== undefined && { lastCallSince: browser.lastCallSince }),
        ...(browser.activeWatches !== undefined && { activeWatches: browser.activeWatches }),
        now,
      })

      if (plan.skippedReason) {
        if (opts?.logEach && !loggedSkip) {
          loggedSkip = true
          record('profile-skip', `profiles: skipped (${plan.skippedReason})`)
        }
        break
      }

      const candidate = plan.close.find(c => !attempted.has(c.profile))
      if (!candidate) break
      attempted.add(candidate.profile)

      const res = await closeProfile({ name: candidate.profile, cdpPort: candidate.cdpPort })
      if (res.closed) {
        closedList.push(candidate.profile)
        const closedAt = clock.now()
        stoppingTimeout.delete(candidate.profile)
        stoppedNames.add(candidate.profile)
        activeMem.delete(candidate.profile)
        activeDiskAt.delete(candidate.profile)
        updateProfileState(st => {
          const started = { ...st.started }
          const seen = { ...st.seen }
          const active = { ...st.active }
          delete started[candidate.profile]
          delete seen[candidate.profile]
          delete active[candidate.profile]
          return { seen, started, active, stopped: { ...st.stopped, [candidate.profile]: closedAt } }
        }, profileStateFile)
        if (opts?.logEach) {
          record('profile-close', `stopped idle browser profile ${candidate.profile} (${candidate.idleMin}m idle)`)
        }
        if (opts?.stopAfterAvailCheck && (await opts.stopAfterAvailCheck())) break
      } else if (res.reason === 'timeout') {
        // Browser.close was accepted and only waiting for process exit timed out: mark stopped so
        // an awake user session will bring the profile back if it finishes exiting.
        const stoppedAt = clock.now()
        stoppedNames.add(candidate.profile)
        stoppingTimeout.add(candidate.profile)
        updateProfileState(
          st => ({ ...st, stopped: { ...st.stopped, [candidate.profile]: stoppedAt } }),
          profileStateFile,
        )
        if (opts?.logEach) {
          const extra = res.detail ? `: ${res.detail}` : ''
          record('profile-skip', `kept browser profile ${candidate.profile} (${res.reason}${extra})`)
        }
      } else if (res.reason !== 'not-running' && opts?.logEach) {
        const extra = res.detail ? `: ${res.detail}` : ''
        record('profile-skip', `kept browser profile ${candidate.profile} (${res.reason}${extra})`)
      }
    }
    return { closed: closedList }
  }

  async function checkMemory(force = false): Promise<void> {
    if (closed || memBusy) return
    const cfg = cfgNow()
    if (!force && !cfg.memory.on) return
    memBusy = true
    try {
      const roundPrevSwapMb = prevSwapUsedMb
      const initial = await sampleMemory()
      const { hw, reading } = initial
      const now = clock.now()
      lastMemoryAt = now
      lastMemAvailableMb = reading.availableMb
      lastMemTotalMb = hw.memTotalMb
      lastMemBound = reading.bound
      lastSliceLimitMb = reading.slice?.limitMb ?? null
      const wakeExclude = wakeConfig(o.deps.cfg.wake).reaper.exclude
      const planAt = (at: number, sample = initial) =>
        planMemoryGuard({
          memAvailableMb: sample.hw.memAvailableMb,
          memTotalMb: sample.hw.memTotalMb,
          cpus: sample.hw.cpus,
          cfg: cfg.memory,
          placerMinFreeMb: placerMinFreeOf(o.deps.cfg),
          slice: sample.reading.slice,
          pressure: sample.pressure,
          prevSwapUsedMb: roundPrevSwapMb,
          items: o.items(),
          wakeExclude,
          holds: threadHoldsOf(o.deps.cfg, o.log),
          warned,
          now: at,
        })
      const plan = planAt(now)
      lastPressure = plan.pressure ?? null
      lastSleepOrder = plan.candidates

      const evalSamplePressure = (sample: Awaited<ReturnType<typeof sampleMemory>>): MemoryPressure | null =>
        sample.pressure
          ? evaluatePressure({
              reading: sample.reading,
              cpus: sample.hw.cpus,
              thresholds: plan.thresholds,
              cfg: cfg.memory,
              pressure: sample.pressure,
              prevSwapUsedMb: roundPrevSwapMb,
            })
          : null

      const stillNeedsAction = (sample: Awaited<ReturnType<typeof sampleMemory>>): boolean => {
        const p = evalSamplePressure(sample)
        return p
          ? p.active
          : sample.reading.availableMb === null || sample.reading.availableMb < plan.thresholds.actionMb
      }

      const finishRound = (
        finalSample: Awaited<ReturnType<typeof sampleMemory>>,
        finalPressure: MemoryPressure | null,
      ): void => {
        lastMemAvailableMb = finalSample.reading.availableMb
        lastMemBound = finalSample.reading.bound
        lastSliceLimitMb = finalSample.reading.slice?.limitMb ?? null
        lastPressure = finalPressure
        if (finalSample.pressure && finalSample.pressure.swapUsedMb !== null) {
          prevSwapUsedMb = finalSample.pressure.swapUsedMb
        }
        const nextInPressure = finalPressure?.active === true
        if (nextInPressure !== inPressure) {
          inPressure = nextInPressure
          updateMemTimer(cfg)
        }
      }

      const headroom = formatMemoryHeadroom(plan.memAvailableMb, plan.bound, plan.slice?.limitMb)
      if (plan.recovered) {
        warned = false
        record('memory-recover', `memory recovered on ${host} (${headroom})`)
        finishRound(initial, plan.pressure ?? null)
        return
      }

      if (plan.level === 'warn' && plan.shouldWarn) {
        warned = true
        const msg = `Low memory on ${host}: ${headroom} (warning below ${formatMb(plan.thresholds.warnMb)})`
        record('memory-warn', msg)
        await notifyOwner('Housekeeping: low memory', msg, cfg, now)
        finishRound(initial, plan.pressure ?? null)
        return
      }

      if (plan.level !== 'action') {
        finishRound(initial, plan.pressure ?? null)
        return
      }

      // Under action or pressure: stop idle managed browser profiles first (when profiles.on is set),
      // then put idle sessions to sleep one by one (longest idle first) until pressure clears.
      const beforeAvail = plan.memAvailableMb ?? 0
      let closedProfiles: string[] = []
      let afterSample = initial
      const maxSleep = plan.pressure?.active ? cfg.memory.pressureMaxSleepPerRound : cfg.memory.maxSleepPerRound

      if (cfg.profiles.on) {
        seedStoppedNames()
        const profOutcome = await closeEligibleIdleProfiles(cfg, {
          stopAfterAvailCheck: async () => {
            afterSample = await sampleMemory()
            lastMemAvailableMb = afterSample.reading.availableMb
            lastMemBound = afterSample.reading.bound
            lastSliceLimitMb = afterSample.reading.slice?.limitMb ?? null
            return !stillNeedsAction(afterSample)
          },
        }).catch(err => {
          o.log(`housekeeping memory profiles: ${err instanceof Error ? err.message : String(err)}`)
          return { closed: [] as string[] }
        })
        closedProfiles = profOutcome.closed
      }

      const slept: string[] = []
      if (stillNeedsAction(afterSample)) {
        for (const candidate of plan.candidates) {
          if (closed || slept.length >= maxSleep) break
          // Closing profiles and the sleeps before take time: it may have worked or taken a thread since.
          if (!planAt(clock.now()).candidates.some(c => c.key === candidate.key)) continue
          const outcomes = await sleep(o.deps, o.items(), [candidate.key])
          if (outcomes[0]?.result === 'asleep') {
            slept.push(candidate.name)
            afterSample = await sampleMemory()
            lastMemAvailableMb = afterSample.reading.availableMb
            lastMemBound = afterSample.reading.bound
            lastSliceLimitMb = afterSample.reading.slice?.limitMb ?? null
            if (!stillNeedsAction(afterSample)) break
          }
        }
      }

      const afterPressure = evalSamplePressure(afterSample)
      const trigger = formatTriggeredSignals(plan.pressure)
      const triggerSuffix = trigger ? ` [pressure: ${trigger}]` : ''

      if (closedProfiles.length || slept.length) {
        const freedMb =
          afterSample.reading.availableMb !== null ? Math.max(0, afterSample.reading.availableMb - beforeAvail) : 0
        const summary = formatMemoryActionNotice(
          closedProfiles,
          slept,
          freedMb,
          afterSample.reading.availableMb,
          afterSample.reading.bound,
          afterSample.reading.slice?.limitMb,
        )
        warned = afterPressure
          ? afterPressure.active
          : afterSample.reading.availableMb === null || afterSample.reading.availableMb < plan.thresholds.warnMb
        record(slept.length ? 'memory-sleep' : 'profile-close', `${host}: ${summary}${triggerSuffix}`)
        const title = slept.length ? 'Housekeeping: slept idle sessions' : 'Housekeeping: stopped idle browser profiles'
        await notifyOwner(title, `${host}: ${summary}${triggerSuffix}`, cfg, now)
      } else if (plan.shouldWarn) {
        warned = true
        const msg = trigger
          ? `Memory/load pressure on ${host}: ${trigger}, no eligible idle sessions to sleep`
          : `Low memory on ${host}: ${headroom} (action < ${formatMb(plan.thresholds.actionMb)}), no eligible idle sessions to sleep`
        record('memory-warn', msg)
        await notifyOwner('Housekeeping: low memory', msg, cfg, now)
      }

      lastSleepOrder = planAt(clock.now(), afterSample).candidates
      finishRound(afterSample, afterPressure)
    } catch (err) {
      o.log(`housekeeping memory: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      memBusy = false
    }
  }

  async function sweepTabs(force = false): Promise<void> {
    if (closed || tabBusy) return
    const cfg = cfgNow()
    if (!force && !cfg.tabs.on) return
    tabBusy = true
    try {
      const now = clock.now()
      lastTabsAt = now
      const browser = await inspect({
        mokutabPort: cfg.tabs.mokutabPort,
        configuredProfiles: cfg.tabs.profiles,
      })
      const prevSeen = readTabSeen(seenFile)
      const seenAt = updateTabSeen(prevSeen, browser.profiles, now, seenFile, true, browser.reachable)

      for (const profile of browser.profiles) {
        if (profile.error) {
          record('tab-skip', `profile ${profile.name}: skipped (query-failed)`)
          continue
        }
        const plan = planTabSweep({
          profile: profile.name,
          tabs: profile.tabs,
          leases: browser.leases,
          leasesKnown: browser.leasesKnown,
          idleMinutes: cfg.tabs.idleMinutes,
          seenAt,
          now,
        })
        if (plan.skippedReason) {
          record('tab-skip', `profile ${profile.name}: skipped (${plan.skippedReason})`)
          continue
        }
        const urlByTabId = new Map(profile.tabs.map(t => [t.tabId, t.url]))
        for (const tab of plan.close) {
          if (closed) break
          const url = urlByTabId.get(tab.tabId)
          if (!url) continue
          const res = await closeTab({
            ...(profile.cdpPort !== undefined && { cdpPort: profile.cdpPort }),
            url,
          })
          if (res.closed) {
            record('tab-close', `closed idle tab in ${profile.name} (host: ${tab.host}, ${tab.idleMin}m idle)`)
          } else {
            const extra = res.detail ? `: ${res.detail}` : ''
            record('tab-skip', `kept tab in ${profile.name} (host: ${tab.host}: ${res.reason}${extra})`)
          }
        }
      }
    } catch (err) {
      o.log(`housekeeping tabs: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      tabBusy = false
    }
  }

  function boardSessionIds(): Set<string> {
    const ids = new Set<string>()
    for (const item of o.items()) {
      if (item.session) ids.add(item.session.toLowerCase())
      if (SESSION_ID.test(item.key)) ids.add(item.key.toLowerCase())
    }
    return ids
  }

  async function claudeTmpSkipReason(): Promise<'stale-board' | 'wake-unknown' | null> {
    if (o.stale?.()) return 'stale-board'
    if (o.deps.wake?.sleepersOk && !o.deps.wake.sleepersOk()) {
      if (!wakeOffByKey(o.deps.cfg) || (await checkOldWakePlugin())) return 'wake-unknown'
    }
    return null
  }

  async function planClaudeTmp(now: number, cfg: HousekeepingConfig): Promise<ClaudeTmpSweepPlan> {
    const skip = (skippedReason: NonNullable<ClaudeTmpSweepPlan['skippedReason']>): ClaudeTmpSweepPlan =>
      planClaudeTmpSweep({
        roots: [],
        entries: [],
        boardSessions: new Set(),
        maxAgeDays: cfg.claudeTmp.maxAgeDays,
        now,
        skippedReason,
      })
    const platform = o.platform ?? process.platform
    if (platform === 'win32') return skip('unsupported-platform')
    const pre = await claudeTmpSkipReason()
    if (pre) return skip(pre)
    if (liveClaudeSessions(o.deps) === null) return skip('live-unknown')
    const roots = o.claudeTmpRoots !== undefined ? o.claudeTmpRoots : resolveClaudeTempRoots(o.deps, { platform })
    const cutoffMs = now - cfg.claudeTmp.maxAgeDays * 86_400_000
    const scan = await scanClaudeTempDirs({ roots, platform, cutoffMs })
    const post = await claudeTmpSkipReason()
    if (post) return skip(post)
    const live = liveClaudeSessions(o.deps)
    if (live === null) return skip('live-unknown')
    return planClaudeTmpSweep({
      roots: scan.roots,
      entries: scan.entries,
      boardSessions: boardSessionIds(),
      liveSessions: live,
      maxAgeDays: cfg.claudeTmp.maxAgeDays,
      now,
      ...(scan.skippedReason && { skippedReason: scan.skippedReason }),
    })
  }

  async function sweepClaudeTmp(force = false): Promise<void> {
    if (closed || tmpBusy) return
    const cfg = cfgNow()
    if (!force && !cfg.claudeTmp.on) return
    if ((o.platform ?? process.platform) === 'win32') return
    tmpBusy = true
    try {
      const now = clock.now()
      lastClaudeTmpAt = now
      const plan = await planClaudeTmp(now, cfg)
      if (plan.skippedReason) return
      let removed = 0
      for (const cand of plan.remove) {
        if (closed) break
        if (await claudeTmpSkipReason()) break
        const liveNow = liveClaudeSessions(o.deps)
        if (liveNow === null) break
        if (boardSessionIds().has(cand.sessionId.toLowerCase()) || isProjectMaster(cand.sessionId)) continue
        const res = removeClaudeTempEntry({
          root: cand.root,
          project: cand.project,
          sessionId: cand.sessionId,
          liveSessions: liveNow,
          ...(o.platform !== undefined && { platform: o.platform }),
        })
        if (res.removed) removed++
      }
      if (removed > 0) {
        record(
          'tmp-remove',
          `removed ${removed} stale Claude temp ${removed === 1 ? 'dir' : 'dirs'} (older than ${cfg.claudeTmp.maxAgeDays}d)`,
        )
      }
    } catch (err) {
      o.log(`housekeeping claudeTmp: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      tmpBusy = false
    }
  }

  async function sweepProfiles(force = false): Promise<void> {
    if (closed || profileBusy) return
    const cfg = cfgNow()
    if (!force && !cfg.profiles.on) return
    profileBusy = true
    try {
      seedStoppedNames()
      await ensureActiveProfiles()
      lastProfilesAt = clock.now()
      await closeEligibleIdleProfiles(cfg, { logEach: true })
    } catch (err) {
      o.log(`housekeeping profiles: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      profileBusy = false
    }
  }

  async function dryRun(): Promise<HousekeepingDryRun> {
    const cfg = cfgNow()
    const now = clock.now()
    const [{ hw, reading, pressure }, browser] = await Promise.all([
      sampleMemory(),
      inspect({
        mokutabPort: cfg.tabs.mokutabPort,
        configuredProfiles: cfg.tabs.profiles,
      }).catch(
        (err): BrowserInspection => ({
          reachable: false,
          leasesKnown: false,
          leases: [],
          profiles: [],
          note: err instanceof Error ? err.message : String(err),
        }),
      ),
    ])
    const items = o.items()
    const wakeExclude = wakeConfig(o.deps.cfg.wake).reaper.exclude
    const memory = planMemoryGuard({
      memAvailableMb: hw.memAvailableMb,
      memTotalMb: hw.memTotalMb,
      cpus: hw.cpus,
      cfg: cfg.memory,
      placerMinFreeMb: placerMinFreeOf(o.deps.cfg),
      slice: reading.slice,
      pressure,
      prevSwapUsedMb,
      items,
      wakeExclude,
      holds: threadHoldsOf(o.deps.cfg, o.log),
      warned,
      now,
    })
    const prevSeen = readTabSeen(seenFile)
    const seenAt = updateTabSeen(prevSeen, browser.profiles, now, seenFile, false, browser.reachable)
    const profiles = browser.profiles.map(p =>
      p.error
        ? { profile: p.name, skippedReason: 'query-failed' as const, close: [], kept: [] }
        : planTabSweep({
            profile: p.name,
            tabs: p.tabs,
            leases: browser.leases,
            leasesKnown: browser.leasesKnown,
            idleMinutes: cfg.tabs.idleMinutes,
            seenAt,
            now,
          }),
    )
    const profState = readProfileState(profileStateFile)
    const profileSeenAt = updateProfileSeen(profState.seen, browser.profiles, now, browser.reachable)
    const activeAt: Record<string, number> = { ...profState.active }
    for (const [name, ts] of activeMem) {
      if (ts > (activeAt[name] ?? 0)) activeAt[name] = ts
    }
    const profilePlan = browser.reachable
      ? planProfileIdleClose({
          profiles: browser.profiles.map(p => ({
            name: p.name,
            ...(p.cdpPort !== undefined && { cdpPort: p.cdpPort }),
            managed: p.managed === true,
            tabs: p.tabs,
            ...(p.error !== undefined && { error: p.error }),
            ...(p.users && { users: p.users }),
          })),
          leases: browser.leases,
          leasesKnown: browser.leasesKnown,
          items,
          cfg: cfg.profiles,
          seenAt,
          profileSeenAt,
          startedAt: profState.started,
          activeAt,
          ...(browser.inventorySession !== undefined && { inventorySession: browser.inventorySession }),
          ...(browser.lastCallAt !== undefined && { lastCallAt: browser.lastCallAt }),
          ...(browser.lastCallSince !== undefined && { lastCallSince: browser.lastCallSince }),
          ...(browser.activeWatches !== undefined && { activeWatches: browser.activeWatches }),
          now,
        })
      : { skippedReason: 'unreachable' as const, close: [], kept: [] }
    const claudeTmp = await planClaudeTmp(now, cfg)
    return {
      at: now,
      config: cfg,
      memory,
      tabs: {
        profiles,
        ...(browser.note && { note: browser.note }),
      },
      profiles: profilePlan,
      claudeTmp,
    }
  }

  function sync(...args: [] | [Config['housekeeping']]): void {
    if (args.length > 0) o.deps.cfg.housekeeping = args[0]
    if (closed) return
    const cfg = cfgNow()
    if (cfg.profiles.on) seedStoppedNames()
    if (!armTimers) return
    updateMemTimer(cfg)

    const wantTabMs = cfg.tabs.on ? Math.max(20, Math.round(cfg.tabs.intervalMin * 60_000 * pace())) : 0
    if (wantTabMs !== tabIntervalMs) {
      if (tabTimer !== null) {
        clock.clearInterval(tabTimer)
        tabTimer = null
      }
      tabIntervalMs = wantTabMs
      if (wantTabMs > 0) tabTimer = clock.setInterval(() => void sweepTabs(), wantTabMs)
    }

    const wantProfMs = cfg.profiles.on ? Math.max(20, Math.round(cfg.profiles.intervalMin * 60_000 * pace())) : 0
    if (wantProfMs !== profileIntervalMs) {
      if (profileTimer !== null) {
        clock.clearInterval(profileTimer)
        profileTimer = null
      }
      profileIntervalMs = wantProfMs
      if (wantProfMs > 0) profileTimer = clock.setInterval(() => void sweepProfiles(), wantProfMs)
    }

    // shortcut: polls mokutab leases every 60s when profiles.on is true (a lease shorter than one
    // poll interval can still be missed; upgrade to a bridge push event if mokutab adds one).
    const wantLeaseMs = cfg.profiles.on ? Math.max(20, Math.round(PROFILE_LEASE_POLL_SEC * 1000 * pace())) : 0
    if (wantLeaseMs !== leaseIntervalMs) {
      if (leaseTimer !== null) {
        clock.clearInterval(leaseTimer)
        leaseTimer = null
      }
      leaseIntervalMs = wantLeaseMs
      if (wantLeaseMs > 0) leaseTimer = clock.setInterval(() => void pollProfileLeases(), wantLeaseMs)
    }

    const tmpPlatformOk = (o.platform ?? process.platform) !== 'win32'
    const wantTmpMs =
      cfg.claudeTmp.on && tmpPlatformOk ? Math.max(20, Math.round(CLAUDE_TMP_INTERVAL_MIN * 60_000 * pace())) : 0
    if (wantTmpMs !== tmpIntervalMs) {
      if (tmpTimer !== null) {
        clock.clearInterval(tmpTimer)
        tmpTimer = null
      }
      if (tmpFirstTimer !== null) {
        clock.clearTimeout(tmpFirstTimer)
        tmpFirstTimer = null
      }
      tmpIntervalMs = wantTmpMs
      if (wantTmpMs > 0) {
        tmpTimer = clock.setInterval(() => void sweepClaudeTmp(), wantTmpMs)
        const firstDelay = Math.max(20, Math.round(CLAUDE_TMP_FIRST_DELAY_MS * pace()))
        tmpFirstTimer = clock.setTimeout(() => {
          tmpFirstTimer = null
          void sweepClaudeTmp()
        }, firstDelay)
      }
    }
  }

  sync()

  const view = (): HousekeepingView => ({
    config: cfgNow(),
    warned,
    lastMemoryAt,
    lastTabsAt,
    lastProfilesAt,
    lastClaudeTmpAt,
    lastMemAvailableMb,
    lastMemTotalMb,
    ...(lastMemBound && { lastMemBound }),
    ...(lastSliceLimitMb !== null && { lastSliceLimitMb }),
    ...(lastPressure && { pressure: lastPressure }),
    ...(lastSleepOrder && { sleepOrder: lastSleepOrder }),
    log: [...entries],
  })

  async function status(): Promise<HousekeepingView> {
    const cfg = cfgNow()
    const { hw, reading, pressure } = await sampleMemory()
    const plan = planMemoryGuard({
      memAvailableMb: hw.memAvailableMb,
      memTotalMb: hw.memTotalMb,
      cpus: hw.cpus,
      cfg: cfg.memory,
      placerMinFreeMb: placerMinFreeOf(o.deps.cfg),
      slice: reading.slice,
      pressure,
      prevSwapUsedMb,
      items: o.items(),
      wakeExclude: wakeConfig(o.deps.cfg.wake).reaper.exclude,
      holds: threadHoldsOf(o.deps.cfg, o.log),
      warned,
      now: clock.now(),
    })
    const base = view()
    delete base.lastMemBound
    delete base.lastSliceLimitMb
    return {
      ...base,
      lastMemAvailableMb: reading.availableMb,
      lastMemTotalMb: hw.memTotalMb,
      ...(reading.bound && { lastMemBound: reading.bound }),
      ...(reading.slice && { lastSliceLimitMb: reading.slice.limitMb }),
      ...(plan.pressure && { pressure: plan.pressure }),
      sleepOrder: plan.candidates,
    }
  }

  return {
    sync,
    checkMemory,
    sweepTabs,
    sweepProfiles,
    ensureProfile,
    ensureActiveProfiles,
    pollProfileLeases,
    sweepClaudeTmp,
    dryRun,
    status,
    view,
    close() {
      closed = true
      if (memTimer !== null) {
        clock.clearInterval(memTimer)
        memTimer = null
      }
      if (tabTimer !== null) {
        clock.clearInterval(tabTimer)
        tabTimer = null
      }
      if (profileTimer !== null) {
        clock.clearInterval(profileTimer)
        profileTimer = null
      }
      if (leaseTimer !== null) {
        clock.clearInterval(leaseTimer)
        leaseTimer = null
      }
      if (tmpTimer !== null) {
        clock.clearInterval(tmpTimer)
        tmpTimer = null
      }
      if (tmpFirstTimer !== null) {
        clock.clearTimeout(tmpFirstTimer)
        tmpFirstTimer = null
      }
    },
  }
}
