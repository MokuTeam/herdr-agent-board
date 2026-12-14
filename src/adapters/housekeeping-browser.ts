// Browser profile discovery, mokutab-bridge lease/tab inspection, and safe CDP tab closure (#652).
// Only invoked when `housekeeping.tabs.on` is true or `board housekeeping --dry-run` is run;
// boards without housekeeping never touch Chrome, CDP, or mokutab.
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { type BrowserProfileConfig, type BrowserTabInfo, type TabLeaseInfo, tabSeenKey } from '../core/housekeeping.ts'
import { isRecord, readJson, replaceFile, updateJson } from './json-store.ts'
import { knobMs, pace } from './pacing.ts'
import { stateDir } from './paths.ts'

export interface DiscoveredProfile {
  name: string
  cdpPort?: number
  mokutabPort?: number
  users?: string[]
}

export interface BrowserBridgeActivity {
  inventorySession?: boolean
  lastCallAt?: Record<string, number>
  lastCallSince?: number
  activeWatches?: Record<string, number>
}

export interface BrowserLeaseInspection extends BrowserBridgeActivity {
  reachable: boolean
  leasesKnown: boolean
  leases: TabLeaseInfo[]
}

export interface BrowserInspection extends BrowserBridgeActivity {
  /** False when mokutab-bridge was unreachable or returned an invalid profile list. */
  reachable: boolean
  leasesKnown: boolean
  leases: TabLeaseInfo[]
  profiles: {
    name: string
    cdpPort?: number
    managed?: boolean
    users?: string[]
    tabs: BrowserTabInfo[]
    error?: boolean
  }[]
  note?: string
}

export type TabCloseOutcome =
  | { closed: true }
  | { closed: false; reason: 'beforeunload' | 'not-found' | 'ambiguous' | 'error'; detail?: string }

export type ProfileCloseOutcome =
  | { closed: true; method: 'cdp' }
  | { closed: false; reason: 'not-running' | 'timeout' | 'error'; detail?: string }

export type ProfileStartOutcome =
  | { started: true }
  | { started: false; reason: 'already-running' | 'not-managed' | 'timeout' | 'error'; detail?: string }

export interface ProfileIdleState {
  seen: Record<string, number>
  started: Record<string, number>
  active: Record<string, number>
  stopped: Record<string, number>
}

/** State file remembering when tabs without Chrome lastAccessed were first observed. */
export const housekeepingTabsFile = (): string => join(stateDir(), 'housekeeping-tabs.json')

/** State file remembering when idle profiles were first seen, started, or stopped. */
export const housekeepingProfilesFile = (): string => join(stateDir(), 'housekeeping-profiles.json')

const isSeenMap = (v: unknown): v is Record<string, number> =>
  isRecord(v) && Object.values(v).every(x => typeof x === 'number' && Number.isFinite(x) && x > 0)

function sanitizeTimestamps(v: unknown): Record<string, number> {
  if (!isRecord(v)) return {}
  const out: Record<string, number> = {}
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) out[k] = val
  }
  return out
}

export function readProfileState(file: string = housekeepingProfilesFile()): ProfileIdleState {
  const raw = readJson(file, isRecord)
  return {
    seen: sanitizeTimestamps(raw?.seen),
    started: sanitizeTimestamps(raw?.started),
    active: sanitizeTimestamps(raw?.active),
    stopped: sanitizeTimestamps(raw?.stopped),
  }
}

export function updateProfileState(
  change: (cur: ProfileIdleState) => ProfileIdleState,
  file: string = housekeepingProfilesFile(),
): ProfileIdleState {
  const normalize = (raw: Record<string, unknown> | null): ProfileIdleState => ({
    seen: sanitizeTimestamps(raw?.seen),
    started: sanitizeTimestamps(raw?.started),
    active: sanitizeTimestamps(raw?.active),
    stopped: sanitizeTimestamps(raw?.stopped),
  })
  try {
    mkdirSync(dirname(file), { recursive: true })
    let out = normalize(null)
    updateJson(
      file,
      raw => {
        out = change(normalize(raw))
        return { seen: out.seen, started: out.started, active: out.active, stopped: out.stopped }
      },
      isRecord,
      { mode: 0o600 },
    )
    return out
  } catch {
    return change(normalize(null))
  }
}

