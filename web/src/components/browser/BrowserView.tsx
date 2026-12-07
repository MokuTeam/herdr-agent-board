// Live browser viewer modal / side-window (#1185): renders scaled tab frames on a canvas, a
// multi-tab picker when > 1 tab exists, Take over / Hand back control toggle, unambiguous
// "You have input" indicator, and keyboard/mouse capture exclusively while taken over.
import { useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import type { BrowserViewEngine, BrowserViewSnapshot } from '../../hooks/useBrowserView.ts'
import { useCardWindow } from '../../hooks/useCardWindow.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { useStore } from '../../state/store.ts'
import { classNames } from '../class-names.ts'
import { CardWindowSwitch } from '../panel/CardWindowSwitch.tsx'

export function BrowserIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M1.5 5.5h13" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="3.7" cy="4" r="0.6" fill="currentColor" />
      <circle cx="5.7" cy="4" r="0.6" fill="currentColor" />
    </svg>
  )
}

export function BrowserViewWindow({
  engine,
  view,
  cardWindow,
}: {
  engine: BrowserViewEngine
  view: BrowserViewSnapshot
  cardWindow?: ReturnType<typeof useCardWindow>
}) {
  const t = useT()
  const titleId = useId()
  const { refs } = engine
  const isSide = cardWindow?.view === 'panel'

  useEffect(() => {
    engine.setSide(isSide)
  }, [engine, isSide])

  const held = view.holder === 'person'

  return (
    <div
      ref={refs.layer}
      className={classNames('bv-layer', view.open && 'open', isSide && 'bv-side')}
      role="dialog"
      aria-modal={!isSide}
      aria-labelledby={titleId}
      data-side={isSide ? 'right' : undefined}
      data-held={held ? 'true' : 'false'}
      hidden={view.hidden}
    >
      {!isSide && <div ref={refs.scrim} className="bv-scrim" onClick={() => engine.clickClose()} aria-hidden="true" />}
      <div ref={refs.win} className="bv-win">
        <header className="bv-head">
          <div className="bv-title-wrap">
            <span className="bv-title" id={titleId}>
              {view.title}
            </span>
            {view.sub && <span className="bv-sub">{view.sub}</span>}
          </div>

          {view.tabs.length > 1 && (
            <select
              className="bv-tabs"
              aria-label={t('browser.open')}
              value={
                view.activeProfile !== null && view.activeTabId !== null
                  ? `${view.activeProfile}:${view.activeTabId}`
                  : ''
              }
              onChange={e => {
                const idx = e.target.value.lastIndexOf(':')
                if (idx <= 0) return
                const profile = e.target.value.slice(0, idx)
                const tabId = Number(e.target.value.slice(idx + 1))
                if (Number.isInteger(tabId)) engine.selectTab(profile, tabId)
              }}
            >
              {view.tabs.map(tab => (
                <option key={`${tab.profile}:${tab.tab_id}`} value={`${tab.profile}:${tab.tab_id}`}>
                  {tab.label}
                </option>
              ))}
            </select>
          )}

          <span className={classNames('bv-badge', view.badgeHeld && 'is-held')} role="status">
            <span className="bv-badge-dot" aria-hidden="true" />
            {view.badge}
          </span>

          <div className="bv-actions">
            {held ? (
              <button
                type="button"
                className="bv-btn bv-release"
                disabled={view.pendingControl}
                onClick={() => void engine.handBack()}
              >
                {t('browser.release')}
              </button>
            ) : (
              <button
                type="button"
                className="bv-btn bv-take"
                disabled={!view.canTake}
                onClick={() => void engine.takeOver()}
              >
                {t('browser.take')}
              </button>
            )}
            {cardWindow?.toggle && <CardWindowSwitch view={cardWindow.view} onToggle={cardWindow.toggle} />}
            <button
              type="button"
              className="bv-x"
              aria-label={t('close')}
              title={t('close')}
              onClick={() => engine.clickClose()}
            >
              ×
            </button>
          </div>
        </header>

        <div ref={refs.stage} className={classNames('bv-stage', held && 'is-held')}>
          <canvas
            ref={refs.canvas}
            className="bv-canvas"
            style={{ width: `${view.canvasW}px`, height: `${view.canvasH}px` }}
            onPointerDown={e => engine.onPointerDown(e)}
            onPointerUp={e => engine.onPointerUp(e)}
            onPointerCancel={e => engine.onPointerCancel(e)}
            onPointerMove={e => engine.onPointerMove(e)}
            onWheel={e => engine.onWheel(e)}
            onContextMenu={e => {
              if (held) e.preventDefault()
            }}
            onClick={() => engine.focusInput()}
          />
          <textarea
            ref={refs.input}
            className="bv-keys"
            data-own-keys=""
            aria-label={t('browser.open')}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            tabIndex={held ? 0 : -1}
          />
          {view.overlay && (
            <div className="bv-overlay" role="status">
              <p className="bv-overlay-text">{view.overlay}</p>
              {view.canRetry && (
                <button type="button" className="bv-btn" onClick={() => engine.retry()}>
                  {t('browser.retry')}
                </button>
              )}
            </div>
          )}
        </div>

        <footer className="bv-foot">
          <span className="bv-foot-status">{view.foot}</span>
          {view.activeUrl && (
            <span className="bv-foot-url" title={view.activeUrl}>
              {view.activeUrl}
            </span>
          )}
        </footer>
      </div>
    </div>
  )
}

export function BrowserView({ engine }: { engine: BrowserViewEngine }) {
  const view = useStore(engine.view)
  const cardWindow = useCardWindow('browser')
  if (typeof document === 'undefined') return null
  return createPortal(<BrowserViewWindow engine={engine} view={view} cardWindow={cardWindow} />, document.body)
}
