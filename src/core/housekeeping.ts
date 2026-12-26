// Node housekeeping (#652): a memory guard that safely puts idle sessions to sleep, and a sweep of
// leftover browser tabs. Pure rules only — no I/O, off by default (absent or invalid config fails
// closed). Safe rules are binding: never kill a process, never touch working/blocked/day/keep-awake
// sessions, thread holders, running verifiers or the just-idle, never close
// leased/pinned/last/beforeunload/recent tabs, and log URL hosts only.
import type { CgroupMemory, LinuxPressure } from './sysload.ts'
import type { Item } from './types.ts'
import { matchesAny } from './wake/reaper.ts'

export type { CgroupMemory, LinuxPressure }
export type MemoryBound = 'host' | 'slice'

export interface MemoryGuardConfig {
  on: boolean
  /** Warning threshold in MB; null means auto (actionMb + 1024). */
  warnMb: number | null
  /** Action threshold in MB; null means auto (node placer minFreeMemMb, else defaultThresholds). */
  actionMb: number | null
  /** Extra keep-awake names or /regex/ patterns (combined with wake.reaper.exclude). */
  exclude: string[]
  /** Optional session name or key to also deliver memory notices to (useful on headless nodes). */
  notifyTo: string | null
  /** Check interval in seconds (default 60). */
  intervalSec: number
  /** Maximum idle sessions to put to sleep in a single round (default 4). */
  maxSleepPerRound: number
  /** Minimum idle time before a session may be put to sleep, in minutes (default 10). */
  minIdleMin: number
  /** Linux pressure threshold: swap used in MB above which swap growth triggers sleep (default 1024). */
  swapMb: number
  /** Linux pressure threshold: PSI memory some avg10 percentage above which sleep triggers (default 20). */
  psiSomeAvg10: number
  /** Linux pressure threshold: 1m load factor over CPU count above which sleep triggers (default 2). */
  loadFactor: number
  /** Minimum idle time in minutes while under pressure (default 2). */
  pressureMinIdleMin: number
  /** Maximum idle sessions to put to sleep in a single round while under pressure (default 6). */
  pressureMaxSleepPerRound: number
  /** Check interval in seconds while under pressure (default 20). */
  pressureIntervalSec: number
}

export interface BrowserProfileConfig {
  name: string
  cdpPort?: number
}

export interface ClaudeTmpSweepConfig {
  on: boolean
  /** Minimum days since last touch before an unknown session temp dir is removed (default 3). */
  maxAgeDays: number
}

export interface ProfileIdleConfig {
  on: boolean
  /** Minimum idle time before a managed profile is eligible to stop, in minutes (default 60). */
  idleMinutes: number
  /** Sweep interval in minutes (default 15). */
  intervalMin: number
  /** Profile names or /regex/ patterns never stopped automatically. */
  exclude: string[]
  /** Optional map of browser profile name to lane/Claude profile/session patterns that hold it. */
  users: Record<string, string[]>
}

export interface TabSweepConfig {
  on: boolean
  /** Minimum idle time before a tab is eligible to close, in minutes (default 120 = 2 hours). */
  idleMinutes: number
  /** Sweep interval in minutes (default 30). */
  intervalMin: number
  /** Local mokutab-bridge HTTP port (default 12306). */
  mokutabPort: number
  /** Optional explicit browser profiles; when empty, discovered from ~/browser/profiles/*.env and mokutab. */
  profiles: BrowserProfileConfig[]
}

export interface HousekeepingConfig {
  memory: MemoryGuardConfig
  tabs: TabSweepConfig
  profiles: ProfileIdleConfig
  claudeTmp: ClaudeTmpSweepConfig
}

export interface MemoryThresholds {
  warnMb: number
  actionMb: number
}

export interface MemoryCandidate {
  key: string
  session: string
  pane: string
  name: string
  agent: string
  idleAt: number
  idleMin: number | null
}

/** Why the board's threads keep a session awake: it holds a thread, or it is a verifier running. */
export type ThreadHold = 'thread-doing' | 'thread-verify' | 'verifier'

export interface MemorySkipped {
  key: string
  name: string
  reason:
    | 'day-master'
    | 'call'
    | 'working'
    | 'dialog'
    | 'unknown-status'
    | 'running-helpers'
    | 'waiting-on-owner'
    | 'keep-awake'
    | 'no-session'
    | 'recent'
    | ThreadHold
    | 'threads-unknown'
}

export type PressureSignalName = 'headroom' | 'swap' | 'psi' | 'load'

export interface PressureSignal {
  name: PressureSignalName
  over: boolean
  value: string
  threshold: string
}

export interface MemoryPressure {
  active: boolean
  triggered: PressureSignalName[]
  signals: PressureSignal[]
  swapUsedMb: number | null
  prevSwapUsedMb: number | null
  swapDeltaMb: number | null
  psiMemSomeAvg10: number | null
  load1m: number | null
  loadLimit: number | null
}

export interface MemoryPlan {
  level: 'unknown' | 'ok' | 'warn' | 'action'
  memAvailableMb: number | null
  memTotalMb: number
  bound?: MemoryBound | null
  slice?: CgroupMemory | null
  thresholds: MemoryThresholds
  shouldWarn: boolean
  recovered: boolean
  pressure?: MemoryPressure
  minIdleMin?: number
  candidates: MemoryCandidate[]
  skipped: MemorySkipped[]
}

export interface BrowserTabInfo {
  tabId: number
  windowId: number
  url: string
  pinned: boolean
  active: boolean
  /** Chrome's lastAccessed timestamp (ms), when reported. */
  lastAccessed: number | null
  /** Whether a beforeunload handler was already detected on this tab. */
  beforeUnload?: boolean
}

export interface TabLeaseInfo {
  profile: string
  tabId: number
}

export interface TabCloseCandidate {
  profile: string
  tabId: number
  windowId: number
  /** Host only — never exposes full URL path, query, or fragment in plans or dry-run JSON. */
  host: string
  idleMin: number
}

export interface TabKept {
  profile: string
  tabId: number
  windowId: number
  host: string
  reason: 'pinned' | 'leased' | 'beforeunload' | 'recent' | 'last-tab' | 'duplicate-url' | 'leases-unknown'
}

