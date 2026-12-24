// Master-side bridge for MokuPilot calls (#618, #700).
//
// 1. Clicking Call on a node card (`@<device>:<key>`) when MokuPilot runs on the master:
//    mints a scoped per-call grant and launches local MokuPilot with MOKUPILOT_NODE_CALL_URL and
//    MOKUPILOT_NODE_CALL_TOKEN, forwarding requests over the node link to that node's door.
// 2. Link mode (`mokupilot://call?...`) on a master with `nodes`: returns a mokupilot:// link for
//    the viewer's MokuPilot (including node cards, after checking the target node is reachable).
// 3. Reverse bridge (#700): when MokuPilot runs on a node (viewer's machine) and asks for a
//    session on the master or a third device, openForNode() resolves the target and mints a grant
//    scoped to `ownerDevice` so services/nodes/pilot-bridge.ts can proxy the call over the link.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isRecord, readJson, replaceFile } from '../../adapters/json-store.ts'
import { knobMs, pause } from '../../adapters/pacing.ts'
import { stateDir } from '../../adapters/paths.ts'
import { t } from '../../core/lang.ts'
import { callHarnessOf, callLink, pilotCallable } from '../../core/mokupilot.ts'
import { mokupilotMode, resolveMode, type Viewer } from '../../core/mokupilot-mode.ts'
import { dropMovedCards } from '../../core/node-items.ts'
import { LOCAL, nodesConfig, parseNodeKey } from '../../core/nodes.ts'
import {
  isPilotCallId,
  type PilotHarness,
  type PilotSessionSummary,
  parseOpenRequest,
  START_ANSWER_MS,
  UUID,
} from '../../core/pilot-call.ts'
import { type ProfileSet, profileLabel } from '../../core/profiles.ts'
import type { Config, Item } from '../../core/types.ts'
import { type CallResult, callProfileEnv, startCall } from '../mokupilot.ts'
import type { Answer } from '../node/bundle.ts'
import type { NodePilotCall } from '../node/pilot-call.ts'
import { ownAddresses } from '../tunnel.ts'
import type { Link } from './link.ts'
import type { NodeLinks } from './links.ts'

export interface NodePilotCallGrant {
  id: string
  token: string
  target: { kind: 'local' } | { kind: 'node'; device: string }
  /** Undefined for master-launched grants; calling node device id for grants opened via pilot-bridge (#700). */
  ownerDevice?: string
  device: string
  key: string
  prefixedKey: string
  session: string
  cwd: string
  profile: string
  profileFolder: string
  harness?: PilotHarness
  /** Sessions this grant may resume: the origin session plus any fork UUID it created. */
  allowedSessions: Set<string>
  /** Run IDs started under this grant. */
  runs: Set<string>
  /** When the last of them was started. */
  runAt?: number
  expiresAt: number
}

export interface NodePilotCalls {
  /** Start a MokuPilot call for a node card (`@<device>:<key>`). */
  startForItem(item: Item, viewer?: Viewer): Promise<CallResult>
  /** Validate grant id + Bearer token (timing-safe) for master's own loopback MokuPilot. */
  authorize(grantId: string, authHeader: string | null): NodePilotCallGrant | null
  /** Validate grant id owned by a specific calling node over the pilot bridge (#700). */
  authorizeForNode(callingDevice: string, grantId: string): NodePilotCallGrant | null
  /** Open a call from a node's MokuPilot to a local, master, or third-device session (#700). */
  openForNode(callingDevice: string, rawBody: unknown): Promise<{ status: number; body: unknown }>
  /** Open a call from MokuPilot running on the master itself (#700). */
  openLocal(rawBody: unknown): Promise<Response>
  /** List callable sessions for MokuPilot running on the master itself (#700, #730). */
  sessionsLocal(): Response
  /** Whether MokuPilot node bridge is enabled for `device` (`local` or a non-revoked node id, #730, #738). */
  bridgeEnabled(device: string): boolean
  /** Whether a node item may set `call.parent` to `parentKey` under an active/recent bridge grant (#730). */
  allowsCallParent(callingDevice: string, parentKey: string): boolean
  /** List callable sessions across the master and all online/known nodes (#700). */
  listSessions(): PilotSessionSummary[]
  /** Revoke all grants and close active runs owned by a calling node (#700). */
  revokeForNode(callingDevice: string): void
  /** Start a forked/resumed run on the grant's target (master local or remote node). */
  startRun(grant: NodePilotCallGrant, rawBody: unknown): Promise<Response>
  /** Stream `GET /runs/:runId/events` SSE from the target, recording fork session IDs. */
  events(grant: NodePilotCallGrant, runId: string, req: Request): Promise<Response>
  /** Forward `POST /runs/:runId/(stdin|mcp-reply|close)` to the target. */
  runPost(
    grant: NodePilotCallGrant,
    runId: string,
    action: 'stdin' | 'mcp-reply' | 'close',
    rawBody: string,
  ): Promise<Response>
  /** Upload post-call files to the target. */
  uploadFiles(grant: NodePilotCallGrant, rawBody: string): Promise<Response>
  /** Queue a post-call report for the grant's origin session on the target. */
  deliverReport(grant: NodePilotCallGrant, rawBody: unknown): Promise<Response>
  /** Queue a call-start notice and card wait for the grant's origin session on the target. */
  deliverCallStart(grant: NodePilotCallGrant, rawBody: unknown): Promise<Response>
  /** Queue a call-end notice and clear the call wait on the target. */
  deliverCallEnd(grant: NodePilotCallGrant, rawBody: unknown): Promise<Response>
  /** End and revoke a grant, closing any active runs on the target. */
  end(grant: NodePilotCallGrant): Promise<Response>
  /**
   * A restart of `device`'s board would break a call: a live run is there or on its way, or the
   * device's MokuPilot has it (#1454).
   */
  inCall(device: string): boolean
  /** A run is being started now, here or on a node: a restart of this board would cut the request (#1468). */
  starting(): boolean
  /** Close all grants (board shutdown). */
  close(): void
}

