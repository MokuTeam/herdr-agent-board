import { useT } from '../../i18n/I18nProvider.tsx'
import { zoomBar } from '../../models/files.ts'
import type { ZoomState } from '../../models/zoom.ts'
import type { ImageZoom } from './zoom.ts'

export function PictureZoom({ state, adjust }: { state: ZoomState; adjust: ImageZoom['adjust'] }) {
  const t = useT()
  const level = zoomBar(state, t).level
  const button = (by: -1 | 0 | 1, text: string, hint: string) => (
    <button
      type="button"
      className="ql-zoom-button"
      title={hint}
      aria-label={by === 0 ? `${level} · ${hint}` : hint}
      onClick={() => adjust?.(by)}
    >
      {text}
    </button>
  )
  return (
    <span className="ql-zoom picture-zoom">
      {button(-1, '−', t('ql.zoomOut'))}
      {button(0, level, t('ql.fitHint'))}
      {button(1, '+', t('ql.zoomIn'))}
    </span>
  )
}
