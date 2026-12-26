// On-demand token spend service (#636): single-session spend for card detail and cross-lane
// aggregation across Claude, agy, Codex, and pi. Nothing runs until asked.
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { listArchive } from '../adapters/archive-store.ts'
import { allCards } from '../adapters/cards.ts'
import { cwdOf, projectCwd } from '../adapters/claude-home.ts'
import { dedicatedCodexHome } from '../adapters/codex-home.ts'
import { openDb } from '../adapters/db.ts'
import { isRecord } from '../adapters/json-store.ts'
import { knobMs } from '../adapters/pacing.ts'
import { readTranscriptSpend } from '../adapters/spend-reader.ts'
import { listEntries } from '../adapters/time-store.ts'
import { AGY_AGENT, isAgyItem } from '../core/agy.ts'
import { type ChainLink, type ChainLinkView, chainOf, earlierLinks } from '../core/card-chain.ts'
import { categoryFor } from '../core/categories.ts'
import { isCodexItem, isCodexSession } from '../core/codex.ts'
import { SPEND_STRINGS } from '../core/i18n/spend-strings.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { normDir } from '../core/launch/names.ts'
import { LOCAL, type NodesConfig } from '../core/nodes.ts'
import { isPiItem, piSessionCwd, piSessionId } from '../core/pi.ts'
import type { ProfileSet } from '../core/profiles.ts'
import {
  type AggregateSessionInput,
  addDays,
  aggregateSpend,
  type CardSpend,
  type DeviceSpendPart,
  type HourlySpend,
  isSpendReport,
  localZone,
  mergeSpendReports,
  type SessionSpend,
  SPEND_LONG_MS,
  SPEND_SHORT_MS,
  type SpendAgent,
  type SpendReport,
  spanLength,
  sumSpends,
} from '../core/spend.ts'
import { secondsOf, timeConfig, zoneOf } from '../core/time.ts'
import type { Card, Config, Item } from '../core/types.ts'
import type { Deps } from './deps.ts'
import type { NodeLinks } from './nodes/links.ts'

const DAY_MS = 86_400_000
const READ_CONCURRENCY = 8
export type SpendDeps = Pick<Deps, 'codex' | 'profiles' | 'homes'> & Partial<Pick<Deps, 'agy'>>

/** Time zone used to bucket spend into local days: configured time zone, else the computer's own. */
export function spendZone(cfg: Pick<Config, 'time'>): string {
  return timeConfig(cfg.time)?.zone ?? localZone()
}

/**
 * A card's spend for `GET /api/session/<key>`: its session's; for a card that followed its session
 * to other ids (#1118), the sum over its chain (#1119), with what that covers. Null for no spend.
 */
export async function sessionSpend(
  deps: SpendDeps & Pick<Deps, 'cfg'>,
  item: Item,
  opts: { zone?: string } = {},
): Promise<CardSpend | null> {
  const zone = opts.zone ?? spendZone(deps.cfg)
  if (item.chain && item.chain.length >= 2) return chainSpend(deps, item, item.chain, zone)
  const own = await ownSpend(deps, item, zone)
  return own && own.total.total > 0 ? own : null
}

/** The item's own session's spend, as its transcript or conversation says. */
async function ownSpend(deps: SpendDeps, item: Item, zone: string): Promise<SessionSpend | null> {
  let agent: SpendAgent
  let path: string | null = null
  if (isAgyItem(item)) {
    agent = 'agy'
    path = deps.agy?.conversationDbPath(item.session) ?? null
  } else if (isCodexItem(item)) {
    agent = 'codex'
    path = deps.codex.transcriptPath(item.session)
  } else if (isPiItem(item)) {
    agent = 'pi'
    path = item.session
  } else if (item.transcript) {
    agent = 'claude'
    path = item.transcript
  } else {
    return null
  }
  if (!path) return null
  const minAt = item.fork?.at && item.fork.at > 0 ? item.fork.at : undefined
  const read = await readTranscriptSpend(path, agent, { zone, ...(minAt !== undefined && { minAt }) })
  return read?.spend ?? null
}