export interface TabSweepPlan {
  profile: string
  skippedReason?: 'leases-unknown' | 'query-failed'
  close: TabCloseCandidate[]
  kept: TabKept[]
}

export interface ClaudeTmpDirEntry {
  root: string
  project: string
  sessionId: string
  lastTouchedAt: number
}

export interface ClaudeTmpRemoveCandidate {
  root: string
  project: string
  sessionId: string
  ageDays: number
}

export interface ClaudeTmpKept {
  project: string
  sessionId: string
  reason: 'on-board' | 'live' | 'recent'
}

export interface ClaudeTmpSweepPlan {
  roots: string[]
  skippedReason?:
    | 'unsupported-platform'
    | 'missing-root'
    | 'scan-failed'
    | 'stale-board'
    | 'live-unknown'
    | 'wake-unknown'
  remove: ClaudeTmpRemoveCandidate[]
  kept: ClaudeTmpKept[]
}

export interface ProfileIdleCandidate {
  profile: string
  cdpPort: number
  idleMin: number
}

export type ProfileKeepReason =
  | 'leases-unknown'
  | 'query-failed'
  | 'no-cdp-port'
  | 'not-managed'
  | 'excluded'
  | 'leased'
  | 'active-watch'
  | 'awake-session'
  | 'recent'

export interface ProfileIdleKept {
  profile: string
  reason: ProfileKeepReason
}

export interface ProfileIdlePlan {
  skippedReason?: 'leases-unknown' | 'unreachable'
  close: ProfileIdleCandidate[]
  kept: ProfileIdleKept[]
}

export interface HousekeepingLogEntry {
  id?: number
  at: number
  kind:
    | 'memory-warn'
    | 'memory-sleep'
    | 'memory-recover'
    | 'tab-close'
    | 'tab-skip'
    | 'profile-close'
    | 'profile-skip'
    | 'profile-start'
    | 'tmp-remove'
  text: string
}

export interface HousekeepingDryRun {
  at: number
  config: HousekeepingConfig
  memory: MemoryPlan
  tabs: {
    profiles: TabSweepPlan[]
    note?: string
  }
  profiles?: ProfileIdlePlan
  claudeTmp?: ClaudeTmpSweepPlan
}

export const DEFAULT_MEMORY_INTERVAL_SEC = 60
export const DEFAULT_MAX_SLEEP_PER_ROUND = 4
export const DEFAULT_MEMORY_MIN_IDLE_MIN = 10
export const DEFAULT_PRESSURE_SWAP_MB = 1024
export const DEFAULT_PRESSURE_PSI_SOME_AVG10 = 20
export const DEFAULT_PRESSURE_LOAD_FACTOR = 2
export const DEFAULT_PRESSURE_MIN_IDLE_MIN = 2
export const DEFAULT_PRESSURE_MAX_SLEEP_PER_ROUND = 6
export const DEFAULT_PRESSURE_INTERVAL_SEC = 20
export const DEFAULT_TAB_IDLE_MIN = 120
export const DEFAULT_TAB_INTERVAL_MIN = 30
export const DEFAULT_PROFILE_IDLE_MIN = 60
export const DEFAULT_PROFILE_INTERVAL_MIN = 15
export const PROFILE_LEASE_POLL_SEC = 60
export const DEFAULT_MOKUTAB_PORT = 12306
export const DEFAULT_CLAUDE_TMP_MAX_AGE_DAYS = 3
export const CLAUDE_TMP_INTERVAL_MIN = 360
export const CLAUDE_TMP_FIRST_DELAY_MS = 5 * 60_000

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null

const numIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim()) : []

function profileUsersOf(v: unknown): Record<string, string[]> {
  const r = record(v)
  if (!r) return {}
  const out: Record<string, string[]> = {}
  for (const [k, raw] of Object.entries(r)) {
    const key = k.trim()
    if (!key || key.length > 64) continue
    const list = [...new Set(stringList(raw))]
    if (list.length > 0) out[key] = list
  }
  return out
}

function profilesOf(v: unknown): BrowserProfileConfig[] {
  if (!Array.isArray(v)) return []
  const out: BrowserProfileConfig[] = []
  const seen = new Set<string>()
  for (const item of v) {
    const r = record(item)
    const name = typeof r?.name === 'string' ? r.name.trim() : ''
    if (!name || seen.has(name) || name.length > 64) continue
    seen.add(name)
    const cdpPort = intIn(r?.cdpPort, 1, 65535)
    out.push({ name, ...(cdpPort !== null && { cdpPort }) })
  }
  return out
}

/**
 * Parse config.json's `housekeeping` section. Off by default: absent, `false`, or malformed fails
 * closed with memory guard, tab sweep, and idle profile close off.
 */
