// `board spend` (#636, #1003, #1324): token spend per session and per lane,
// by local day, read from Claude, agy, Codex and pi on demand; board-wide on master/nodes.
import {
  addDays,
  dateIn,
  emptyCounts,
  formatTokens,
  isDate,
  isSpendReport,
  MAX_SPEND_DAYS,
  type SpendCounts,
  type SpendDeviceRow,
  type SpendReport,
  spanLength,
  spendMonth,
} from '../core/spend.ts'
import { splitLane, subLanesOn } from '../core/sub-lanes.ts'
import type { Config, Item } from '../core/types.ts'
import { collectSpend, type SpendDeps, spendZone } from '../services/spend.ts'

export const SPEND_USAGE = `usage: board spend [--day <YYYY-MM-DD|today|yesterday> | --month <YYYY-MM> | --from <YYYY-MM-DD> [--to <YYYY-MM-DD>]] [--lane <id>] [--json]
The current month and ranges without --to end today. Ranges include both dates (${MAX_SPEND_DAYS} days max).`

export interface SpendCmdContext {
  cfg: Config
  deps: SpendDeps
  items?: readonly Item[]
  out?: (line: string) => void
  err?: (line: string) => void
  now?: number
  zone?: string
  codexRoots?: readonly string[]
  piRoots?: readonly string[]
  /** Board role (#1003): `'single'` (default), `'master'`, or `'node'`. */
  role?: 'single' | 'master' | 'node'
  /** Sub-lanes are on (#1251), as the board's gates read them (a node: its master's); default: cfg's. */
  subLanes?: boolean
  /** HTTP getter against this computer's running board (`GET /api/spend?...`). */
  fetchBoard?: (path: string) => Promise<{ status: number; body: Record<string, unknown> } | null>
}

const VALUE_FLAGS = new Set(['--day', '--month', '--from', '--to', '--lane'])

interface ParsedSpendArgs {
  day?: string
  month?: string
  from?: string
  to?: string
  lane?: string
  json: boolean
  help: boolean
}

function parseSpendArgs(rest: readonly string[]): ParsedSpendArgs {
  const out: ParsedSpendArgs = { json: false, help: false }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string
    if (a === '--help' || a === '-h') {
      out.help = true
      continue
    }
    if (a === '--json') {
      out.json = true
      continue
    }
    if (VALUE_FLAGS.has(a)) {
      const v = rest[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
      if (a === '--day') out.day = v
      else if (a === '--month') out.month = v
      else if (a === '--from') out.from = v
      else if (a === '--to') out.to = v
      else if (a === '--lane') out.lane = v
      i++
      continue
    }
    throw new Error(`unknown option "${a}"`)
  }
  return out
}

function resolveDayToken(raw: string, today: string): string {
  if (raw === 'today') return today
  if (raw === 'yesterday') return addDays(today, -1)
  return raw
}

function countsText(c: SpendCounts): string {
  const cache = c.cacheRead + c.cacheWrite
  return `in ${formatTokens(c.input)} · out ${formatTokens(c.output)} · cache ${formatTokens(cache)}`
}

function deviceLabel(d: SpendDeviceRow): string {
  return d.title && d.title !== d.id ? `${d.id} (${d.title})` : d.id
}

function formatDeviceLine(d: SpendDeviceRow): string {
  const label = deviceLabel(d)
  if (d.status === 'ok') {
    const c = d.counts ?? emptyCounts()
    const n = d.sessions ?? 0
    return `  ${label} · ${formatTokens(c.total)} (${countsText(c)} · ${n} ${n === 1 ? 'session' : 'sessions'})`
  }
  if (d.status === 'offline') return `  ${label}: not counted, offline`
  if (d.status === 'old') return `  ${label}: not counted, too old`
  return `  ${label}: not counted, ${d.detail || 'error'}`
}