/**
 * The sum over a card's chain: its own session and each earlier agy or Claude Code session
 * from its own file (a fork from where it forked, as its link's card says).
 * An earlier session is counted here only when it is this card's past by the rule the report goes
 * by (core/card-chain.ts earlierLinks): one with a card of its own again, or one another card has,
 * is counted there. `chain` says which went where. A session
 * the chain names twice counts once. A history the board rendered into a new Claude Code file holds
 * zero usage, which the parser skips: it is not counted twice.
 */
async function chainSpend(
  deps: SpendDeps,
  item: Item,
  view: readonly ChainLinkView[],
  zone: string,
): Promise<CardSpend | null> {
  // The card's own chain has what each session's card said of it (its fork); the item's shows less.
  // Without its card here, the item's chain stands for it.
  const cards = allCards()
  if (!chainOf(cards.get(item.key))) cards.set(item.key, { key: item.key, chain: [...view] })
  const links: readonly (ChainLinkView & Pick<ChainLink, 'card'>)[] = chainOf(cards.get(item.key)) ?? view
  const past = earlierLinks(cards)
  const parts: SessionSpend[] = []
  let agy = 0
  let elsewhere = 0
  // Not read: a file not there (Claude Code removes old ones), or a session of another agent.
  let missing = 0
  const own = await ownSpend(deps, item, zone)
  if (isAgyItem(item) && !own?.total.total) agy++
  else if (own) parts.push(own)
  else missing++
  const seen = new Set([item.session ?? item.key])
  for (const link of links) {
    if (seen.has(link.session)) continue
    seen.add(link.session)
    // shortcut: only card files say whose past a session is, so a live session with no card file
    // that another card names as its past counts on both sheets (the report keeps its own row), and
    // so may the past of a card whose file is gone, which its item's chain stands in for; give this
    // the board's items, as collectSpend has them, when such cards show up in practice.
    if (past.get(link.session)?.key !== item.key) {
      elsewhere++
      continue
    }
    if (link.provider !== CLAUDE_AGENT && link.provider !== AGY_AGENT) {
      missing++
      continue
    }
    const file =
      link.provider === AGY_AGENT ? deps.agy?.conversationDbPath(link.session) : claudeFile(deps, link, item.cwd)
    const forkAt = link.card?.forkAt
    const minAt = typeof forkAt === 'number' && forkAt > 0 ? forkAt : undefined
    const read = file
      ? await readTranscriptSpend(file, link.provider, { zone, ...(minAt !== undefined && { minAt }) })
      : null
    if (link.provider === AGY_AGENT && !read?.spend.total.total) agy++
    else if (read) parts.push(read.spend)
    else missing++
  }
  const spend = sumSpends(parts)
  return spend.total.total > 0
    ? { ...spend, chain: { sessions: seen.size, counted: parts.length, agy, missing, elsewhere } }
    : null
}

/** Each profile folder once: the one the board's env points to first. */
function profileDirs(profiles: ProfileSet): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const dir of [profiles.inheritedDir, ...profiles.list.map(p => p.dir)]) {
    const norm = normDir(dir)
    if (seen.has(norm)) continue
    seen.add(norm)
    dirs.push(dir)
  }
  return dirs
}

/**
 * A Claude Code session's file: in the folder of the profile its link names first, then in every
 * other profile's, as the board may have moved the session to another profile since (the report
 * finds it there too).
 */
function claudeFile(
  deps: Pick<Deps, 'profiles' | 'homes'>,
  link: Pick<ChainLink, 'session' | 'profile'>,
  cwd: string,
): string | null {
  const profiles = deps.profiles()
  const named = link.profile ? profiles.list.find(p => p.id === link.profile)?.dir : undefined
  const dirs = profileDirs(profiles)
  for (const d of named ? [named, ...dirs.filter(other => normDir(other) !== normDir(named))] : dirs) {
    const file = deps.homes.forDir(d).transcriptPath(link.session, cwd)
    if (file) return file
  }
  return null
}

export interface CollectSpendOptions {
  cfg: Config
  deps: SpendDeps
  signal?: AbortSignal
  /** Active and sleeping board items when called from the server; optional for CLI. */
  items?: readonly Item[]
  from: string
  to: string
  lane?: string | null
  zone?: string
  /** Optional roots for tests (defaults to real Codex and pi locations). */
  codexRoots?: readonly string[]
  piRoots?: readonly string[]
  /** Include `movedTo` hints for multi-device merge (#1003); omitted on single-machine reports. */
  includeMoved?: boolean
}

