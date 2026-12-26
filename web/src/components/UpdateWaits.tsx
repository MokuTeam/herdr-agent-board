import { useT } from '../i18n/I18nProvider.tsx'
import { useBoardContext } from '../state/BoardProvider.tsx'

/** The board was updated, and the page waits with its reload for what is not sent yet (#451, models/unsent.ts). */
export function UpdateWaits() {
  const t = useT()
  const { updateWaits } = useBoardContext()
  if (!updateWaits) return null
  return (
    <p id="update-waits" className="update-waits" role="status">
      <span>{t('update.waits')}</span>
      <button type="button" className="update-waits-now" onClick={() => location.reload()}>
        {t('update.waits.now')}
      </button>
    </p>
  )
}
