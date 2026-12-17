// The column titles above the lanes, with the count of cards in the lanes on show; a column with
// no card on show narrows to its head (hooks/useColumnWidths.ts), quieter. Each names its column
// (data-col): "Idle"'s has a menu (models/board-menus.ts). The one shown alone (`only`, by the
// Terminal style's keys) says so (data-only).
import type { ReactNode } from 'react'
import type { ColumnId } from '../../../src/core/types.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import type { ColumnHead } from '../models/toolbar.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { DownIcon } from './icons.tsx'

/** The same control in the column head and the stacked layout's Idle labels. */
export function IdleToggle({ children, count }: { children?: ReactNode; count?: number }) {
  const { data, ui, dispatch } = useBoardContext()
  const t = useT()
  if (!data?.subLanes) return children
  const title = t(ui.idleCollapsed ? 'sub.unfold' : 'sub.fold', { title: t('col.idle') })
  return (
    <button
      type="button"
      className={count ? 'idle-toggle idle-count' : 'idle-toggle'}
      aria-expanded={!ui.idleCollapsed}
      aria-label={count ? `${title} (${count})` : undefined}
      title={title}
      onClick={() => dispatch({ type: 'toggleIdle' })}
    >
      {children ?? count}
      <DownIcon />
    </button>
  )
}

export function ColumnsHead({ heads, only = null }: { heads: ColumnHead[]; only?: ColumnId | null }) {
  return (
    <div className="columns-head" id="columns-head">
      {heads.map(c => {
        const label = (
          <>
            <span className="dot" style={{ '--c': c.color }} />
            <span className="t">{c.title}</span>
            <span className="n">{c.n}</span>
          </>
        )
        return (
          <div
            className={c.vacant ? 'col-head vacant' : 'col-head'}
            key={c.id}
            data-col={c.id}
            data-only={c.id === only ? '' : undefined}
          >
            {c.id === 'idle' ? <IdleToggle>{label}</IdleToggle> : label}
          </div>
        )
      })}
    </div>
  )
}