interface Candidate {
  key: string
  name: string
  lane: string
  agent: SpendAgent
  path: string
  profile?: string
  minAt?: number
  movedTo?: string
  /** The card it is an earlier session of (#1119). */
  card?: string
}

const MOVE_GRACE_MS = 5_000

/** Target device from `item.movedTo` or `card.moved.to`, ignored if transcript was modified after moving. */
function movedTargetOf(card: Card | undefined, itemMovedTo: string | undefined, mtimeMs?: number): string | undefined {
  if (typeof itemMovedTo === 'string' && itemMovedTo.trim()) return itemMovedTo.trim()
  const raw = card?.moved
  if (!isRecord(raw)) return undefined
  const to = typeof raw.to === 'string' ? raw.to.trim() : ''
  if (!to) return undefined
  if (
    typeof raw.at === 'number' &&
    Number.isFinite(raw.at) &&
    typeof mtimeMs === 'number' &&
    mtimeMs > raw.at + MOVE_GRACE_MS
  ) {
    return undefined
  }
  return to
}

async function piFirstLineCwd(file: string): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    fh = await open(file, 'r')
    const buf = Buffer.allocUnsafe(4096)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const nl = text.indexOf('\n')
    return piSessionCwd(nl >= 0 ? text.slice(0, nl) : text)
  } catch {
    return ''
  } finally {
    await fh?.close()
  }
}

function defaultCodexRoots(): string[] {
  const first = process.env.CODEX_HOME || join(homedir(), '.codex')
  const dedicated = dedicatedCodexHome()
  return dedicated && dedicated !== first ? [first, dedicated] : [first]
}

function defaultPiRoots(): string[] {
  const roots = [
    process.env.PI_CODING_AGENT_SESSION_DIR,
    join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions'),
  ].filter((x): x is string => !!x)
  return [...new Set(roots)]
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx] as T)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Scan active and past transcripts and board-owned agy conversations and aggregate
 * their token spend by session, lane, and local day.
 */
