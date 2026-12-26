import { Fragment, useId, useRef, useState } from 'react'
import type { BoardPayload } from '../../../src/core/payload.ts'
import type { Translator } from '../../../src/core/types.ts'
import { dayLabel, daysFrom, resetWhen, shortWhen, timeOf } from '../../../src/core/when-format.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import {
  type AgyLimitInfo,
  agyWindowLabel,
  forecast,
  heat,
  isAgyThirdParty,
  type LimitInfo,
  limitInfo,
} from '../models/limits.ts'
import { ProviderMark } from './ProviderMark.tsx'

const KEY = 'board.quota-display'
const MIN = 60_000
const validDate = (ms: number | null | undefined): ms is number =>
  typeof ms === 'number' && ms > 0 && Number.isFinite(new Date(ms).getTime())
const standardLabel = (minutes: number, t: Translator) => t(minutes === 300 ? 'quota.shortWindow' : 'quota.weekWindow')
type Window = {
  key: string
  label: string
  minutes: number | null
  used: number
  reset: number | null
  thirdParty?: boolean
}
type Report = {
  key: string
  provider: 'codex' | 'claude' | 'agy'
  title: string
  plan?: string
  source: 'codex' | 'statusline' | 'usagebar' | 'unknown'
  observedAt: number | null
  stale: boolean
  windows: Window[]
}

const standardWindows = (lim: Pick<LimitInfo, 'windows'>, t: Translator): Window[] =>
  lim.windows.map(w => ({
    key: String(w.minutes),
    label: standardLabel(w.minutes, t),
    minutes: w.minutes,
    used: w.usedPercentage,
    reset: validDate(w.resetsAt) ? w.resetsAt : null,
  }))

export function quotaReports(
  data: BoardPayload | null,
  agy: AgyLimitInfo | null,
  connected: boolean,
  now: number,
  t: Translator,
): Report[] {
  const reports: Report[] = []
  if (Array.isArray(data?.codexLimits)) {
    for (const profile of ['default', 'dedicated'] as const) {
      const reading = data.codexLimits.find(row => row?.profile === profile)
      if (!reading) continue
      const lim = limitInfo({ ...reading, source: 'unknown' }, { connected, now })
      if (lim.windows.length && lim.observedAt !== null)
        reports.push({
          ...lim,
          key: `codex:${profile}`,
          provider: 'codex',
          title: profile === 'dedicated' ? t('quota.codexDedicated') : 'Codex',
          source: 'codex',
          windows: standardWindows(lim, t),
        })
    }
  }
  const profiles = data?.profiles?.filter(p => !p.hidden)
  const claude = profiles?.length
    ? profiles.map(p => ({
        key: p.id,
        title: profiles.length > 1 || p.id !== 'default' ? p.title : '',
        limits: p.limits,
      }))
    : [{ key: 'default', title: '', limits: data?.limits }]
  for (const p of claude) {
    const lim = limitInfo(p.limits, { connected, now })
    if (lim.windows.length)
      reports.push({
        ...lim,
        key: `claude:${p.key}`,
        provider: 'claude',
        title: p.title ? `Claude · ${p.title}` : 'Claude',
        windows: standardWindows(lim, t),
      })
  }
  if (agy?.windows.length)
    reports.push({
      ...agy,
      key: 'agy',
      provider: 'agy',
      title: 'Gemini',
      ...(agy.planTier && { plan: agy.planTier }),
      windows: agy.windows.map(w => ({
        key: w.id,
        label:
          !isAgyThirdParty(w.id) && /^(5h|7d)$/.test(w.label) && w.minutes
            ? standardLabel(w.minutes, t)
            : agyWindowLabel(w, t),
        minutes: w.minutes,
        used: w.usedPercentage,
        reset: validDate(w.resetsAt) ? w.resetsAt : null,
        thirdParty: isAgyThirdParty(w.id),
      })),
    })
  return reports
}

function formatPct(value: number, t: Translator): string {
  const percent = new Intl.NumberFormat(t.lang, {
    style: 'percent',
    maximumFractionDigits: 1,
  })
  if (value > 0 && value < 0.1) return `<${percent.format(0.001)}`
  if (value < 100 && value > 99.9) return `>${percent.format(0.999)}`
  return percent.format(value / 100)
}

function compactReset(reset: number, now: number, t: Translator): string {
  const minutes = Math.ceil((reset - now) / MIN)
  if (minutes > 5 * 60) {
    return daysFrom(reset, now) === 1 ? `${dayLabel(reset, t, now)}, ${timeOf(reset, t)}` : shortWhen(reset, t, now)
  }
  return t('quota.in', { duration: durationUntil(reset, now, t) })
}