export interface NodePilotCallsDeps {
  cfg: Config
  links: Pick<NodeLinks, 'link' | 'onChange'>
  port(): number
  log(text: string): void
  own?: () => readonly string[]
  /** Override startCall in tests. */
  launch?: typeof startCall
  /** Master's own local NodePilotCall runner for sessions living on the master (#700). */
  localPilotCall?: NodePilotCall
  /** Master's own local items (#700). */
  ownItems?: () => Item[]
  /** Remote nodes' aggregated items (#700). */
  remoteItems?: () => Item[]
  /** Master's own device id (#700). */
  masterId?: () => string
  /** Master's Claude profiles (#700). */
  profiles?: () => ProfileSet
  home?: string
  platform?: string
  env?: Record<string, string | undefined>
  stateDir?: string
  /** Grant TTL in ms (default 6 hours). */
  grantTtlMs?: number
  /** Probe timeout in ms (default 5 s). */
  checkTimeoutMs?: number
  /** This device's board (`local`: this one) restarts soon, at the end of an update (#1468). */
  updating?: (device: string) => boolean
  /** How long a call waits for a node that is being updated, in ms (default 20 s). */
  updateWaitMs?: number
  /** How long a node may take to answer a start, in ms (default START_ANSWER_MS). */
  startTimeoutMs?: number
  /** Maximum active bridge grants per calling node (#730, default 16). */
  maxGrantsPerNode?: number
}

type SerializedGrant = Omit<NodePilotCallGrant, 'allowedSessions' | 'runs'> & {
  allowedSessions: string[]
  runs: string[]
}

interface OriginFork {
  origin: string
  device: string
  at: number
  expiresAt: number
}

const CHECK_TIMEOUT_MS = 5000
/** Within what MokuPilot waits for: 30 s for a start; for an open 45 s, 30 s of them through a node's bridge. */
const UPDATE_WAIT_MS = 20_000
/** For this long after a run's start the node's status, asked every 30 s, may be from before it. */
const RUN_UNSEEN_MS = 60_000
const DEFAULT_GRANT_TTL_MS = 6 * 3600 * 1000
const DEFAULT_MAX_GRANTS_PER_NODE = 16
const CALL_PARENT_TTL_MS = 24 * 3600 * 1000
const MAX_PARENTS_PER_NODE = 64
const MAX_FORKS_PER_DEVICE = 64
const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** Extract a Claude or Antigravity session UUID from a buffered SSE `line` event (`system.init` or agy `init`), if present. */
export function extractInitSessionId(chunk: string): string | null {
  for (const rawLine of chunk.split('\n')) {
    if (!rawLine.startsWith('data: ')) continue
    try {
      const outer = JSON.parse(rawLine.slice(6)) as { line?: unknown }
      if (typeof outer?.line !== 'string') continue
      if (outer.line.includes('session_id')) {
        const inner = JSON.parse(outer.line) as { type?: unknown; subtype?: unknown; session_id?: unknown }
        if (
          inner?.type === 'system' &&
          inner.subtype === 'init' &&
          typeof inner.session_id === 'string' &&
          UUID.test(inner.session_id)
        ) {
          return inner.session_id
        }
      }
      if (outer.line.includes('conversation_id')) {
        const inner = JSON.parse(outer.line) as { event?: unknown; conversation_id?: unknown }
        if (inner?.event === 'init' && typeof inner.conversation_id === 'string' && UUID.test(inner.conversation_id)) {
          return inner.conversation_id
        }
      }
    } catch {}
  }
  return null
}

function answerToResponse(ans: Answer): Response {
  return jsonRes(ans.status, ans.body)
}

function parseJsonBody(rawBody: string): { ok: true; value: unknown } | { ok: false; res: Response } {
  try {
    return { ok: true, value: JSON.parse(rawBody || '{}') }
  } catch {
    return { ok: false, res: jsonRes(400, { ok: false, error: 'invalid json' }) }
  }
}

