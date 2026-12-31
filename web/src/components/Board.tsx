// The board: one lane per category, its cards in the columns. Every change of place animates
// with a spring from where the card was (useFlip), and a card can be dragged to another lane or
// column (useCardDrag); a click opens it, its buttons act on the session. Pointing at a card marks
// the sessions it works with. A card back from the archive comes out of the Archive button.
// While sub-lanes are on (#1251), their folds are this browser's (models/sub-lanes.ts).
import {
  type KeyboardEvent,
  type MouseEvent,
  type UIEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { BoardCategory } from '../../../src/core/payload.ts'
import type { Item } from '../../../src/core/types.ts'
import { type Archive, flyFromArchive } from '../hooks/useArchive.ts'
import { useBoardView } from '../hooks/useBoardView.ts'
import { useCardDrag } from '../hooks/useCardDrag.ts'
import { useFlip } from '../hooks/useFlip.ts'
import { useGoToSession } from '../hooks/useGoToSession.ts'
import { useSessionActions } from '../hooks/useSessionActions.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { dropWhy } from '../models/archive-drop.ts'
import { anyShown, drawnItems, dropTarget, foldKey, lanesOf } from '../models/board-view.ts'
import { relatedKeys } from '../models/helper-model.ts'
import { loadSubFolds, NO_SUB_FOLDS, saveSubFolds, toggledFold } from '../models/sub-lanes.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { usePersisted } from '../state/usePersisted.ts'
import { Card, type LaunchSlots } from './Card.tsx'
import { DropArchive } from './DropArchive.tsx'
import { Lane, type NewSessionContext } from './Lane.tsx'

export interface BoardProps {
  /**
   * Opens a session when not in the sheet as by default; `compose`: with the message box ready;
   * `browser`: with its own browser shown.
   */
  onOpen?: (key: string, opts: { compose: boolean; browser?: boolean }) => void
  onNewSession?: (ctx: NewSessionContext, from: HTMLElement) => void
  /** A lane's head: the categories panel, at that lane. */
  onLaneHead?: (id: string) => void
  /** A lane's day total (#233): the Time panel on that client. */
  onLaneTime?: (id: string) => void
  /** Sessions on their way (hooks/useLaunch.ts). */
  launch?: LaunchSlots
  /** A card's key -> the launch card it takes over on screen. */
  takeovers?: ReadonlyMap<string, string>
  /** The height of a panel docked at the bottom, which a drag scrolls above (Task 25). */
  roomBelow?: () => number
  /** The archive: a card dragged onto its place, which comes up with the drag, goes there. */
  archive?: Pick<Archive, 'archiveSession'>
  /** Continue the session in another agent or profile (#634). */
  onHandoff?: (key: string, from: HTMLElement | null) => void
  /** Give up the card's move to the other agent kept as it is (#1119, its Give up). */
  onGiveUp?: (key: string) => void
  /** Live browser viewer of the session (#1185). */
  onBrowser?: (key: string, from: HTMLElement | null) => void
}

const buttonOf = (e: MouseEvent<HTMLElement>): HTMLElement | null | undefined =>
  e.target instanceof Element ? e.target.closest<HTMLElement>('[data-act]') : undefined

/** Beside a panel docked at a side (styles/beside.css) or as a staircase with no room for Idle's step (styles/stairs.css) the board can scroll sideways: the column heads in the toolbar go with it. */
function headsAlong(e: UIEvent<HTMLElement>): void {
  const heads = document.getElementById('columns-head')
  if (heads && heads.scrollLeft !== e.currentTarget.scrollLeft) heads.scrollLeft = e.currentTarget.scrollLeft
}

export function Board({
  onOpen,
  onNewSession,
  onLaneHead,
  onLaneTime,
  launch,
  takeovers,
  roomBelow,
  archive,
  onHandoff,
  onGiveUp,
  onBrowser,
}: BoardProps) {
  const t = useT()
  const { data, ui, canMutate, canEdit, dispatch, toast } = useBoardContext()
  const { visible, lanes: categories } = useBoardView()
  const actions = useSessionActions()
  const goToSession = useGoToSession()
  const root = useRef<HTMLElement>(null)
  const dropPlace = useRef<HTMLDivElement>(null)
  const lanes = data ? lanesOf({ ...data, categories }, visible, ui.filter, ui.moves, ui) : []
  const folds = useSubFolds(data?.subLanes === true, data?.stale ? undefined : data?.categories)
  usePersisted('board.idleCollapsed', ui.idleCollapsed ? '1' : '0')
  const idle = { collapsed: ui.idleCollapsed, onToggle: () => dispatch({ type: 'toggleIdle' }) }
  // Both the toolbar and the stacked labels can expand Idle. Only limit fades on that commit.
  const wasCollapsed = useRef(ui.idleCollapsed)
  const expandingIdle = wasCollapsed.current && !ui.idleCollapsed
  useLayoutEffect(() => {
    wasCollapsed.current = ui.idleCollapsed
  }, [ui.idleCollapsed])
  const itemOf = (key: string): Item | undefined => data?.items.find(i => i.key === key)
  // The card whose sessions are marked; a card no longer on show marks none.
  const [relatedTo, setRelatedTo] = useState<string | null>(null)
  const onShow = relatedTo !== null && lanes.some(lane => lane.items.some(it => it.key === relatedTo))
  useEffect(() => {
    if (relatedTo !== null && !onShow) setRelatedTo(null)
  }, [relatedTo, onShow])
  const related = onShow && relatedTo !== null ? relatedKeys(itemOf(relatedTo)) : new Set<string>()

  useFlip(
    root,
    // A sub-lane folded draws none of its cards: unfolded, they appear (#1251).
    lanes.flatMap(lane => drawnItems(lane, folds.folded).map(it => it.key)),
    takeovers,
    (key, el) => {
      if (!ui.flyBack.has(key)) return false
      flyFromArchive(el)
      dispatch({ type: 'flewBack', key })
      return true
    },
    expandingIdle ? 30 : undefined,
  )
  const drag = useCardDrag({
    canEdit: () => canEdit,
    known: key => !!itemOf(key),
    targetAt: (key, place) => dropTarget(itemOf(key), ui.moves, place),
    onDrop: (key, target) => void actions.moveCard(key, target),
    roomBelow,
    // Into the archive as "Archive" in the card's menu takes it; the card went into the place on its own.
    archive: archive && {
      place: () => dropPlace.current,
      why: key => dropWhy(itemOf(key), data?.schedules ?? [], canMutate, canEdit),
      onDrop: key => void archive.archiveSession(key, { fly: false }),
      onRefused: why => toast(t(why), true),
    },
  })

  function open(key: string, compose = false, browser = false): void {
    if (onOpen) onOpen(key, { compose, ...(browser && { browser }) })
    else dispatch({ type: 'open', key, compose, selected: itemOf(key), ...(browser && { browser }) })
  }

  function onCardClick(e: MouseEvent<HTMLElement>, key: string): void {
    if (e.target instanceof Element && e.target.closest('a.ask-link')) return
    if (getSelection()?.isCollapsed === false) return
    if (drag.justDragged(key)) return
    // A starting session's own buttons; its card opens nothing.
    if (launch?.onAction(e) || !itemOf(key)) return
    const button = buttonOf(e)
    const act = button?.dataset.act
    if (act === 'focus') void actions.focusSession(key)
    else if (act === 'write') open(key, true)
    // The agent's own browser on the board's own server (desk-mark, desk-ask): the session with its Browser fold.
    else if (act === 'desk') open(key, false, true)
    else if (act === 'dismiss') void actions.dismissAsk(key)
    else if (act === 'sleep') void actions.sleepSession(key)
    else if (act === 'handoff') onHandoff?.(key, button ?? null)
    else if (act === 'giveUp') onGiveUp?.(key)
    else if (act === 'browser') onBrowser?.(key, button ?? null)
    else if (act === 'rel') goToSession(button?.dataset.key ?? '')
    // Stop takes its own presses (StopButton.tsx): the card opens nothing.
    else if (act === 'stop') return
    else open(key)
  }

  function onCardKey(e: KeyboardEvent<HTMLElement>, key: string): void {
    if (e.key === 'Enter' && e.target === e.currentTarget && itemOf(key)) open(key)
  }

  const renderCard = (it: Item) => (
    <Card
      key={it.key}
      item={it}
      selected={ui.open === it.key}
      busy={ui.busy.get(it.key)}
      placeholder={drag.placeholder === it.key}
      launch={launch}
      onPointerDown={e => drag.onPointerDown(e, it.key)}
      onClick={e => onCardClick(e, it.key)}
      onKeyDown={e => onCardKey(e, it.key)}
      related={related.has(it.key)}
      onRelated={setRelatedTo}
    />
  )

  return (
    <main className="board" id="board" ref={root} onScroll={headsAlong}>
      {data && !anyShown(lanes) && <p className="empty">{t(data.items.length ? 'empty.none' : 'empty.noSessions')}</p>}
      {lanes.map(lane => (
        <Lane
          key={lane.id}
          lane={lane}
          idle={idle}
          lit={drag.lit}
          canMutate={canMutate}
          onNewSession={(ctx, from) => onNewSession?.(ctx, from)}
          onHead={() => onLaneHead?.(lane.id)}
          time={data?.time?.today[lane.id]}
          timeProblem={data?.time?.problems}
          onTime={() => onLaneTime?.(lane.id)}
          renderCard={renderCard}
          {...(lane.subs && { folded: folds.folded, onFold: (sub: string) => folds.toggle(foldKey(lane.id, sub)) })}
        />
      ))}
      {archive && <DropArchive view={drag.archive} placeRef={dropPlace} />}
    </main>
  )
}

/**
 * The sub-lanes folded in this browser (#1251), read once sub-lanes are on; a fold or an unfold is
 * saved at once. Off: none, and nothing is read.
 */
function useSubFolds(
  on: boolean,
  categories: BoardCategory[] | undefined,
): { folded: ReadonlySet<string>; toggle(key: string): void } {
  const saved = useMemo(() => (on ? loadSubFolds() : NO_SUB_FOLDS), [on])
  const [own, setOwn] = useState<ReadonlySet<string> | null>(null)
  const source = on ? (own ?? saved) : NO_SUB_FOLDS
  const folded = useMemo(() => {
    if (!categories?.length || !source.size) return source
    const known = new Set(categories.flatMap(c => c.subLanes?.map(s => foldKey(c.id, s.id)) ?? []))
    const current = new Set([...source].filter(key => known.has(key)))
    return current.size === source.size ? source : current
  }, [categories, source])
  useEffect(() => {
    if (folded === source) return
    saveSubFolds(folded)
    setOwn(folded)
  }, [folded, source])
  return {
    folded,
    toggle(key) {
      const next = toggledFold(folded, key)
      saveSubFolds(next)
      setOwn(next)
    },
  }
}
