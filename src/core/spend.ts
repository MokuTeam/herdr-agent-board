// Token spend per session and per lane, by local day (#636).
// Pure: no node: imports, shared by the server, CLI, and web UI.
import { parseNodeKey } from './node-key.ts'
import { addDays, dateIn, isDate, knownZone, localZone, spanLength } from './time.ts'

export { addDays, dateIn, isDate, knownZone, localZone, spanLength }

export type SpendAgent = 'claude' | 'codex' | 'pi'

export interface SpendCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  responses: number
}

export interface SessionSpend {
  total: SpendCounts
  byDay: Record<string, SpendCounts>
}

/**
 * What a card's spend covers when the card followed its session to other ids (#1118, #1119): its
 * native sessions, the ones whose files were read, the agy ones, which have no spend yet (#1152),
 * the ones not read (no file of theirs here, or a session of another agent), and the ones counted
 * on another card (one with a card of its own again, or another card's past: core/card-chain.ts
 * earlierLinks). The last four add up to the first.
 */
export interface ChainSpendCover {
  sessions: number
  counted: number
  agy: number
  missing: number
  elsewhere: number
}

/** A card's spend: its session's, or its chain's summed, with what that covers. */
export interface CardSpend extends SessionSpend {
  /** Only for a card with a chain of two sessions or more. */
  chain?: ChainSpendCover
}

export interface SpendSessionRow {
  key: string
  name: string
  lane: string
  agent: SpendAgent
  counts: SpendCounts
  byDay: Record<string, SpendCounts>
  /** Device id in a multi-device report (#1003); omitted on single-machine reports. */
  device?: string
  /** Target device id from card.moved.to (#1003), stripped when merged across devices. */
  movedTo?: string
}

export interface SpendLaneRow {
  lane: string
  counts: SpendCounts
  byDay: Record<string, SpendCounts>
  sessions: number
}

export interface SpendDayRow {
  day: string
  counts: SpendCounts
  byLane: Record<string, SpendCounts>
}

export type SpendDeviceStatus = 'ok' | 'offline' | 'old' | 'error'

export interface SpendDeviceRow {
  id: string
  title: string
  status: SpendDeviceStatus
  counts?: SpendCounts
  sessions?: number
  detail?: string
}

export interface DeviceSpendPart {
  id: string
  title: string
  local?: boolean
  status: SpendDeviceStatus
  report?: SpendReport
  detail?: string
}

export interface SpendReport {
  from: string
  to: string
  zone: string
  lane: string | null
  total: SpendCounts
  lanes: SpendLaneRow[]
  days: SpendDayRow[]
  sessions: SpendSessionRow[]
  /** Per-device breakdown when the board has configured remote devices (#1003). */
  devices?: SpendDeviceRow[]
  /** Set on a node when master could not be reached and CLI fell back to local transcripts (#1003). */
  localOnly?: true
  localNote?: string
}

export interface SpendParseOptions {
  zone?: string
  fallbackDay?: string
  minAt?: number
}

export interface SpendParser {
  feed(line: string): void
  result(): SessionSpend
  title(): string
}

export const MAX_SPEND_DAYS = 42

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)

/**
 * The advisor's tokens in one Claude response (#1110, Claude Code's advisor tool): the API leaves
 * them out of the top-level `usage` counts and lists each consultation in `usage.iterations` as
 * `type: "advisor_message"`. Zero for a response without one.
 */
function advisorTokens(iterations: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  if (!Array.isArray(iterations)) return sum
  for (const it of iterations) {
    const r = rec(it)
    if (r?.type !== 'advisor_message') continue
    sum.input += nonNegInt(r.input_tokens)
    sum.output += nonNegInt(r.output_tokens)
    sum.cacheRead += nonNegInt(r.cache_read_input_tokens)
    sum.cacheWrite += nonNegInt(r.cache_creation_input_tokens)
  }
  return sum
}

function parseLine(line: string): Rec | null {
  try {
    return rec(JSON.parse(line))
  } catch {
    return null
  }
}

export function emptyCounts(): SpendCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 }
}

export function cloneCounts(c: SpendCounts): SpendCounts {
  return {
    input: c.input,
    output: c.output,
    cacheRead: c.cacheRead,
    cacheWrite: c.cacheWrite,
    total: c.total,
    responses: c.responses,
  }
}

