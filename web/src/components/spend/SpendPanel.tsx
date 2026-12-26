// Token spend panel (#636): per-lane, per-day token spend beside Time.
// Fetches GET /api/spend only when opened; nothing runs for setups that never open it.
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  addCounts,
  codexProfiles,
  dateIn,
  emptyCounts,
  formatTokens,
  knownZone,
  MAX_SPEND_DAYS,
  resolveSpendRange,
  type SpendCounts,
  type SpendPeriod,
  type SpendReport,
  type SpendSeries,
  spanLength,
  spendBreakdown,
} from '../../../../src/core/spend.ts'
import { errorText, replyOf } from '../../api/client.ts'
import { useLaneFades } from '../../hooks/useLaneFades.ts'
import { useLatest } from '../../hooks/useLatest.ts'
import { useSegmentThumb } from '../../hooks/useSegmentThumb.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { stepDate } from '../../models/calendar.ts'
import {
  cellTooltip,
  deviceNote,
  isSpendReport,
  SPEND_VIEWS,
  type SpendRange,
  type SpendView,
  shortDayHead,
  spendModelName,
  spendPeriods,
  spendRange,
} from '../../models/spend.ts'
import { askedInTurn, dateName, dayTitle, shiftDate } from '../../models/time.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { ChevIcon } from '../icons.tsx'
import { Panel } from '../panel/Panel.tsx'

export interface SpendPanelProps {
  open: boolean
  onClose(): void
}

