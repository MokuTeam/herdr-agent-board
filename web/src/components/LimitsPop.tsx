// The unified Status & Usage popover under the top bar's Status button (#651).
// Keeps 100% compatibility with usage-only callers (tests); when `status` props are given,
// shows Presence quick switching, session summary, connection state, and active system alerts
// cleanly above the Claude usage report.
import { type Dispatch, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PresenceState } from '../../../src/core/presence.ts'
import { api, errorText } from '../api/client.ts'
import type { SetupNoteState } from '../hooks/useSetupNote.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { backupNoteText } from '../models/backup.ts'
import { pressAway } from '../models/click-away.ts'
import {
  AGY_LIMIT_COLOR,
  type AgyLimitInfo,
  agyLimitInfo,
  agyResetAt,
  CLAUDE_LIMIT_COLOR,
  isExhaustedGemini,
  limitInfo,
  pendingAgyWindows,
  popoverPosition,
  profileUsage,
} from '../models/limits.ts'
import { presenceBody, presenceSwitch } from '../models/presence.ts'
import { adminHere, remotePage } from '../models/remote-page.ts'
import { offersWakeSettings } from '../models/settings-menu.ts'
import { summaryParts, summaryText } from '../models/toolbar.ts'
import { isWakeView, noteShown, noteText } from '../models/wake.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import type { BoardAction } from '../state/board-ui.ts'
import { classNames } from './class-names.ts'
import { WarnIcon } from './icons.tsx'
import { AgyLimitsReport, LimitsReport } from './LimitsReport.tsx'
import { quotaReports, StatusQuota } from './StatusQuota.tsx'

type Pill = RefObject<HTMLButtonElement | null>

export interface LimitsPopProps {
  anchor: Pill
  /** When true, includes presence switcher, session summary, and system alerts above usage. */
  unified?: boolean
  setup?: SetupNoteState
  onBackup?: (() => void) | undefined
  onWake?: (() => void) | undefined
}

/** Closes the popover; `refocus` gives the focus back to the pill (Escape, Back, its close button). */
export function closeLimits(dispatch: Dispatch<BoardAction>, pill: Pill, refocus: boolean): void {
  dispatch({ type: 'limits', open: false })
  if (refocus) pill.current?.focus({ preventScroll: true })
}

