// Settings → MokuPilot…, a panel like Phones… and Sleep and wake…, always offered so the mode can
// be changed whether a call is offered or not (with "mokupilot": false it says so): where "Call in
// MokuPilot" starts the call, three choices with a line each (src/core/mokupilot-mode.ts): Auto,
// This machine, The computer you're viewing from. Under Auto, where a call from this very browser
// starts right now and what decided it, as the board answers GET /api/mokupilot; under the link,
// what MokuPilot on the viewer's computer needs. A choice goes to the board at once (POST
// /api/mokupilot), and the panel asks again.
import { useCallback, useEffect, useState } from 'react'
import type { LiveSnapshot } from '../../../../src/core/mokupilot-live.ts'
import { api, errorText, postJson } from '../../api/client.ts'
import { useLatest } from '../../hooks/useLatest.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import {
  isMokupilotLaunchReply,
  isMokupilotView,
  launchToastLine,
  MOKUPILOT_MODES,
  type MokupilotMode,
  type MokupilotView,
  nowLine,
  whyLine,
} from '../../models/mokupilot.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { classNames } from '../class-names.ts'
import { Panel, type PanelBack } from '../panel/Panel.tsx'

export interface MokupilotPanelProps {
  open: boolean
  onClose(): void
  back?: PanelBack | undefined
}

export function MokupilotPanel({ open, onClose, back }: MokupilotPanelProps) {
  const t = useT()
  const { canEdit, toast, data } = useBoardContext()
  const latest = useLatest({ t, toast })
  const [view, setView] = useState<MokupilotView | null>(null)
  const [saving, setSaving] = useState(false)
  const [launching, setLaunching] = useState(false)

  const ask = useCallback(async () => {
    try {
      setView(await api.get('/api/mokupilot', isMokupilotView, { cache: 'no-store' }))
    } catch (err) {
      const { t, toast } = latest.current
      toast(errorText(err, t), true)
    }
  }, [latest])

  // Asked each time it opens: the answer is this browser's, and the mode may have changed by hand.
  useEffect(() => {
    if (open) void ask()
  }, [open, ask])

  const choose = async (mode: MokupilotMode) => {
    if (view?.mode === mode) return
    setSaving(true)
    try {
      await api.post('/api/mokupilot', { mode })
    } catch (err) {
      const { t, toast } = latest.current
      toast(errorText(err, t), true)
    }
    await ask()
    setSaving(false)
  }

  const launch = async () => {
    setLaunching(true)
    try {
      const res = await api.post('/api/mokupilot/launch', {}, isMokupilotLaunchReply)
      const { t, toast } = latest.current
      toast(launchToastLine(res, t))
      await ask()
    } catch (err) {
      const { t, toast } = latest.current
      toast(errorText(err, t), true)
    } finally {
      setLaunching(false)
    }
  }

  return (
    <Panel
      id="mokupilot-sheet"
      kind="mokupilot"
      back={back}
      open={open}
      onClose={onClose}
      title={
        <>
          <h2>{t('mokupilot.title')}</h2>
          <p className="sheet-meta">{t('mokupilot.about')}</p>
        </>
      }
    >
      {open && canEdit && data?.fsToken && !view?.off && <LiveCall token={data.fsToken} />}
      <MokupilotBody
        view={view}
        disabled={!canEdit || !view || saving}
        launching={launching}
        onChoose={mode => void choose(mode)}
        onLaunch={() => void launch()}
      />
    </Panel>
  )
}

export interface MokupilotBodyProps {
  /** GET /api/mokupilot's answer; null while the board is asked. */
  view: MokupilotView | null
  disabled: boolean
  launching?: boolean
  onChoose(mode: MokupilotMode): void
  onLaunch?: () => void
}

/** MokuPilot missing on the board's computer is a warning only when a call from this browser would
 *  start there: This machine is chosen, or Auto picks it. Otherwise it is a plain note. */
function missingMatters(view: MokupilotView): boolean {
  return view.mode === 'local' || (view.mode === 'auto' && view.auto.resolved === 'local')
}