function durationUntil(reset: number, now: number, t: Translator): string {
  const minutes = Math.ceil((reset - now) / MIN)
  const h = Math.floor(minutes / 60)
  return [h ? t('ago.h', { n: h }) : '', t('ago.min', { n: minutes % 60 })].filter(Boolean).join(' ')
}

function statusOf(w: Window, report: Report, now: number) {
  const passed = w.reset !== null && w.reset <= now
  const waiting = report.stale || passed
  const prediction =
    !waiting && w.minutes !== null
      ? forecast({ minutes: w.minutes, resetsAt: w.reset, usedPercentage: w.used }, report.observedAt, now)
      : null
  const elapsed =
    w.reset !== null && w.minutes !== null && report.observedAt !== null
      ? report.observedAt - (w.reset - w.minutes * MIN)
      : 0
  // Use the same observation threshold as the forecast. Extrapolate from time remaining at observation,
  // since spending since then is unknown.
  const rate =
    !waiting && w.minutes !== null && elapsed >= (w.minutes * MIN) / 10 && elapsed <= w.minutes * MIN
      ? (w.used * 60 * MIN) / elapsed
      : null
  const daily =
    rate !== null && report.observedAt !== null && w.reset !== null && w.reset - report.observedAt >= 24 * 60 * MIN
      ? ((100 - w.used) * 24 * 60 * MIN) / (w.reset - report.observedAt)
      : null
  return { w, waiting, passed, prediction, rate, daily }
}

const SOURCE = {
  codex: 'quota.sourceCodex',
  statusline: 'quota.sourceStatusline',
  usagebar: 'limits.hintUsagebar',
  unknown: 'limits.unknownSource',
}