export function createNodePilotCalls(deps: NodePilotCallsDeps): NodePilotCalls {
  const grants = new Map<string, NodePilotCallGrant>()
  const grantedParents = new Map<string, Map<string, number>>()
  const originForks = new Map<string, OriginFork>()
  const grantsFile = join(deps.stateDir ?? stateDir(), 'pilot-call-grants.json')
  const stdinChains = new Map<string, Promise<void>>()
  /** The grant of each start under way: its run is not known yet. */
  const starts: NodePilotCallGrant[] = []
  const own = deps.own ?? ownAddresses
  const launch = deps.launch ?? startCall
  const grantTtlMs = deps.grantTtlMs ?? knobMs('BOARD_PILOT_GRANT_TTL_MS', DEFAULT_GRANT_TTL_MS)
  const checkTimeoutMs = deps.checkTimeoutMs ?? knobMs('BOARD_PILOT_CHECK_MS', CHECK_TIMEOUT_MS)
  const updateWaitMs = deps.updateWaitMs ?? UPDATE_WAIT_MS
  const startTimeoutMs = deps.startTimeoutMs ?? START_ANSWER_MS
  const maxGrantsPerNode = Math.max(1, deps.maxGrantsPerNode ?? DEFAULT_MAX_GRANTS_PER_NODE)
  const ownerKey = (ownerDevice?: string): string => ownerDevice ?? LOCAL
  const isForkExpired = (entry: OriginFork, now: number): boolean =>
    entry.expiresAt <= now || entry.at + grantTtlMs <= now

  function recordOriginFork(forkId: string, grant: NodePilotCallGrant): boolean {
    const origin = grant.session.toLowerCase()
    const device = ownerKey(grant.ownerDevice)
    const now = Date.now()
    if (forkId === origin) return false
    const prev = originForks.get(forkId)
    if (prev && !isForkExpired(prev, now) && (prev.origin !== origin || prev.device !== device)) {
      return false
    }
    originForks.delete(forkId)
    let count = 0
    let oldestKey: string | undefined
    let oldestAt = Infinity
    for (const [k, v] of originForks) {
      if (isForkExpired(v, now)) {
        originForks.delete(k)
        continue
      }
      if (v.device === device) {
        count++
        if (v.at < oldestAt) {
          oldestAt = v.at
          oldestKey = k
        }
      }
    }
    if (count >= MAX_FORKS_PER_DEVICE && oldestKey !== undefined) {
      originForks.delete(oldestKey)
    }
    originForks.set(forkId, { origin, device, at: now, expiresAt: now + grantTtlMs })
    return true
  }

  function saveState(): void {
    try {
      if (grants.size === 0 && grantedParents.size === 0 && originForks.size === 0) {
        rmSync(grantsFile, { force: true })
        return
      }
      const grantsOut = [...grants.values()].map(g => ({
        ...g,
        allowedSessions: [...g.allowedSessions],
        runs: [...g.runs],
      }))
      const parentsOut = Object.fromEntries(
        [...grantedParents].filter(([, m]) => m.size > 0).map(([d, m]) => [d, Object.fromEntries(m)]),
      )
      const forksOut = Object.fromEntries(originForks)
      mkdirSync(dirname(grantsFile), { recursive: true })
      replaceFile(
        grantsFile,
        JSON.stringify({ version: 1, grants: grantsOut, grantedParents: parentsOut, originForks: forksOut }),
        undefined,
        0o600,
      )
    } catch (err) {
      deps.log(`pilot-call: saving grants failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function loadState(): void {
    if (!nodesConfig(deps.cfg.nodes) || !existsSync(grantsFile)) return
    const raw = readJson(grantsFile, isRecord)
    if (raw?.version !== 1 || !Array.isArray(raw.grants)) return
    const now = Date.now()
    let dirty = false
    const countByOwner = new Map<string, number>()
    for (const e of raw.grants) {
      if (
        !isRecord(e) ||
        !isPilotCallId(e.id) ||
        typeof e.token !== 'string' ||
        !e.token ||
        typeof e.expiresAt !== 'number' ||
        e.expiresAt <= now
      ) {
        dirty = true
        continue
      }
      const s = e as unknown as SerializedGrant
      if (s.ownerDevice) {
        const n = countByOwner.get(s.ownerDevice) ?? 0
        if (n >= maxGrantsPerNode) {
          dirty = true
          continue
        }
        countByOwner.set(s.ownerDevice, n + 1)
      }
      const localTarget = s.target?.kind === 'local'
      if (localTarget && Array.isArray(s.runs) && s.runs.length > 0) dirty = true
      grants.set(s.id, {
        ...s,
        allowedSessions: new Set(Array.isArray(s.allowedSessions) ? s.allowedSessions : []),
        runs: localTarget ? new Set() : new Set(Array.isArray(s.runs) ? s.runs : []),
      })
    }
    if (isRecord(raw.grantedParents)) {
      for (const [dev, rec] of Object.entries(raw.grantedParents)) {
        if (!isRecord(rec)) continue
        const kept = Object.entries(rec).filter((x): x is [string, number] => typeof x[1] === 'number' && x[1] > now)
        if (kept.length !== Object.keys(rec).length) dirty = true
        if (kept.length > MAX_PARENTS_PER_NODE) {
          kept.sort((a, b) => a[1] - b[1])
          kept.splice(0, kept.length - MAX_PARENTS_PER_NODE)
          dirty = true
        }
        if (kept.length > 0) grantedParents.set(dev, new Map(kept))
      }
    }
    if (isRecord(raw.originForks)) {
      const byDevice = new Map<string, [string, OriginFork][]>()
      for (const [rawFork, rec] of Object.entries(raw.originForks)) {
        const forkId = rawFork.toLowerCase()
        if (
          !UUID.test(forkId) ||
          !isRecord(rec) ||
          typeof rec.origin !== 'string' ||
          !UUID.test(rec.origin) ||
          typeof rec.device !== 'string' ||
          rec.device.length === 0 ||
          typeof rec.at !== 'number' ||
          !Number.isFinite(rec.at)
        ) {
          dirty = true
          continue
        }
        const origin = rec.origin.toLowerCase()
        if (forkId === origin) {
          dirty = true
          continue
        }
        const expiresAt =
          typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : rec.at + grantTtlMs
        if (expiresAt <= now || rec.at + grantTtlMs <= now) {
          dirty = true
          continue
        }
        if (rawFork !== forkId || rec.origin !== origin) dirty = true
        const list = byDevice.get(rec.device) ?? []
        list.push([forkId, { origin, device: rec.device, at: rec.at, expiresAt }])
        byDevice.set(rec.device, list)
      }
      for (const list of byDevice.values()) {
        if (list.length > MAX_FORKS_PER_DEVICE) {
          list.sort((a, b) => a[1].at - b[1].at)
          list.splice(0, list.length - MAX_FORKS_PER_DEVICE)
          dirty = true
        }
        for (const [forkId, entry] of list) originForks.set(forkId, entry)
      }
    }
    if (dirty) saveState()
  }

  loadState()

  function sweep(persist = true): void {
    const now = Date.now()
    let removed = false
    for (const [id, g] of grants) {
      if (g.expiresAt <= now) {
        grants.delete(id)
        removed = true
      }
    }
    for (const [dev, map] of grantedParents) {
      for (const [k, exp] of map)
        if (exp <= now) {
          map.delete(k)
          removed = true
        }
      if (map.size === 0) grantedParents.delete(dev)
    }
    for (const [forkId, entry] of originForks) {
      if (isForkExpired(entry, now)) {
        originForks.delete(forkId)
        removed = true
      }
    }
    if (removed && persist) saveState()
  }

  function bridgeEnabled(device: string): boolean {
    const dev = nodesConfig(deps.cfg.nodes)?.devices[device]
    return !!dev && !dev.revoked && dev.pilotBridge !== false
  }

  function grantsForNode(callingDevice: string): number {
    let count = 0
    for (const g of grants.values()) {
      if (g.ownerDevice === callingDevice) count++
    }
    return count
  }

  function recordCallParent(callingDevice: string, parentKey: string): void {
    const now = Date.now()
    const expiresAt = now + Math.max(grantTtlMs, CALL_PARENT_TTL_MS)
    let map = grantedParents.get(callingDevice)
    if (!map) {
      map = new Map()
      grantedParents.set(callingDevice, map)
    } else {
      for (const [k, exp] of map) {
        if (exp <= now) map.delete(k)
      }
    }
    map.delete(parentKey)
    while (map.size >= MAX_PARENTS_PER_NODE) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
    map.set(parentKey, expiresAt)
  }

  function currentMasterId(): string {
    return deps.masterId?.() ?? nodesConfig(deps.cfg.nodes)?.id ?? ''
  }

  function reach(device: string): { link: Link } | { error: string; status: number } {
    const conf = nodesConfig(deps.cfg.nodes)
    const link = conf?.devices[device]?.link ? deps.links.link(device) : null
    if (!link) return { error: t('err.gone'), status: 404 }
    const s = link.state()
    if (s.state === 'refused' && s.reason === 'api')
      return { error: t('mokupilot.err.nodeApi', { device }), status: 503 }
    if (s.state !== 'online') return { error: t('mokupilot.err.nodeOffline', { device }), status: 503 }
    return { link }
  }

  /**
   * A run started on a board that is being updated would end with its restart (#1468). A node is
   * waited for, as it is often back in seconds; this board and the caller's are not, as the request
   * itself goes through them. Null once the call can go on, else what the caller is told.
   */
  async function heldByUpdate(device: string, caller?: string): Promise<string | null> {
    const updating = (id: string): boolean => deps.updating?.(id) === true
    const through = (): string | undefined => [LOCAL, ...(caller ? [caller] : [])].find(updating)
    const until = Date.now() + updateWaitMs
    while (!through() && updating(device) && Date.now() < until) await pause(250)
    const held = through() ?? (updating(device) ? device : undefined)
    if (!held) return null
    return t('mokupilot.err.updating', { device: held === LOCAL ? currentMasterId() || LOCAL : held })
  }

  async function probeNode(
    device: string,
    body: { session: string; cwd: string; profile: string; profileFolder: string; harness?: PilotHarness },
  ): Promise<{ ok: true; cwd: string; profile: string } | { ok: false; status: number; error: string }> {
    const r = reach(device)
    if ('error' in r) return { ok: false, status: r.status, error: r.error }
    try {
      const res = await r.link.fetch('/api/node/pilot-call/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(checkTimeoutMs),
      })
      if (res.status === 404) {
        await res.body?.cancel()
        return { ok: false, status: 409, error: t('mokupilot.err.nodeOld', { device }) }
      }
      const ans = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (!res.ok || !ans || ans.ok !== true || typeof ans.cwd !== 'string' || !ans.cwd) {
        const why = typeof ans?.error === 'string' && ans.error ? ans.error : `HTTP ${res.status}`
        return {
          ok: false,
          status: res.status >= 400 ? res.status : 409,
          error: t('mokupilot.err.nodeCheck', { device, why }),
        }
      }
      return {
        ok: true,
        cwd: ans.cwd,
        profile: typeof ans.profile === 'string' ? ans.profile : body.profile,
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      return { ok: false, status: 503, error: t('mokupilot.err.nodeCheck', { device, why }) }
    }
  }

  async function forwardJson(device: string, path: string, body: string, timeoutMs?: number): Promise<Response> {
    const r = reach(device)
    if ('error' in r) return jsonRes(r.status, { ok: false, error: r.error })
    try {
      const res = await r.link.fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        ...(timeoutMs && { signal: AbortSignal.timeout(timeoutMs) }),
      })
      const text = await res.text()
      return new Response(text, {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
      })
    } catch (err) {
      return jsonRes(503, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }

  function mintGrant(o: {
    target: NodePilotCallGrant['target']
    ownerDevice?: string
    device: string
    key: string
    prefixedKey: string
    session: string
    cwd: string
    profile: string
    profileFolder: string
    harness?: PilotHarness
  }): NodePilotCallGrant {
    sweep(false)
    const origin = o.session.toLowerCase()
    const device = ownerKey(o.ownerDevice)
    // Only fork UUIDs observed in system.init for this origin and calling device may be resumed in-place
    // (never the live origin session).
    const allowedSessions = new Set<string>()
    for (const [forkId, entry] of originForks) {
      if (entry.origin === origin && entry.device === device && forkId !== origin) {
        allowedSessions.add(forkId)
      }
    }
    const grantId = randomBytes(16).toString('base64url')
    const token = randomBytes(32).toString('base64url')
    const grant: NodePilotCallGrant = {
      id: grantId,
      token,
      target: o.target,
      ...(o.ownerDevice !== undefined && { ownerDevice: o.ownerDevice }),
      device: o.device,
      key: o.key,
      prefixedKey: o.prefixedKey,
      session: o.session,
      cwd: o.cwd,
      profile: o.profile,
      profileFolder: o.profileFolder,
      ...(o.harness && { harness: o.harness }),
      allowedSessions,
      runs: new Set(),
      expiresAt: Date.now() + grantTtlMs,
    }
    grants.set(grantId, grant)
    saveState()
    return grant
  }

  function mergedItems(): Item[] {
    const ownList = deps.ownItems?.() ?? []
    const remList = deps.remoteItems?.() ?? []
    return dropMovedCards([...ownList, ...remList], currentMasterId())
  }

  async function resolveOpenTarget(
    callingDevice: string | null,
    rawBody: unknown,
  ): Promise<
    | {
        kind: 'caller-local'
        session: string
        cwd: string
        harness?: PilotHarness
      }
    | {
        kind: 'resolved'
        target: NodePilotCallGrant['target']
        device: string
        key: string
        prefixedKey: string
        session: string
        cwd: string
        profile: string
        profileFolder: string
        harness?: PilotHarness
        foundItem?: Item | undefined
      }
    | { kind: 'error'; status: number; error: string }
  > {
    if (deps.cfg.mokupilot === false) return { kind: 'error', status: 409, error: t('mokupilot.err.off') }
    const parsed = parseOpenRequest(rawBody)
    if ('error' in parsed) return { kind: 'error', status: 400, error: parsed.error }
    const masterId = currentMasterId()
    const lower = parsed.session.toLowerCase()
    const isCallableSession = (i: Item): boolean =>
      !i.call && !i.day && pilotCallable(i) && String(i.session).toLowerCase() === lower

    const items = mergedItems()
    let target: NodePilotCallGrant['target'] | null = null
    let foundItem: Item | undefined
    let inferredHarness: PilotHarness | undefined

    if (parsed.device) {
      if (callingDevice && parsed.device === callingDevice) {
        const hit = items.find(i => i.device === callingDevice && isCallableSession(i))
        if (!hit) return { kind: 'error', status: 404, error: t('mokupilot.err.sessionNotFound') }
        const h = callHarnessOf(hit)
        return { kind: 'caller-local', session: parsed.session, cwd: hit.cwd || '', ...(h === 'agy' && { harness: h }) }
      }
      if (parsed.device === LOCAL || (masterId && parsed.device === masterId)) {
        target = { kind: 'local' }
        foundItem = items.find(i => !i.device && isCallableSession(i))
      } else {
        target = { kind: 'node', device: parsed.device }
        foundItem = items.find(i => i.device === parsed.device && isCallableSession(i))
      }
    } else {
      const hit = items.find(isCallableSession)
      if (hit) {
        if (callingDevice && hit.device === callingDevice) {
          const h = callHarnessOf(hit)
          return {
            kind: 'caller-local',
            session: parsed.session,
            cwd: hit.cwd || '',
            ...(h === 'agy' && { harness: h }),
          }
        }
        foundItem = hit
        target = hit.device ? { kind: 'node', device: hit.device } : { kind: 'local' }
      } else if (!callingDevice && deps.localPilotCall) {
        const localCheck = await deps.localPilotCall.check({
          session: parsed.session,
          cwd: parsed.cwd,
          profile: '',
          profileFolder: '',
        })
        if (localCheck.status === 200) {
          target = { kind: 'local' }
        } else if (localCheck.status === 404) {
          const agyCheck = await deps.localPilotCall.check({
            session: parsed.session,
            cwd: parsed.cwd,
            profile: '',
            profileFolder: '',
            harness: 'agy',
          })
          if (agyCheck.status === 200) {
            target = { kind: 'local' }
            inferredHarness = 'agy'
          }
        }
      }
    }

    if (!target || (callingDevice && !foundItem)) {
      return { kind: 'error', status: 404, error: t('mokupilot.err.sessionNotFound') }
    }

    if (callingDevice) {
      sweep()
      if (grantsForNode(callingDevice) >= maxGrantsPerNode) {
        return { kind: 'error', status: 429, error: 'too many active call grants for this device' }
      }
    }

    const itemHarness = foundItem ? callHarnessOf(foundItem) : null
    const harness: PilotHarness | undefined = itemHarness === 'agy' ? 'agy' : inferredHarness

    const probeReq = {
      session: parsed.session,
      cwd: callingDevice ? foundItem?.cwd || '' : parsed.cwd || foundItem?.cwd || '',
      profile: foundItem?.profile || '',
      profileFolder: foundItem?.profileFolder || '',
      ...(harness && { harness }),
    }

    // MokuPilot here runs the agent of a session here itself: no restart of the board touches it.
    if (callingDevice || target.kind === 'node') {
      const held = await heldByUpdate(target.kind === 'node' ? target.device : LOCAL, callingDevice ?? undefined)
      if (held) return { kind: 'error', status: 503, error: held }
    }

    if (target.kind === 'local') {
      if (!deps.localPilotCall) return { kind: 'error', status: 500, error: 'local pilot-call runner unavailable' }
      const check = await deps.localPilotCall.check(probeReq)
      const body = check.body as Record<string, unknown>
      if (check.status !== 200 || body.ok !== true || typeof body.cwd !== 'string' || !body.cwd) {
        return {
          kind: 'error',
          status: check.status,
          error: typeof body.error === 'string' ? body.error : t('mokupilot.err.sessionNotFound'),
        }
      }
      const profile = typeof body.profile === 'string' ? body.profile : probeReq.profile
      return {
        kind: 'resolved',
        target,
        device: masterId || LOCAL,
        key: foundItem?.key ?? parsed.session,
        prefixedKey: foundItem?.key ?? parsed.session,
        session: parsed.session,
        cwd: body.cwd,
        profile,
        profileFolder: probeReq.profileFolder,
        ...(harness && { harness }),
        foundItem,
      }
    }

    const check = await probeNode(target.device, probeReq)
    if (!check.ok) return { kind: 'error', status: check.status, error: check.error }
    const at = foundItem ? parseNodeKey(foundItem.key) : null
    const rawKey = at?.key ?? parsed.session
    const prefixedKey = foundItem?.key ?? `@${target.device}:${rawKey}`
    return {
      kind: 'resolved',
      target,
      device: target.device,
      key: rawKey,
      prefixedKey,
      session: parsed.session,
      cwd: check.cwd,
      profile: check.profile,
      profileFolder: probeReq.profileFolder,
      ...(harness && { harness }),
      foundItem,
    }
  }

  function teeInitEvents(grant: NodePilotCallGrant, res: Response, done: () => void): Response {
    if (!res.ok || !res.body) {
      done()
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
      })
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const MAX_PEEK_LINE = 2 * 1024 * 1024
    let lineBuf = ''
    let droppingLine = false
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
        if (next.done) {
          done()
          try {
            controller.close()
          } catch {}
          return
        }
        if (next.value) {
          const text = decoder.decode(next.value, { stream: true })
          const parts = text.split('\n')
          for (let i = 0; i < parts.length; i++) {
            const seg = parts[i] ?? ''
            if (!droppingLine) {
              if (lineBuf.length + seg.length > MAX_PEEK_LINE) {
                lineBuf = ''
                droppingLine = true
              } else {
                lineBuf += seg
              }
            }
            if (i < parts.length - 1) {
              if (!droppingLine && lineBuf) {
                const initSid = extractInitSessionId(lineBuf)
                if (initSid && initSid.toLowerCase() !== grant.session.toLowerCase()) {
                  const lower = initSid.toLowerCase()
                  const addedToGrant = !grant.allowedSessions.has(lower)
                  if (addedToGrant) grant.allowedSessions.add(lower)
                  if (grants.has(grant.id)) {
                    const recorded = recordOriginFork(lower, grant)
                    if (addedToGrant || recorded) saveState()
                  }
                }
              }
              lineBuf = ''
              droppingLine = false
            }
          }
          controller.enqueue(next.value)
        }
      },
      cancel() {
        done()
        return reader.cancel().catch(() => {})
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  /**
   * Whether a run of the grant is live. This board knows its own; of a node's, which outlive this
   * board's restart, the node's status says whether it runs any. A node of an older board does not
   * say: its runs count until the grant ends (MokuPilot's `end`, else `expiresAt`).
   */
  function live(grant: NodePilotCallGrant): boolean {
    if (!grant.runs.size) return false
    if (grant.target.kind === 'local') return !!deps.localPilotCall?.running().some(id => grant.runs.has(id))
    const calls = deps.links.link(grant.target.device)?.view().status?.calls
    return calls !== 0 || Date.now() - (grant.runAt ?? 0) < RUN_UNSEEN_MS
  }

  function closeGrantRuns(grant: NodePilotCallGrant, kill: boolean): Promise<unknown> {
    const closes = [...grant.runs].map(runId => {
      if (grant.target.kind === 'local') {
        try {
          deps.localPilotCall?.close(runId, { kill })
        } catch {}
        return Promise.resolve(null)
      }
      return forwardJson(grant.target.device, `/api/node/pilot-call/${runId}/close`, JSON.stringify({ kill })).catch(
        () => null,
      )
    })
    return Promise.all(closes)
  }

  return {
    async startForItem(item, viewer) {
      const at = parseNodeKey(item.key)
      const device = item.device || at?.device || ''
      if (!device || !at) return { ok: false, error: t('err.gone') }
      if (item.call || item.day) return { ok: false, error: t('err.noPane') }
      const h = callHarnessOf(item)
      if (!h) return { ok: false, error: t('mokupilot.err.notClaude') }
      const harness: PilotHarness | undefined = h === 'agy' ? 'agy' : undefined
      if (deps.cfg.mokupilot === false) return { ok: false, error: t('mokupilot.err.off') }

      const mode = mokupilotMode(deps.cfg.mokupilot)
      const decided = resolveMode(mode, viewer, mode === 'auto' && viewer ? own() : [])
      const where = {
        resolved: decided.resolved,
        why: decided.why,
        ...(decided.viewer && { viewer: decided.viewer }),
      }

      const held = await heldByUpdate(device)
      if (held) return { ok: false, error: held, ...where }
      const session = String(item.session)
      const probe = await probeNode(device, {
        session,
        cwd: item.cwd || '',
        profile: item.profile || '',
        profileFolder: item.profileFolder || '',
        ...(harness && { harness }),
      })
      if (!probe.ok) return { ok: false, error: probe.error, ...where }

      if (decided.resolved === 'link') {
        const url = callLink(item, probe.cwd)
        if (!url) return { ok: false, error: t('mokupilot.err.notClaude'), ...where }
        return { ok: true, state: 'link', url, ...where }
      }

      const grant = mintGrant({
        target: { kind: 'node', device },
        device,
        key: at.key,
        prefixedKey: item.key,
        session,
        cwd: probe.cwd,
        profile: probe.profile,
        profileFolder: item.profileFolder || '',
        ...(harness && { harness }),
      })

      const url = `http://127.0.0.1:${deps.port()}/api/mokupilot/node-call/${grant.id}`
      const started = await launch(deps.cfg, item, {
        viewer,
        own,
        nodeCall: {
          url,
          token: grant.token,
          device,
          parent: item.key,
          cwd: probe.cwd,
        },
      })
      if (!started.ok) {
        if (grants.delete(grant.id)) saveState()
        return started
      }
      deps.log(`pilot-call: launched MokuPilot for ${item.key} via grant ${grant.id.slice(0, 8)}`)
      return started
    },

    authorize(grantId, authHeader) {
      if (!isPilotCallId(grantId)) return null
      sweep()
      const grant = grants.get(grantId)
      if (!grant || grant.ownerDevice !== undefined) return null
      const m = /^Bearer\s+(\S+)$/i.exec((authHeader ?? '').trim())
      if (!m || !safeEqual(m[1] ?? '', grant.token)) return null
      return grant
    },

    authorizeForNode(callingDevice, grantId) {
      if (!bridgeEnabled(callingDevice)) return null
      if (!isPilotCallId(grantId)) return null
      sweep()
      const grant = grants.get(grantId)
      if (!grant || grant.ownerDevice !== callingDevice) return null
      return grant
    },

    bridgeEnabled,

    allowsCallParent(callingDevice, parentKey) {
      if (!bridgeEnabled(callingDevice)) return false
      const map = grantedParents.get(callingDevice)
      if (!map) return false
      const now = Date.now()
      const checkKey = (k: string): boolean => {
        const exp = map.get(k)
        if (exp === undefined) return false
        if (exp <= now) {
          map.delete(k)
          return false
        }
        return true
      }
      if (checkKey(parentKey)) return true
      const at = parseNodeKey(parentKey)
      const masterId = currentMasterId()
      if (at && masterId && at.device === masterId) {
        return checkKey(at.key)
      }
      return false
    },

    async openForNode(callingDevice, rawBody) {
      if (!bridgeEnabled(callingDevice)) {
        return { status: 403, body: { ok: false, error: t('mokupilot.err.bridgeOff') } }
      }
      const resolved = await resolveOpenTarget(callingDevice, rawBody)
      if (resolved.kind === 'error') {
        return { status: resolved.status, body: { ok: false, error: resolved.error } }
      }
      if (resolved.kind === 'caller-local') {
        return {
          status: 200,
          body: {
            ok: true,
            locality: 'local',
            session: resolved.session,
            ...(resolved.cwd && { cwd: resolved.cwd }),
            ...(resolved.harness && { harness: resolved.harness }),
          },
        }
      }
      sweep()
      if (grantsForNode(callingDevice) >= maxGrantsPerNode) {
        return { status: 429, body: { ok: false, error: 'too many active call grants for this device' } }
      }
      const grant = mintGrant({
        target: resolved.target,
        ownerDevice: callingDevice,
        device: resolved.device,
        key: resolved.key,
        prefixedKey: resolved.prefixedKey,
        session: resolved.session,
        cwd: resolved.cwd,
        profile: resolved.profile,
        profileFolder: resolved.profileFolder,
        ...(resolved.harness && { harness: resolved.harness }),
      })
      recordCallParent(callingDevice, grant.prefixedKey)
      saveState()
      deps.log(
        `pilot-call: opened bridge grant ${grant.id.slice(0, 8)} for node ${callingDevice} -> ${resolved.prefixedKey}`,
      )
      return {
        status: 200,
        body: {
          ok: true,
          locality: 'remote',
          grantId: grant.id,
          device: grant.device,
          parent: grant.prefixedKey,
          session: grant.session,
          cwd: grant.cwd,
          profile: grant.profile,
          ...(grant.harness && { harness: grant.harness }),
        },
      }
    },

    async openLocal(rawBody) {
      if (!bridgeEnabled(LOCAL)) {
        return jsonRes(403, { ok: false, error: t('mokupilot.err.bridgeOff') })
      }
      const resolved = await resolveOpenTarget(null, rawBody)
      if (resolved.kind === 'error') {
        return jsonRes(resolved.status, { ok: false, error: resolved.error })
      }
      if (resolved.kind === 'caller-local') {
        return jsonRes(200, {
          ok: true,
          locality: 'local',
          session: resolved.session,
          ...(resolved.harness && { harness: resolved.harness }),
        })
      }
      if (resolved.target.kind === 'local') {
        if (resolved.harness === 'agy') {
          return jsonRes(200, {
            ok: true,
            locality: 'local',
            session: resolved.session,
            cwd: resolved.cwd,
            profile: '',
            harness: 'agy',
          })
        }
        const set = deps.profiles?.()
        const env = deps.env ?? process.env
        const home = deps.home ?? homedir()
        const platform = deps.platform ?? process.platform
        const profItem = {
          profile: resolved.profile || resolved.foundItem?.profile || null,
          profileFolder: resolved.profileFolder,
        }
        const prof = set ? callProfileEnv(profItem, set, { env, home, platform }) : undefined
        if (set && prof === null) {
          return jsonRes(409, {
            ok: false,
            error: t('mokupilot.err.profileUnknown', { profile: profileLabel(profItem, set) }),
          })
        }
        return jsonRes(200, {
          ok: true,
          locality: 'local',
          session: resolved.session,
          cwd: resolved.cwd,
          profile: resolved.profile,
          ...(prof && { claudeConfigDir: prof.dir }),
        })
      }
      const grant = mintGrant({
        target: resolved.target,
        device: resolved.device,
        key: resolved.key,
        prefixedKey: resolved.prefixedKey,
        session: resolved.session,
        cwd: resolved.cwd,
        profile: resolved.profile,
        profileFolder: resolved.profileFolder,
        ...(resolved.harness && { harness: resolved.harness }),
      })
      const url = `http://127.0.0.1:${deps.port()}/api/mokupilot/node-call/${grant.id}`
      return jsonRes(200, {
        ok: true,
        locality: 'remote',
        url,
        token: grant.token,
        device: grant.device,
        parent: grant.prefixedKey,
        session: grant.session,
        cwd: grant.cwd,
        ...(grant.harness && { harness: grant.harness }),
      })
    },

    sessionsLocal() {
      if (!bridgeEnabled(LOCAL)) {
        return jsonRes(403, { ok: false, error: t('mokupilot.err.bridgeOff') })
      }
      return jsonRes(200, { ok: true, sessions: this.listSessions(), masterOnline: true })
    },

    listSessions() {
      const items = mergedItems()
      const out: PilotSessionSummary[] = []
      for (const it of items) {
        if (it.call || it.day) continue
        const h = callHarnessOf(it)
        if (!h) continue
        out.push({
          key: it.key,
          session: String(it.session),
          name: it.name,
          device: it.device ?? null,
          cwd: it.cwd,
          category: it.category,
          profile: it.profile ?? null,
          status: it.status,
          ...(h === 'agy' && { harness: h }),
        })
      }
      return out
    },

    revokeForNode(callingDevice) {
      let changed = grantedParents.delete(callingDevice)
      for (const [forkId, entry] of originForks) {
        if (entry.device === callingDevice) {
          originForks.delete(forkId)
          changed = true
        }
      }
      for (const [id, grant] of [...grants.entries()]) {
        if (grant.ownerDevice !== callingDevice) continue
        grants.delete(id)
        changed = true
        void closeGrantRuns(grant, true)
      }
      if (changed) saveState()
    },

    async startRun(grant, rawBody) {
      if (!isRecord(rawBody)) return jsonRes(400, { ok: false, error: 'invalid request body' })
      const fork = rawBody.fork !== false
      let session = grant.session
      if (!fork) {
        const requested = typeof rawBody.session === 'string' ? rawBody.session.trim() : ''
        if (!UUID.test(requested) || !grant.allowedSessions.has(requested.toLowerCase())) {
          return jsonRes(403, { ok: false, error: 'session not allowed for this call grant' })
        }
        session = requested
      }
      const forwarded = {
        session,
        cwd: grant.cwd,
        profile: grant.profile,
        profileFolder: grant.profileFolder,
        ...(typeof rawBody.model === 'string' && { model: rawBody.model }),
        ...(typeof rawBody.effort === 'string' && { effort: rawBody.effort }),
        fullAccess: rawBody.fullAccess === true,
        fork,
        ...(grant.harness && { harness: grant.harness }),
        ...(rawBody.mcp !== undefined && { mcp: rawBody.mcp }),
      }
      const held = await heldByUpdate(grant.target.kind === 'node' ? grant.target.device : LOCAL, grant.ownerDevice)
      if (held) return jsonRes(503, { ok: false, error: held })
      // Ended or revoked while it waited: as a request that comes with it now.
      if (!grants.has(grant.id)) return jsonRes(401, { ok: false, error: 'unauthorized' })
      // Nothing awaited since the look: an update that begins from here on sees the start (inCall, starting).
      starts.push(grant)
      try {
        if (grant.target.kind === 'local') {
          if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
          const ans = await deps.localPilotCall.start(forwarded)
          const body = ans.body as { ok?: unknown; id?: unknown }
          if (ans.status === 200 && body?.ok === true && isPilotCallId(body.id) && !grant.runs.has(body.id)) {
            grant.runs.add(body.id)
            grant.runAt = Date.now()
            if (grants.has(grant.id)) saveState()
          }
          return answerToResponse(ans)
        }
        // Without a limit a node that stopped answering would hold the updates for good. A run it did
        // start, its answer lost, has no reader there: the node closes it after 5 minutes.
        const res = await forwardJson(
          grant.target.device,
          '/api/node/pilot-call/start',
          JSON.stringify(forwarded),
          startTimeoutMs,
        )
        const text = await res.text()
        try {
          const parsed = JSON.parse(text) as { ok?: unknown; id?: unknown }
          if (res.ok && parsed.ok === true && isPilotCallId(parsed.id) && !grant.runs.has(parsed.id)) {
            grant.runs.add(parsed.id)
            grant.runAt = Date.now()
            if (grants.has(grant.id)) saveState()
          }
        } catch {}
        return new Response(text, {
          status: res.status,
          headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
        })
      } finally {
        starts.splice(starts.indexOf(grant), 1)
      }
    },

    async events(grant, runId, req) {
      if (!grant.runs.has(runId)) return jsonRes(404, { ok: false, error: 'run not found' })
      if (grant.target.kind === 'local') {
        if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
        const res = deps.localPilotCall.events(runId, req)
        return teeInitEvents(grant, res, () => {})
      }
      const device = grant.target.device
      const r = reach(device)
      if ('error' in r) return jsonRes(r.status, { ok: false, error: r.error })
      const ac = new AbortController()
      const end = (): void => ac.abort()
      req.signal.addEventListener('abort', end, { once: true })
      const offState = r.link.onState(s => {
        if (s.state !== 'online') end()
      })
      const offLinks = deps.links.onChange(id => {
        if (id === device && deps.links.link(id) !== r.link) end()
      })
      let finished = false
      const done = (): void => {
        if (finished) return
        finished = true
        offState()
        offLinks()
        req.signal.removeEventListener('abort', end)
      }
      try {
        const res = await r.link.fetch(`/api/node/pilot-call/${runId}/events`, { method: 'GET', signal: ac.signal })
        return teeInitEvents(grant, res, () => {
          end()
          done()
        })
      } catch (err) {
        done()
        return jsonRes(503, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },

    async runPost(grant, runId, action, rawBody) {
      if (!grant.runs.has(runId)) return jsonRes(404, { ok: false, error: 'run not found' })
      const execute = async (): Promise<Response> => {
        if (grant.target.kind === 'local') {
          if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
          const parsed = parseJsonBody(rawBody)
          if (!parsed.ok) return parsed.res
          if (action === 'stdin') return answerToResponse(deps.localPilotCall.stdin(runId, parsed.value))
          if (action === 'mcp-reply') return answerToResponse(deps.localPilotCall.mcpReply(runId, parsed.value))
          return answerToResponse(deps.localPilotCall.close(runId, parsed.value))
        }
        return forwardJson(grant.target.device, `/api/node/pilot-call/${runId}/${action}`, rawBody)
      }
      if (action === 'stdin') {
        const chainKey = `${grant.id}\u0000${runId}`
        const prev = stdinChains.get(chainKey) ?? Promise.resolve()
        const run = prev.then(execute, execute)
        const tail = run.then(
          () => {},
          () => {},
        )
        stdinChains.set(chainKey, tail)
        void tail.then(() => {
          if (stdinChains.get(chainKey) === tail) stdinChains.delete(chainKey)
        })
        return run
      }
      return execute()
    },

    async uploadFiles(grant, rawBody) {
      if (grant.target.kind === 'local') {
        if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
        const parsed = parseJsonBody(rawBody)
        if (!parsed.ok) return parsed.res
        return answerToResponse(deps.localPilotCall.uploadFiles(parsed.value))
      }
      return forwardJson(grant.target.device, '/api/node/pilot-call/files', rawBody)
    },

    async deliverReport(grant, rawBody) {
      if (!isRecord(rawBody)) return jsonRes(400, { ok: false, error: 'invalid report request' })
      const forwarded = {
        session: grant.session,
        report: rawBody.report,
        ...(typeof rawBody.reportId === 'string' && { reportId: rawBody.reportId }),
        ...(typeof rawBody.callId === 'string' && { callId: rawBody.callId }),
        ...(typeof rawBody.harness === 'string' && { harness: rawBody.harness }),
      }
      if (grant.target.kind === 'local') {
        if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
        return answerToResponse(await deps.localPilotCall.deliverReport(forwarded))
      }
      return forwardJson(grant.target.device, '/api/node/pilot-call/report', JSON.stringify(forwarded))
    },

    async deliverCallStart(grant, rawBody) {
      if (!isRecord(rawBody)) return jsonRes(400, { ok: false, error: 'invalid call-start request' })
      const forwarded = {
        session: grant.session,
        ...(typeof rawBody.fork === 'string' && { fork: rawBody.fork }),
        ...(typeof rawBody.title === 'string' && { title: rawBody.title }),
        start: rawBody.start,
        ...(typeof rawBody.callId === 'string' && { callId: rawBody.callId }),
        ...(typeof rawBody.harness === 'string' && { harness: rawBody.harness }),
      }
      if (grant.target.kind === 'local') {
        if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
        return answerToResponse(await deps.localPilotCall.deliverCallStart(forwarded))
      }
      return forwardJson(grant.target.device, '/api/node/pilot-call/call-start', JSON.stringify(forwarded))
    },

    async deliverCallEnd(grant, rawBody) {
      if (!isRecord(rawBody)) return jsonRes(400, { ok: false, error: 'invalid call-end request' })
      const forwarded = {
        session: grant.session,
        callId: rawBody.callId,
        ...(typeof rawBody.reason === 'string' && { reason: rawBody.reason }),
        ...(typeof rawBody.harness === 'string' && { harness: rawBody.harness }),
      }
      if (grant.target.kind === 'local') {
        if (!deps.localPilotCall) return jsonRes(500, { ok: false, error: 'local pilot-call runner unavailable' })
        return answerToResponse(await deps.localPilotCall.deliverCallEnd(forwarded))
      }
      return forwardJson(grant.target.device, '/api/node/pilot-call/call-end', JSON.stringify(forwarded))
    },

    async end(grant) {
      if (grants.delete(grant.id)) saveState()
      await closeGrantRuns(grant, false)
      return jsonRes(200, { ok: true })
    },

    inCall(device) {
      sweep()
      const touches = (g: NodePilotCallGrant): boolean =>
        g.ownerDevice === device || (g.target.kind === 'node' && g.target.device === device)
      return [...grants.values()].some(g => touches(g) && (starts.includes(g) || live(g)))
    },

    starting: () => starts.some(g => grants.has(g.id)),

    close() {
      for (const grant of [...grants.values()]) {
        void closeGrantRuns(grant, true)
      }
      grants.clear()
      grantedParents.clear()
      originForks.clear()
    },
  }
}