const steps = {
  day: ['spend.prevDay', 'spend.nextDay'],
  week: ['spend.prevWeek', 'spend.nextWeek'],
  month: ['time.prevMonth', 'time.nextMonth'],
  custom: ['spend.prevRange', 'spend.nextRange'],
} as const

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function SpendPanel({ open, onClose }: SpendPanelProps) {
  const t = useT()
  const { data, dispatch } = useBoardContext()
  const latest = useLatest({ t })
  const [report, setReport] = useState<SpendReport | null>(null)
  // Without Time, the browser learns the server's calendar from the first report.
  const zone = report?.zone
  const today = data?.time?.date ?? (zone && knownZone(zone) ? dateIn(Date.now(), zone) : localToday())
  const [anchor, setAnchor] = useState<string | null>(null)
  const date = anchor && anchor < today ? anchor : today
  const [view, setView] = useState<SpendView>('week')
  const [custom, setCustom] = useState<SpendRange | null>(null)
  const [lane, setLane] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const turns = useRef(askedInTurn())

  const requested = spendRange(view, date, today, custom)
  const resolved = resolveSpendRange(requested.from, requested.to, today)
  const invalid = typeof resolved === 'string' ? t(resolved, { n: MAX_SPEND_DAYS }) : null
  const range = typeof resolved === 'string' ? requested : resolved
  const { from, to } = range
  const url = view === 'day' ? `/api/spend?day=${date}` : `/api/spend?from=${from}&to=${to}`

  const load = useCallback(
    async (url: string, signal: AbortSignal) => {
      const n = turns.current.ask()
      const current = () => !signal.aborted && turns.current.last(n)
      setLoading(true)
      setError(null)
      try {
        const res = await fetch(url, { cache: 'no-store', signal })
        const body = await replyOf(res)
        if (!current()) return
        if (res.ok && isSpendReport(body)) {
          setReport(body)
          setError(null)
        } else {
          const errCode =
            typeof (body as { error?: unknown }).error === 'string' ? String((body as { error?: unknown }).error) : ''
          const relayFailed =
            res.status === 503 ||
            res.status === 504 ||
            res.status === 502 ||
            errCode === 'node-master-offline' ||
            errCode.startsWith('master-relay-')
          if (relayFailed) {
            const localRes = await fetch(`${url}&local=1`, { cache: 'no-store', signal })
            const localBody = await replyOf(localRes)
            if (!current()) return
            if (localRes.ok && isSpendReport(localBody)) {
              setReport({ ...localBody, localOnly: true })
              setError(null)
              return
            }
          }
          setError(errCode || String(res.status))
        }
      } catch (err) {
        if (current()) setError(errorText(err, latest.current.t))
      } finally {
        if (current()) setLoading(false)
      }
    },
    [latest],
  )

  // Reset to today and default 7-day view each time the panel opens.
  useEffect(() => {
    if (open) {
      setLane(null)
    } else {
      setAnchor(null)
      setView('week')
      setCustom(null)
      setError(null)
    }
  }, [open])

  useEffect(() => {
    if (!open || invalid) return
    const controller = new AbortController()
    void load(url, controller.signal)
    return () => controller.abort()
  }, [open, invalid, url, load])

  const viewsControl = useRef<HTMLDivElement>(null)
  const viewsThumb = useRef<HTMLSpanElement>(null)
  useSegmentThumb(viewsControl, viewsThumb, view, t.lang)

  const chipsRef = useRef<HTMLDivElement>(null)
  useLaneFades(chipsRef)

  const cats = new Map((data?.categories ?? []).map(c => [c.id, c]))
  const laneTitle = (id: string) => cats.get(id)?.title ?? id
  const laneColor = (id: string) => cats.get(id)?.color ?? 'var(--label-3)'

  const shown = !invalid && report && report.from === from && report.to === to ? report : null
  const lanes = shown?.lanes ?? []
  const filteredLanes = lane ? lanes.filter(l => l.lane === lane) : lanes
  const filteredSessions = useMemo(() => (shown?.sessions ?? []).filter(s => !lane || s.lane === lane), [shown, lane])
  const summaryCounts: SpendCounts =
    lane && filteredLanes.length === 1
      ? (filteredLanes[0]?.counts ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 })
      : lane
        ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 }
        : (shown?.total ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 })

  const selectView = (v: SpendView) => {
    if (v === 'custom') setCustom(range)
    if (view === 'custom' && !invalid) setAnchor(to)
    setView(v)
  }
  const step = (dir: number) => {
    if (view !== 'custom') {
      const next = stepDate(view, date, dir)
      return setAnchor(next >= today ? null : next)
    }
    const delta = dir * spanLength(from, to)
    setCustom({ from: shiftDate(from, delta), to: shiftDate(to, delta) })
  }
  const goToday = () => {
    if (view === 'custom') setCustom({ from: shiftDate(today, 1 - (invalid ? 7 : spanLength(from, to))), to: today })
    else setAnchor(null)
  }
  const prev = t(steps[view][0])
  const next = t(steps[view][1])
  const onToday = !invalid && (view === 'custom' ? to === today : from <= today && today <= to)

  const breakdown = useMemo(() => {
    if (!shown?.breakdown || !lane) return shown?.breakdown
    return spendBreakdown(
      filteredSessions,
      shown.from,
      shown.to,
      shown.missingModels?.filter(m => m.lane === lane),
      shown.breakdown.providers.map(p => p.name),
      shown.codexProfiles ?? codexProfiles(shown.sessions),
    )
  }, [shown, lane, filteredSessions])
  const openPeriod = (period: SpendRange) => {
    setAnchor(period.to)
    if (period.from === period.to) setView('day')
    else if (spanLength(period.from, period.to) === 7) setView('week')
    else setCustom(period)
  }
  const hours = shown?.hourly?.filter(h => !lane || lane === h.lane) ?? []
  const seconds = hours.reduce((n, h) => n + h.seconds, 0)
  const hourly = seconds && !shown?.localOnly ? (hours.reduce((n, h) => n + h.estimateUsd, 0) * 3600) / seconds : null

  const devices = shown?.devices ?? []
  const deviceTitles = new Map(devices.map(d => [d.id, d.title || d.id]))
  const deviceTitle = (id: string) => deviceTitles.get(id) ?? id
  const deviceRows = devices.map(d => {
    if (d.status !== 'ok' || !lane) return d
    const counts = emptyCounts()
    let sessions = 0
    for (const s of filteredSessions) {
      if (s.device !== d.id) continue
      addCounts(counts, s.counts)
      sessions += 1
    }
    return { ...d, counts, sessions }
  })
  const showDevices = deviceRows.length > 0 && (summaryCounts.total > 0 || deviceRows.some(d => d.status !== 'ok'))
  const comparison = breakdown && breakdown.providers.length > 0 && (
    <Comparison
      breakdown={breakdown}
      view={view}
      range={range}
      onPeriod={openPeriod}
      lanes={filteredLanes.map(l => ({
        id: l.lane,
        label: laneTitle(l.lane),
        color: laneColor(l.lane),
        title: cellTooltip(l.counts, t),
      }))}
      onLane={id => setLane(was => (was === id ? null : id))}
    />
  )
  const devicesSection = showDevices ? (
    <section className="spend-section">
      <h4 className="spend-heading">{t('spend.byDevice')}</h4>
      <ul className="spend-devices">
        {deviceRows.map(d => {
          const label = d.title || d.id
          if (d.status !== 'ok') {
            return (
              <li key={d.id} className="spend-device-row spend-device-down">
                <span className="spend-device-name">{label}</span>
                <span className="spend-device-note">{deviceNote(d, t)}</span>
              </li>
            )
          }
          const c = d.counts ?? emptyCounts()
          const n = d.sessions ?? 0
          return (
            <li key={d.id} className="spend-device-row" title={cellTooltip(c, t)}>
              <span className="spend-device-name">{label}</span>
              <div className="spend-session-nums">
                <strong>{formatTokens(c.total)}</strong>
                <span className="spend-session-sub">{t('spend.sessions', { n })}</span>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  ) : null

  return (
    <Panel id="spend-sheet" kind="spend" open={open} onClose={onClose} title={<h2>{t('spend.title')}</h2>}>
      <div className="sheet-body cats-body time-body spend-body">
        <div className="segmented time-views" role="tablist" aria-label={t('spend.views')} ref={viewsControl}>
          <span className="thumb" ref={viewsThumb} />
          {SPEND_VIEWS.map(v => (
            <button
              type="button"
              key={v}
              role="tab"
              data-id={v}
              aria-selected={v === view}
              onClick={() => selectView(v)}
            >
              {t(`spend.view.${v}`)}
            </button>
          ))}
        </div>

        <div className="time-nav">
          {view === 'custom' ? (
            <div className="spend-dates">
              {(['from', 'to'] as const).map(field => (
                <label key={field} className="time-field">
                  {t(`spend.${field}`)}
                  <input
                    type="date"
                    max={today}
                    value={range[field]}
                    aria-invalid={!!invalid}
                    onChange={e => setCustom({ ...range, [field]: e.target.value })}
                  />
                </label>
              ))}
            </div>
          ) : (
            <h3
              className="time-date"
              aria-live="polite"
              title={shown ? t('spend.zone', { zone: shown.zone }) : undefined}
            >
              {view === 'day'
                ? dayTitle(date, t.lang)
                : view === 'month'
                  ? new Date(from).toLocaleDateString(t.lang, { month: 'long', year: 'numeric', timeZone: 'UTC' })
                  : `${dateName(from, t.lang)} - ${dateName(to, t.lang)}`}
            </h3>
          )}
          <button
            type="button"
            className="icon-button time-step time-prev"
            title={prev}
            aria-label={prev}
            disabled={!!invalid}
            onClick={() => step(-1)}
          >
            <ChevIcon />
          </button>
          <button type="button" className="button time-today" disabled={onToday} onClick={goToday}>
            {t('spend.today')}
          </button>
          <button
            type="button"
            className="icon-button time-step"
            title={next}
            aria-label={next}
            disabled={!!invalid || onToday}
            onClick={() => step(1)}
          >
            <ChevIcon />
          </button>
        </div>

        {invalid && (
          <p className="access-problem" role="alert">
            {invalid}
          </p>
        )}
        {!invalid && !shown && loading && !error && <p className="sheet-meta time-empty">{t('spend.loading')}</p>}
        {!invalid && error && <p className="access-problem">{t('spend.loadError', { error })}</p>}
        {shown?.localOnly && <p className="spend-local-note">{t('spend.localOnly')}</p>}

        {shown && (lanes.length > 1 || (lane !== null && lanes.length > 0)) && (
          // biome-ignore lint/a11y/useSemanticElements: scrollable chip strip matches TimePanel
          <div className="segmented lane-picks time-chips" role="group" aria-label={t('spend.byLane')} ref={chipsRef}>
            <button type="button" aria-pressed={!lane} onClick={() => setLane(null)}>
              {t('spend.all')}
            </button>
            {lanes.map(l => (
              <button
                type="button"
                key={l.lane}
                aria-pressed={lane === l.lane}
                style={{ '--lane': laneColor(l.lane) } as CSSProperties}
                onClick={() => setLane(was => (was === l.lane ? null : l.lane))}
              >
                <span className="time-dot">{laneTitle(l.lane)}</span>
              </button>
            ))}
          </div>
        )}

        {shown && summaryCounts.total === 0 && (
          <>
            <p className="time-empty">{t('spend.empty')}</p>
            {comparison}
            {devicesSection}
          </>
        )}

        {shown && summaryCounts.total > 0 && (
          <>
            <div className="time-summary" style={lane ? ({ '--lane': laneColor(lane) } as CSSProperties) : undefined}>
              <p className="time-caption">
                {lane && (
                  <>
                    <span className="time-dot">{laneTitle(lane)}</span>
                    {' · '}
                  </>
                )}
                {t(breakdown ? 'spend.estimate' : 'spend.total')}
              </p>
              <p className="time-total">{breakdown ? money(breakdown.total, t) : formatTokens(summaryCounts.total)}</p>
              {breakdown && <p className="time-about">{t('spend.fixed')}</p>}
              <p className="time-about" title={cellTooltip(summaryCounts, t)}>
                {breakdown && (
                  <strong>
                    {t('spend.tokens')} {formatTokens(summaryCounts.total)} ·{' '}
                  </strong>
                )}
                {t('spend.in')} {formatTokens(summaryCounts.input)} · {t('spend.out')}{' '}
                {formatTokens(summaryCounts.output)} · {t('spend.cache')}{' '}
                {formatTokens(summaryCounts.cacheRead + summaryCounts.cacheWrite)}
              </p>
              {breakdown && (
                <>
                  <p className="time-about">
                    {hourly !== null
                      ? t('spend.hourly', { rate: usd(hourly), hours: (seconds / 3600).toFixed(2) })
                      : t(
                          shown.localOnly || devices.some(d => d.status !== 'ok')
                            ? 'spend.incomplete'
                            : 'spend.noHours',
                        )}
                  </p>
                  <ProviderShares providers={breakdown.providers} />
                </>
              )}
            </div>

            {comparison}
            {(!breakdown || view === 'day') && (
              <section className="spend-section">
                <h4 className="spend-heading">{t('spend.byLane')}</h4>
                <div className="spend-table-wrap">
                  <table className="spend-table">
                    <thead>
                      <tr>
                        <th scope="col">{t('spend.col.lane')}</th>
                        <th scope="col" className="num">
                          {t('spend.col.in')}
                        </th>
                        <th scope="col" className="num">
                          {t('spend.col.out')}
                        </th>
                        <th scope="col" className="num">
                          {t('spend.col.cache')}
                        </th>
                        <th scope="col" className="num">
                          {t('spend.col.total')}
                        </th>
                        <th scope="col" className="num">
                          {t('spend.col.sessions')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredLanes.map(l => (
                        <tr key={l.lane}>
                          <th scope="row" style={{ '--lane': laneColor(l.lane) } as CSSProperties}>
                            <button
                              type="button"
                              className="spend-lane-btn"
                              onClick={() => setLane(was => (was === l.lane ? null : l.lane))}
                            >
                              <span className="time-dot">{laneTitle(l.lane)}</span>
                            </button>
                          </th>
                          <td className="num">{formatTokens(l.counts.input)}</td>
                          <td className="num">{formatTokens(l.counts.output)}</td>
                          <td className="num">{formatTokens(l.counts.cacheRead + l.counts.cacheWrite)}</td>
                          <td className="num total-col" title={cellTooltip(l.counts, t)}>
                            {formatTokens(l.counts.total)}
                          </td>
                          <td className="num">{l.sessions}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {filteredSessions.length > 0 && (
              <section className="spend-section">
                <h4 className="spend-heading">{t('spend.topSessions')}</h4>
                <ul className="spend-sessions">
                  {filteredSessions.map(s => {
                    const live = data?.items.some(i => i.key === s.key)
                    return (
                      <li
                        key={s.key}
                        className="spend-session-row"
                        style={{ '--lane': laneColor(s.lane) } as CSSProperties}
                        title={cellTooltip(s.counts, t)}
                      >
                        <div className="spend-session-main">
                          {live ? (
                            <button
                              type="button"
                              className="spend-session-link"
                              onClick={() => dispatch({ type: 'open', key: s.key })}
                            >
                              <span className="time-dot">{s.name}</span>
                            </button>
                          ) : (
                            <span className="spend-session-name">
                              <span className="time-dot">{s.name}</span>
                            </span>
                          )}
                          {s.device && <span className="spend-device">{deviceTitle(s.device)}</span>}
                          {s.agent !== 'claude' && <span className="spend-agent">{s.agent}</span>}
                        </div>
                        <div className="spend-session-nums">
                          <strong>{formatTokens(s.counts.total)}</strong>
                          <span className="spend-session-sub">
                            {t('spend.in')} {formatTokens(s.counts.input)} · {t('spend.out')}{' '}
                            {formatTokens(s.counts.output)} · {t('spend.cache')}{' '}
                            {formatTokens(s.counts.cacheRead + s.counts.cacheWrite)}
                          </span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            )}

            {devicesSection}

            <p className="time-zone">{t('spend.zone', { zone: shown.zone })}</p>
          </>
        )}
      </div>
    </Panel>
  )
}

const agents = new Map([
  ['claude', { label: 'Claude Code', color: 'var(--orange)' }],
  ['agy', { label: 'Antigravity', color: 'var(--blue)' }],
  ['codex', { label: 'Codex', color: 'var(--green)' }],
  ['pi', { label: 'pi', color: 'var(--purple)' }],
])
const usd = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`)
function money(s: SpendSeries | SpendPeriod, t: ReturnType<typeof useT>) {
  const price = 'usd' in s ? s.usd : s.estimateUsd
  const partial = 'usd' in s ? s.partial : s.unpricedTokens
  if (price === null) return t(s.tokens ? 'spend.noPrice' : 'spend.noData')
  return usd(price) + (partial ? '*' : '')
}

function ProviderShares({ providers }: { providers: SpendSeries[] }) {
  const priced = providers.filter(p => p.estimateUsd)
  const total = priced.reduce((sum, p) => sum + (p.estimateUsd ?? 0), 0)
  if (!total) return null
  return (
    <>
      <div className="time-bar" aria-hidden="true">
        {priced.map(p => (
          <span
            key={p.name}
            style={{ '--lane': agents.get(p.name)?.color, flexGrow: p.estimateUsd } as CSSProperties}
          />
        ))}
      </div>
      <div className="spend-legend">
        {priced.map(p => {
          const agent = agents.get(p.name)
          const share = ((p.estimateUsd ?? 0) * 100) / total
          return (
            <span key={p.name} className="time-dot" style={{ '--lane': agent?.color } as CSSProperties}>
              {agent?.label ?? p.name} {share < 1 ? '<1' : Math.round(share)}%
            </span>
          )
        })}
      </div>
    </>
  )
}

interface ComparisonRow {
  key: string
  label: string
  title?: string
  value: SpendSeries
  color?: string | undefined
  child?: boolean
  onClick?(): void
}

function Comparison({
  breakdown,
  view,
  range,
  onPeriod,
  lanes,
  onLane,
}: {
  breakdown: NonNullable<SpendReport['breakdown']>
  view: SpendView
  range: SpendRange
  onPeriod(period: SpendRange): void
  lanes: { id: string; label: string; color: string; title: string }[]
  onLane(id: string): void
}) {
  const t = useT()
  const [selected, setSelected] = useState<string | null>(null)
  const { from, to } = range
  const periods = useMemo(() => {
    if (view === 'day') return []
    return spendPeriods({ from, to }).map(p => ({
      ...p,
      label: p.from === p.to ? dateName(p.from, t.lang) : `${dateName(p.from, t.lang)} - ${dateName(p.to, t.lang)}`,
    }))
  }, [from, to, view, t.lang])
  const active = periods.some(p => p.from === selected) ? selected : null
  const weekly = periods.some(p => p.from !== p.to)
  const history = weekly ? 'byWeek' : 'byDay'
  const table = (heading: string, rows: ComparisonRow[]) => {
    if (!rows.length) return null
    let peak = 0
    for (const { value } of rows) {
      for (const { from: day } of periods) peak = Math.max(peak, value[history][day]?.usd ?? 0)
    }
    return (
      <section className="spend-section">
        <table className="spend-table spend-comparison" data-dense={periods.length > 10 || undefined}>
          <thead>
            <tr>
              <th scope="col">{heading}</th>
              <th className="num" scope="col">
                {t('spend.tokens')}
              </th>
              <th className="num spend-price" scope="col">
                {t('spend.api')}
              </th>
              {periods.length > 0 && (
                <th className="num spend-history" scope="col" title={t('spend.history')}>
                  {active ? shortDayHead(active, t.lang) : t(weekly ? 'spend.weeks' : 'spend.days')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, label, title, value, color, child, onClick }) => {
              const values = value[history]
              const point = active ? values[active] : null
              const tokens = active ? point?.tokens : value.tokens
              const empty = t(value.tokens === null ? 'spend.noData' : 'spend.noUsage')
              const name = <span className={color && !child ? 'time-dot' : undefined}>{label}</span>
              return (
                <tr
                  key={key}
                  className={child ? 'spend-model' : undefined}
                  style={{ '--lane': color ?? 'var(--label-2)' } as CSSProperties}
                >
                  <th scope="row" title={title ?? label}>
                    {onClick ? (
                      <button type="button" className="spend-lane-btn" onClick={onClick}>
                        {name}
                      </button>
                    ) : (
                      name
                    )}
                  </th>
                  {tokens == null ? (
                    <td className="num" colSpan={2}>
                      {empty}
                    </td>
                  ) : (
                    <>
                      <td className="num" title={tokens.toLocaleString(t.lang)}>
                        {formatTokens(tokens)}
                      </td>
                      <td className="num">{money(point ?? value, t)}</td>
                    </>
                  )}
                  {periods.length > 0 && (
                    <td>
                      <div className="spend-spark">
                        {periods.map(period => {
                          const { from: day, label } = period
                          const point = values[day]
                          const detail = point
                            ? `${money(point, t)} · ${t('spend.tokens')} ${point.tokens.toLocaleString(t.lang)}`
                            : empty
                          return (
                            <button
                              type="button"
                              key={day}
                              data-active={active === day || undefined}
                              onPointerEnter={() => setSelected(day)}
                              onPointerLeave={() => setSelected(null)}
                              onFocus={() => setSelected(day)}
                              onBlur={() => setSelected(null)}
                              onClick={() => onPeriod(period)}
                              aria-label={`${label} · ${detail}`}
                            >
                              <span
                                className="spend-mark"
                                data-empty={point ? undefined : value.tokens === null ? 'missing' : 'idle'}
                                data-unpriced={point?.usd === null || undefined}
                                style={
                                  point?.usd ? { height: Math.max(1, Math.round((18 * point.usd) / peak)) } : undefined
                                }
                              />
                            </button>
                          )
                        })}
                      </div>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </section>
    )
  }
  return (
    <>
      {table(
        t('spend.provider'),
        breakdown.providers.flatMap(p => {
          const agent = agents.get(p.name)
          return [
            { key: p.name, label: agent?.label ?? p.name, value: p, color: agent?.color },
            ...p.models.map(m => ({
              key: `${p.name}/${m.name}`,
              label: spendModelName(m.name) || t('spend.unknownModel'),
              title: m.name,
              value: m,
              color: agent?.color,
              child: true,
            })),
          ]
        }),
      )}
      {table(
        t('spend.profile'),
        breakdown.profiles.map(p => ({ key: p.name, label: p.name || t('spend.noProfile'), value: p })),
      )}
      {view !== 'day' &&
        table(
          t('spend.col.lane'),
          lanes.flatMap(l => {
            const value = breakdown.lanes.find(v => v.name === l.id)
            return value ? [{ ...l, key: l.id, value, onClick: () => onLane(l.id) }] : []
          }),
        )}
      <p className="time-zone spend-estimate">
        {periods.length > 0 && t('spend.history')} {breakdown.total.tokens !== null && t('spend.explain')}{' '}
        {breakdown.providers.some(p => p.name === 'codex') && t('spend.long')}{' '}
        {breakdown.providers.some(p => p.name === 'agy') && t('spend.agy')}{' '}
        {breakdown.total.unpricedTokens > 0 &&
          t('spend.unpriced', { tokens: formatTokens(breakdown.total.unpricedTokens) })}
      </p>
    </>
  )
}