export function addCounts(target: SpendCounts, delta: Partial<SpendCounts>): void {
  target.input += delta.input ?? 0
  target.output += delta.output ?? 0
  target.cacheRead += delta.cacheRead ?? 0
  target.cacheWrite += delta.cacheWrite ?? 0
  target.responses += delta.responses ?? 0
  target.total = target.input + target.output + target.cacheRead + target.cacheWrite
}

/** Compact token formatting: 0, 640, 1.5k, 42k, 1.2M, 120M, 1.5B. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 999_500) {
    if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
    return `${Math.round(n / 1000)}k`
  }
  if (n < 999_500_000) {
    if (n < 100_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    return `${Math.round(n / 1_000_000)}M`
  }
  return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`
}

interface TokenEntry {
  day: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function bucketOf(map: Record<string, SpendCounts>, key: string): SpendCounts {
  if (Object.hasOwn(map, key) && map[key]) return map[key]
  const b = emptyCounts()
  map[key] = b
  return b
}

/** Several sessions' spend as one (#1119): their counts and their days added up. */
export function sumSpends(spends: readonly SessionSpend[]): SessionSpend {
  const total = emptyCounts()
  const byDay: Record<string, SpendCounts> = {}
  for (const s of spends) {
    addCounts(total, s.total)
    for (const [d, c] of Object.entries(s.byDay)) addCounts(bucketOf(byDay, d), c)
  }
  return { total, byDay }
}

function summarizeEntries(entries: Iterable<TokenEntry>): SessionSpend {
  const total = emptyCounts()
  const byDay: Record<string, SpendCounts> = {}
  for (const e of entries) {
    const sum = e.input + e.output + e.cacheRead + e.cacheWrite
    if (sum <= 0) continue
    const delta: Partial<SpendCounts> = {
      input: e.input,
      output: e.output,
      cacheRead: e.cacheRead,
      cacheWrite: e.cacheWrite,
      responses: 1,
    }
    addCounts(total, delta)
    if (e.day) addCounts(bucketOf(byDay, e.day), delta)
  }
  return { total, byDay }
}

/**
 * Streaming parser for Claude Code transcripts.
 * Each response is deduplicated by message.id -> requestId -> uuid -> line index, taking max
 * counts across streaming chunks so each response is counted once.
 */
export function createClaudeSpendParser(opts: SpendParseOptions = {}): SpendParser {
  const zone = opts.zone || localZone()
  const fallbackDay = opts.fallbackDay ?? ''
  const minAt = opts.minAt ?? 0
  const byResponse = new Map<string, TokenEntry>()
  let lineIndex = 0
  let aiTitle = ''

  return {
    feed(line: string) {
      const idx = lineIndex++
      if (!line) return
      if (line.includes('"type":"ai-title"') || line.includes('"aiTitle"')) {
        const o = parseLine(line)
        if (o?.type === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle.trim()) {
          aiTitle = o.aiTitle.trim()
        }
        if (!line.includes('"assistant"')) return
      }
      if (!line.includes('"assistant"') || !line.includes('"usage"')) return
      const o = parseLine(line)
      if (o?.type !== 'assistant' || o.isSidechain) return
      const message = rec(o.message)
      if (!message || message.model === '<synthetic>') return
      const u = rec(message.usage)
      if (!u) return
      const advisor = advisorTokens(u.iterations)
      const input = nonNegInt(u.input_tokens) + advisor.input
      const output = nonNegInt(u.output_tokens) + advisor.output
      const cacheRead = nonNegInt(u.cache_read_input_tokens) + advisor.cacheRead
      const cacheWrite = nonNegInt(u.cache_creation_input_tokens) + advisor.cacheWrite
      if (input + output + cacheRead + cacheWrite <= 0) return

      const at = Date.parse(str(o.timestamp))
      if (minAt > 0 && Number.isFinite(at) && at < minAt) return
      const day = Number.isFinite(at) ? dateIn(at, zone) : fallbackDay
      const key = str(message.id) || str(o.requestId) || str(o.uuid) || `line:${idx}`
      const prev = byResponse.get(key)
      if (prev) {
        prev.day ||= day
        prev.input = Math.max(prev.input, input)
        prev.output = Math.max(prev.output, output)
        prev.cacheRead = Math.max(prev.cacheRead, cacheRead)
        prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
      } else {
        byResponse.set(key, { day, input, output, cacheRead, cacheWrite })
      }
    },
    result() {
      return summarizeEntries(byResponse.values())
    },
    title() {
      return aiTitle
    },
  }
}