export function updateProfileSeen(
  prev: Readonly<Record<string, number>>,
  profiles: readonly { name: string; error?: boolean }[],
  now: number,
  reachable = true,
): Record<string, number> {
  if (!reachable) return { ...prev }
  const next: Record<string, number> = {}
  const failed = new Set<string>()
  for (const p of profiles) {
    if (p.error) {
      failed.add(p.name)
      continue
    }
    next[p.name] = prev[p.name] ?? now
  }
  for (const name of failed) {
    if (prev[name] !== undefined) next[name] = prev[name]
  }
  return next
}

export function readTabSeen(file: string = housekeepingTabsFile()): Record<string, number> {
  return readJson(file, isSeenMap) ?? {}
}

/**
 * Update seen timestamps for live tabs and prune entries for tabs that no longer exist.
 * When `reachable` is false (mokutab-bridge transiently down), returns `prev` untouched without
 * overwriting the state file. Profiles whose tab query failed (`p.error === true`) keep their
 * previously recorded timestamps instead of being wiped.
 */
export function updateTabSeen(
  prev: Readonly<Record<string, number>>,
  profiles: readonly { name: string; tabs: readonly BrowserTabInfo[]; error?: boolean }[],
  now: number,
  file: string = housekeepingTabsFile(),
  persist = true,
  reachable = true,
): Record<string, number> {
  if (!reachable) return { ...prev }
  const next: Record<string, number> = {}
  const failedProfiles = new Set<string>()
  for (const p of profiles) {
    if (p.error) {
      failedProfiles.add(p.name)
      continue
    }
    for (const t of p.tabs) {
      const k = tabSeenKey(p.name, t.tabId)
      next[k] = t.lastAccessed ?? prev[k] ?? now
    }
  }
  if (failedProfiles.size) {
    for (const [k, v] of Object.entries(prev)) {
      const sep = k.indexOf(':')
      if (sep > 0 && failedProfiles.has(k.slice(0, sep))) next[k] = v
    }
  }
  if (persist) {
    try {
      replaceFile(file, JSON.stringify(next), undefined, 0o600)
    } catch {}
  }
  return next
}

/** Discover browser profiles from `~/browser/profiles/*.env` (standard node layout). */
export function discoverBrowserProfiles(home: string = homedir()): DiscoveredProfile[] {
  const dir = join(home, 'browser', 'profiles')
  let files: string[]
  try {
    files = readdirSync(dir)
      .filter(f => f.endsWith('.env'))
      .sort()
  } catch {
    return []
  }
  const out: DiscoveredProfile[] = []
  for (const file of files) {
    try {
      const raw = readFileSync(join(dir, file), 'utf8')
      const kv = new Map<string, string>()
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line)
        if (m?.[1] && m[2]) kv.set(m[1], m[2].replace(/^["']|["']$/g, ''))
      }
      const name = kv.get('PROFILE') || file.slice(0, -4)
      const cdp = Number(kv.get('CDP_PORT'))
      const moku = Number(kv.get('MOKUTAB_PORT'))
      const usersRaw = kv.get('USERS') ?? ''
      const users = [
        ...new Set(
          usersRaw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        ),
      ]
      out.push({
        name,
        ...(Number.isInteger(cdp) && cdp > 0 && cdp < 65536 && { cdpPort: cdp }),
        ...(Number.isInteger(moku) && moku > 0 && moku < 65536 && { mokutabPort: moku }),
        ...(users.length > 0 && { users }),
      })
    } catch {}
  }
  return out
}

interface McpReply {
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean }
}

