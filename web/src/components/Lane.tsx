// One lane of the board: its tag and count, a "new session here" button, and its cards in the
// columns. Empty or filtered lanes stay in the page, hidden by the stylesheet (a drag shows
// the empty ones as drop places). While sub-lanes are on (#1251), a lane that has them shows in
// each column its own cards first, then a group per sub-lane: a small head (its dot, title, count
// in the column, a chevron) that folds the sub-lane in every column, and its cards. A group with
// no cards in a column shows only while a card is dragged, as a drop place.
import type { ReactNode } from 'react'
import type { Item } from '../../../src/core/types.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { type ColumnGroup, type ColumnView, type DropLit, foldKey, type LaneView } from '../models/board-view.ts'
import { durationText } from '../models/time.ts'
import { COLUMN_COLORS } from '../models/toolbar.ts'
import { classNames } from './class-names.ts'
import { DownIcon, PlusIcon } from './icons.tsx'

/**
 * Where a new session starts: in a lane, or by a session (its lane and folder: the sheet's "New
 * here"); from the menus also in a new workspace, or in a folder (a folder chip's "New here").
 */
export type NewSessionContext = { category?: string; item?: Item; newWorkspace?: boolean; cwd?: string }

export interface LaneProps {
  lane: LaneView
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
  /** A sub-lane's head clicked: it folds, or unfolds, in every column (#1251). */
  onFold?: (sub: string) => void
}

const NO_FOLDS: ReadonlySet<string> = new Set()

export function Lane({
  lane,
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
      <div className="lane-grid">
        {lane.columns.map(col => (
          <div
            key={col.id}
            className={classNames(
              'col',
              col.items.length > 0 && 'has-cards',
              litHere?.column === col.id && !group && 'drop',
            )}
            data-col={col.id}
          >
            {/* The column's title for a narrow window, where the columns stack; it stays first. */}
            <div className="col-label">
              <span className="dot" style={{ '--c': COLUMN_COLORS[col.id] }} />
              {t(`col.${col.id}`)}
            </div>
            {col.groups ? (
              <SubGroups lane={lane} col={col} groups={col.groups} folded={folded} lit={group} onFold={onFold}>
                {renderCard}
              </SubGroups>
            ) : (
              col.items.map(renderCard)
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

interface SubGroupsProps {
  lane: LaneView
  col: ColumnView
  groups: ColumnGroup[]
  folded: ReadonlySet<string>
  lit: DropLit['group']
  onFold: ((sub: string) => void) | undefined
  children(item: Item): ReactNode
}

/** A column of a lane drawn with sub-lanes (#1251): the lane's own cards, then each sub-lane's group. */
function SubGroups({ lane, col, groups, folded, lit, onFold, children: renderCard }: SubGroupsProps) {
  const t = useT()
  const [own, ...subs] = groups
  return (
    <>
      {own?.items.map(renderCard)}
      {subs.map(g => {
        const sub = lane.subs?.find(s => s.id === g.sub)
        if (!sub) return null
        const closed = folded.has(foldKey(lane.id, g.sub))
        const n = g.items.length
        return (
          <div
            key={g.sub}
            className={classNames(
              'sub-group',
              !n && 'sub-empty',
              closed && 'folded',
              lit?.sub === g.sub && (lit.col === null || lit.col === col.id) && 'drop',
            )}
            data-sub={g.sub}
            style={{ '--sub': sub.color }}
          >
            <button
              type="button"
              className="sub-head"
              aria-expanded={!closed}
              title={t(closed ? 'sub.unfold' : 'sub.fold', { title: sub.title })}
              onClick={() => onFold?.(g.sub)}
            >
              <span className="sub-dot" aria-hidden="true" />
              <span className="sub-title">{sub.title}</span>
              <span className="sub-count">{n || ''}</span>
              <DownIcon />
            </button>
            {!closed && g.items.map(renderCard)}
          </div>
        )
      })}
    </>
  )
}