export function housekeepingConfig(raw: unknown): HousekeepingConfig {
  const root = record(raw)
  const mem = record(root?.memory)
  const tabs = record(root?.tabs)
  const prof = record(root?.profiles)
  const claudeTmp = record(root?.claudeTmp)
  const notifyRaw = typeof mem?.notifyTo === 'string' ? mem.notifyTo.trim() : ''
  return {
    memory: {
      on: mem?.on === true,
      warnMb: intIn(mem?.warnMb, 256, 1_048_576),
      actionMb: intIn(mem?.actionMb, 256, 1_048_576),
      exclude: stringList(mem?.exclude),
      notifyTo: notifyRaw ? notifyRaw.slice(0, 120) : null,
      intervalSec: intIn(mem?.intervalSec, 15, 3600) ?? DEFAULT_MEMORY_INTERVAL_SEC,
      maxSleepPerRound: intIn(mem?.maxSleepPerRound, 1, 20) ?? DEFAULT_MAX_SLEEP_PER_ROUND,
      minIdleMin: intIn(mem?.minIdleMin, 0, 1440) ?? DEFAULT_MEMORY_MIN_IDLE_MIN,
      swapMb: intIn(mem?.swapMb, 1, 1_048_576) ?? DEFAULT_PRESSURE_SWAP_MB,
      psiSomeAvg10: numIn(mem?.psiSomeAvg10, 1, 100) ?? DEFAULT_PRESSURE_PSI_SOME_AVG10,
      loadFactor: numIn(mem?.loadFactor, 0.5, 100) ?? DEFAULT_PRESSURE_LOAD_FACTOR,
      pressureMinIdleMin: intIn(mem?.pressureMinIdleMin, 0, 1440) ?? DEFAULT_PRESSURE_MIN_IDLE_MIN,
      pressureMaxSleepPerRound: intIn(mem?.pressureMaxSleepPerRound, 1, 20) ?? DEFAULT_PRESSURE_MAX_SLEEP_PER_ROUND,
      pressureIntervalSec: intIn(mem?.pressureIntervalSec, 5, 3600) ?? DEFAULT_PRESSURE_INTERVAL_SEC,
    },
    tabs: {
      on: tabs?.on === true,
      idleMinutes: intIn(tabs?.idleMinutes, 5, 10_080) ?? DEFAULT_TAB_IDLE_MIN,
      intervalMin: intIn(tabs?.intervalMin, 5, 1440) ?? DEFAULT_TAB_INTERVAL_MIN,
      mokutabPort: intIn(tabs?.mokutabPort, 1, 65535) ?? DEFAULT_MOKUTAB_PORT,
      profiles: profilesOf(tabs?.profiles),
    },
    profiles: {
      on: prof?.on === true,
      idleMinutes: intIn(prof?.idleMinutes, 5, 10_080) ?? DEFAULT_PROFILE_IDLE_MIN,
      intervalMin: intIn(prof?.intervalMin, 5, 1440) ?? DEFAULT_PROFILE_INTERVAL_MIN,
      exclude: stringList(prof?.exclude),
      users: profileUsersOf(prof?.users),
    },
    claudeTmp: {
      on: claudeTmp?.on === true,
      maxAgeDays: intIn(claudeTmp?.maxAgeDays, 1, 365) ?? DEFAULT_CLAUDE_TMP_MAX_AGE_DAYS,
    },
  }
}

/**
 * Effective memory thresholds: explicit config wins, else on a node the placer's `minFreeMemMb`
 * is the default action threshold, else `defaultThresholds(hw).minFreeMemMb`. Warning is always
 * at least actionMb (defaults to actionMb + 1024).
 */
export function resolveMemoryThresholds(
  cfg: Pick<MemoryGuardConfig, 'warnMb' | 'actionMb'>,
  hw: { memTotalMb: number; cpus: number },
  placerMinFreeMb?: number | null,
): MemoryThresholds {
  // Same hardware default formula as core/nodes.ts defaultThresholds(hw).minFreeMemMb (kept inline
  // so browser bundles importing housekeeping types/formatters never pull in core/nodes.ts or node:crypto).
  const mem = Number.isFinite(hw.memTotalMb) ? hw.memTotalMb : 0
  const hwDefault = Math.max(1024, Math.round(0.15 * mem))
  const defaultAction =
    typeof placerMinFreeMb === 'number' && Number.isFinite(placerMinFreeMb) && placerMinFreeMb >= 256
      ? Math.round(placerMinFreeMb)
      : hwDefault
  const actionMb = cfg.actionMb ?? defaultAction
  const warnMb = Math.max(actionMb, cfg.warnMb ?? actionMb + 1024)
  return { warnMb, actionMb }
}

/**
 * Plan what the memory guard would do now. Binding safe rules:
 * - Only sessions the board sees idle (`idle` or `done`, not `working`, not `blocked`, no running
 *   helpers, not waiting on an owner ask/decision).
 * - Never the owner's day master (`item.day === true`).
 * - Never sessions matching the keep-awake list (`wakeExclude` + `cfg.exclude`).
 * - Never a session the threads hold (`holds`, by card key or session id; null: the threads could
 *   not be read, so no session is a candidate).
 * - Never a session idle for less than `cfg.minIdleMin`, or for a time not known.
 * - Sorted longest-idle first.
 */
export function bindingMemory(
  hostAvailMb: number | null,
  slice?: CgroupMemory | null,
): { availableMb: number | null; bound: MemoryBound | null; slice: CgroupMemory | null } {
  const host = typeof hostAvailMb === 'number' && Number.isFinite(hostAvailMb) ? hostAvailMb : null
  const s = slice && Number.isFinite(slice.limitMb) && Number.isFinite(slice.headroomMb) ? slice : null
  if (s !== null && (host === null || s.headroomMb < host)) {
    return { availableMb: s.headroomMb, bound: 'slice', slice: s }
  }
  return { availableMb: host, bound: host !== null ? 'host' : null, slice: s }
}

