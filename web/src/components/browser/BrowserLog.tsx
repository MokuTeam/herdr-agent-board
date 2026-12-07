// Brief collapsed history of browser takeover and hand-back on this session's card (#1185).
// Mirrors DecisionRecord: shown in the sheet body only when the card has at least one entry.
import type { BrowserTakeoverEntry } from '../../../../src/core/browser-view.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { ago } from '../../models/card.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'

export function BrowserLog({ entries }: { entries: readonly BrowserTakeoverEntry[] }) {
  const t = useT()
  const { now } = useBoardContext()
  if (!entries.length) return null
  const newestFirst = [...entries].reverse()
  return (
    <details className="browser-log">
      <summary>
        {t('browser.log')} <span className="n">{entries.length}</span>
      </summary>
      {newestFirst.map(entry => {
        const why =
          entry.op === 'release' && entry.reason && entry.reason !== 'owner'
            ? ` (${t(`browser.log.reason.${entry.reason}`)})`
            : ''
        return (
          <div
            key={`${entry.at}-${entry.op}-${entry.profile}-${entry.tabId}-${entry.reason ?? ''}`}
            className="browser-log-row"
          >
            <span className="browser-log-op">
              {t(entry.op === 'take' ? 'browser.log.take' : 'browser.log.release')}
              {why}
            </span>
            <span className="browser-log-meta">
              {t('browser.sub', { profile: entry.profile, id: String(entry.tabId) })}
              {' · '}
              {ago(entry.at, now, t)}
            </span>
          </div>
        )
      })}
    </details>
  )
}