/** Parse either plain JSON or SSE (`data: {...}`) MCP HTTP response body. */
function parseMcpBody(text: string): McpReply | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as McpReply
    } catch {
      return null
    }
  }
  let last: McpReply | null = null
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    try {
      last = JSON.parse(line.slice(5).trim()) as McpReply
    } catch {}
  }
  return last
}

/** Minimal MCP Streamable HTTP client for local `mokutab-bridge` on 127.0.0.1. */
async function createMokutabClient(
  port: number,
  timeoutMs = 5000,
): Promise<{ call(name: string, args: Record<string, unknown>): Promise<unknown>; close(): Promise<void> } | null> {
  const url = `http://127.0.0.1:${port}/mcp`
  let sessionId: string | null = null
  let nextId = 1
  const post = async (body: unknown): Promise<{ res: Response; parsed: McpReply | null }> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-mokutab-inventory': '1',
    }
    if (sessionId) headers['mcp-session-id'] = sessionId
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) sessionId = sid
    const text = await res.text()
    return { res, parsed: parseMcpBody(text) }
  }
  try {
    const init = await post({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'agent-board-housekeeping', version: '1.0.0' },
      },
    })
    if (!init.res.ok) return null
    await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }).catch(() => {})
  } catch {
    return null
  }
  return {
    async call(name, args) {
      const { res, parsed } = await post({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      if (!res.ok || parsed?.result?.isError) return null
      const text = parsed?.result?.content?.find(c => typeof c.text === 'string')?.text
      if (!text) return null
      try {
        return JSON.parse(text) as unknown
      } catch {
        return null
      }
    },
    async close() {
      if (!sessionId) return
      await fetch(url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId },
        signal: AbortSignal.timeout(1000),
      }).catch(() => {})
    },
  }
}

function parseTabsFromMokutab(raw: unknown): BrowserTabInfo[] {
  const r = isRecord(raw) ? raw : null
  const windows = Array.isArray(r?.windows) ? r.windows : []
  const tabs: BrowserTabInfo[] = []
  for (const win of windows) {
    if (!isRecord(win) || typeof win.windowId !== 'number') continue
    const list = Array.isArray(win.tabs) ? win.tabs : []
    for (const tab of list) {
      if (!isRecord(tab)) continue
      const tabId = typeof tab.tabId === 'number' ? tab.tabId : typeof tab.id === 'number' ? tab.id : null
      if (tabId === null) continue
      const url = typeof tab.url === 'string' ? tab.url : ''
      const lastAccessed =
        typeof tab.lastAccessed === 'number' && Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0
          ? tab.lastAccessed
          : null
      tabs.push({
        tabId,
        windowId: win.windowId,
        url,
        pinned: tab.pinned === true,
        active: tab.active === true,
        lastAccessed,
      })
    }
  }
  return tabs
}

function parseMokutabLeases(raw: unknown): TabLeaseInfo[] {
  const leases: TabLeaseInfo[] = []
  if (!Array.isArray(raw)) return leases
  for (const l of raw) {
    if (isRecord(l) && typeof l.profile === 'string' && typeof l.tabId === 'number') {
      leases.push({ profile: l.profile, tabId: l.tabId })
    }
  }
  return leases
}

function parseIsoTimestamp(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const ms = Date.parse(v)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function parseLastCallAt(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    const ms = parseIsoTimestamp(v)
    if (ms !== undefined) out[k] = ms
  }
  return out
}

function parseActiveWatches(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v
  }
  return out
}

function parseMokutabActivity(r: Record<string, unknown>): BrowserBridgeActivity {
  const inventorySession = r.inventory_session === true
  const lastCallSince = parseIsoTimestamp(r.last_call_since)
  return {
    ...(inventorySession && { inventorySession: true }),
    ...(isRecord(r.last_call_at) && { lastCallAt: parseLastCallAt(r.last_call_at) }),
    ...(lastCallSince !== undefined && { lastCallSince }),
    ...(isRecord(r.active_watches) && { activeWatches: parseActiveWatches(r.active_watches) }),
  }
}