export function evaluatePressure(input: {
  reading: { availableMb: number | null; bound: MemoryBound | null; slice: CgroupMemory | null }
  cpus: number
  thresholds: MemoryThresholds
  cfg: Pick<MemoryGuardConfig, 'swapMb' | 'psiSomeAvg10' | 'loadFactor'>
  pressure: LinuxPressure
  prevSwapUsedMb?: number | null
}): MemoryPressure {
  const { reading, thresholds, cfg, pressure } = input
  const headroomOver = reading.availableMb !== null && reading.availableMb < thresholds.warnMb
  const headroomSignal: PressureSignal = {
    name: 'headroom',
    over: headroomOver,
    value: formatMemoryHeadroom(reading.availableMb, reading.bound, reading.slice?.limitMb),
    threshold: `< ${formatMb(thresholds.warnMb)}`,
  }

  const swapUsedMb = pressure.swapUsedMb
  const prevSwapUsedMb = input.prevSwapUsedMb ?? null
  const swapDeltaMb = swapUsedMb !== null && prevSwapUsedMb !== null ? swapUsedMb - prevSwapUsedMb : null
  const swapOver = swapUsedMb !== null && swapUsedMb > cfg.swapMb && swapDeltaMb !== null && swapDeltaMb > 0
  const deltaStr =
    swapDeltaMb !== null
      ? swapDeltaMb > 0
        ? `+${formatMb(swapDeltaMb)}`
        : swapDeltaMb < 0
          ? `-${formatMb(-swapDeltaMb)}`
          : '+0 MB'
      : null
  const swapSignal: PressureSignal = {
    name: 'swap',
    over: swapOver,
    value:
      swapUsedMb === null
        ? 'unknown'
        : deltaStr !== null
          ? `${formatMb(swapUsedMb)} (${deltaStr})`
          : formatMb(swapUsedMb),
    threshold: `> ${formatMb(cfg.swapMb)} & growing`,
  }

  const psi = pressure.psiMemSomeAvg10
  const psiOver = psi !== null && psi > cfg.psiSomeAvg10
  const psiSignal: PressureSignal = {
    name: 'psi',
    over: psiOver,
    value: psi !== null ? `${psi.toFixed(1)}%` : 'unknown',
    threshold: `> ${cfg.psiSomeAvg10}%`,
  }

  const load1m = pressure.load1m
  const loadLimit = input.cpus > 0 ? Math.round(cfg.loadFactor * input.cpus * 100) / 100 : null
  const loadOver = load1m !== null && loadLimit !== null && load1m > loadLimit
  const loadSignal: PressureSignal = {
    name: 'load',
    over: loadOver,
    value: load1m !== null ? load1m.toFixed(2) : 'unknown',
    threshold: loadLimit !== null ? `> ${loadLimit.toFixed(2)} (${cfg.loadFactor}x ${input.cpus} CPUs)` : 'unknown',
  }

  const signals = [headroomSignal, swapSignal, psiSignal, loadSignal]
  const triggered = signals.filter(s => s.over).map(s => s.name)
  return {
    active: triggered.length > 0,
    triggered,
    signals,
    swapUsedMb,
    prevSwapUsedMb,
    swapDeltaMb,
    psiMemSomeAvg10: psi,
    load1m,
    loadLimit,
  }
}

export function planMemoryGuard(input: {
  memAvailableMb: number | null
  memTotalMb: number
  cpus: number
  cfg: MemoryGuardConfig
  placerMinFreeMb?: number | null
  slice?: CgroupMemory | null
  pressure?: LinuxPressure | null
  prevSwapUsedMb?: number | null
  items: readonly Item[]
  wakeExclude?: readonly string[]
  holds?: ReadonlyMap<string, ThreadHold> | null
  warned: boolean
  now?: number
}): MemoryPlan {
  const now = input.now ?? Date.now()
  const thresholds = resolveMemoryThresholds(
    input.cfg,
    { memTotalMb: input.memTotalMb, cpus: input.cpus },
    input.placerMinFreeMb,
  )
  const reading = bindingMemory(input.memAvailableMb, input.slice)
  const pressureState =
    input.pressure != null
      ? evaluatePressure({
          reading,
          cpus: input.cpus,
          thresholds,
          cfg: input.cfg,
          pressure: input.pressure,
          prevSwapUsedMb: input.prevSwapUsedMb ?? null,
        })
      : undefined
  const effectiveMinIdleMin = pressureState?.active
    ? Math.min(input.cfg.minIdleMin, input.cfg.pressureMinIdleMin)
    : input.cfg.minIdleMin

  const exclude = [...(input.wakeExclude ?? []), ...input.cfg.exclude]
  const candidates: MemoryCandidate[] = []
  const skipped: MemorySkipped[] = []

  for (const item of input.items) {
    if (item.sleeping) continue
    const name = item.name || item.autoName || item.key.slice(0, 8)
    if (item.day) {
      skipped.push({ key: item.key, name, reason: 'day-master' })
      continue
    }
    if (item.call) {
      skipped.push({ key: item.key, name, reason: 'call' })
      continue
    }
    if (matchesAny(exclude, [item.name, item.autoName, item.workspace, item.key, item.session])) {
      skipped.push({ key: item.key, name, reason: 'keep-awake' })
      continue
    }
    if (item.status === 'working') {
      skipped.push({ key: item.key, name, reason: 'working' })
      continue
    }
    if (item.status === 'blocked') {
      skipped.push({ key: item.key, name, reason: 'dialog' })
      continue
    }
    if (item.status !== 'idle' && item.status !== 'done') {
      skipped.push({ key: item.key, name, reason: 'unknown-status' })
      continue
    }
    if ((item.helpers?.running ?? 0) > 0) {
      skipped.push({ key: item.key, name, reason: 'running-helpers' })
      continue
    }
    if (
      item.attention === 'decision' ||
      item.attention === 'ask' ||
      item.attention === 'question' ||
      (item.attention === 'access' && item.lostAccess?.source !== 'agy-quota') ||
      // A pinned card is not `access`; Claude still continues by itself once the limit resets, unless put to sleep.
      (item.agent === 'claude' && item.lostAccess?.kind === 'limit')
    ) {
      skipped.push({ key: item.key, name, reason: 'waiting-on-owner' })
      continue
    }
    if (!item.session || !item.pane) {
      skipped.push({ key: item.key, name, reason: 'no-session' })
      continue
    }
    if (input.holds === null) {
      skipped.push({ key: item.key, name, reason: 'threads-unknown' })
      continue
    }
    const hold = input.holds?.get(item.key) ?? input.holds?.get(item.session)
    if (hold) {
      skipped.push({ key: item.key, name, reason: hold })
      continue
    }
    // A process just started (a woken session) is not idle since its old transcript.
    const rawAt = Math.max(item.activity || item.lastAt || 0, item.since ?? 0)
    const idleAt = typeof rawAt === 'number' && Number.isFinite(rawAt) && rawAt > 0 ? rawAt : 0
    if (effectiveMinIdleMin > 0 && (!idleAt || now - idleAt < effectiveMinIdleMin * 60_000)) {
      skipped.push({ key: item.key, name, reason: 'recent' })
      continue
    }
    const idleMin = idleAt > 0 ? Math.max(0, Math.round((now - idleAt) / 60_000)) : null
    candidates.push({
      key: item.key,
      session: item.session,
      pane: item.pane,
      name,
      agent: item.agent ?? 'claude',
      idleAt,
      idleMin,
    })
  }

  // Longest idle first: smallest positive idleAt first; unknown idleAt (0) goes last.
  candidates.sort((a, b) => {
    const ka = a.idleAt > 0 ? a.idleAt : Number.POSITIVE_INFINITY
    const kb = b.idleAt > 0 ? b.idleAt : Number.POSITIVE_INFINITY
    return ka - kb || a.name.localeCompare(b.name)
  })

  const extra = {
    ...(reading.bound && { bound: reading.bound }),
    ...(reading.slice && { slice: reading.slice }),
    ...(pressureState && { pressure: pressureState, minIdleMin: effectiveMinIdleMin }),
  }
  const level: MemoryPlan['level'] = pressureState
    ? pressureState.active
      ? 'action'
      : reading.availableMb === null
        ? 'unknown'
        : 'ok'
    : reading.availableMb === null
      ? 'unknown'
      : reading.availableMb < thresholds.actionMb
        ? 'action'
        : reading.availableMb < thresholds.warnMb
          ? 'warn'
          : 'ok'

  return {
    level,
    memAvailableMb: reading.availableMb,
    memTotalMb: input.memTotalMb,
    ...extra,
    thresholds,
    shouldWarn: level !== 'ok' && level !== 'unknown' && !input.warned,
    recovered: level === 'ok' && input.warned,
    candidates,
    skipped,
  }
}