function formatReport(r: SpendReport): string[] {
  const range = r.from === r.to ? r.from : `${r.from}..${r.to}`
  const laneSuffix = r.lane ? ` · lane ${r.lane}` : ''
  const lines: string[] = []
  if (r.localOnly) lines.push(`note: ${r.localNote || 'local only'}`)
  if (r.total.total === 0) {
    lines.push(`no token spend for ${range}${laneSuffix}`)
    if (r.devices?.length) {
      for (const d of r.devices) {
        if (d.status !== 'ok') lines.push(formatDeviceLine(d))
      }
    }
    return lines
  }

  lines.push(
    `spend · ${range}${laneSuffix} · total ${formatTokens(r.total.total)} (${countsText(r.total)} · ${r.total.responses} ${r.total.responses === 1 ? 'response' : 'responses'})`,
  )
  if (r.devices?.length) {
    for (const d of r.devices) lines.push(formatDeviceLine(d))
  }
  for (const l of r.lanes) {
    const sWord = l.sessions === 1 ? 'session' : 'sessions'
    lines.push(`  ${l.lane} · ${formatTokens(l.counts.total)} (${countsText(l.counts)} · ${l.sessions} ${sWord})`)
  }
  if (r.days.length > 1) {
    for (const d of r.days) {
      const parts = Object.entries(d.byLane)
        .sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))
        .map(([lane, c]) => `${lane} ${formatTokens(c.total)}`)
      lines.push(`  ${d.day} · ${formatTokens(d.counts.total)} (${parts.join(', ')})`)
    }
  }
  const shownSessions = r.lane ? r.sessions : r.sessions.slice(0, 10)
  for (const s of shownSessions) {
    const dev = s.device ? ` (${s.device})` : ''
    lines.push(`  ${s.lane} · ${s.name}${dev} · ${formatTokens(s.counts.total)} (${countsText(s.counts)})`)
  }
  return lines
}

function localFallbackNote(
  role: 'master' | 'node',
  r: { status: number; body: Record<string, unknown> } | null,
): string {
  if (role === 'master') {
    return r === null ? 'local only: board server is not running' : 'local only: board server did not answer'
  }
  if (r === null) return 'local only: master could not be reached (local board not running)'
  if (r.body.error === 'node-master-offline' || r.status === 503) return 'local only: master is offline'
  if (r.body.error === 'master-relay-timeout' || r.status === 504) return 'local only: master did not answer in time'
  if (r.body.error === 'master-relay-path' || r.status === 404)
    return 'local only: master does not support board-wide spend'
  if (r.body.error === 'master-relay-owner' || r.status === 403) return 'local only: master refused relayed spend'
  return 'local only: master could not be reached'
}