export function LimitsPop({ anchor, unified = false, setup, onBackup, onWake }: LimitsPopProps) {
  const t = useT()
  const { data, connected, ui, dispatch, toast, now } = useBoardContext()
  const pop = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const [quotaWarning, setQuotaWarning] = useState<string | null>(null)
  const open = ui.limitsOpen
  const usage = profileUsage(data?.profiles, { connected })
  const rawAgy = data?.agyLimits
  const [agyClock, setAgyClock] = useState(0)
  const [previousAgy, setPreviousAgy] = useState<AgyLimitInfo | null>(null)
  const agyNow = Date.now()
  const agy = agyLimitInfo(rawAgy, {
    connected,
    now: agyNow,
    showExhausted: open,
    showElapsedGemini: open && unified,
  })
  const pending =
    open && (rawAgy === null || agy?.observedAt) ? pendingAgyWindows(agy, previousAgy, agyNow, unified) : []
  const report =
    agy && pending.length
      ? {
          ...agy,
          observedAt: agy.observedAt ?? previousAgy?.observedAt ?? null,
          stale: agy.stale,
          windows: [...agy.windows, ...pending],
        }
      : agy
  const quotaConnected = connected && !data?.stale
  const reports =
    unified && open
      ? quotaReports(data, report && !quotaConnected ? { ...report, stale: true } : report, quotaConnected, agyNow, t)
      : []
  const unifiedDeadline = reports.reduce(
    (next, entry) =>
      entry.windows.reduce((min, w) => (w.reset !== null && w.reset > agyNow ? Math.min(min, w.reset) : min), next),
    Infinity,
  )
  const deadline =
    report?.windows.reduce((next, w) => {
      const reset = agyResetAt(w)
      return isExhaustedGemini(w) && reset !== null && reset > agyNow ? Math.min(next, reset) : next
    }, Infinity) ?? Infinity

  const nextTick = unified ? unifiedDeadline : deadline
  const tickWithoutReset = reports.length > 0
  useEffect(() => {
    if (!open || (!tickWithoutReset && !Number.isFinite(nextTick))) return
    const remaining = Math.max(0, nextTick - Math.max(Date.now(), agyClock))
    const timer = setTimeout(() => setAgyClock(Date.now()), Math.min(60_000, remaining))
    return () => clearTimeout(timer)
  }, [open, nextTick, agyClock, tickWithoutReset])

  useEffect(() => {
    setPreviousAgy(previous => {
      if (!open || rawAgy === undefined) return null
      if (rawAgy === null) return previous
      const next = agyLimitInfo(rawAgy, { showExhausted: true, showElapsedGemini: unified })
      const retained = pendingAgyWindows(next, previous, Date.now(), unified)
      return next?.observedAt ? { ...next, windows: [...next.windows, ...retained] } : null
    })
  }, [open, rawAgy, unified])
  const presence = unified ? presenceSwitch(data?.presence, t) : null

  const close = useCallback((refocus: boolean) => closeLimits(dispatch, anchor, refocus), [dispatch, anchor])

  // Placed again whenever its text changes while it is open.
  useLayoutEffect(() => {
    if (open && pop.current && anchor.current) place(pop.current, anchor.current)
  })
  useLayoutEffect(() => {
    if (open) pop.current?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPress = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null
      if (!target?.closest('.quota-warning-anchor')) setQuotaWarning(null)
      if (target?.closest('#limits-pop, #limits')) return
      pressAway(e, window)
      close(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (pop.current?.querySelector('.quota-warning-trigger[aria-expanded="true"]')) {
        setQuotaWarning(null)
        return
      }
      close(true)
    }
    const onResize = () => close(false)
    addEventListener('pointerdown', onPress, true)
    addEventListener('keydown', onKey, true)
    addEventListener('resize', onResize)
    return () => {
      removeEventListener('pointerdown', onPress, true)
      removeEventListener('keydown', onKey, true)
      removeEventListener('resize', onResize)
      setQuotaWarning(null)
    }
  }, [open, close])

  const sendPresence = async (state: PresenceState) => {
    setBusy(true)
    try {
      await api.post('/api/presence', presenceBody(state, remotePage()))
    } catch (err) {
      toast(errorText(err, t), true)
    } finally {
      setBusy(false)
    }
  }

  const backupProblem = unified ? data?.backup?.problem : undefined
  const wakeView = isWakeView(data?.wake) ? data.wake : undefined
  // Wake's alert where its switches are: this computer's page, owner-admin (#694), the board's own server.
  const wakeDown = unified && offersWakeSettings(!adminHere(), data) && noteShown(wakeView, now) && !!onWake
  const setupWarn = unified && !!setup?.shown

  return (
    <div
      className="limits-pop"
      id="limits-pop"
      role="dialog"
      aria-labelledby="limits-title"
      tabIndex={-1}
      hidden={!open}
      ref={pop}
    >
      <header>
        <h3 id="limits-title">{t(unified ? 'tb.status' : agy ? 'limits.titleAll' : 'limits.title')}</h3>
        <button
          type="button"
          className="icon-button"
          id="limits-close"
          aria-label={t('sheet.closeLabel')}
          onClick={() => close(true)}
        >
          ×
        </button>
      </header>
      {unified && (
        <div className="status-pop-head">
          {presence && (
            <div className="status-pop-row">
              <span className="status-pop-lbl">{t('tb.presence')}</span>
              {/* biome-ignore lint/a11y/useSemanticElements: group keeps compact inline flex sizing without fieldset min-inline-size */}
              <div className="status-seg" role="group" aria-label={t('tb.presence')}>
                <button
                  type="button"
                  className={classNames('status-seg-btn', presence.state === 'here' && 'on')}
                  aria-pressed={presence.state === 'here'}
                  disabled={busy}
                  onClick={() => void sendPresence('here')}
                >
                  {t('tb.presenceHere')}
                </button>
                <button
                  type="button"
                  className={classNames('status-seg-btn', presence.state === 'away' && 'on')}
                  aria-pressed={presence.state === 'away'}
                  disabled={busy}
                  onClick={() => void sendPresence('away')}
                >
                  {t('tb.presenceAway')}
                </button>
                {presence.call && (
                  <button
                    type="button"
                    className={classNames('status-seg-btn', presence.state === 'call' && 'on')}
                    aria-pressed={presence.state === 'call'}
                    disabled={busy}
                    onClick={() => void sendPresence('call')}
                  >
                    {t('tb.presenceCall')}
                  </button>
                )}
              </div>
            </div>
          )}
          {presence?.offer && (
            <button
              type="button"
              className="status-pop-offer"
              disabled={busy}
              onClick={() => presence.offer && void sendPresence(presence.offer.state)}
            >
              {presence.offer.text}
            </button>
          )}
          <div className="status-pop-row quota-status-line">
            <span className={classNames('status-pop-val', connected && !data?.stale && 'ok')}>
              <span className="quota-connection-dot" aria-hidden="true" />
              {!connected ? t('live.none') : data?.stale ? t('live.staleShort') : t('live.on')}
            </span>
            {data && <span className="status-pop-lbl">{summaryText(summaryParts(data.items, t))}</span>}
          </div>
          {(setupWarn || backupProblem || wakeDown) && (
            <div className="status-pop-alerts">
              {setupWarn && setup && (
                <button
                  type="button"
                  className="status-pop-alert"
                  onClick={() => {
                    close(false)
                    setup.toggle()
                  }}
                >
                  <WarnIcon />
                  <span>{t('setup.incomplete')}</span>
                </button>
              )}
              {backupProblem && (
                <button
                  type="button"
                  className="status-pop-alert"
                  onClick={() => {
                    const text = backupNoteText(backupProblem, t)
                    close(false)
                    if (onBackup) onBackup()
                    else toast(text, true)
                  }}
                >
                  <WarnIcon />
                  <span>{backupNoteText(backupProblem, t)}</span>
                </button>
              )}
              {wakeDown && onWake && (
                <button
                  type="button"
                  id="wake-note"
                  className="status-pop-alert"
                  title={t('wake.stoppedHint')}
                  onClick={() => {
                    close(false)
                    onWake()
                  }}
                >
                  <WarnIcon />
                  <span>{wakeView && noteText(wakeView, t, now)}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div id="limits-content">
        {unified ? (
          <StatusQuota
            reports={reports}
            now={agyNow}
            warning={quotaWarning}
            onWarning={setQuotaWarning}
            onLayout={() => {
              if (pop.current && anchor.current && open) place(pop.current, anchor.current)
            }}
          />
        ) : (
          <>
            {usage ? (
              usage.map(u => (
                <section key={u.id} className="limits-for" data-profile={u.id}>
                  <h4 style={{ '--c': u.color }}>{u.title}</h4>
                  {u.lim.windows.length ? (
                    <LimitsReport lim={u.lim} />
                  ) : (
                    <p className="limits-none">{t('limits.noSession')}</p>
                  )}
                </section>
              ))
            ) : agy ? (
              <section className="limits-for" data-provider="claude">
                <h4 style={{ '--c': CLAUDE_LIMIT_COLOR }}>{t('limits.claudeTitle')}</h4>
                <LimitsReport lim={limitInfo(data?.limits, { connected })} />
              </section>
            ) : (
              <LimitsReport lim={limitInfo(data?.limits, { connected })} />
            )}
            {agy && (
              <section className="limits-for" data-provider="agy">
                <h4 style={{ '--c': AGY_LIMIT_COLOR }}>
                  {agy.planTier ? `${t('limits.agyTitle')} · ${agy.planTier}` : t('limits.agyTitle')}
                </h4>
                {report?.windows.length ? (
                  <AgyLimitsReport lim={report} now={agyNow} />
                ) : (
                  <p className="limits-none">{t('limits.agyUnavailable')}</p>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function place(pop: HTMLElement, anchor: HTMLElement): void {
  const { left, top } = popoverPosition(anchor.getBoundingClientRect(), pop.getBoundingClientRect(), {
    width: innerWidth,
    height: innerHeight,
  })
  pop.style.left = `${left}px`
  pop.style.top = `${top}px`
}
