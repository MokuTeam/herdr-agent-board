// The column titles above the lanes, with the count of cards in the lanes on show; a column with
// no card on show narrows to its head (hooks/useColumnWidths.ts), quieter. Each names its column
// (data-col): "Idle"'s has a menu (models/board-menus.ts). The one shown alone (`only`, by the
// Terminal style's keys) says so (data-only).
import type { ReactNode } from 'react'
import type { ColumnId } from '../../../src/core/types.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import type { ColumnHead } from '../models/toolbar.ts'
import { DownIcon } from './icons.tsx'

export interface IdleControl {
  collapsed: boolean
  onToggle(): void
}

/** The same control in the column head and the stacked layout's Idle labels. */
export function IdleToggle({
  collapsed,
  onToggle,
  children,
  count,
}: IdleControl & { children?: ReactNode; count?: number }) {
  const t = useT()
  const title = t(collapsed ? 'sub.unfold' : 'sub.fold', { title: t('col.idle') })
  return (
    <button
      type="button"
      className={count ? 'idle-toggle idle-count' : 'idle-toggle'}
      aria-expanded={!collapsed}
      aria-label={count ? `${title} (${count})` : undefined}
      title={title}
      onClick={onToggle}
    >
      {children ?? count}
      <DownIcon />
    </button>
  )
}

export function ColumnsHead({
  heads,
  only = null,
  ...idle
}: IdleControl & { heads: ColumnHead[]; only?: ColumnId | null }) {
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
            {c.id === 'idle' ? <IdleToggle {...idle}>{label}</IdleToggle> : label}
          </div>
        )
      })}
    </div>
  )
}