/**
 * Lightweight lease poll (`chrome_list_profiles` only, no tab enumeration) so leases acquired
 * and released between periodic profile sweeps still reset the profile idle clock.
 */
export async function inspectBrowserLeases(opts: {
  mokutabPort: number
  timeoutMs?: number
}): Promise<BrowserLeaseInspection> {
  const client = await createMokutabClient(opts.mokutabPort, opts.timeoutMs ?? 3000)
  if (!client) return { reachable: false, leasesKnown: false, leases: [] }
  try {
    const info = await client.call('chrome_list_profiles', {})
    const r = isRecord(info) ? info : null
    if (!r) return { reachable: false, leasesKnown: false, leases: [] }
    return {
      reachable: true,
      leasesKnown: Array.isArray(r.leases),
      leases: parseMokutabLeases(r.leases),
      ...parseMokutabActivity(r),
    }
  } finally {
    await client.close()
  }
}

/**
 * Inspect connected browser profiles, their tabs, and active mokutab leases.
 * Uses `mokutab-bridge` on 127.0.0.1:<mokutabPort> (the source of truth for leases, windows, pinned,
 * and lastAccessed), combined with discovered/configured CDP ports for safe beforeunload-aware closing.
 */
export async function inspectBrowsers(opts: {
  mokutabPort: number
  configuredProfiles: readonly BrowserProfileConfig[]
  home?: string
  timeoutMs?: number
  platform?: NodeJS.Platform
}): Promise<BrowserInspection> {
  const discovered = discoverBrowserProfiles(opts.home)
  const discoveredByName = new Map(discovered.map(d => [d.name, d]))
  const cdpByProfile = new Map<string, number>()
  for (const d of discovered) if (d.cdpPort) cdpByProfile.set(d.name, d.cdpPort)
  for (const c of opts.configuredProfiles) if (c.cdpPort) cdpByProfile.set(c.name, c.cdpPort)

  const client = await createMokutabClient(opts.mokutabPort, opts.timeoutMs ?? 5000)
  if (!client) {
    return {
      reachable: false,
      leasesKnown: false,
      leases: [],
      profiles: [],
      note: `mokutab-bridge not reachable on 127.0.0.1:${opts.mokutabPort}`,
    }
  }
  try {
    const info = await client.call('chrome_list_profiles', {})
    const r = isRecord(info) ? info : null
    if (!r) {
      return {
        reachable: false,
        leasesKnown: false,
        leases: [],
        profiles: [],
        note: 'mokutab-bridge returned an invalid profile list',
      }
    }
    const connected = Array.isArray(r.connected_profiles)
      ? r.connected_profiles.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : []
    const leases = parseMokutabLeases(r.leases)
    const activity = parseMokutabActivity(r)
    const wantNames = opts.configuredProfiles.length
      ? opts.configuredProfiles.map(p => p.name).filter(n => connected.includes(n))
      : connected

    const profiles: BrowserInspection['profiles'] = []
    for (const name of wantNames) {
      const rawTabs = await client.call('get_windows_and_tabs', { profile: name })
      const cdpPort = cdpByProfile.get(name)
      const disc = discoveredByName.get(name)
      const managed = (opts.platform ?? process.platform) === 'linux' && disc !== undefined
      const users = disc?.users
      const meta = {
        ...(cdpPort !== undefined && { cdpPort }),
        managed,
        ...(users && users.length > 0 && { users }),
      }
      if (!isRecord(rawTabs) || !Array.isArray(rawTabs.windows)) {
        profiles.push({ name, ...meta, tabs: [], error: true })
        continue
      }
      const tabs = parseTabsFromMokutab(rawTabs)
      profiles.push({ name, ...meta, tabs })
    }
    return {
      reachable: true,
      leasesKnown: Array.isArray(r.leases),
      leases,
      ...activity,
      profiles,
      ...(!wantNames.length && { note: 'no connected Chrome profiles in mokutab-bridge' }),
    }
  } finally {
    await client.close()
  }
}