interface CodexTotal {
  input: number
  cached: number
  output: number
}

function fromCodexUsage(u: Rec): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  const inTotal = nonNegInt(u.input_tokens)
  const cached = nonNegInt(u.cached_input_tokens)
  const output = nonNegInt(u.output_tokens)
  // OpenAI reports cached_input_tokens as a subset of input_tokens: subtract to avoid double counting.
  return { input: Math.max(0, inTotal - cached), output, cacheRead: cached, cacheWrite: 0 }
}

/**
 * Streaming parser for Codex rollout JSONL files.
 * Reads `event_msg` `token_count` records, computes deltas from cumulative `total_token_usage`
 * without double-counting duplicate `token_count` events or `cached_input_tokens`.
 */
export function createCodexSpendParser(opts: SpendParseOptions = {}): SpendParser {
  const zone = opts.zone || localZone()
  const fallbackDay = opts.fallbackDay ?? ''
  const minAt = opts.minAt ?? 0
  const total = emptyCounts()
  const byDay: Record<string, SpendCounts> = {}
  let prevTotal: CodexTotal | null = null

  return {
    feed(line: string) {
      if (!line?.includes('"token_count"')) return
      const entry = parseLine(line)
      const item = rec(entry?.payload)
      if (entry?.type !== 'event_msg' || item?.type !== 'token_count') return
      const info = rec(item.info)
      if (!info) return
      const tot = rec(info.total_token_usage)
      const last = rec(info.last_token_usage)

      let delta: { input: number; output: number; cacheRead: number; cacheWrite: number }
      if (tot) {
        const cur: CodexTotal = {
          input: nonNegInt(tot.input_tokens),
          cached: nonNegInt(tot.cached_input_tokens),
          output: nonNegInt(tot.output_tokens),
        }
        if (prevTotal) {
          if (cur.input === prevTotal.input && cur.cached === prevTotal.cached && cur.output === prevTotal.output) {
            return
          }
          if (cur.input >= prevTotal.input && cur.cached >= prevTotal.cached && cur.output >= prevTotal.output) {
            const dInTotal = cur.input - prevTotal.input
            const dCached = cur.cached - prevTotal.cached
            const dOut = cur.output - prevTotal.output
            prevTotal = cur
            delta = { input: Math.max(0, dInTotal - dCached), output: dOut, cacheRead: dCached, cacheWrite: 0 }
          } else {
            // Counter reset within the rollout: take last_token_usage if available, else current total.
            prevTotal = cur
            delta = fromCodexUsage(last ?? tot)
          }
        } else {
          prevTotal = cur
          delta = fromCodexUsage(tot)
        }
      } else if (last) {
        delta = fromCodexUsage(last)
      } else {
        return
      }

      const at = Date.parse(str(entry.timestamp))
      if (minAt > 0 && Number.isFinite(at) && at < minAt) return
      if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) return

      const day = Number.isFinite(at) ? dateIn(at, zone) : fallbackDay
      const add: Partial<SpendCounts> = { ...delta, responses: 1 }
      addCounts(total, add)
      if (day) addCounts(bucketOf(byDay, day), add)
    },
    result() {
      const clonedByDay: Record<string, SpendCounts> = {}
      for (const [d, c] of Object.entries(byDay)) clonedByDay[d] = cloneCounts(c)
      return { total: cloneCounts(total), byDay: clonedByDay }
    },
    title() {
      return ''
    },
  }
}

/**
 * Streaming parser for pi session JSONL files.
 * Counts assistant `message` entries with `usage` (`input`, `output`, `cacheRead`, `cacheWrite`).
 */