export async function collectSpend(opts: CollectSpendOptions): Promise<SpendReport> {
  const { cfg, deps, items = [], from, to, lane = null, signal } = opts
  signal?.throwIfAborted()
  async function safeDir(dir: string) {
    signal?.throwIfAborted()
    return readdir(dir, { withFileTypes: true }).catch(() => [])
  }
  const zone = opts.zone ?? spendZone(cfg)
  // Pad the mtime cutoff back by 1 day in UTC so no timezone offset skips a transcript written on `from`.
  const cutoffMs = Date.parse(`${addDays(from, -1)}T00:00:00Z`) - DAY_MS

  const seenPaths = new Set<string>()
  const seenIds = new Set<string>()
  const candidates: Candidate[] = []
  // Remember providers even when their last transcript predates the requested range.
  const seen = new Set<SpendAgent>()
  const remember = (agent?: string) => {
    if (agent === 'claude' || agent === 'agy' || agent === 'codex' || agent === 'pi') seen.add(agent)
  }

  const addCandidate = (c: Candidate): void => {
    const resolved = resolve(c.path)
    const pathKey = normDir(resolved)
    const idKey = c.agent === 'pi' ? normDir(c.key) : c.key
    if (seenPaths.has(pathKey) || seenIds.has(idKey)) return
    seenPaths.add(pathKey)
    seenIds.add(idKey)
    candidates.push({ ...c, path: resolved })
  }

  const cards = allCards()
  const cardsByNorm = new Map<string, ReturnType<typeof cards.get>>()
  for (const [k, v] of cards) cardsByNorm.set(normDir(k), v)
  // The sessions a card was before it followed its session to another id (#1118): counted into
  // that card's row, with its name and lane (#1119). No card with a chain: none.
  const earlier = earlierLinks(cards)
  for (const { link } of earlier.values()) remember(link.provider)
  const itemsByKey = new Map(items.map(item => [item.key, item]))
  const profiles = deps.profiles()
  const dirs = profileDirs(profiles)
  const profileOf = (path: string) =>
    profiles.list.find(p => normDir(path).startsWith(`${normDir(join(p.dir, 'projects'))}/`))?.id

  for (const item of items) {
    let agent: SpendAgent | null = null
    let path: string | null = null
    if (isAgyItem(item)) {
      agent = 'agy'
      path = deps.agy?.conversationDbPath(item.session) ?? null
    } else if (isCodexItem(item)) {
      agent = 'codex'
      path = deps.codex.transcriptPath(item.session)
    } else if (isPiItem(item)) {
      agent = 'pi'
      path = item.session
    } else if (item.transcript) {
      agent = 'claude'
      path = item.transcript
    }
    remember(agent ?? item.agent)
    if (!agent || !path) continue
    const card = cards.get(item.key) ?? (item.session ? cards.get(item.session) : undefined)
    const movedTo = opts.includeMoved && agent === 'claude' ? movedTargetOf(card, item.movedTo) : undefined
    const profile = agent === 'claude' ? item.profile || card?.profile || profileOf(path) : undefined
    addCandidate({
      key: item.key,
      name: item.name,
      lane: item.category || 'other',
      agent,
      path,
      ...(profile && { profile }),
      ...(item.fork?.at && item.fork.at > 0 && { minAt: item.fork.at }),
      ...(movedTo && { movedTo }),
    })
    if (item.session) seenIds.add(isPiItem(item) ? normDir(item.session) : item.session)
  }

  const archived = listArchive()
  const archivedBySession = new Map<string, (typeof archived)[number]>()
  const archivedByNorm = new Map<string, (typeof archived)[number]>()
  for (const rec of archived) {
    remember(rec.agent)
    if (rec.session && !archivedBySession.has(rec.session)) archivedBySession.set(rec.session, rec)
    if (rec.key && !archivedBySession.has(rec.key)) archivedBySession.set(rec.key, rec)
    if (rec.session) archivedByNorm.set(normDir(rec.session), rec)
    if (rec.key) archivedByNorm.set(normDir(rec.key), rec)
  }

  // The CLI has no live items. Only open conversations known to a card, its chain or the archive.
  if (deps.agy && (cards.size || archived.length)) {
    const root = join(deps.agy.root, 'conversations')
    for (const file of await safeDir(root)) {
      signal?.throwIfAborted()
      if (!file.isFile() || !file.name.endsWith('.db')) continue
      const key = file.name.slice(0, -3)
      if (seenIds.has(key)) continue
      const past = earlier.get(key)
      const card = past?.card ?? cards.get(key)
      const arch = archivedBySession.get(key)
      if (!card && arch?.agent !== AGY_AGENT) continue
      seen.add('agy')
      const path = deps.agy.conversationDbPath(key)
      if (!path) continue
      const main = await stat(path).catch(() => null)
      if (
        !main ||
        (main.mtimeMs < cutoffMs && ((await stat(`${path}-wal`).catch(() => null))?.mtimeMs ?? 0) < cutoffMs)
      )
        continue
      const head = past && itemsByKey.get(past.key)
      const minAt = past ? past.link.card?.forkAt : card?.forkAt
      addCandidate({
        key,
        path,
        agent: 'agy',
        name: head?.name || card?.name || arch?.name || '',
        lane: head?.category || card?.category || arch?.category || 'other',
        ...(minAt && { minAt }),
        ...(past && { card: past.key }),
      })
    }
  }

  const live = deps.homes.liveSessions(dirs)

  // Claude projects: <profileDir>/projects/<encoded>/<sessionId>.jsonl
  for (const dir of dirs) {
    const projectsDir = join(dir, 'projects')
    for (const proj of await safeDir(projectsDir)) {
      if (!proj.isDirectory()) continue
      const projDir = join(projectsDir, proj.name)
      for (const file of await safeDir(projDir)) {
        signal?.throwIfAborted()
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
        const sessionId = file.name.slice(0, -6)
        if (!sessionId || seenIds.has(sessionId)) continue
        seen.add('claude')
        const full = join(projDir, file.name)
        const st = await stat(full).catch(() => null)
        if (!st?.isFile() || st.size === 0 || st.mtimeMs < cutoffMs) continue
        const past = earlier.get(sessionId)
        const card = past?.card ?? cards.get(sessionId)
        const head = past && itemsByKey.get(past.key)
        const arch = archivedBySession.get(sessionId)
        const reg = live.get(sessionId)?.session
        let sessionLane = head?.category || card?.category || arch?.category || ''
        if (!sessionLane) {
          const cwd = reg?.cwd || arch?.cwd || (await projectCwd(full))
          sessionLane = (cwd && categoryFor(cfg, cwd)) || 'other'
        }
        const name = head?.name || card?.name || reg?.name || arch?.name || ''
        // An earlier session forked where its own card said, not where the card's session now did.
        const forkAt = past ? past.link.card?.forkAt : card?.forkAt
        const minAt = typeof forkAt === 'number' && forkAt > 0 ? forkAt : undefined
        const movedTo = opts.includeMoved ? movedTargetOf(card, undefined, st.mtimeMs) : undefined
        const profile =
          (past ? past.link.profile || past.link.card?.profile : card?.profile) || arch?.profile || profileOf(full)
        addCandidate({
          key: sessionId,
          name,
          lane: sessionLane,
          agent: 'claude',
          path: full,
          ...(profile && { profile }),
          ...(minAt !== undefined && { minAt }),
          ...(movedTo && { movedTo }),
          ...(past && { card: past.key }),
        })
      }
    }
  }

  // Codex rollouts: <root>/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl
  const codexRoots = opts.codexRoots ?? defaultCodexRoots()
  for (const root of codexRoots) {
    const sessionsDir = join(root, 'sessions')
    for (const yr of await safeDir(sessionsDir)) {
      if (!yr.isDirectory() || !/^\d{4}$/.test(yr.name)) continue
      const yrDir = join(sessionsDir, yr.name)
      for (const mo of await safeDir(yrDir)) {
        if (!mo.isDirectory() || !/^\d{2}$/.test(mo.name)) continue
        const moDir = join(yrDir, mo.name)
        for (const dy of await safeDir(moDir)) {
          if (!dy.isDirectory() || !/^\d{2}$/.test(dy.name)) continue
          const dyDir = join(moDir, dy.name)
          for (const file of await safeDir(dyDir)) {
            signal?.throwIfAborted()
            if (!file.isFile() || !file.name.startsWith('rollout-') || !file.name.endsWith('.jsonl')) continue
            const id = file.name.slice(-42, -6).toLowerCase()
            if (!isCodexSession(id) || seenIds.has(id)) continue
            seen.add('codex')
            const full = join(dyDir, file.name)
            const st = await stat(full).catch(() => null)
            if (!st?.isFile() || st.size === 0 || st.mtimeMs < cutoffMs) continue
            const card = cards.get(id)
            const arch = archivedBySession.get(id)
            let sessionLane = card?.category || arch?.category || ''
            if (!sessionLane) {
              const cwd = arch?.cwd || (await cwdOf(full)) || ''
              sessionLane = (cwd && categoryFor(cfg, cwd)) || 'other'
            }
            const name = card?.name || arch?.name || id.slice(0, 8)
            addCandidate({ key: id, name, lane: sessionLane, agent: 'codex', path: full })
          }
        }
      }
    }
  }

  // pi sessions: <root>/*.jsonl or <root>/<proj>/*.jsonl
  const piRoots = opts.piRoots ?? defaultPiRoots()
  const inspectPiFile = async (full: string): Promise<void> => {
    signal?.throwIfAborted()
    seen.add('pi')
    const resolved = resolve(full)
    const normRes = normDir(resolved)
    const normFull = normDir(full)
    if (seenPaths.has(normRes) || seenIds.has(normRes) || seenIds.has(normFull)) return
    const st = await stat(full).catch(() => null)
    if (!st?.isFile() || st.size === 0 || st.mtimeMs < cutoffMs) return
    const card = cards.get(full) ?? cards.get(resolved) ?? cardsByNorm.get(normRes) ?? cardsByNorm.get(normFull)
    const arch =
      archivedBySession.get(full) ??
      archivedBySession.get(resolved) ??
      archivedByNorm.get(normRes) ??
      archivedByNorm.get(normFull)
    let sessionLane = card?.category || arch?.category || ''
    if (!sessionLane) {
      const cwd = arch?.cwd || (await piFirstLineCwd(full))
      sessionLane = (cwd && categoryFor(cfg, cwd)) || 'other'
    }
    const name = card?.name || arch?.name || ''
    addCandidate({ key: full, name, lane: sessionLane, agent: 'pi', path: full })
  }

  for (const root of piRoots) {
    for (const entry of await safeDir(root)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        await inspectPiFile(join(root, entry.name))
      } else if (entry.isDirectory()) {
        const sub = join(root, entry.name)
        for (const file of await safeDir(sub)) {
          if (file.isFile() && file.name.endsWith('.jsonl')) await inspectPiFile(join(sub, file.name))
        }
      }
    }
  }

  const readSessions = await mapConcurrent(
    candidates,
    READ_CONCURRENCY,
    async (c): Promise<AggregateSessionInput | null> => {
      // Finish the current file so its cached parser stays usable.
      signal?.throwIfAborted()
      const read = await readTranscriptSpend(c.path, c.agent, {
        zone,
        ...(c.minAt !== undefined && { minAt: c.minAt }),
      })
      if (!read || (!read.spend.total.total && !read.spend.missingModels?.length)) return null
      const fallbackName = c.agent === 'pi' ? piSessionId(c.path).slice(0, 8) || c.key : c.key.slice(0, 8)
      const name = c.name || read.title || fallbackName
      const profile = c.profile || read.profile
      return {
        key: c.key,
        name,
        lane: c.lane,
        agent: c.agent,
        spend: read.spend,
        ...(profile && { profile }),
        ...(c.movedTo && { movedTo: c.movedTo }),
        ...(c.card && { card: c.card }),
      }
    },
  )

  signal?.throwIfAborted()
  const report = aggregateSpend({
    from,
    to,
    zone,
    lane,
    seen,
    forMerge: !!opts.includeMoved,
    sessions: readSessions.filter((s): s is AggregateSessionInput => s !== null),
  })
  return opts.includeMoved ? report : withHours(report, cfg)
}