/** Format freed MB as "1.1 GB" (from 1024 MB up) or "450 MB". */
export function formatMb(mb: number): string {
  const n = Math.max(0, Math.round(mb))
  return n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${n} MB`
}

/** Format binding memory headroom, naming slice vs host when a cgroup limit is active. */
export function formatMemoryHeadroom(
  availMb: number | null,
  bound?: MemoryBound | null,
  sliceLimitMb?: number | null,
): string {
  if (availMb === null || !Number.isFinite(availMb)) return 'unknown'
  const hasSlice = typeof sliceLimitMb === 'number' && Number.isFinite(sliceLimitMb)
  if (bound === 'slice' && hasSlice) return `slice headroom ${formatMb(availMb)} of ${formatMb(sliceLimitMb)}`
  return `${hasSlice ? 'host ' : ''}${formatMb(availMb)} available`
}

/** Human-readable summary after putting idle sessions to sleep under memory pressure. */
export function formatSleptNotice(
  sleptNames: readonly string[],
  freedMb: number,
  afterAvailMb?: number | null,
  bound?: MemoryBound | null,
  sliceLimitMb?: number | null,
): string {
  if (!sleptNames.length) return ''
  const names = sleptNames.join(', ')
  const freed = freedMb > 0 ? ` to free ${formatMb(freedMb)}` : ''
  const after =
    typeof afterAvailMb === 'number' && Number.isFinite(afterAvailMb)
      ? ` (${formatMemoryHeadroom(afterAvailMb, bound, sliceLimitMb)})`
      : ''
  return `slept ${names}${freed}${after}`
}

/** Human-readable summary after stopping idle browser profiles and/or putting idle sessions to sleep. */
export function formatMemoryActionNotice(
  closedProfiles: readonly string[],
  sleptNames: readonly string[],
  freedMb: number,
  afterAvailMb?: number | null,
  bound?: MemoryBound | null,
  sliceLimitMb?: number | null,
): string {
  if (!closedProfiles.length) return formatSleptNotice(sleptNames, freedMb, afterAvailMb, bound, sliceLimitMb)
  const parts = [`closed idle profiles ${closedProfiles.join(', ')}`]
  if (sleptNames.length) parts.push(`slept ${sleptNames.join(', ')}`)
  const freed = freedMb > 0 ? ` to free ${formatMb(freedMb)}` : ''
  const after =
    typeof afterAvailMb === 'number' && Number.isFinite(afterAvailMb)
      ? ` (${formatMemoryHeadroom(afterAvailMb, bound, sliceLimitMb)})`
      : ''
  return `${parts.join('; ')}${freed}${after}`
}

/** Extract host only for safe logging (never logs path, query, fragment or credentials). */
export function tabHost(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.host || '(empty)'
    return u.protocol.replace(/:$/, '') || '(other)'
  } catch {
    return '(other)'
  }
}

/** Key for tracking when a tab was first/last seen across sweeps. */
export const tabSeenKey = (profile: string, tabId: number): string => `${profile}:${tabId}`

/**
 * Plan which leftover browser tabs in one profile are safe to close. Binding safe rules:
 * - Fail closed: never close any tab when mokutab lease information is unavailable.
 * - Never close a tab held by a mokutab lease.
 * - Never close pinned tabs.
 * - Never close tabs with a known beforeunload handler.
 * - Never close tabs touched within `idleMinutes`.
 * - Never close the last remaining tab of a window.
 * - Never close a tab whose exact URL is shared by another tab in the same profile (prevents
 *   ambiguous CDP target matching from touching a pinned/leased/recent/last tab).
 */
export function planTabSweep(input: {
  profile: string
  tabs: readonly BrowserTabInfo[]
  leases: readonly TabLeaseInfo[]
  leasesKnown: boolean
  idleMinutes: number
  seenAt: Readonly<Record<string, number>>
  now?: number
}): TabSweepPlan {
  const now = input.now ?? Date.now()
  const maxIdleMs = input.idleMinutes * 60_000
  const kept: TabKept[] = []
  const close: TabCloseCandidate[] = []

  if (!input.leasesKnown) {
    for (const t of input.tabs) {
      kept.push({
        profile: input.profile,
        tabId: t.tabId,
        windowId: t.windowId,
        host: tabHost(t.url),
        reason: 'leases-unknown',
      })
    }
    return { profile: input.profile, skippedReason: 'leases-unknown', close, kept }
  }

  const leasedTabs = new Set(input.leases.filter(l => l.profile === input.profile).map(l => l.tabId))
  const remainingByWindow = new Map<number, number>()
  const urlCount = new Map<string, number>()
  for (const t of input.tabs) {
    remainingByWindow.set(t.windowId, (remainingByWindow.get(t.windowId) ?? 0) + 1)
    urlCount.set(t.url, (urlCount.get(t.url) ?? 0) + 1)
  }

  // Order oldest-touched first so if a window has N > 1 eligible tabs, the newest one survives as last tab.
  const ordered = [...input.tabs].sort((a, b) => {
    const ta = a.lastAccessed ?? input.seenAt[tabSeenKey(input.profile, a.tabId)] ?? now
    const tb = b.lastAccessed ?? input.seenAt[tabSeenKey(input.profile, b.tabId)] ?? now
    return ta - tb || a.tabId - b.tabId
  })

  for (const t of ordered) {
    const host = tabHost(t.url)
    if (t.pinned) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'pinned' })
      continue
    }
    if (leasedTabs.has(t.tabId)) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'leased' })
      continue
    }
    if (t.beforeUnload) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'beforeunload' })
      continue
    }
    const touchedAt = t.lastAccessed ?? input.seenAt[tabSeenKey(input.profile, t.tabId)] ?? now
    const idleMs = Math.max(0, now - touchedAt)
    if (idleMs < maxIdleMs) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'recent' })
      continue
    }
    if ((urlCount.get(t.url) ?? 0) > 1) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'duplicate-url' })
      continue
    }
    const left = remainingByWindow.get(t.windowId) ?? 0
    if (left <= 1) {
      kept.push({ profile: input.profile, tabId: t.tabId, windowId: t.windowId, host, reason: 'last-tab' })
      continue
    }
    remainingByWindow.set(t.windowId, left - 1)
    close.push({
      profile: input.profile,
      tabId: t.tabId,
      windowId: t.windowId,
      host,
      idleMin: Math.round(idleMs / 60_000),
    })
  }

  return { profile: input.profile, close, kept }
}

const DAY_MS = 86_400_000

/**
 * Plan which Claude session temp dirs are safe to remove: never removes a live session, a session
 * still on the board, or a dir touched within `maxAgeDays` days. Ordered oldest-touched first.
 */
export function planClaudeTmpSweep(input: {
  roots: readonly string[]
  entries: readonly ClaudeTmpDirEntry[]
  boardSessions: ReadonlySet<string>
  liveSessions?: ReadonlySet<string>
  maxAgeDays: number
  now?: number
  skippedReason?: ClaudeTmpSweepPlan['skippedReason']
}): ClaudeTmpSweepPlan {
  const roots = [...input.roots]
  if (input.skippedReason) {
    return { roots, skippedReason: input.skippedReason, remove: [], kept: [] }
  }
  const now = input.now ?? Date.now()
  const maxAgeMs = input.maxAgeDays * DAY_MS
  const board = new Set([...input.boardSessions].map(s => s.toLowerCase()))
  const live = new Set([...(input.liveSessions ?? [])].map(s => s.toLowerCase()))
  const ordered = [...input.entries].sort(
    (a, b) =>
      a.lastTouchedAt - b.lastTouchedAt || a.sessionId.localeCompare(b.sessionId) || a.root.localeCompare(b.root),
  )
  const remove: ClaudeTmpRemoveCandidate[] = []
  const kept: ClaudeTmpKept[] = []
  for (const e of ordered) {
    const id = e.sessionId.toLowerCase()
    if (live.has(id)) {
      kept.push({ project: e.project, sessionId: e.sessionId, reason: 'live' })
      continue
    }
    if (board.has(id)) {
      kept.push({ project: e.project, sessionId: e.sessionId, reason: 'on-board' })
      continue
    }
    const ageMs = Math.max(0, now - e.lastTouchedAt)
    if (ageMs < maxAgeMs) {
      kept.push({ project: e.project, sessionId: e.sessionId, reason: 'recent' })
      continue
    }
    remove.push({
      root: e.root,
      project: e.project,
      sessionId: e.sessionId,
      ageDays: Math.floor(ageMs / DAY_MS),
    })
  }
  return { roots, remove, kept }
}

/**
 * Whether an awake local session on the board holds `profileName` (by lane `category`,
 * Claude `profile`, or configured `users` patterns). Sleeping, remote, and service items do not
 * hold a local browser profile open.
 */
export function profileHeldByAwakeSession(
  profileName: string,
  users: readonly string[] | undefined,
  items: readonly Item[],
): boolean {
  const low = profileName.toLowerCase()
  for (const item of items) {
    if (item.sleeping || item.device || item.service) continue
    if (item.category.toLowerCase() === low) return true
    if (typeof item.profile === 'string' && item.profile.toLowerCase() === low) return true
    if (
      users?.length &&
      matchesAny(users, [
        item.name,
        item.autoName,
        item.category,
        item.profile,
        item.workspace,
        item.cwd,
        item.key,
        item.session,
      ])
    ) {
      return true
    }
  }
  return false
}

/**
 * Plan which managed browser profiles are idle and safe to stop cleanly. Binding safe rules:
 * - Fail closed: never stop any profile when mokutab lease information is unavailable.
 * - Never stop unmanaged profiles, excluded profiles, or profiles without a known CDP port.
 * - Never stop a profile holding a mokutab lease, an active watch (when `inventorySession` is true),
 *   or an awake local session.
 * - Measure idle time from non-pinned tab use, recent profile start time, `activeAt` (last
 *   observed lease, watch, or awake user session), and bridge `lastCallAt` / `lastCallSince`
 *   (when `inventorySession` is true), falling back to `profileSeenAt` when a profile has
 *   only pinned tabs or no tabs. Note: `Browser.close` does not check `beforeunload`.
 * - Ordered longest-idle first.
 */
export function planProfileIdleClose(input: {
  profiles: readonly {
    name: string
    cdpPort?: number
    managed: boolean
    tabs: readonly BrowserTabInfo[]
    error?: boolean
    users?: readonly string[]
  }[]
  leases: readonly TabLeaseInfo[]
  leasesKnown: boolean
  items: readonly Item[]
  cfg: ProfileIdleConfig
  seenAt: Readonly<Record<string, number>>
  profileSeenAt?: Readonly<Record<string, number>>
  startedAt?: Readonly<Record<string, number>>
  activeAt?: Readonly<Record<string, number>>
  heldProfiles?: ReadonlySet<string>
  inventorySession?: boolean
  lastCallAt?: Readonly<Record<string, number>>
  lastCallSince?: number
  activeWatches?: Readonly<Record<string, number>>
  now?: number
}): ProfileIdlePlan {
  const now = input.now ?? Date.now()
  const maxIdleMs = input.cfg.idleMinutes * 60_000
  const close: ProfileIdleCandidate[] = []
  const kept: ProfileIdleKept[] = []

  if (!input.leasesKnown) {
    for (const p of input.profiles) kept.push({ profile: p.name, reason: 'leases-unknown' })
    return { skippedReason: 'leases-unknown', close, kept }
  }

  const leasedProfiles = new Set(input.leases.map(l => l.profile))
  const useBridgeActivity = input.inventorySession === true

  for (const p of input.profiles) {
    if (!p.managed) {
      kept.push({ profile: p.name, reason: 'not-managed' })
      continue
    }
    if (p.error) {
      kept.push({ profile: p.name, reason: 'query-failed' })
      continue
    }
    if (!p.cdpPort) {
      kept.push({ profile: p.name, reason: 'no-cdp-port' })
      continue
    }
    if (matchesAny(input.cfg.exclude, [p.name])) {
      kept.push({ profile: p.name, reason: 'excluded' })
      continue
    }
    if (leasedProfiles.has(p.name)) {
      kept.push({ profile: p.name, reason: 'leased' })
      continue
    }
    const watchCount =
      input.activeWatches && Object.hasOwn(input.activeWatches, p.name) ? input.activeWatches[p.name] : undefined
    if (useBridgeActivity && typeof watchCount === 'number' && Number.isFinite(watchCount) && watchCount > 0) {
      kept.push({ profile: p.name, reason: 'active-watch' })
      continue
    }
    const users = [...new Set([...(p.users ?? []), ...(input.cfg.users[p.name] ?? [])])]
    if (input.heldProfiles?.has(p.name) || profileHeldByAwakeSession(p.name, users, input.items)) {
      kept.push({ profile: p.name, reason: 'awake-session' })
      continue
    }

    const nonPinned = p.tabs.filter(t => !t.pinned)
    const started = input.startedAt?.[p.name] ?? 0
    const active = input.activeAt?.[p.name] ?? 0
    const rawCall = input.lastCallAt && Object.hasOwn(input.lastCallAt, p.name) ? input.lastCallAt[p.name] : undefined
    const hasLastCall = typeof rawCall === 'number' && Number.isFinite(rawCall) && rawCall > 0
    const rawSince = input.lastCallSince
    const hasLastCallSince = typeof rawSince === 'number' && Number.isFinite(rawSince) && rawSince > 0
    const callAt = useBridgeActivity ? (hasLastCall ? rawCall : hasLastCallSince ? rawSince : 0) : 0
    let lastUsedAt = Math.max(started, active, callAt)
    if (nonPinned.length > 0) {
      for (const t of nonPinned) {
        const touchedAt = t.lastAccessed ?? input.seenAt[tabSeenKey(p.name, t.tabId)] ?? now
        if (touchedAt > lastUsedAt) lastUsedAt = touchedAt
      }
    } else {
      const seen = input.profileSeenAt?.[p.name] ?? now
      if (seen > lastUsedAt) lastUsedAt = seen
    }

    const idleMs = Math.max(0, now - lastUsedAt)
    if (idleMs < maxIdleMs) {
      kept.push({ profile: p.name, reason: 'recent' })
      continue
    }
    close.push({
      profile: p.name,
      cdpPort: p.cdpPort,
      idleMin: Math.round(idleMs / 60_000),
    })
  }

  close.sort((a, b) => b.idleMin - a.idleMin || a.profile.localeCompare(b.profile))
  return { close, kept }
}

/** Short label for the pressure signals currently over threshold. */
export function formatTriggeredSignals(pressure: MemoryPressure | null | undefined): string {
  if (!pressure?.triggered.length) return ''
  return pressure.signals
    .filter(s => s.over)
    .map(s => `${s.name} ${s.value} (${s.threshold})`)
    .join(', ')
}

/** Per-signal lines for dry-run and status reports. */
export function formatPressureLines(pressure: MemoryPressure): string[] {
  const lines = [pressure.active ? `  pressure: active (over: ${pressure.triggered.join(', ')})` : '  pressure: ok']
  for (const s of pressure.signals) {
    lines.push(`  signal ${s.name}: ${s.value} (threshold ${s.threshold}) [${s.over ? 'OVER' : 'ok'}]`)
  }
  return lines
}

/** Human-readable lines for `board housekeeping --dry-run`. */
export function formatDryRun(report: HousekeepingDryRun): string[] {
  const lines: string[] = []
  const m = report.memory
  const headroom =
    m.bound === 'slice' && m.slice
      ? formatMemoryHeadroom(m.memAvailableMb, m.bound, m.slice.limitMb)
      : `${m.memAvailableMb === null ? 'unknown available' : formatMemoryHeadroom(m.memAvailableMb, m.bound, m.slice?.limitMb)} / ${formatMb(m.memTotalMb)} total`
  lines.push(
    `memory guard (${report.config.memory.on ? 'on' : 'off'}): ${headroom} · warn < ${formatMb(m.thresholds.warnMb)} · action < ${formatMb(m.thresholds.actionMb)} · state: ${m.level}`,
  )
  if (m.pressure) lines.push(...formatPressureLines(m.pressure))
  if (m.level === 'action') {
    if (m.candidates.length) {
      lines.push(
        `  would sleep (longest idle first): ${m.candidates.map(c => `${c.name}${c.idleMin !== null ? ` (${c.idleMin}m idle)` : ''}`).join(', ')}`,
      )
    } else {
      lines.push('  would sleep: none (no eligible idle sessions)')
    }
  } else if (m.pressure) {
    if (m.candidates.length) {
      lines.push(
        `  sleep order (longest idle first): ${m.candidates.map(c => `${c.name}${c.idleMin !== null ? ` (${c.idleMin}m idle)` : ''}`).join(', ')}`,
      )
    } else {
      lines.push('  sleep order (longest idle first): none (no eligible idle sessions)')
    }
  } else if (m.candidates.length) {
    lines.push(
      `  eligible if below action threshold: ${m.candidates.map(c => `${c.name}${c.idleMin !== null ? ` (${c.idleMin}m idle)` : ''}`).join(', ')}`,
    )
  }
  if (m.skipped.length) {
    lines.push(`  protected: ${m.skipped.map(s => `${s.name} (${s.reason})`).join(', ')}`)
  }

  lines.push(
    `browser tabs (${report.config.tabs.on ? 'on' : 'off'}): idle >= ${report.config.tabs.idleMinutes} min · every ${report.config.tabs.intervalMin} min`,
  )
  if (report.tabs.note) lines.push(`  note: ${report.tabs.note}`)
  if (!report.tabs.profiles.length) {
    lines.push('  no browser profiles inspected')
  }
  for (const p of report.tabs.profiles) {
    if (p.skippedReason) {
      lines.push(`  profile ${p.profile}: skipped (${p.skippedReason})`)
      continue
    }
    const closeDesc = p.close.length ? p.close.map(c => `${c.host} (${c.idleMin}m idle)`).join(', ') : 'none'
    lines.push(`  profile ${p.profile}: would close ${p.close.length} (${closeDesc}); keeping ${p.kept.length}`)
  }
  if (report.profiles) {
    lines.push(
      `browser profiles (${report.config.profiles.on ? 'on' : 'off'}): idle >= ${report.config.profiles.idleMinutes} min · every ${report.config.profiles.intervalMin} min`,
    )
    if (report.profiles.skippedReason) {
      lines.push(`  skipped (${report.profiles.skippedReason})`)
    } else if (!report.profiles.close.length && !report.profiles.kept.length) {
      lines.push('  no browser profiles inspected')
    } else {
      if (report.profiles.close.length) {
        lines.push(`  would close: ${report.profiles.close.map(c => `${c.profile} (${c.idleMin}m idle)`).join(', ')}`)
      } else {
        lines.push('  would close: none')
      }
      if (report.profiles.kept.length) {
        lines.push(`  keeping: ${report.profiles.kept.map(k => `${k.profile} (${k.reason})`).join(', ')}`)
      }
    }
  }
  if (report.claudeTmp && report.claudeTmp.skippedReason !== 'unsupported-platform') {
    const c = report.config.claudeTmp
    const t = report.claudeTmp
    lines.push(
      `claude temp dirs (${c.on ? 'on' : 'off'}): older than ${c.maxAgeDays}d${t.roots.length ? ` · ${t.roots.join(', ')}` : ''}`,
    )
    if (t.skippedReason) {
      lines.push(`  skipped (${t.skippedReason})`)
    } else {
      const shown = t.remove.slice(0, 10).map(r => `${r.project}/${r.sessionId} (${r.ageDays}d old)`)
      const extra = t.remove.length > 10 ? `, +${t.remove.length - 10} more` : ''
      const desc = t.remove.length ? `${shown.join(', ')}${extra}` : 'none'
      lines.push(`  would remove ${t.remove.length} (${desc}); keeping ${t.kept.length}`)
    }
  }
  return lines
}

export interface HousekeepingStatusView {
  config: HousekeepingConfig
  lastClaudeTmpAt?: number | null | undefined
  lastMemAvailableMb: number | null
  lastMemBound?: MemoryBound | null | undefined
  lastSliceLimitMb?: number | null | undefined
  pressure?: MemoryPressure | null | undefined
  sleepOrder?: MemoryCandidate[] | undefined
  log: HousekeepingLogEntry[]
}

/** Human-readable lines for `board housekeeping status`. */
export function formatStatus(view: HousekeepingStatusView, platform: string = 'linux'): string[] {
  const lines: string[] = []
  const mem = view.config.memory
  const tabs = view.config.tabs
  const prof = view.config.profiles
  const avail = view.lastMemAvailableMb !== null ? formatMb(view.lastMemAvailableMb) : 'unknown'
  const last =
    view.lastMemBound === 'slice' && view.lastMemAvailableMb !== null && view.lastSliceLimitMb != null
      ? `last: ${formatMemoryHeadroom(view.lastMemAvailableMb, view.lastMemBound, view.lastSliceLimitMb)}`
      : `last available: ${view.lastSliceLimitMb != null && view.lastMemAvailableMb !== null ? `host ${avail}` : avail}`
  lines.push(
    `memory guard: ${mem.on ? 'on' : 'off'} (warn: ${mem.warnMb ? formatMb(mem.warnMb) : 'auto'}, action: ${mem.actionMb ? formatMb(mem.actionMb) : 'auto'}, ${last})`,
  )
  if (view.pressure) lines.push(...formatPressureLines(view.pressure))
  if (view.sleepOrder !== undefined) {
    if (view.sleepOrder.length) {
      lines.push(
        `  sleep order (longest idle first): ${view.sleepOrder.map(c => `${c.name}${c.idleMin !== null ? ` (${c.idleMin}m idle)` : ''}`).join(', ')}`,
      )
    } else if (view.pressure) {
      lines.push('  sleep order (longest idle first): none (no eligible idle sessions)')
    }
  }
  lines.push(`browser tabs: ${tabs.on ? 'on' : 'off'} (idle >= ${tabs.idleMinutes} min, every ${tabs.intervalMin} min)`)
  lines.push(
    `browser profiles: ${prof.on ? 'on' : 'off'} (idle >= ${prof.idleMinutes} min, every ${prof.intervalMin} min)`,
  )
  const tmp = view.config.claudeTmp
  if (tmp && platform !== 'win32') {
    lines.push(
      `claude temp dirs: ${tmp.on ? 'on' : 'off'} (older than ${tmp.maxAgeDays}d${view.lastClaudeTmpAt ? `, last sweep: ${new Date(view.lastClaudeTmpAt).toISOString()}` : ''})`,
    )
  }
  if (view.log.length) {
    lines.push('recent:')
    for (const entry of view.log.slice(0, 5)) {
      lines.push(`  ${new Date(entry.at).toISOString()} · ${entry.text}`)
    }
  }
  return lines
}