export function createPiSpendParser(opts: SpendParseOptions = {}): SpendParser {
  const zone = opts.zone || localZone()
  const fallbackDay = opts.fallbackDay ?? ''
  const minAt = opts.minAt ?? 0
  const byResponse = new Map<string, TokenEntry>()
  let lineIndex = 0
  let sessionName = ''

  return {
    feed(line: string) {
      const idx = lineIndex++
      if (!line) return
      if (line.includes('"session_info"')) {
        const o = parseLine(line)
        if (o?.type === 'session_info' && typeof o.name === 'string') sessionName = o.name.trim()
        if (!line.includes('"assistant"')) return
      }
      if (!line.includes('"assistant"') || !line.includes('"usage"')) return
      const o = parseLine(line)
      if (o?.type !== 'message') return
      const message = rec(o.message)
      if (message?.role !== 'assistant') return
      const u = rec(message.usage)
      if (!u) return
      const input = nonNegInt(u.input)
      const output = nonNegInt(u.output)
      const cacheRead = nonNegInt(u.cacheRead)
      const cacheWrite = nonNegInt(u.cacheWrite)
      if (input + output + cacheRead + cacheWrite <= 0) return

      const msgAt = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0
      const at = msgAt > 0 ? msgAt : Date.parse(str(o.timestamp))
      if (minAt > 0 && Number.isFinite(at) && at < minAt) return
      const day = Number.isFinite(at) ? dateIn(at, zone) : fallbackDay
      const key = str(o.id) || `line:${idx}`
      const prev = byResponse.get(key)
      if (prev) {
        prev.day ||= day
        prev.input = Math.max(prev.input, input)
        prev.output = Math.max(prev.output, output)
        prev.cacheRead = Math.max(prev.cacheRead, cacheRead)
        prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
      } else {
        byResponse.set(key, { day, input, output, cacheRead, cacheWrite })
      }
    },
    result() {
      return summarizeEntries(byResponse.values())
    },
    title() {
      return sessionName
    },
  }
}

export function createSpendParser(agent: SpendAgent, opts?: SpendParseOptions): SpendParser {
  if (agent === 'codex') return createCodexSpendParser(opts)
  if (agent === 'pi') return createPiSpendParser(opts)
  return createClaudeSpendParser(opts)
}

export function parseClaudeSpend(lines: readonly string[], opts?: SpendParseOptions): SessionSpend {
  const p = createClaudeSpendParser(opts)
  for (const line of lines) p.feed(line)
  return p.result()
}

export function parseCodexSpend(lines: readonly string[], opts?: SpendParseOptions): SessionSpend {
  const p = createCodexSpendParser(opts)
  for (const line of lines) p.feed(line)
  return p.result()
}

export function parsePiSpend(lines: readonly string[], opts?: SpendParseOptions): SessionSpend {
  const p = createPiSpendParser(opts)
  for (const line of lines) p.feed(line)
  return p.result()
}

export interface AggregateSessionInput {
  key: string
  name: string
  lane: string
  agent: SpendAgent
  spend: SessionSpend
  movedTo?: string
  /** The key of the card this session was before the card followed its session to another id (#1119): counted into that card's row. */
  card?: string
}

function sliceByDay(
  byDayInput: Readonly<Record<string, SpendCounts>>,
  from: string,
  to: string,
): { counts: SpendCounts; byDay: Record<string, SpendCounts> } {
  const counts = emptyCounts()
  const byDay: Record<string, SpendCounts> = {}
  for (const [d, c] of Object.entries(byDayInput)) {
    if (d < from || d > to || c.total <= 0) continue
    byDay[d] = cloneCounts(c)
    addCounts(counts, c)
  }
  return { counts, byDay }
}

function buildReportFromRows(input: {
  from: string
  to: string
  zone: string
  lane: string | null
  rows: SpendSessionRow[]
}): SpendReport {
  const { from, to, zone, lane, rows } = input
  const total = emptyCounts()
  const laneMap = new Map<string, SpendLaneRow>()
  const dayMap = new Map<string, SpendDayRow>()

  for (const s of rows) {
    addCounts(total, s.counts)

    let laneRow = laneMap.get(s.lane)
    if (!laneRow) {
      laneRow = { lane: s.lane, counts: emptyCounts(), byDay: {}, sessions: 0 }
      laneMap.set(s.lane, laneRow)
    }
    laneRow.sessions += 1
    addCounts(laneRow.counts, s.counts)
    for (const [d, c] of Object.entries(s.byDay)) {
      addCounts(bucketOf(laneRow.byDay, d), c)

      let dayRow = dayMap.get(d)
      if (!dayRow) {
        dayRow = { day: d, counts: emptyCounts(), byLane: {} }
        dayMap.set(d, dayRow)
      }
      addCounts(dayRow.counts, c)
      addCounts(bucketOf(dayRow.byLane, s.lane), c)
    }
  }

  const lanes = [...laneMap.values()].sort((a, b) => b.counts.total - a.counts.total || a.lane.localeCompare(b.lane))
  const days = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day))
  const sessions = [...rows].sort((a, b) => b.counts.total - a.counts.total || a.key.localeCompare(b.key))

  return { from, to, zone, lane, total, lanes, days, sessions }
}

