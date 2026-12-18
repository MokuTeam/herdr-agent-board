// Token spend per session and per lane, by local day (#636).
// Pure: no node: imports, shared by the server, CLI, and web UI.
import { parseNodeKey } from './node-key.ts'
import { estimateUsd } from './spend-prices.ts'
import { addDays, dateIn, isDate, knownZone, localZone, spanLength } from './time.ts'

export { addDays, dateIn, isDate, knownZone, localZone, spanLength }

export type SpendAgent = 'claude' | 'codex' | 'pi' | 'agy'

export interface ModelDay {
  day: string
  model: string
  counts: SpendCounts
  estimateUsd: number | null
}

export interface SpendUsage extends ModelDay {
  agent: SpendAgent
  profile: string | null
}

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
  models?: ModelDay[]
  missingModels?: { day: string; model: string }[]
}

/**
 * What a card's spend covers when the card followed its session to other ids (#1118, #1119): its
 * native sessions, the ones whose files were read, the agy ones with no usage data (#1152),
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
  /** Native sessions retain their own attribution when grouped under a single card. */
  usage?: SpendUsage[]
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
  /** Absent on nodes predating provider and price breakdowns. */
  schemaVersion?: 2
  from: string
  to: string
  zone: string
  lane: string | null
  total: SpendCounts
  lanes: SpendLaneRow[]
  days: SpendDayRow[]
  sessions: SpendSessionRow[]
  breakdown?: SpendBreakdown
  /** Hashed account tags when filtering or deduplication hid some from the returned rows. */
  codexProfiles?: string[]
  missingModels?: MissingModel[]
  hourly?: HourlySpend[]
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
  /** Private to the reader. Never put a raw account id on the wire. */
  account?(): string
}

export const MAX_SPEND_DAYS = 92

// Each outer caller needs time to receive the report after the inner wait expires.
export const SPEND_SHORT_MS = { node: 15_000, relay: 30_000, cli: 35_000 } as const
export const SPEND_LONG_MS = { node: 45_000, relay: 60_000, cli: 65_000 } as const

/** Leave room for the master's longer node wait when only the master knows the end date. */
export function longSpendQuery(params: URLSearchParams): boolean {
  const from = params.get('from')
  const to = params.get('to')
  return params.has('month') || (from !== null && (to === null || spanLength(from, to) > 7))
}

/** Validate and cap the inclusive range in the calendar of the machine collecting the report. */
export function resolveSpendRange(
  from: string,
  to: string,
  today: string,
): { from: string; to: string } | 'spend.err.dates' | 'spend.err.order' | 'spend.err.future' | 'spend.err.range' {
  if (!isDate(from) || !isDate(to)) return 'spend.err.dates'
  if (from > today) return 'spend.err.future'
  if (from > to) return 'spend.err.order'
  const end = to > today ? today : to
  if (spanLength(from, end) > MAX_SPEND_DAYS) return 'spend.err.range'
  return { from, to: end }
}

/** Calendar month in the report's time zone, through today for the current month. */
export function spendMonth(month: string, today: string): { from: string; to: string } | null {
  const from = `${month}-01`
  if (!isDate(from)) return null
  if (month === today.slice(0, 7)) return { from, to: today }
  const last = new Date(`${from}T12:00:00Z`)
  last.setUTCMonth(last.getUTCMonth() + 1, 0)
  return { from, to: last.toISOString().slice(0, 10) }
}

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)

/**
 * The advisor's tokens in one Claude response (#1110, Claude Code's advisor tool): the API leaves
 * them out of the top-level `usage` counts and lists each consultation in `usage.iterations` as
 * `type: "advisor_message"`. Zero for a response without one.
 */