interface CdpTarget {
  id: string
  type: string
  url: string
  webSocketDebuggerUrl?: string
}

/**
 * Safely close a tab via CDP `Page.close`, cancelling and keeping the tab if a `beforeunload` dialog
 * opens. Refuses when multiple page targets match `url` (ambiguous target could hit a pinned or
 * leased tab). Never forces close over an unsaved-form confirmation.
 */
export async function closeTabViaCdp(cdpPort: number, url: string, timeoutMs = 4000): Promise<TabCloseOutcome> {
  let targets: CdpTarget[]
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { closed: false, reason: 'error', detail: `CDP HTTP ${res.status}` }
    const raw = (await res.json()) as unknown
    targets = Array.isArray(raw) ? (raw as CdpTarget[]) : []
  } catch (err) {
    return { closed: false, reason: 'error', detail: err instanceof Error ? err.message : String(err) }
  }
  const matches = targets.filter(t => t.type === 'page' && t.url === url && typeof t.webSocketDebuggerUrl === 'string')
  if (matches.length === 0) return { closed: false, reason: 'not-found' }
  if (matches.length > 1) return { closed: false, reason: 'ambiguous', detail: 'multiple tabs share this URL' }
  const target = matches[0]
  if (!target?.webSocketDebuggerUrl) return { closed: false, reason: 'not-found' }

  return new Promise<TabCloseOutcome>(resolve => {
    let settled = false
    let sentClose = false
    let beforeUnloadSeen = false
    const finish = (outcome: TabCloseOutcome, ws?: WebSocket): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      resolve(outcome)
    }
    const ws = new WebSocket(target.webSocketDebuggerUrl as string)
    const timer = setTimeout(() => finish({ closed: false, reason: 'error', detail: 'CDP timeout' }, ws), timeoutMs)
    ws.onopen = () => {
      sentClose = true
      ws.send(JSON.stringify({ id: 1, method: 'Page.enable' }))
      ws.send(JSON.stringify({ id: 2, method: 'Page.close' }))
    }
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number
          method?: string
          params?: { type?: string }
          error?: { message?: string }
        }
        if (msg.method === 'Page.javascriptDialogOpening' && msg.params?.type === 'beforeunload') {
          beforeUnloadSeen = true
          ws.send(JSON.stringify({ id: 3, method: 'Page.handleJavaScriptDialog', params: { accept: false } }))
          setTimeout(() => finish({ closed: false, reason: 'beforeunload' }, ws), 150)
          return
        }
        if (msg.id === 2 && msg.error) {
          finish({ closed: false, reason: 'error', ...(msg.error.message ? { detail: msg.error.message } : {}) }, ws)
        }
      } catch {}
    }
    ws.onclose = () => {
      if (beforeUnloadSeen) finish({ closed: false, reason: 'beforeunload' })
      else if (!sentClose) finish({ closed: false, reason: 'error', detail: 'CDP closed before Page.close' })
      else finish({ closed: true })
    }
    ws.onerror = () => finish({ closed: false, reason: 'error', detail: 'CDP websocket error' }, ws)
  })
}

/** Close a tab via CDP when `cdpPort` is known (enforcing beforeunload guard), else refuse safely. */
export async function closeBrowserTabSafely(opts: {
  cdpPort?: number
  url: string
  timeoutMs?: number
}): Promise<TabCloseOutcome> {
  if (!opts.cdpPort) {
    return { closed: false, reason: 'error', detail: 'no CDP port for beforeunload check' }
  }
  return closeTabViaCdp(opts.cdpPort, opts.url, opts.timeoutMs)
}