/** Pure aggregation of per-session spend into a SpendReport for `[from, to]` and optional `lane`. */
export function aggregateSpend(input: {
  from: string
  to: string
  zone: string
  lane?: string | null
  sessions: readonly AggregateSessionInput[]
}): SpendReport {
  const { from, to, zone, lane = null } = input
  // A card's earlier sessions (#1119) go into the row of the card's own session, with its name and
  // lane; with none of that in the input, into one row of their own under the card's key.
  const groups: { head: AggregateSessionInput; spends: SessionSpend[] }[] = []
  const byKey = new Map<string, { head: AggregateSessionInput; spends: SessionSpend[] }>()
  for (const s of input.sessions) {
    if (s.card !== undefined) continue
    const group = { head: s, spends: [s.spend] }
    groups.push(group)
    if (!byKey.has(s.key)) byKey.set(s.key, group)
  }
  for (const s of input.sessions) {
    if (s.card === undefined) continue
    const group = byKey.get(s.card)
    if (group) group.spends.push(s.spend)
    else {
      const own = { head: { ...s, key: s.card }, spends: [s.spend] }
      groups.push(own)
      byKey.set(s.card, own)
    }
  }

  const rows: SpendSessionRow[] = []
  for (const { head: s, spends } of groups) {
    if (lane && s.lane !== lane) continue
    const { counts, byDay } = sliceByDay(spends.length === 1 ? s.spend.byDay : sumSpends(spends).byDay, from, to)
    if (counts.total <= 0) continue

    rows.push({
      key: s.key,
      name: s.name,
      lane: s.lane,
      agent: s.agent,
      counts,
      byDay,
      ...(s.movedTo && { movedTo: s.movedTo }),
    })
  }

  return buildReportFromRows({ from, to, zone, lane, rows })
}

const nonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export function isSpendCounts(v: unknown): v is SpendCounts {
  const o = rec(v)
  return (
    !!o &&
    nonNegNum(o.input) &&
    nonNegNum(o.output) &&
    nonNegNum(o.cacheRead) &&
    nonNegNum(o.cacheWrite) &&
    nonNegNum(o.total) &&
    nonNegNum(o.responses)
  )
}

const isCountsMap = (v: unknown): v is Record<string, SpendCounts> => {
  const o = rec(v)
  return !!o && Object.values(o).every(isSpendCounts)
}

const DEVICE_STATUSES: ReadonlySet<unknown> = new Set(['ok', 'offline', 'old', 'error'])

export function isSpendDeviceRow(v: unknown): v is SpendDeviceRow {
  const o = rec(v)
  return (
    !!o &&
    typeof o.id === 'string' &&
    typeof o.title === 'string' &&
    DEVICE_STATUSES.has(o.status) &&
    (o.counts === undefined || isSpendCounts(o.counts)) &&
    (o.sessions === undefined || nonNegNum(o.sessions)) &&
    (o.detail === undefined || typeof o.detail === 'string')
  )
}

export function isSpendReport(v: unknown): v is SpendReport {
  const o = rec(v)
  return (
    !!o &&
    typeof o.from === 'string' &&
    typeof o.to === 'string' &&
    typeof o.zone === 'string' &&
    (o.lane === null || typeof o.lane === 'string') &&
    isSpendCounts(o.total) &&
    Array.isArray(o.lanes) &&
    o.lanes.every(l => {
      const lr = rec(l)
      return (
        !!lr &&
        typeof lr.lane === 'string' &&
        isSpendCounts(lr.counts) &&
        isCountsMap(lr.byDay) &&
        nonNegNum(lr.sessions)
      )
    }) &&
    Array.isArray(o.days) &&
    o.days.every(d => {
      const dr = rec(d)
      return !!dr && typeof dr.day === 'string' && isSpendCounts(dr.counts) && isCountsMap(dr.byLane)
    }) &&
    Array.isArray(o.sessions) &&
    o.sessions.every(s => {
      const sr = rec(s)
      return (
        !!sr &&
        typeof sr.key === 'string' &&
        typeof sr.name === 'string' &&
        typeof sr.lane === 'string' &&
        typeof sr.agent === 'string' &&
        isSpendCounts(sr.counts) &&
        isCountsMap(sr.byDay) &&
        (sr.device === undefined || typeof sr.device === 'string') &&
        (sr.movedTo === undefined || typeof sr.movedTo === 'string')
      )
    }) &&
    (o.devices === undefined || (Array.isArray(o.devices) && o.devices.every(isSpendDeviceRow))) &&
    (o.localOnly === undefined || o.localOnly === true) &&
    (o.localNote === undefined || typeof o.localNote === 'string')
  )
}