/** Match board time once, on the reporting board, after device deduplication. Use the same
 * unrounded seconds and excluded tags as board time. Never divide a partial price by a full day. */
function withHours(report: SpendReport, cfg: Config): SpendReport {
  const conf = timeConfig(cfg.time)
  if (!conf || conf.problems.length || !report.sessions.length) return report
  // Only actual token usage can make a lane-day unpriced. A model name alone costs nothing.
  const costs = new Map(report.breakdown?.lanes.map(l => [l.name, l.byDay]))
  const matched = new Map<string, HourlySpend>()
  try {
    const db = openDb({ create: false })
    if (!db) return report
    try {
      for (const e of listEntries(db, { from: report.from, to: report.to })) {
        if (zoneOf(conf, e.client) !== report.zone || e.tags.some(tag => conf.excludeTags.includes(tag))) continue
        const key = e.date + e.client
        const period = costs.get(e.client)?.[e.date]
        const seconds = secondsOf(e)
        if (period?.usd == null || period.partial || seconds <= 0) continue
        const usd = period.usd
        const sum = (matched.get(key)?.seconds ?? 0) + seconds
        matched.set(key, {
          lane: e.client,
          day: e.date,
          seconds: sum,
          estimateUsd: usd,
          estimateUsdPerHour: (usd * 3600) / sum,
        })
      }
    } finally {
      db.close()
    }
  } catch {
    // A missing or unreadable time store must not prevent a token report.
    return report
  }
  return matched.size ? { ...report, hourly: [...matched.values()] } : report
}