export function StatusQuota({
  reports,
  now,
  onLayout,
  warning,
  onWarning,
}: {
  reports: Report[]
  now: number
  onLayout: () => void
  warning: string | null
  onWarning: (key: string | null) => void
}) {
  const t = useT()
  const prefix = useId()
  const touchWarning = useRef<string | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [used, setUsed] = useState(() => {
    try {
      return localStorage.getItem(KEY) === 'used'
    } catch {
      return false
    }
  })
  if (!reports.length) return null
  const choose = (next: boolean) => {
    setUsed(next)
    try {
      localStorage.setItem(KEY, next ? 'used' : 'remaining')
    } catch {}
  }
  return (
    <>
      <fieldset className="quota-mode" aria-label={t('quota.display')}>
        <button type="button" aria-pressed={!used} onClick={() => choose(false)}>
          {t('quota.remaining')}
        </button>
        <button type="button" aria-pressed={used} onClick={() => choose(true)}>
          {t('quota.used')}
        </button>
      </fieldset>
      {reports.map(report => {
        const windows = report.windows.map(w => statusOf(w, report, now))
        const leading = [300, 10080].flatMap(minutes =>
          windows
            .filter(({ w }) => !w.thirdParty && w.minutes === minutes)
            .sort((a, b) => Number(a.waiting) - Number(b.waiting) || b.w.used - a.w.used)
            .slice(0, 1),
        )
        const main = leading.length ? leading : windows.slice(0, 1)
        const critical = windows
          .flatMap(({ w, prediction }) => (prediction?.kind === 'out' ? [{ w, ...prediction }] : []))
          .sort((a, b) => a.at - b.at)[0]
        const exhausted = windows.filter(({ w, waiting }) => !waiting && !w.thirdParty && w.used === 100)
        const allLast = windows.every(({ prediction }) => prediction?.kind === 'lasts')
        const observed =
          report.observedAt === null ? t('limits.unknownTime') : resetWhen(report.observedAt, t, now, true)
        const row = ({ w, waiting, passed }: (typeof windows)[number]) => {
          const value = used ? w.used : 100 - w.used
          const risk = w.used >= 70 ? heat(w.used) : 'good'
          return (
            <div className={waiting ? 'quota-row quota-row-pending' : 'quota-row'} key={w.key}>
              <span title={w.thirdParty ? t('limits.agyOtherModelsHint') : undefined}>{w.label}</span>
              {waiting ? (
                <small className="quota-wait">{t(passed ? 'quota.resetPending' : 'quota.pending')}</small>
              ) : (
                <>
                  <span className={`quota-track ${risk}`} aria-hidden="true">
                    <i style={{ width: `${value}%` }} />
                  </span>
                  <span className="quota-value">{formatPct(value, t)}</span>
                  <small className="quota-reset">{w.reset === null ? '—' : compactReset(w.reset, now, t)}</small>
                </>
              )}
            </div>
          )
        }
        const open = expanded[report.key] === true
        const detailsId = `${prefix}-${report.key}`
        const warningId = `${detailsId}-warning`
        const warningOpen = warning === report.key
        const hasWarning = exhausted.length > 0 || critical !== undefined
        return (
          <section className="quota-provider" key={report.key} data-provider={report.provider}>
            <div className="quota-heading">
              <button
                type="button"
                className="quota-disclosure"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => {
                  setExpanded(current => ({
                    ...current,
                    [report.key]: !open,
                  }))
                  requestAnimationFrame(onLayout)
                }}
              >
                <span aria-hidden="true">
                  <ProviderMark item={{ agent: report.provider }} />
                </span>
                <b>{report.title}</b>
                {exhausted.length > 0 && <span className="quota-exhausted">{t('quota.exhausted')}</span>}
                <span className="quota-chevron" aria-hidden="true" />
              </button>
              {hasWarning && (
                <div
                  className="quota-warning-anchor"
                  onPointerEnter={e => {
                    if (e.pointerType === 'mouse') onWarning(report.key)
                  }}
                  onPointerLeave={e => {
                    if (e.pointerType === 'mouse' && !e.currentTarget.contains(document.activeElement)) onWarning(null)
                  }}
                >
                  <button
                    type="button"
                    className="quota-warning-trigger"
                    aria-label={t('quota.warningDetails')}
                    aria-describedby={warningId}
                    aria-expanded={warningOpen}
                    onPointerDown={e => {
                      touchWarning.current = e.pointerType === 'touch' ? report.key : null
                    }}
                    onPointerCancel={() => {
                      touchWarning.current = null
                    }}
                    onFocus={() => {
                      if (touchWarning.current !== report.key) onWarning(report.key)
                    }}
                    onBlur={() => onWarning(null)}
                    onClick={e => {
                      // Touch activation may arrive with or without a focus event (Safari).
                      const touch = e.detail !== 0 && touchWarning.current === report.key
                      touchWarning.current = null
                      onWarning(touch && warningOpen ? null : report.key)
                    }}
                  >
                    !
                  </button>
                  <div id={warningId} className="quota-warning-tip" role="tooltip" hidden={!warningOpen}>
                    {exhausted.map(({ w }) => (
                      <div key={w.key}>
                        <strong>
                          {t(report.provider === 'agy' ? 'limits.agyExhausted' : 'quota.exhausted')} · {w.label}
                        </strong>
                        <div>{t('limits.agyRemaining')}</div>
                        <div>
                          {w.reset === null
                            ? t('limits.agyResetUnknown')
                            : t('limits.agyReset', {
                                when: resetWhen(w.reset, t, now, true),
                              })}
                        </div>
                        {w.reset !== null && (
                          <div>
                            {t('limits.agyCountdown', {
                              duration: durationUntil(w.reset, now, t),
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                    {critical && (
                      <div>
                        {t('limits.forecastOut', {
                          window: critical.w.label,
                          at: resetWhen(critical.at, t, now, true),
                          reset: resetWhen(critical.resetsAt, t, now, true),
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            <div className="quota-windows">{main.map(row)}</div>
            {exhausted.length === 0 && critical && (
              <div className="quota-forecast warn">
                {t('quota.forecastOut', {
                  window: critical.w.label,
                  when: t('limits.resetDateTime', {
                    day: dayLabel(critical.at, t, now),
                    time: timeOf(critical.at, t),
                  }),
                })}
              </div>
            )}
            {allLast && <div className="quota-forecast good">{t('quota.forecastLasts')}</div>}
            <div className="quota-detail" id={detailsId} hidden={!open}>
              {windows.filter(w => !main.includes(w)).map(row)}
              {report.plan && <div>{t('quota.plan', { plan: report.plan })}</div>}
              <dl>
                {windows.map(({ w, prediction, rate, daily }) => (
                  <Fragment key={w.key}>
                    <dt>{t('quota.resetLabel', { window: w.label })}</dt>
                    <dd>{w.reset === null ? t('limits.agyResetUnknown') : resetWhen(w.reset, t, now, true)}</dd>
                    {rate !== null && (
                      <>
                        <dt>{t('quota.rate', { window: w.label })}</dt>
                        <dd>{t('quota.rateUnit', { value: formatPct(rate, t) })}</dd>
                      </>
                    )}
                    {prediction?.kind === 'out' && (
                      <>
                        <dt>{t('quota.exhaustion', { window: w.label })}</dt>
                        <dd>{resetWhen(prediction.at, t, now, true)}</dd>
                      </>
                    )}
                    {daily !== null && (
                      <>
                        <dt>{t('quota.daily', { window: w.label })}</dt>
                        <dd>{t('quota.dailyUnit', { value: formatPct(daily, t) })}</dd>
                      </>
                    )}
                  </Fragment>
                ))}
                <dt>{t(report.stale ? 'quota.stale' : 'quota.observed')}</dt>
                <dd>{observed}</dd>
              </dl>
              <div>{t(SOURCE[report.source], { time: observed })}</div>
            </div>
          </section>
        )
      })}
    </>
  )
}