export async function spendCmd(rest: readonly string[], ctx: SpendCmdContext): Promise<number> {
  const out = ctx.out ?? ((line: string) => console.log(line))
  const err = ctx.err ?? ((line: string) => console.error(line))
  const jsonFlag = rest.includes('--json')
  const role = ctx.role ?? 'single'

  const fail = (code: string, message: string): number => {
    if (jsonFlag) out(JSON.stringify({ ok: false, error: code, message }))
    else err(message)
    return 1
  }

  let parsed: ParsedSpendArgs
  try {
    parsed = parseSpendArgs(rest)
  } catch (e) {
    return fail('usage', `${e instanceof Error ? e.message : String(e)}\n${SPEND_USAGE}`)
  }

  if (parsed.help) {
    if (parsed.json) out(JSON.stringify({ usage: SPEND_USAGE }, null, 2))
    else out(SPEND_USAGE)
    return 0
  }

  const range = parsed.from !== undefined || parsed.to !== undefined
  if (parsed.month !== undefined && (parsed.day !== undefined || range)) {
    return fail('usage', `cannot combine --month with --day, --from or --to\n${SPEND_USAGE}`)
  }
  if (parsed.day !== undefined && range) {
    return fail('usage', `cannot combine --day with --from or --to\n${SPEND_USAGE}`)
  }

  const now = ctx.now ?? Date.now()
  const zone = ctx.zone ?? spendZone(ctx.cfg)
  const today = dateIn(now, zone)

  let localFrom: string | null = null
  let localTo: string | null = null
  if (parsed.day !== undefined) {
    if (parsed.day !== 'today' && parsed.day !== 'yesterday' && !isDate(parsed.day)) {
      return fail('usage', `invalid date "${parsed.day}"\n${SPEND_USAGE}`)
    }
    const resolved = resolveDayToken(parsed.day, today)
    localFrom = resolved
    localTo = resolved
  } else if (parsed.month !== undefined) {
    const month = spendMonth(parsed.month, today)
    if (!month) return fail('usage', `invalid month "${parsed.month}"\n${SPEND_USAGE}`)
    localFrom = month.from
    localTo = month.to
  } else if (range) {
    const rawFrom = parsed.from ?? ''
    if (!isDate(rawFrom)) {
      return fail('usage', `invalid date range (${MAX_SPEND_DAYS} days max)\n${SPEND_USAGE}`)
    }
    if (parsed.to !== undefined) {
      const len = isDate(parsed.to) ? spanLength(rawFrom, parsed.to) : 0
      if (len < 1 || len > MAX_SPEND_DAYS) {
        return fail('usage', `invalid date range (${MAX_SPEND_DAYS} days max)\n${SPEND_USAGE}`)
      }
      localFrom = rawFrom
      localTo = parsed.to
    } else if (role !== 'node') {
      const len = spanLength(rawFrom, today)
      if (len < 1 || len > MAX_SPEND_DAYS) {
        return fail('usage', `invalid date range (${MAX_SPEND_DAYS} days max)\n${SPEND_USAGE}`)
      }
      localFrom = rawFrom
      localTo = today
    } else {
      localFrom = rawFrom
    }
  } else {
    localFrom = today
    localTo = today
  }

  // Spend stays per lane (#1251): while sub-lanes are on, --lane lane/sub is its lane.
  const typed = parsed.lane?.trim() || null
  const lane = typed && (ctx.subLanes ?? subLanesOn(ctx.cfg)) ? splitLane(typed).lane.trim() || null : typed
  let report: SpendReport | null = null
  let fallbackNote: string | undefined

  if ((role === 'master' || role === 'node') && ctx.fetchBoard) {
    const params = new URLSearchParams()
    if (role === 'node') {
      if (parsed.day !== undefined) params.set('day', parsed.day)
      else if (parsed.month !== undefined) params.set('month', parsed.month)
      else if (parsed.from !== undefined) {
        params.set('from', parsed.from)
        if (parsed.to !== undefined) params.set('to', parsed.to)
      }
      if (ctx.zone) params.set('zone', ctx.zone)
    } else {
      params.set('from', localFrom)
      params.set('to', localTo ?? today)
      params.set('zone', zone)
    }
    if (lane) params.set('lane', lane)
    const qs = params.toString()
    const path = qs ? `/api/spend?${qs}` : '/api/spend'
    const res = await ctx.fetchBoard(path)
    if (res?.status === 200 && isSpendReport(res.body)) {
      // Older masters ignore the month parameter and return just today.
      if (parsed.month !== undefined && res.body.from !== localFrom) {
        fallbackNote = 'local only: master does not support monthly spend'
      } else {
        report = res.body
      }
    } else if (res?.status === 400) {
      return fail('usage', typeof res.body.error === 'string' ? res.body.error : SPEND_USAGE)
    } else {
      fallbackNote = localFallbackNote(role, res)
    }
  }

  if (!report) {
    const from = localFrom
    const to = localTo ?? today
    const len = spanLength(from, to)
    if (len < 1 || len > MAX_SPEND_DAYS) {
      return fail('usage', `invalid date range (${MAX_SPEND_DAYS} days max)\n${SPEND_USAGE}`)
    }
    const localReport = await collectSpend({
      cfg: ctx.cfg,
      deps: ctx.deps,
      ...(ctx.items && { items: ctx.items }),
      from,
      to,
      lane,
      zone,
      ...(ctx.codexRoots && { codexRoots: ctx.codexRoots }),
      ...(ctx.piRoots && { piRoots: ctx.piRoots }),
    })
    report = fallbackNote ? { ...localReport, localOnly: true, localNote: fallbackNote } : localReport
  }

  if (parsed.json) {
    out(JSON.stringify(report, null, 2))
  } else {
    for (const line of formatReport(report)) out(line)
  }
  return 0
}