/** The three choices, each with its line; under Auto where a call from this browser starts now. */
export function MokupilotBody({ view, disabled, launching, onChoose, onLaunch }: MokupilotBodyProps) {
  const t = useT()
  const target = view?.target ?? null
  const statusKey = target
    ? !target.online
      ? 'mokupilot.status.offline'
      : target.running
        ? 'mokupilot.status.running'
        : 'mokupilot.status.installed'
    : null
  return (
    <div className="sheet-body cats-body mokupilot-body">
      {target && statusKey && (
        <div className="mokupilot-app">
          <div className="mokupilot-app-info">
            <span
              className={classNames('mokupilot-dot', target.running && 'running', !target.online && 'offline')}
              aria-hidden="true"
            />
            <div className="mokupilot-app-text">
              <div className="mokupilot-app-head">
                <strong>MokuPilot</strong>
                {target.version && <span className="mokupilot-ver">v{target.version}</span>}
              </div>
              <span className="sheet-meta">{t(statusKey, { device: target.title })}</span>
            </div>
          </div>
          <button
            type="button"
            id="mokupilot-launch-btn"
            className="mokupilot-launch-btn"
            disabled={disabled || !!launching || !target.online || !onLaunch}
            title={t(target.running ? 'mokupilot.showHint' : 'mokupilot.launchHint', { device: target.title })}
            aria-label={t(target.running ? 'mokupilot.showHint' : 'mokupilot.launchHint', { device: target.title })}
            onClick={() => onLaunch?.()}
          >
            {t(target.running ? 'mokupilot.show' : 'mokupilot.launch')}
          </button>
        </div>
      )}
      {view?.off && <p className="sheet-meta mokupilot-off">{t('mokupilot.offNote')}</p>}
      <div className="mokupilot-modes" role="radiogroup" aria-label={t('mokupilot.about')}>
        {MOKUPILOT_MODES.map(mode => (
          <label className="mokupilot-mode" key={mode} data-mode={mode}>
            <input
              type="radio"
              name="mokupilot-mode"
              value={mode}
              checked={view?.mode === mode}
              disabled={disabled || !!view?.off}
              onChange={() => onChoose(mode)}
            />
            <span className="mokupilot-mode-text">
              <strong>{t(`mokupilot.mode.${mode}`)}</strong>
              <span className="sheet-meta">{t(`mokupilot.mode.${mode}Line`)}</span>
              {mode === 'auto' && (
                <span className="mokupilot-now" data-resolved={view?.auto.resolved ?? ''}>
                  {nowLine(view, t)}
                  {view && <span className="sheet-meta mokupilot-why">{whyLine(view, t)}</span>}
                </span>
              )}
              {mode === 'link' && <span className="sheet-meta mokupilot-note">{t('mokupilot.linkNote')}</span>}
              {mode === 'local' && view?.here === 'missing' && (
                <span className={`sheet-meta ${missingMatters(view) ? 'mokupilot-missing' : 'mokupilot-note'}`}>
                  {t(missingMatters(view) ? 'mokupilot.hereMissing' : 'mokupilot.hereMissingFine')}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>
    </div>
  )
}

function LiveCall({ token }: { token: string }) {
  const t = useT()
  const [active, setActive] = useState(false)
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null)
  useEffect(() => {
    if (!active) return
    const abort = new AbortController()
    async function read() {
      const res = await postJson(
        `/api/mokupilot/live?t=${encodeURIComponent(token)}`,
        {},
        { signal: abort.signal, redirect: 'error' },
      )
      if (!res.ok || !res.body) return
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let pending = ''
      while (!abort.signal.aborted) {
        const chunk = await reader.read()
        if (chunk.done) return
        const parts = (pending + chunk.value).split('\n')
        pending = parts.pop() ?? ''
        for (const part of parts) if (!abort.signal.aborted) setSnapshot(JSON.parse(part))
      }
    }
    void read()
      .catch(() => {})
      .finally(() => {
        if (!abort.signal.aborted) setSnapshot(null)
      })
    return () => {
      abort.abort()
      setSnapshot(null)
    }
  }, [active, token])
  return (
    <details onToggle={e => setActive(e.currentTarget.open)}>
      <summary>{t('mokupilot.live')}</summary>
      {snapshot ? <LiveText value={snapshot} /> : <p>{t('mokupilot.unavailable')}</p>}
    </details>
  )
}

export function LiveText({ value }: { value: LiveSnapshot }) {
  const t = useT()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  if (!value.phase) return <p>{t('mokupilot.idle')}</p>
  const label = (key: 'mic' | 'system') => t(key === 'mic' ? 'mokupilot.mic' : 'mokupilot.system')
  return (
    <section style={{ overflowWrap: 'anywhere' }}>
      {value.phase === 'interrupted' && <strong>{t('mokupilot.interrupted')}</strong>}
      {value.phase === 'paused' && <strong>{t('mokupilot.paused')}</strong>}
      {value.fault && <p role="alert">{t('mokupilot.fault')}</p>}
      {(['mic', 'system'] as const).map(k => {
        const warning = value.quiet[k]
        if (value.phase !== 'recording' || warning === undefined || (typeof warning === 'number' && warning > now))
          return null
        const message =
          warning === 'no_right'
            ? t('mokupilot.noRight')
            : warning === 'device_gone'
              ? t('mokupilot.deviceGone')
              : t('mokupilot.silent')
        return (
          <p key={k}>
            {label(k)} · {message}
          </p>
        )
      })}
      {value.lines.map(l => (
        <p key={l.id}>
          <bdi>{l.voice || label(l.source)}</bdi> · <bdi>{l.text}</bdi>
        </p>
      ))}
      {(['mic', 'system'] as const).map(
        k =>
          value.partials[k] && (
            <p key={k}>
              <i>
                {label(k)} · <bdi>{value.partials[k]}</bdi>
              </i>
            </p>
          ),
      )}
    </section>
  )
}