function advisorTokens(iterations: unknown) {
  const sum = { model: '', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, hourWrite: 0 }
  if (!Array.isArray(iterations)) return sum
  for (const it of iterations) {
    const r = rec(it)
    if (r?.type !== 'advisor_message') continue
    sum.model ||= str(r.model)
    sum.input += nonNegInt(r.input_tokens)
    sum.output += nonNegInt(r.output_tokens)
    sum.cacheRead += nonNegInt(r.cache_read_input_tokens)
    sum.cacheWrite += nonNegInt(r.cache_creation_input_tokens)
    sum.hourWrite += nonNegInt(rec(r.cache_creation)?.ephemeral_1h_input_tokens)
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
  model: string
  hourWrite?: number
  fast?: boolean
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
  if (spends.length === 1 && spends[0]) return spends[0]
  const total = emptyCounts()
  const byDay: Record<string, SpendCounts> = {}
  for (const s of spends) {
    addCounts(total, s.total)
    for (const [d, c] of Object.entries(s.byDay)) addCounts(bucketOf(byDay, d), c)
  }
  return { total, byDay }
}

/** Keep one bucket per model and day, even for long, still growing rollouts. */
export class SpendAccumulator {
  private total = emptyCounts()
  private byDay: Record<string, SpendCounts> = {}
  private models = new Map<string, ModelDay>()
  private missing = new Map<string, { day: string; model: string }>()

  noteModel(day: string, model: string) {
    if (day && model) this.missing.set(day + model, { day, model })
  }

  add(e: TokenEntry) {
    if (e.input + e.output + e.cacheRead + e.cacheWrite <= 0) return this.noteModel(e.day, e.model)
    const delta = { ...e, responses: 1 }
    addCounts(this.total, delta)
    if (!e.day) return
    addCounts(bucketOf(this.byDay, e.day), delta)
    const key = e.day + e.model
    let m = this.models.get(key)
    if (!m) {
      m = { day: e.day, model: e.model, counts: emptyCounts(), estimateUsd: 0 }
      this.models.set(key, m)
    }
    addCounts(m.counts, delta)
    const usd = estimateUsd(e)
    m.estimateUsd = usd === null || m.estimateUsd === null ? null : m.estimateUsd + usd
  }

  result(): SessionSpend {
    const byDay: Record<string, SpendCounts> = {}
    for (const [d, c] of Object.entries(this.byDay)) byDay[d] = cloneCounts(c)
    const models = Array.from(this.models.values(), m => ({ ...m, counts: cloneCounts(m.counts) }))
    const missingModels = [...this.missing.values()].filter(m => !this.models.has(m.day + m.model))
    return {
      total: cloneCounts(this.total),
      byDay,
      ...(models.length && { models }),
      ...(missingModels.length && { missingModels }),
    }
  }
}

function summarizeEntries(entries: Iterable<TokenEntry>): SessionSpend {
  const spend = new SpendAccumulator()
  for (const e of entries) spend.add(e)
  return spend.result()
}

/** One response's counts, the largest of its streaming chunks. */
function keepMax(byResponse: Map<string, TokenEntry>, key: string, e: TokenEntry): void {
  const prev = byResponse.get(key)
  if (!prev) return void byResponse.set(key, e)
  prev.model ||= e.model
  prev.hourWrite = Math.max(prev.hourWrite ?? 0, e.hourWrite ?? 0)
  if (e.fast) prev.fast = true
  prev.day ||= e.day
  prev.input = Math.max(prev.input, e.input)
  prev.output = Math.max(prev.output, e.output)
  prev.cacheRead = Math.max(prev.cacheRead, e.cacheRead)
  prev.cacheWrite = Math.max(prev.cacheWrite, e.cacheWrite)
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
      if (!line.includes('"assistant"')) return
      const o = parseLine(line)
      if (o?.type !== 'assistant' || o.isSidechain) return
      const message = rec(o.message)
      if (!message || message.model === '<synthetic>') return
      const u = rec(message.usage) ?? {}
      const input = nonNegInt(u.input_tokens)
      const output = nonNegInt(u.output_tokens)
      const cacheRead = nonNegInt(u.cache_read_input_tokens)
      const cacheWrite = nonNegInt(u.cache_creation_input_tokens)
      const hourWrite = nonNegInt(rec(u.cache_creation)?.ephemeral_1h_input_tokens)
      const fast = u.speed === 'fast'
      const at = Date.parse(str(o.timestamp))
      if (minAt > 0 && Number.isFinite(at) && at < minAt) return
      const day = Number.isFinite(at) ? dateIn(at, zone) : fallbackDay
      // A rendered history explicitly carries zero usage. It is not a request.
      if (u.input_tokens === 0 && u.output_tokens === 0 && !cacheRead && !cacheWrite) return
      const key = str(message.id) || str(o.requestId) || str(o.uuid) || `line:${idx}`
      keepMax(byResponse, key, {
        day,
        model: str(message.model),
        input,
        output,
        cacheRead,
        cacheWrite,
        hourWrite,
        fast,
      })
      // The advisor's consultations, an entry of their own: they are billed at the advisor's model.
      const advisor = advisorTokens(u.iterations)
      if (advisor.input + advisor.output + advisor.cacheRead + advisor.cacheWrite > 0)
        keepMax(byResponse, `${key}#advisor`, { day, ...advisor, model: advisor.model || str(message.model) })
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
  const spend = new SpendAccumulator()
  let model = ''
  let account = ''
  let prevTotal: CodexTotal | null = null

  return {
    feed(line: string) {
      if (!line?.includes('"token_count"') && !line?.includes('"turn_context"') && !line?.includes('"session_meta"'))
        return
      const entry = parseLine(line)
      const item = rec(entry?.payload)
      if (entry?.type === 'session_meta' && item?.account_scoped === true) {
        account = str(item.creator_account_id)
        return
      }
      if (entry?.type === 'turn_context') {
        model = str(item?.model)
        const at = Date.parse(str(entry.timestamp))
        if (Number.isFinite(at) && at >= minAt) spend.noteModel(dateIn(at, zone), model)
        return
      }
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
      spend.add({ ...delta, day, model: str(info.model) || model })
    },
    result() {
      return spend.result()
    },
    account() {
      return account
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
      if (!line.includes('"assistant"')) return
      const o = parseLine(line)
      if (o?.type !== 'message') return
      const message = rec(o.message)
      if (message?.role !== 'assistant') return
      const u = rec(message.usage) ?? {}
      const input = nonNegInt(u.input)
      const output = nonNegInt(u.output)
      const cacheRead = nonNegInt(u.cacheRead)
      const cacheWrite = nonNegInt(u.cacheWrite)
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
        byResponse.set(key, { day, model: str(message.model), input, output, cacheRead, cacheWrite })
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

export function createSpendParser(agent: Exclude<SpendAgent, 'agy'>, opts?: SpendParseOptions): SpendParser {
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
  profile?: string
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

export interface SpendPeriod {
  tokens: number
  usd: number | null
  partial?: true
}

export interface SpendSeries {
  name: string
  tokens: number | null
  estimateUsd: number | null
  unpricedTokens: number
  byDay: Record<string, SpendPeriod>
  /** Seven-day periods ending on the report's last day, keyed by their first day. */
  byWeek: Record<string, SpendPeriod>
}

export interface SpendBreakdown {
  total: SpendSeries
  providers: (SpendSeries & { models: SpendSeries[] })[]
  profiles: SpendSeries[]
  lanes: SpendSeries[]
}

interface MissingModel {
  day: string
  model: string
  agent: SpendAgent
  lane: string
}

export interface HourlySpend {
  lane: string
  day: string
  seconds: number
  estimateUsd: number
  estimateUsdPerHour: number
}

function series(name: string): SpendSeries {
  return { name, tokens: null, estimateUsd: null, unpricedTokens: 0, byDay: {}, byWeek: {} }
}

function addUsage(s: SpendSeries, u: SpendUsage, week: string) {
  const tokens = u.counts.total
  if (!tokens) return
  s.tokens = (s.tokens ?? 0) + tokens
  if (u.estimateUsd === null) s.unpricedTokens += tokens
  else s.estimateUsd = (s.estimateUsd ?? 0) + u.estimateUsd
  const add = (period: SpendPeriod): SpendPeriod => {
    if (period.tokens && (period.usd === null) !== (u.estimateUsd === null)) period.partial = true
    period.tokens += tokens
    if (u.estimateUsd !== null) period.usd = (period.usd ?? 0) + u.estimateUsd
    return period
  }
  s.byDay[u.day] = add(s.byDay[u.day] ?? { tokens: 0, usd: null })
  s.byWeek[week] = add(s.byWeek[week] ?? { tokens: 0, usd: null })
}

function isCodexProfile(name: unknown): name is string {
  return typeof name === 'string' && /^Codex · [a-f0-9]{10}$/.test(name)
}

export function codexProfiles(rows: readonly SpendSessionRow[]): string[] {
  const names = new Set<string>()
  for (const row of rows) {
    for (const u of row.usage ?? []) {
      if (u.agent === 'codex' && isCodexProfile(u.profile)) names.add(u.profile)
    }
  }
  return [...names]
}

/** Rebuild after device deduplication and on lane selection, without reading any files. */
export function spendBreakdown(
  rows: readonly SpendSessionRow[],
  from: string,
  to: string,
  missing: readonly MissingModel[] = [],
  seen: Iterable<string> = [],
  allAccounts: readonly string[] = codexProfiles(rows),
): SpendBreakdown {
  const total = series('total')
  const providers: SpendBreakdown['providers'] = []
  const profiles: SpendSeries[] = []
  const lanes: SpendSeries[] = []
  const provider = (name: string) => {
    let p = providers.find(x => x.name === name)
    if (!p) {
      p = { ...series(name), models: [] }
      providers.push(p)
    }
    return p
  }
  for (const agent of seen) provider(agent)
  const group = (list: SpendSeries[], name: string) => {
    const found = list.find(x => x.name === name)
    if (found) return found
    const s = series(name)
    list.push(s)
    return s
  }
  for (const row of rows) {
    for (const u of row.usage ?? legacyUsage(row.agent, row.byDay)) {
      const start = addDays(u.day, ((spanLength(u.day, to) - 1) % 7) - 6)
      const week = start < from ? from : start
      const p = provider(u.agent)
      addUsage(total, u, week)
      addUsage(group(lanes, row.lane), u, week)
      addUsage(p, u, week)
      addUsage(group(p.models, u.model), u, week)
      addUsage(group(profiles, u.profile ?? ''), u, week)
    }
  }
  for (const m of missing) group(provider(m.agent).models, m.model)
  // Keep the same account number when a lane hides some of the other accounts.
  const accounts = [...allAccounts].sort()
  for (const p of profiles) {
    const i = accounts.indexOf(p.name)
    if (i >= 0) p.name = accounts.length === 1 ? 'Codex' : `Codex ${i + 1}`
  }
  const order = ['claude', 'agy', 'codex', 'pi']
  providers.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))
  profiles.sort((a, b) => Number(!a.name) - Number(!b.name) || (b.tokens ?? 0) - (a.tokens ?? 0))
  return { total, providers, profiles, lanes }
}

function legacyUsage(agent: SpendAgent, days: Record<string, SpendCounts>): SpendUsage[] {
  return Object.entries(days).map(([day, counts]) => ({
    day,
    counts,
    agent,
    profile: null,
    model: '',
    estimateUsd: null,
  }))
}

function buildReportFromRows(input: {
  from: string
  to: string
  zone: string
  lane: string | null
  rows: SpendSessionRow[]
  missingModels: MissingModel[]
  seen: Iterable<string>
  accounts: string[]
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

  const missingModels = input.missingModels.filter(m => m.day >= from && m.day <= to && (!lane || m.lane === lane))
  return {
    schemaVersion: 2,
    from,
    to,
    zone,
    lane,
    total,
    lanes,
    days,
    sessions,
    ...(missingModels.length && { missingModels }),
    breakdown: spendBreakdown(sessions, from, to, missingModels, input.seen, input.accounts),
  }
}

/** Pure aggregation of per-session spend into a SpendReport for `[from, to]` and optional `lane`. */
export function aggregateSpend(input: {
  from: string
  to: string
  zone: string
  lane?: string | null
  sessions: readonly AggregateSessionInput[]
  seen?: Iterable<SpendAgent>
  forMerge?: boolean
}): SpendReport {
  const { from, to, zone, lane = null } = input
  // A card's earlier sessions (#1119) go into the row of the card's own session, with its name and
  // lane; with none of that in the input, into one row of their own under the card's key.
  const groups: { head: AggregateSessionInput; parts: AggregateSessionInput[] }[] = []
  const byKey = new Map<string, (typeof groups)[number]>()
  for (const s of input.sessions) {
    if (s.card !== undefined) continue
    const group = { head: s, parts: [s] }
    groups.push(group)
    if (!byKey.has(s.key)) byKey.set(s.key, group)
  }
  for (const s of input.sessions) {
    if (s.card === undefined) continue
    const group = byKey.get(s.card)
    if (group) group.parts.push(s)
    else {
      const own = { head: { ...s, key: s.card }, parts: [s] }
      groups.push(own)
      byKey.set(s.card, own)
    }
  }

  const rows: SpendSessionRow[] = []
  const missingModels: MissingModel[] = []
  for (const { head: s, parts } of groups) {
    for (const p of parts) {
      for (const m of p.spend.missingModels ?? []) missingModels.push({ ...m, agent: p.agent, lane: s.lane })
    }
    const { counts, byDay } = sliceByDay(sumSpends(parts.map(p => p.spend)).byDay, from, to)
    if (counts.total <= 0) continue

    rows.push({
      key: s.key,
      name: s.name,
      lane: s.lane,
      agent: s.agent,
      usage: parts.flatMap(p =>
        (p.spend.models ?? legacyUsage(p.agent, p.spend.byDay))
          .filter(m => m.day >= from && m.day <= to)
          .map(m => ({ ...m, agent: p.agent, profile: p.profile ?? null })),
      ),
      counts,
      byDay,
      ...(s.movedTo && { movedTo: s.movedTo }),
    })
  }

  const seen = new Set(input.seen)
  for (const s of input.sessions) seen.add(s.agent)
  const accounts = codexProfiles(rows)
  const report = buildReportFromRows({
    from,
    to,
    zone,
    lane,
    rows: lane ? rows.filter(s => s.lane === lane) : rows,
    missingModels,
    seen,
    accounts,
  })
  if (input.forMerge && lane && accounts.length > codexProfiles(report.sessions).length) report.codexProfiles = accounts
  return report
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

const isDayMap = (v: unknown) => isCountsMap(v) && Object.keys(v).every(isDate)

const DEVICE_STATUSES: ReadonlySet<unknown> = new Set(['ok', 'offline', 'old', 'error'])

function isUsage(value: unknown): boolean {
  const u = rec(value)
  return (
    !!u &&
    typeof u.day === 'string' &&
    isDate(u.day) &&
    typeof u.agent === 'string' &&
    typeof u.model === 'string' &&
    (u.profile === null || typeof u.profile === 'string') &&
    isSpendCounts(u.counts) &&
    (u.estimateUsd === null || nonNegNum(u.estimateUsd))
  )
}

function isSeries(value: unknown): boolean {
  const s = rec(value)
  return (
    !!s &&
    typeof s.name === 'string' &&
    (s.tokens === null || nonNegNum(s.tokens)) &&
    (s.estimateUsd === null || nonNegNum(s.estimateUsd)) &&
    nonNegNum(s.unpricedTokens) &&
    [s.byDay, s.byWeek].every(v => {
      const map = rec(v)
      return (
        !!map &&
        Object.entries(map).every(([d, value]) => {
          const period = rec(value)
          return (
            isDate(d) &&
            !!period &&
            nonNegNum(period.tokens) &&
            (period.usd === null || nonNegNum(period.usd)) &&
            (period.partial === undefined || period.partial === true)
          )
        })
      )
    })
  )
}

function isBreakdown(value: unknown): boolean {
  const b = rec(value)
  return (
    !!b &&
    isSeries(b.total) &&
    Array.isArray(b.lanes) &&
    b.lanes.every(isSeries) &&
    Array.isArray(b.profiles) &&
    b.profiles.every(isSeries) &&
    Array.isArray(b.providers) &&
    b.providers.every(p => isSeries(p) && Array.isArray(p.models) && p.models.every(isSeries))
  )
}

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
    (o.schemaVersion === undefined || o.schemaVersion === 2) &&
    (o.breakdown === undefined || isBreakdown(o.breakdown)) &&
    (o.codexProfiles === undefined || (Array.isArray(o.codexProfiles) && o.codexProfiles.every(isCodexProfile))) &&
    (o.missingModels === undefined ||
      (Array.isArray(o.missingModels) &&
        o.missingModels.every(
          m =>
            m &&
            typeof m.day === 'string' &&
            isDate(m.day) &&
            typeof m.agent === 'string' &&
            typeof m.model === 'string' &&
            typeof m.lane === 'string',
        ))) &&
    (o.hourly === undefined ||
      (Array.isArray(o.hourly) &&
        o.hourly.every(h => {
          const row = rec(h)
          return (
            !!row &&
            typeof row.lane === 'string' &&
            typeof row.day === 'string' &&
            isDate(row.day) &&
            nonNegNum(row.seconds) &&
            row.seconds > 0 &&
            nonNegNum(row.estimateUsd) &&
            nonNegNum(row.estimateUsdPerHour)
          )
        }))) &&
    Array.isArray(o.lanes) &&
    o.lanes.every(l => {
      const lr = rec(l)
      return (
        !!lr && typeof lr.lane === 'string' && isSpendCounts(lr.counts) && isDayMap(lr.byDay) && nonNegNum(lr.sessions)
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
        (sr.usage === undefined || (Array.isArray(sr.usage) && sr.usage.every(isUsage))) &&
        isSpendCounts(sr.counts) &&
        isDayMap(sr.byDay) &&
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
          ...(s.usage && { usage: s.usage.filter(u => u.day >= from && u.day <= to) }),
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

  const rows = winners.map(w => w.row)
  const visible = codexProfiles(rows)
  const accounts = new Set(visible)
  for (const p of parts) {
    if (p.status !== 'ok' || !p.report) continue
    for (const name of p.report.codexProfiles ?? codexProfiles(p.report.sessions)) accounts.add(name)
  }
  const base = buildReportFromRows({
    from,
    to,
    zone,
    lane,
    rows,
    accounts: [...accounts],
    seen: parts.flatMap(p => (p.status === 'ok' ? (p.report?.breakdown?.providers.map(s => s.name) ?? []) : [])),
    missingModels: parts.flatMap(p => (p.status === 'ok' ? (p.report?.missingModels ?? []) : [])),
  })
  if (!lane && accounts.size > visible.length) base.codexProfiles = [...accounts]
  return { ...base, devices }
}