const VALID_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/**
 * Ensure `Default/Preferences` in a stopped Chrome profile sets `session.restore_on_startup = 1`
 * so session cookies and open tabs survive a clean stop and restart. Call only while Chrome is
 * stopped so Chrome does not overwrite the file at shutdown. When an existing file cannot be
 * read or parsed as a JSON object, leaves it untouched and logs instead of overwriting it.
 */
export function ensureSessionRestorePreference(profileDir: string, log?: (msg: string) => void): boolean {
  const defaultDir = join(profileDir, 'Default')
  const prefsFile = join(defaultDir, 'Preferences')
  let raw: string
  try {
    raw = readFileSync(prefsFile, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      log?.(`chrome preferences unreadable in ${prefsFile}; leaving untouched`)
      return false
    }
    mkdirSync(defaultDir, { recursive: true })
    replaceFile(prefsFile, JSON.stringify({ session: { restore_on_startup: 1 } }))
    return true
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    log?.(`chrome preferences unparseable in ${prefsFile}; leaving untouched`)
    return false
  }
  if (!isRecord(parsed)) {
    log?.(`chrome preferences invalid root in ${prefsFile}; leaving untouched`)
    return false
  }
  const session = isRecord(parsed.session) ? { ...parsed.session } : {}
  if (session.restore_on_startup === 1) return false
  session.restore_on_startup = 1
  mkdirSync(defaultDir, { recursive: true })
  replaceFile(prefsFile, JSON.stringify({ ...parsed, session }))
  return true
}

/** Check whether Chrome CDP is listening on `127.0.0.1:<cdpPort>`. */
export async function isCdpReachable(cdpPort: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const raw = (await res.json()) as unknown
    return isRecord(raw) && typeof raw.webSocketDebuggerUrl === 'string' && raw.webSocketDebuggerUrl.length > 0
  } catch {
    return false
  }
}

async function isSystemdChromeExited(name: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(
      ['systemctl', '--user', 'show', '-p', 'ActiveState', '--value', `agent-board-chrome@${name}.service`],
      { stdout: 'pipe', stderr: 'ignore' },
    )
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    if (code !== 0) return true
    const state = stdout.trim()
    return state !== 'active' && state !== 'activating' && state !== 'deactivating' && state !== 'reloading'
  } catch {
    return true
  }
}

/**
 * Stop a Chrome profile cleanly via CDP `Browser.close` and wait for both its CDP port and
 * systemd unit (when named on Linux) to exit. Never sends SIGKILL/SIGTERM so cookies flush cleanly.
 */
