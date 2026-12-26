// One lane of the board: its tag and count, a "new session here" button, and its cards in the
// columns. Empty or filtered lanes stay in the page, hidden by the stylesheet (a drag shows
// the empty ones as drop places).
// Each sub-lane has a single head and its own row of the same grid (#1308).
import type { ReactNode } from 'react'
import type { Item } from '../../../src/core/types.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { bandFolded, type ColumnView, type DropLit, type LaneView } from '../models/board-view.ts'
import { durationText } from '../models/time.ts'
import { COLUMN_COLORS } from '../models/toolbar.ts'
import { type IdleControl, IdleToggle } from './ColumnsHead.tsx'
import { classNames } from './class-names.ts'
import { DownIcon, PlusIcon } from './icons.tsx'

/**
 * Where a new session starts: in a lane, or by a session (its lane and folder: the sheet's "New
 * here"); from the menus also in a new workspace, or in a folder (a folder chip's "New here").
 */
export type NewSessionContext = { category?: string; item?: Item; newWorkspace?: boolean; cwd?: string }

export interface LaneProps {
  lane: LaneView
  idle: IdleControl
  /** The lane or column lit up as the drop place of a drag. */
  lit: DropLit | null
  /** New sessions go through herdr: they wait for fresh data like going to a session does. */
  canMutate: boolean
  onNewSession(ctx: NewSessionContext, from: HTMLElement): void
  /** A click on its head (the categories panel opens at the lane). */
  onHead?: () => void
  /** Today's billed seconds of this client (#233); none: no total shown. */
  time?: number | undefined
  /** config.json's `time` does not check out: the total is marked, and its hint says so. */
  timeProblem?: boolean | undefined
  /** A click on that total: the Time panel on this client. */
  onTime?: () => void
  renderCard(item: Item): ReactNode
  /** Its sub-lanes folded (#1251), by foldKey; none given: none. */
  folded?: ReadonlySet<string>
  /** A click on a sub-lane's head folds or unfolds its whole band. */
  onFold?: (sub: string) => void
}

const NO_FOLDS: ReadonlySet<string> = new Set()

export function Lane({
  lane,
  idle,
  lit,
  canMutate,
  onNewSession,
  onHead,
  time,
  timeProblem,
  onTime,
  renderCard,
  folded = NO_FOLDS,
  onFold,
}: LaneProps) {
  const t = useT()
  const litHere = lit?.lane === lane.id ? lit : null
  const group = litHere?.group

  function grid(columns: ColumnView[], sub = '') {
    return (
      <div
        className={classNames(
          'lane-grid',
          !sub && lane.subs && !columns.some(c => c.items.length || c.hidden) && 'sub-empty',
        )}
      >
        {columns.map(col => {
          const label = (
            <>
              <span className="dot" style={{ '--c': COLUMN_COLORS[col.id] }} />
              {t(`col.${col.id}`)}
              {col.hidden ? <span className="n">{col.hidden}</span> : null}
            </>
          )
          return (
            <div
              key={col.id}
              className={classNames(
                'col',
                (col.items.length > 0 || !!col.hidden) && 'has-cards',
                (group ? group.sub === sub && group.col === col.id : !sub && litHere?.column === col.id) && 'drop',
              )}
              data-col={col.id}
            >
              {/* The column's title for a narrow window, where the columns stack; it stays first. */}
              <div className="col-label">{col.id === 'idle' ? <IdleToggle {...idle}>{label}</IdleToggle> : label}</div>
              {col.hidden ? <IdleToggle {...idle} count={col.hidden} /> : null}
              {col.items.map(renderCard)}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <section
      className={classNames(
        'lane',
        !lane.items.length && 'empty-lane',
        !lane.shown && 'filtered',
        litHere?.column === null && !group && 'drop',
      )}
      data-cat={lane.id}
      data-subs={lane.subs ? '' : undefined}
      style={{ '--lane': lane.color }}
    >
      <div className="lane-bar">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a shortcut by mouse, as before; the toolbar's Categories is the way by keys */}
        <header className="lane-head" onClick={() => onHead?.()}>
          <span className="lane-tag">{lane.title}</span>
          <span className="lane-count">{lane.items.length || ''}</span>
        </header>
        {time ? (
          <button
            type="button"
            className={classNames('lane-time', timeProblem && 'problem')}
            title={t(timeProblem ? 'time.laneTotalProblem' : 'time.laneTotalHint')}
            onClick={() => onTime?.()}
          >
            {t('time.laneTotal', { hours: durationText(time, t) })}
          </button>
        ) : null}
        <button
          type="button"
          className="lane-new"
          title={t(canMutate ? 'launch.inLane' : 'mobile.readOnly')}
          aria-label={t('launch.inLane')}
          disabled={!canMutate}
          onClick={e => onNewSession({ category: lane.id }, e.currentTarget)}
        >
          <PlusIcon />
        </button>
      </div>
      {grid(lane.columns)}
      {lane.subs?.map(sub => {
        const closed = bandFolded(lane, sub, folded)
        return (
          <div
            key={sub.id}
            className={classNames(
              'sub-group',
              !sub.n && 'sub-empty',
              closed && 'folded',
              group?.sub === sub.id && group.col === null && 'drop',
            )}
            data-sub={sub.id}
            style={{ '--sub': sub.color }}
          >
            <button
              type="button"
              className="sub-head"
              aria-expanded={!closed}
              disabled={!!sub.revealed}
              title={sub.revealed ? t(sub.revealed) : t(closed ? 'sub.unfold' : 'sub.fold', { title: sub.title })}
              onClick={() => onFold?.(sub.id)}
            >
              <span className="sub-dot" aria-hidden="true" />
              <span className="sub-title">{sub.title}</span>
              <span className="sub-count">{sub.n || ''}</span>
              {!sub.revealed && <DownIcon />}
            </button>
            {!closed && grid(sub.columns, sub.id)}
          </div>
        )
      })}
    </section>
  )
}