export interface SpendNodesSource {
  conf: NodesConfig
  links: Pick<NodeLinks, 'link'>
}

export interface CollectBoardSpendOptions extends CollectSpendOptions {
  nodes?: SpendNodesSource | null
  nodeTimeoutMs?: number
}

export function nodeSpendTimeoutMs(days: number): number {
  return days > 7 ? SPEND_LONG_MS.node : SPEND_SHORT_MS.node
}

async function fetchNodeSpend(
  id: string,
  title: string,
  nodes: SpendNodesSource,
  nodePath: string,
  days: number,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<DeviceSpendPart> {
  const link = nodes.links.link(id)
  if (!link) return { id, title, status: 'offline' }
  const st = link.state()
  if (st.state === 'refused' && st.reason === 'api') return { id, title, status: 'old' }
  if (st.state !== 'online') return { id, title, status: 'offline' }

  const ac = new AbortController()
  let timedOut = false
  const onCallerAbort = (): void => ac.abort()
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
  if (callerSignal?.aborted) ac.abort()
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, timeoutMs)

  try {
    const res = await link.fetch(nodePath, { method: 'GET', signal: ac.signal })
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {})
      return { id, title, status: 'old' }
    }
    if (res.status === 503) {
      await res.body?.cancel().catch(() => {})
      return { id, title, status: 'offline' }
    }
    if (res.status === 400) {
      const body: unknown = await res.json().catch(() => null)
      ac.signal.throwIfAborted()
      const message = isRecord(body) ? (body.message ?? body.error) : null
      // Older versions have no advertised limit and return the generic query error over six weeks.
      const { status, sameCommit } = link.view()
      const legacy = status && status.spendMaxDays === undefined && sameCommit === false
      const usage = Object.values(SPEND_STRINGS).some(strings => strings['spend.err.usage'] === message)
      if (days > 42 && (status?.spendMaxDays === 42 || (legacy && usage))) {
        return { id, title, status: 'old', detail: 'range' }
      }
      // The CLI prints the remote message on a single line.
      const detail =
        typeof message === 'string'
          ? message
              .replace(/\p{Cc}+/gu, ' ')
              .trim()
              .slice(0, 256)
          : ''
      return { id, title, status: 'error', detail: detail || 'HTTP 400' }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return { id, title, status: 'error', detail: `HTTP ${res.status}` }
    }
    const body: unknown = await res.json().catch(() => null)
    ac.signal.throwIfAborted()
    if (!isSpendReport(body)) return { id, title, status: 'error', detail: 'invalid response' }
    return { id, title, status: 'ok', report: body }
  } catch {
    if (timedOut) return { id, title, status: 'error', detail: 'timeout' }
    if (callerSignal?.aborted) return { id, title, status: 'error', detail: 'aborted' }
    if (link.state().state !== 'online') return { id, title, status: 'offline' }
    return { id, title, status: 'error', detail: 'unreachable' }
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * Collect spend across this board and every configured online node when running as a master (#1003);
 * single-machine boards and boards with no remote devices return the plain local SpendReport.
 */
export async function collectBoardSpend(opts: CollectBoardSpendOptions): Promise<SpendReport> {
  const conf = opts.nodes?.conf ?? null
  const remoteIds = conf
    ? conf.order.filter(id => id !== LOCAL && !!conf.devices[id]?.link && !conf.devices[id]?.revoked)
    : []
  if (!conf || !opts.nodes || remoteIds.length === 0) return collectSpend(opts)

  const zone = opts.zone ?? spendZone(opts.cfg)
  const lane = opts.lane ?? null
  const params = new URLSearchParams({ from: opts.from, to: opts.to, zone, local: '1', moved: '1' })
  if (lane) params.set('lane', lane)
  const nodePath = `/api/spend?${params.toString()}`
  const days = spanLength(opts.from, opts.to)
  const timeoutMs = opts.nodeTimeoutMs ?? knobMs('BOARD_NODE_SPEND_MS', nodeSpendTimeoutMs(days))
  const nodes = opts.nodes

  const [localReport, remoteParts] = await Promise.all([
    collectSpend({ ...opts, zone, lane, includeMoved: true }),
    Promise.all(
      remoteIds.map(id =>
        fetchNodeSpend(id, conf.devices[id]?.title || id, nodes, nodePath, days, timeoutMs, opts.signal),
      ),
    ),
  ])

  const remoteById = new Map(remoteParts.map(p => [p.id, p]))
  const localPart: DeviceSpendPart = {
    id: conf.id,
    title: conf.devices[LOCAL]?.title || conf.id,
    local: true,
    status: 'ok',
    report: localReport,
  }
  const parts: DeviceSpendPart[] = []
  let sawLocal = false
  for (const id of conf.order) {
    if (id === LOCAL) {
      parts.push(localPart)
      sawLocal = true
    } else {
      const rp = remoteById.get(id)
      if (rp) parts.push(rp)
    }
  }
  if (!sawLocal) parts.unshift(localPart)

  const report = mergeSpendReports({
    from: opts.from,
    to: opts.to,
    zone,
    lane,
    parts,
    masterId: conf.id,
  })
  return parts.every(p => p.status === 'ok') ? withHours(report, opts.cfg) : report
}