export async function closeProfileViaCdp(
  cdpPort: number,
  opts?: { timeoutMs?: number; pollMs?: number; profileName?: string; isExited?: () => Promise<boolean> },
): Promise<ProfileCloseOutcome> {
  const timeoutMs = opts?.timeoutMs ?? knobMs('BOARD_PROFILE_CLOSE_MS', 15_000)
  const pollMs = opts?.pollMs ?? Math.max(10, Math.round(250 * pace()))
  let wsUrl = ''
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
      signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
    })
    if (!res.ok) return { closed: false, reason: 'error', detail: `CDP HTTP ${res.status}` }
    const raw = (await res.json()) as unknown
    if (!isRecord(raw) || typeof raw.webSocketDebuggerUrl !== 'string' || !raw.webSocketDebuggerUrl) {
      return { closed: false, reason: 'error', detail: 'missing webSocketDebuggerUrl' }
    }
    wsUrl = raw.webSocketDebuggerUrl
  } catch {
    return { closed: false, reason: 'not-running' }
  }

  const deadline = Date.now() + timeoutMs
  const sendOutcome = await new Promise<{ ok: true } | { ok: false; detail: string }>(resolve => {
    let settled = false
    let sentClose = false
    const finish = (outcome: { ok: true } | { ok: false; detail: string }, ws?: WebSocket): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      resolve(outcome)
    }
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(
      () => finish({ ok: false, detail: 'CDP Browser.close timeout' }, ws),
      Math.max(200, Math.min(timeoutMs, 5000)),
    )
    ws.onopen = () => {
      sentClose = true
      ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
    }
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { message?: string } }
        if (msg.id === 1) {
          if (msg.error) finish({ ok: false, detail: msg.error.message || 'Browser.close error' }, ws)
          else finish({ ok: true }, ws)
        }
      } catch {}
    }
    ws.onclose = () => {
      if (sentClose) finish({ ok: true })
      else finish({ ok: false, detail: 'CDP closed before Browser.close' })
    }
    ws.onerror = () => {
      if (sentClose) finish({ ok: true })
      else finish({ ok: false, detail: 'CDP websocket error' }, ws)
    }
  })

  if (!sendOutcome.ok) return { closed: false, reason: 'error', detail: sendOutcome.detail }

  const checkExited =
    opts?.isExited ??
    (opts?.profileName && process.platform === 'linux' ? () => isSystemdChromeExited(opts.profileName as string) : null)
  let cdpGone = false
  while (Date.now() < deadline) {
    if (!cdpGone) cdpGone = !(await isCdpReachable(cdpPort, 1000))
    if (cdpGone && (!checkExited || (await checkExited()))) return { closed: true, method: 'cdp' }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
  if (!cdpGone) cdpGone = !(await isCdpReachable(cdpPort, 1000))
  if (cdpGone && (!checkExited || (await checkExited()))) return { closed: true, method: 'cdp' }
  return {
    closed: false,
    reason: 'timeout',
    detail: cdpGone
      ? 'browser process still exiting after Browser.close'
      : 'browser still listening after Browser.close',
  }
}

async function startSystemdChromeUnit(name: string): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'linux') {
    return { ok: false, error: 'managed browser units require Linux systemd' }
  }
  try {
    const proc = Bun.spawn(['systemctl', '--user', 'start', `agent-board-chrome@${name}.service`], {
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (code === 0) return { ok: true }
    return { ok: false, error: stderr.trim() || `systemctl exited ${code}` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Start a stopped managed browser profile on demand, ensuring `session.restore_on_startup = 1`
 * is persisted in `Default/Preferences` before Chrome launches, then waiting for CDP readiness.
 */
export async function startBrowserProfile(opts: {
  name: string
  cdpPort?: number
  home?: string
  timeoutMs?: number
  pollMs?: number
  log?: (msg: string) => void
  runStart?: (name: string) => Promise<{ ok: boolean; error?: string }>
}): Promise<ProfileStartOutcome> {
  if (!VALID_PROFILE_NAME.test(opts.name)) {
    return { started: false, reason: 'not-managed', detail: 'invalid profile name' }
  }
  const home = opts.home ?? homedir()
  const discovered = discoverBrowserProfiles(home)
  const found = discovered.find(d => d.name === opts.name)
  if (!found) {
    return { started: false, reason: 'not-managed', detail: `unknown managed browser profile: ${opts.name}` }
  }
  const cdpPort = opts.cdpPort ?? found.cdpPort

  if (cdpPort !== undefined && (await isCdpReachable(cdpPort))) {
    return { started: false, reason: 'already-running' }
  }

  ensureSessionRestorePreference(join(home, 'browser', 'profiles', opts.name), opts.log)

  const runStart = opts.runStart ?? startSystemdChromeUnit
  const startRes = await runStart(opts.name)
  if (!startRes.ok) {
    return { started: false, reason: 'error', ...(startRes.error && { detail: startRes.error }) }
  }

  if (cdpPort === undefined) return { started: true }

  const timeoutMs = opts.timeoutMs ?? knobMs('BOARD_PROFILE_START_MS', 30_000)
  const pollMs = opts.pollMs ?? Math.max(10, Math.round(250 * pace()))
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isCdpReachable(cdpPort, 1000)) return { started: true }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
  if (await isCdpReachable(cdpPort, 1000)) return { started: true }
  return { started: false, reason: 'timeout', detail: 'CDP did not become reachable after start' }
}