const LEGACY_MASTER = 'board'

/**
 * Pure merge of per-device SpendReports on the master (#1003): sums online devices, prefixes remote
 * session keys (`@<device>:<key>`), deduplicates sessions moved between devices without double-counting,
 * and records offline/old/error devices alongside online totals.
 */
export function mergeSpendReports(input: {
  from: string
  to: string
  zone: string
  lane: string | null
  parts: readonly DeviceSpendPart[]
  masterId?: string
}): SpendReport {
  const { from, to, zone, lane, parts } = input
  const countedIds = new Set(parts.filter(p => p.status === 'ok' && p.report).map(p => p.id))
  const masterId = input.masterId ?? parts.find(p => p.local)?.id ?? ''
  const hasBoardNode = parts.some(p => !p.local && p.id === LEGACY_MASTER)

  interface CandidateEntry {
    part: DeviceSpendPart
    partIndex: number
    bareKey: string
    row: SpendSessionRow
    movedTarget: string
  }

  const groups = new Map<string, CandidateEntry[]>()
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part = parts[partIndex] as DeviceSpendPart
    if (part.status !== 'ok' || !part.report) continue
    for (const s of part.report.sessions) {
      if (lane && s.lane !== lane) continue
      const { counts, byDay } = sliceByDay(s.byDay, from, to)
      if (counts.total <= 0) continue
      const bareKey = parseNodeKey(s.key)?.key ?? s.key
      const rawMoved = s.movedTo ?? ''
      const movedTarget = rawMoved === LEGACY_MASTER && masterId && !hasBoardNode ? masterId : rawMoved
      // pane-* keys are machine-local and must not collide across devices.
      const dedupKey = bareKey.startsWith('pane-') ? `${part.id}:${s.agent}:${bareKey}` : `${s.agent}:${bareKey}`
      const entry: CandidateEntry = {
        part,
        partIndex,
        bareKey,
        row: {
          key: part.local ? bareKey : `@${part.id}:${bareKey}`,
          name: s.name,
          lane: s.lane,
          agent: s.agent,
          counts,
          byDay,
          device: part.id,
        },
        movedTarget,
      }
      const list = groups.get(dedupKey)
      if (list) list.push(entry)
      else groups.set(dedupKey, [entry])
    }
  }

  const winners: CandidateEntry[] = []
  for (const list of groups.values()) {
    const isSuperseded = (e: CandidateEntry): boolean =>
      !!e.movedTarget && e.movedTarget !== e.part.id && countedIds.has(e.movedTarget)
    if (list.length === 1) {
      const only = list[0] as CandidateEntry
      if (lane !== null && isSuperseded(only)) continue
      winners.push(only)
      continue
    }
    const active = list.filter(e => !isSuperseded(e))
    if (active.length === 0 && lane !== null) continue
    const pool = active.length > 0 ? active : list
    pool.sort(
      (a, b) =>
        b.row.counts.total - a.row.counts.total ||
        b.row.counts.responses - a.row.counts.responses ||
        a.partIndex - b.partIndex,
    )
    if (pool[0]) winners.push(pool[0])
  }

  const deviceTotals = new Map<string, { counts: SpendCounts; sessions: number }>()
  for (const w of winners) {
    let cur = deviceTotals.get(w.part.id)
    if (!cur) {
      cur = { counts: emptyCounts(), sessions: 0 }
      deviceTotals.set(w.part.id, cur)
    }
    cur.sessions += 1
    addCounts(cur.counts, w.row.counts)
  }

  const devices: SpendDeviceRow[] = parts.map(p => {
    if (p.status === 'ok') {
      const d = deviceTotals.get(p.id)
      return {
        id: p.id,
        title: p.title,
        status: 'ok',
        counts: d?.counts ?? emptyCounts(),
        sessions: d?.sessions ?? 0,
      }
    }
    return {
      id: p.id,
      title: p.title,
      status: p.status,
      ...(p.detail && { detail: p.detail }),
    }
  })

  const base = buildReportFromRows({
    from,
    to,
    zone,
    lane,
    rows: winners.map(w => w.row),
  })
  return { ...base, devices }
}
