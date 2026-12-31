// The session sheet: the session panel with the open session's head (its card fields in it), what it
// asks, the conversation and the message box. It opens for a card (the board's `open`, "Write" with the
// message box ready); a click on another card switches it to that session, and while it slides
// out it keeps showing the last one. Files dropped anywhere on the panel go with the message.
//
// Parts the page hands in plug in here: the question form or permission prompt, the file chips and
// quick looks, the reminders' buttons (the page's schedule desk, shared with the schedule panel);
// the phone's "More actions" menu and renaming; "New here" opens the launch window.
//
// The session's own browser shown full size can have the conversation and the message box beside
// it ("Chat", BrowserFold.tsx): these same ones, moved there while it does, and back after.

import { type ReactNode, type Ref, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { manualArchiveBlock } from '../../../../src/core/archive.ts'
import { excerpt, type FrontQuote, REPLY_CHARS, saidWords } from '../../../../src/core/message-front.ts'
import { TEACH_HEADER } from '../../../../src/core/teach-header.ts'
import type { AssistantTurn, UserTurn } from '../../../../src/core/transcript.ts'
import { canSendNow } from '../../../../src/core/turn-keys.ts'
import type { Item } from '../../../../src/core/types.ts'
import type { SessionDetail } from '../../api/client.ts'
import { type ComposerControls, useComposer } from '../../hooks/useComposer.ts'
import type { SheetPick } from '../../hooks/useContextMenus.ts'
import { useDecisions } from '../../hooks/useDecisions.ts'
import { useFileDrop } from '../../hooks/useFileDrop.ts'
import { useGoToSession } from '../../hooks/useGoToSession.ts'
import type { HelpersUi } from '../../hooks/useHelpers.ts'
import { useKeepFocus } from '../../hooks/useKeepFocus.ts'
import { useMediaQuery } from '../../hooks/useMediaQuery.ts'
import { type MessageReactions, useMessageReactions } from '../../hooks/useMessageReactions.ts'
import { type OpenLaunch, useNewSession } from '../../hooks/useNewSession.ts'
import { usePhoneKeyboard } from '../../hooks/usePhoneKeyboard.ts'
import { useSessionActions } from '../../hooks/useSessionActions.ts'
import { type DetailSnapshot, useSessionDetail } from '../../hooks/useSessionDetail.ts'
import { useSheetDensity } from '../../hooks/useSheetDensity.ts'
import { useThreadHistory } from '../../hooks/useThreadHistory.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { browserButton } from '../../models/browser.ts'
import { asksInBrowser, inTurn } from '../../models/card.ts'
import { ConversationScroll } from '../../models/conversation-scroll.ts'
import { nodeLook } from '../../models/devices.ts'
import { helpersChip } from '../../models/helper-model.ts'
import { restartPending } from '../../models/restart.ts'
import { noteQueue } from '../../models/settle.ts'
import {
  askedView,
  detailNotice,
  headButtons,
  itemAgyFork,
  matchesDetail,
  NO_HEAD_BUTTONS,
  sameTarget,
  sessionMissing,
  sheetAvailability,
  threadPlaceholder,
} from '../../models/sheet.ts'
import { reducedMotion } from '../../models/spring.ts'
import { heldFor, switchHeld } from '../../models/switch.ts'
import { termButton } from '../../models/terminal.ts'
import { anyQuote, DESK_PAGE_QUERY, quotedTurn } from '../../models/thread-quote.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import type { BoardUi } from '../../state/board-ui.ts'
import { useStore } from '../../state/store.ts'
import { gaveUpMoves } from '../../state/switch-gave-up.ts'
import { BrowserLog } from '../browser/BrowserLog.tsx'
import { classNames } from '../class-names.ts'
import { DecisionButtons } from '../decisions/DecisionButtons.tsx'
import { DecisionRecord } from '../decisions/DecisionRecord.tsx'
import { GrantButton } from '../GrantButton.tsx'
import { HelpersStrip } from '../helpers/HelpersStrip.tsx'
import { CheckGlyph, ScreenGlyph } from '../icons.tsx'
import { plainWebLinks } from '../PlainWebLinks.tsx'
import { Panel } from '../panel/Panel.tsx'
import { AskedCompact } from './AskedCompact.tsx'
import { AskedReply } from './AskedReply.tsx'
import { BrowserFold } from './BrowserFold.tsx'
import { Composer, type SessionButtons } from './Composer.tsx'
import type { ScheduleActions } from './ScheduleRow.tsx'
import { SheetHead } from './SheetHead.tsx'
import { Thread, type ThreadProps, Waiting } from './Thread.tsx'
import type { ThreadLinks } from './ThreadLinks.tsx'

/** What later tasks hand the sheet. */
export interface SheetSlots {
  /**
   * The question form or permission prompt the session waits on, drawn in #sheet-question in place
   * of what it asks (the terminal's screen then folds away under it); nothing when it has none (25c).
   */
  question?: ((item: Item, detail: SessionDetail | null) => ReactNode) | undefined
  /** After the conversation is drawn: its paths (data-path) become file chips (25c, files.upgrade). */
  upgradeFiles?: ((body: HTMLElement, cwd: string, key?: string | null) => void) | undefined
  /** The quick look of the checkout's changes, opened from `button` (25c). */
  onChanges?: ((key: string, button: HTMLElement) => void) | undefined
  /** The quick look of the project's past sessions, opened from `button` (25c). */
  onHistory?: ((key: string, cwd: string, button: HTMLElement) => void) | undefined
  /** The reminders' buttons: cancel, delivery, "+2 more" (hooks/useSchedule.ts). */
  schedule?: ScheduleActions | undefined
  /** The phone's menu of the session's buttons, from "More actions" (`keyboard`: pressed by keys). */
  onMore?: ((button: HTMLElement, keyboard: boolean) => void) | undefined
  /** That menu is the one open ("More actions" says it is expanded). */
  moreOpen?: boolean | undefined
  /** A pill in the head (where the card shows, its lane): its choices as a menu out of it. */
  onPick?: ((kind: SheetPick, button: HTMLElement, keyboard: boolean) => void) | undefined
  /** The pill whose menu is open. */
  pickOpen?: SheetPick | null | undefined
  /** Rename where the name is, in the head (hooks/useRenameInPlace.ts). */
  onRename?: ((key: string, name: HTMLElement) => void) | undefined
  /** Rename the session's herdr workspace where its name is, in the head's line (hooks/useRenameInPlace.ts). */
  onRenameWorkspace?: ((key: string, name: HTMLElement) => void) | undefined
  /** "New here": the launch window, from the button (without fresh data, the toast that says why). */
  onNewSession?: OpenLaunch | undefined
  /** "Terminal": the terminal window of the session, from the button (hooks/useTerminal.ts). */
  onTerminal?: ((key: string, button: HTMLElement) => void) | undefined
  /** "Browser": the live browser viewer of the session (hooks/useBrowserView.ts). */
  onBrowser?: ((key: string, button: HTMLElement) => void) | undefined
  /** The session's helpers in their window (hooks/useHelpers.ts): it reads the sheet's detail. */
  helpers?: HelpersUi | undefined
  /** "Archive": off the board until Return (hooks/useArchive.ts). */
  onArchive?: ((key: string) => void) | undefined
  /** "Fork": a fork of the session in a new tab, its window out of the button (hooks/useFork.ts). */
  onFork?: ((key: string, button: HTMLElement) => void) | undefined
  /** Tasks on (#202): an agent message's points to pin, a menu out of its 📌 (hooks/useTodos.ts). */
  onPin?: ((key: string, turn: AssistantTurn, el: HTMLElement) => void) | undefined
}

/** The board's card of `key` (a drag's ghost is outside the board). */
function cardOf(key: string | null): HTMLElement | null {
  if (!key) return null
  const cards = document.getElementById('board')?.querySelectorAll<HTMLElement>('.card[data-key]') ?? []
  return [...cards].find(card => card.dataset.key === key) ?? null
}

/** The open session, else the one the sheet showed last (it keeps showing while it slides out). */
function useShown(open: string | null, item: Item | undefined): { key: string | null; item: Item | null } {
  const [kept, setKept] = useState<Item | null>(null)
  const [lastKey, setLastKey] = useState(open)
  if (open !== null && open !== lastKey) setLastKey(open)
  if (item && item !== kept) setKept(item)
  const key = open ?? lastKey
  return { key, item: item ?? (kept?.key === key ? kept : null) }
}

/**
 * The session's own browser's fold: open when the opening asked for it (the card's mark), else
 * folded. The same session opened again (its card clicked) while the owner has its browser in hand
 * (`ownerHasIt`) keeps it open: folding it would hand the browser back under their hands.
 */
export function useBrowserFold(
  ui: Pick<BoardUi, 'open' | 'opened' | 'browser'>,
  ownerHasIt: boolean,
): [boolean, (open: boolean) => void] {
  const { open, opened, browser } = ui
  const [shown, setShown] = useState(() => open !== null && browser)
  const before = useRef(open)
  // biome-ignore lint/correctness/useExhaustiveDependencies: an opening is when to fold or unfold it
  useLayoutEffect(() => {
    const again = before.current === open
    before.current = open
    if (open !== null) setShown(was => browser || (was && again && ownerHasIt))
  }, [open, opened, browser])
  return [shown, setShown]
}

export function Sheet(slots: SheetSlots) {
  const {
    question,
    upgradeFiles,
    onChanges,
    onHistory,
    onMore,
    onRename,
    onRenameWorkspace,
    onNewSession,
    onTerminal,
    onBrowser,
    helpers,
    onArchive,
    onFork,
    onPin,
  } = slots
  const t = useT()
  const { data, ui, dispatch, canEdit } = useBoardContext()
  const actions = useSessionActions()
  const fallbackNewSession = useNewSession()
  const newSession = onNewSession ?? fallbackNewSession
  const open = ui.open
  const itemOf = (key: string | null) => (key ? data?.items.find(i => i.key === key) : undefined)
  const live = itemOf(open)
  const [selection, setSelection] = useState({ open, opened: ui.opened, item: ui.selected ?? live })
  if (selection.open !== open || selection.opened !== ui.opened)
    setSelection({ open, opened: ui.opened, item: ui.selected ?? live })
  const target = selection.item
  const valid = target && live && sameTarget(target, live)
  const shown = useShown(open, valid ? live : target?.key === open ? target : undefined)
  const loaded = useSessionDetail(shown.key)
  const conflict = open && (!valid || (loaded.value.data && !matchesDetail(target, loaded.value.data.item)))
  const detail = conflict
    ? {
        ...loaded,
        value: {
          ...loaded.value,
          status: 'missing' as const,
          data: null,
          error: live ? t('detail.targetChanged') : '',
        },
      }
    : loaded
  const reactions = useMessageReactions(open, detail.value)
  const composer = useComposer(detail.load, detail.value, reactions.list)
  const drop = useFileDrop(composer.addFiles)
  const body = useRef<HTMLDivElement>(null)

  // The card's empty fields show only when asked for; each session opens without them.
  const [propertiesOpen, setPropertiesOpen] = useState(false)
  const [browserOpen, setBrowserOpen] = useBrowserFold(ui, itemOf(open)?.desktop?.control === 'owner')
  const [scroll] = useState(() => new ConversationScroll())
  // The conversation further back than the detail's window, as far as the reader went up in it.
  const back = useThreadHistory(detail.value, ui, body, scroll)
  // Where the conversation and the message box are beside the browser full size; null: here.
  const [chatHost, setChatHost] = useState<HTMLElement | null>(null)
  // Moved there or back, the conversation (a new box) starts at its foot again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: moved there or back is when to go to the foot
  useLayoutEffect(() => scroll.opened(), [scroll, chatHost])
  // The compact sheet (#345): this browser's choice for the width, and the action row it folds behind the
  // footer line, which each session opens without.
  const density = useSheetDensity(shown.key)
  const [actionsOpen, setActionsOpen] = useState(false)
  // Switching sessions in the open panel: its conversation fades in; it starts at the bottom.
  const before = useRef(open)
  useLayoutEffect(() => {
    const previous = before.current
    before.current = open
    if (open === null) return
    setPropertiesOpen(false)
    setActionsOpen(false)
    if (previous !== null && previous !== open && !reducedMotion.matches)
      body.current?.animate([{ opacity: 0.3 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' })
  }, [open])
  // biome-ignore lint/correctness/useExhaustiveDependencies: an opening is when to go to the bottom
  useLayoutEffect(() => scroll.opened(), [scroll, open, ui.opened])
  // A message going out: the thread goes to its foot, where its bubble is.
  useLayoutEffect(() => {
    if (composer.outbox.foot) scroll.opened()
  }, [scroll, composer.outbox.foot])
  // A phone's keyboard (the sheet then takes what shows above it, styles/pwa.css): the conversation
  // getting shorter, as the keyboard comes up or the message box grows, keeps the newest messages
  // in sight when they were. Elsewhere its height changes nothing, as before.
  const phone = usePhoneKeyboard()
  // biome-ignore lint/correctness/useExhaustiveDependencies: moved beside the browser or back, the conversation is a new box
  useLayoutEffect(() => {
    const box = body.current
    if (!phone || !box || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(() => scroll.resized(box))
    watch.observe(box)
    return () => watch.disconnect()
  }, [phone, scroll, chatHost])
  // The helpers window lists what the open session's detail says.
  const fed = open !== null && detail.value.key === open ? detail.value.data : null
  useLayoutEffect(() => helpers?.engine.feed({ key: open, data: fed }), [helpers, open, fed])
  const goToSession = useGoToSession()
  const links: SheetLinks = {
    onHelper: (id, el) => helpers?.show({ id }, el),
    onList: (run, el) => helpers?.show({ list: true, run }, el),
    onSession: goToSession,
    // Tasks only while the board has them on: no 📌 otherwise.
    ...(onPin && data?.todos && open && { onPin: (turn: AssistantTurn, el: HTMLElement) => onPin(open, turn, el) }),
  }
  const chip = shown.item ? helpersChip(detail.value.data?.helpers ?? [], detail.value.data?.workflows ?? [], t) : null
  const cwd = shown.item?.cwd ?? ''
  const drawn = shown.item !== null
  // The conversation drawn anew (a new detail, the session shown, the language, moved beside the
  // browser or back): its paths are new.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are when to look, not what it reads
  useLayoutEffect(() => {
    if (body.current && drawn) upgradeFiles?.(body.current, cwd, shown.key)
  }, [detail.value.data, back.thread, drawn, shown.key, cwd, t, upgradeFiles, chatHost])
  const form = !conflict && shown.item ? question?.(shown.item, detail.value.data) : null
  const hasForm = form !== null && form !== undefined && form !== false
  // Once its paths are chips: a conversation drawn anew (what upstream's renderSheetBody draws it
  // from) stays at the bottom if it was there; any other render leaves its scroll alone.
  useLayoutEffect(() =>
    scroll.rendered(body.current, [
      detail.value,
      back.thread,
      shown.key,
      ui.opened,
      t,
      hasForm,
      shown.item?.column,
      composer.outbox.version,
      chatHost,
    ]),
  )

  const at = (act: (key: string) => unknown) => () => void (open && act(open))
  const item = itemOf(open)
  const buttons: SessionButtons = {
    focus: at(actions.focusSession),
    terminal: button => open && onTerminal?.(open, button),
    browser: button => open && onBrowser?.(open, button),
    wake: at(actions.wakeSession),
    sleep: at(actions.sleepSession),
    restart: at(actions.restartSession),
    archive: () => void (open && onArchive?.(open)),
    mokupilot: at(actions.callMokuPilot),
    fork: button => open && onFork?.(open, button),
    changes: button => open && onChanges?.(open, button),
    history: button => open && onHistory?.(open, item?.cwd ?? '', button),
    newHere: button => open && newSession(item ? { item } : {}, button),
    more: (button, keyboard) => onMore?.(button, keyboard),
  }
  return (
    <Panel
      id="sheet"
      kind="session"
      cardWindow="session"
      chatIdentity={JSON.stringify([open, shown.item?.session, shown.item?.device])}
      open={open !== null}
      onClose={() => dispatch({ type: 'open', key: null })}
      about={() => cardOf(open)}
      className={classNames(drop.dropping && 'dropping', density.compact && 'sheet-compact')}
      drop={drop.handlers}
      title={
        <SheetHead
          item={shown.item}
          missing={sessionMissing(shown.key, !!itemOf(shown.key), detail.value.status)}
          spend={shown.key !== null && detail.value.key === shown.key ? detail.value.data?.spend : null}
          onRename={name => open && onRename?.(open, name)}
          onRenameWorkspace={onRenameWorkspace && (name => open && onRenameWorkspace(open, name))}
          card={{
            disabled: !canEdit || sessionMissing(open, !!itemOf(open), detail.value.status),
            open: propertiesOpen,
            onToggle: () => setPropertiesOpen(was => !was),
            pickOpen: slots.pickOpen,
            onPick: slots.onPick,
            schedule: slots.schedule,
            onSession: goToSession,
            onFavorite: () => open && void actions.setFavorite(open, !itemOf(open)?.favorite),
          }}
          fold={{
            compact: density.compact,
            onToggle: density.toggle,
            helpers: chip ? { ...chip, onOpen: el => void helpers?.show({ list: true, run: null }, el) } : undefined,
          }}
        />
      }
    >
      <SheetView
        open={open}
        item={shown.item}
        detail={detail.value}
        thread={
          back.thread
            ? {
                conversation: back.thread.turns,
                placeOf: back.thread.placeOf,
                older: { ...back.older, onRetry: back.retry },
              }
            : undefined
        }
        form={form}
        composer={composer}
        bodyRef={body}
        onBodyScroll={() => {
          const box = body.current
          if (!box) return
          scroll.scrolled(box)
          back.scrolled(box)
        }}
        onRetry={() => open && detail.load(open)}
        onDismiss={at(actions.dismissAsk)}
        buttons={buttons}
        moreOpen={slots.moreOpen ?? false}
        links={links}
        reactions={reactions}
        browser={{ open: browserOpen, onOpen: setBrowserOpen, chatHost, onChatHost: setChatHost }}
        compact={density.compact}
        actionsOpen={actionsOpen}
        onActionsToggle={() => setActionsOpen(was => !was)}
      />
    </Panel>
  )
}

/** Where the sheet's helpers and links lead: the helpers window, another session. */
export interface SheetLinks {
  onHelper(id: string, el: HTMLElement): void
  /** The list, at a workflow run's agents (`run`) or from the top. */
  onList(run: string | null, el: HTMLElement): void
  onSession(key: string): void
  /** An agent message's 📌 (tasks on, #202). */
  onPin?(turn: AssistantTurn, el: HTMLElement): void
}

type ShownThread = Pick<ThreadProps, 'conversation' | 'placeOf' | 'older'>

export interface SheetViewProps {
  /** The open session; null once the sheet closed (it keeps showing `item`). */
  open: string | null
  item: Item | null
  detail: DetailSnapshot
  /** The conversation as far back as it was read (hooks/useThreadHistory.ts), in place of the detail's window. */
  thread?: ShownThread | undefined
  /** The form the session waits on, in place of what it asks (SheetSlots.question). */
  form?: ReactNode
  composer: ComposerControls
  bodyRef?: Ref<HTMLDivElement>
  onBodyScroll?: () => void
  onRetry?: () => void
  onDismiss?: () => void
  buttons?: SessionButtons
  /** The "More actions" menu is open. */
  moreOpen?: boolean
  links?: SheetLinks | undefined
  /** The owner's reactions to the thread's messages (hooks/useMessageReactions.ts). */
  reactions?: MessageReactions | undefined
  /**
   * The session's own browser's fold (components/sheet/BrowserFold.tsx), while it runs; with
   * `onChatHost`, its full size offers "Chat": the conversation and the message box go to
   * `chatHost` while it has them.
   */
  browser?:
    | {
        open: boolean
        onOpen(open: boolean): void
        chatHost?: HTMLElement | null | undefined
        onChatHost?: ((host: HTMLElement | null) => void) | undefined
      }
    | undefined
  /** The compact sheet (#345): the helpers' strip, the question's text and the action row fold up. */
  compact?: boolean
  /** In the compact sheet: the action row is shown above the message box. */
  actionsOpen?: boolean
  onActionsToggle?: () => void
}

/** The sheet under its head, as drawn for one state. */
export function SheetView(props: SheetViewProps) {
  const { open, item, detail, form, composer, buttons, compact = false } = props
  const t = useT()
  const { data, connected, canMutate, canEdit, now } = useBoardContext()
  // A redraw of the conversation keeps the focus on what opens the same thing (a helper's line).
  const keepFocus = useKeepFocus()
  const onBoard = (key: string | null) => !!key && !!data?.items.some(i => i.key === key)
  // The rules go by the open session (none once closed); what is shown goes by the one shown.
  const missing = sessionMissing(open, onBoard(open), detail.status)
  const shownMissing = sessionMissing(detail.key, onBoard(detail.key), detail.status)
  const openItem = open ? data?.items.find(i => i.key === open) : undefined
  const schedules = data?.schedules ?? []
  // A move to the other agent holds it (#1119): what types into its pane waits, saying why.
  const gaveUp = useStore(gaveUpMoves).has(open ?? '')
  const held = openItem ? switchHeld(openItem, t, gaveUp) : ''
  const availability = sheetAvailability(
    {
      canMutate,
      canEdit,
      missing,
      turn:
        !!openItem &&
        inTurn(openItem) &&
        !(openItem.status === 'blocked' && openItem.agent === 'claude' && openItem.session),
      restarting: !!open && restartPending(schedules, open),
      archiveBlocked: !!manualArchiveBlock(openItem, schedules),
      // A session of an offline device (#502); nothing for this computer's.
      ...(openItem?.device && { unreachable: nodeLook(openItem, data?.devices, now, t)?.why ?? '' }),
      held,
    },
    t,
  )
  const notice = detailNotice(
    detail,
    { missing: shownMissing, onBoard: onBoard(detail.key), outdated: !connected || !!data?.stale, canEdit },
    t,
  )
  const hasForm = form !== null && form !== undefined && form !== false
  const asking = !hasForm && item?.column === 'me'
  // What it asks is to be done in its own browser, and the fold is here: "Open its browser" in what
  // it asks, which unfolds the fold and brings it into view; the fold does not say the ask again.
  const browser = item?.desktop?.running ? props.browser : undefined
  const inBrowser = asking && !!item && asksInBrowser(item) && !!browser
  const [reveal, setReveal] = useState(0)
  const openBrowser = () => {
    browser?.onOpen(true)
    setReveal(n => n + 1)
  }
  // The question a turn ended with is answered in its own block (#1633).
  const reply =
    // The teach dialog's card (services/teach-dialog.ts) asks nothing a message answers.
    asking && item?.attention === 'question' && item.question !== TEACH_HEADER ? (
      <AskedReply
        key={item.key}
        item={item}
        conversation={detail.data?.conversation}
        outbox={composer.outbox}
        busy={composer.sending}
        why={
          missing
            ? t('detail.missing')
            : availability.blocked
              ? availability.banner
              : heldFor('message', availability.held)
        }
      />
    ) : null
  // The conversation and the message box: here, or beside the browser full size while its "Chat" has them.
  const chatHost = browser?.chatHost ?? null
  const talk = (
    <>
      <div
        className={classNames('sheet-body', !!notice.text && 'has-detail-state')}
        id="sheet-body"
        ref={props.bodyRef}
        onScroll={props.onBodyScroll}
        {...keepFocus}
      >
        {item && (
          <>
            <div className="detail-status" id="sheet-detail-state" role="status" hidden={!notice.text}>
              <span>
                {shownMissing && detail.error && detail.status === 'missing' && onBoard(open)
                  ? detail.error
                  : notice.text}
                {notice.stamp && <small>{notice.stamp}</small>}
              </span>
              <button
                type="button"
                className="button"
                data-detail-retry=""
                disabled={notice.retryDisabled}
                onClick={() => props.onRetry?.()}
              >
                {t('detail.retry')}
              </button>
            </div>
            <Screen screen={detail.data?.screen ?? ''} form={hasForm} asking={asking} />
            {/* Decisions (#487): the session's closed questions, while the board has them on. */}
            {data?.decisions && <DecisionRecord item={item} />}
            {detail.data?.browserLog?.length ? <BrowserLog entries={detail.data.browserLog} /> : null}
            <div className="section-title">{t('thread.title')}</div>
            <div className="thread">
              <Conversation
                detail={detail}
                thread={props.thread}
                item={item}
                links={props.links}
                reactions={props.reactions}
                composer={composer}
                onResize={props.onBodyScroll}
              />
            </div>
          </>
        )}
      </div>
      <Composer
        composer={composer}
        item={item}
        availability={availability}
        buttons={
          item
            ? headButtons(
                item,
                t,
                !!data?.mokupilot,
                schedules,
                !!data?.fork,
                !!data?.codexFork,
                itemAgyFork(item, data),
              )
            : NO_HEAD_BUTTONS
        }
        term={item ? termButton(item, data, t) : undefined}
        browser={item ? browserButton(item, data, t) : undefined}
        changesHidden={!detail.data?.checkout}
        present={!!openItem && detail.status !== 'missing'}
        canMutate={canMutate}
        on={buttons}
        moreOpen={props.moreOpen ?? false}
        fold={compact ? { folded: !props.actionsOpen, onToggle: () => props.onActionsToggle?.() } : undefined}
      />
    </>
  )
  return (
    <>
      <div className="sheet-question" id="sheet-question" hidden={!hasForm && !asking}>
        {hasForm
          ? form
          : asking &&
            item &&
            (compact && !inBrowser && !reply ? (
              <AskedCompact item={item} disabled={availability.dismiss} onDismiss={props.onDismiss} />
            ) : (
              <Asked
                item={item}
                disabled={availability.dismiss}
                onDismiss={props.onDismiss}
                onBrowser={inBrowser ? openBrowser : undefined}
                reply={reply}
              />
            ))}
        {/* Decisions (#487): the question's options, the default and Hold, under what it asks. */}
        {!hasForm && asking && item?.decision && <SheetDecision item={item} />}
        {!hasForm && asking && item?.grant && <GrantButton grant={item.grant} />}
      </div>
      <HelpersStrip
        helpers={(item && detail.data?.helpers) || []}
        workflows={(item && detail.data?.workflows) || []}
        onHelper={(id, el) => props.links?.onHelper(id, el)}
        onList={(run, el) => props.links?.onList(run, el)}
        folded={compact}
      />
      {item && browser && (
        <BrowserFold
          key={item.key}
          item={item}
          open={browser.open && open !== null}
          onOpen={browser.onOpen}
          askedAbove={inBrowser}
          reveal={reveal}
          chat={browser.onChatHost}
        />
      )}
      {chatHost ? createPortal(talk, chatHost) : talk}
    </>
  )
}

/** The terminal's screen: folded away under a form that answers it here, else as it is under "Needs me". */
function Screen({ screen, form, asking }: { screen: string; form: boolean; asking: boolean }) {
  const t = useT()
  if (!screen) return null
  if (form)
    return (
      <details className="qa-screen">
        <summary>{t('qa.screen')}</summary>
        <pre className="screen">{screen}</pre>
      </details>
    )
  return asking ? <pre className="screen">{screen}</pre> : null
}

interface ConversationProps {
  detail: DetailSnapshot
  thread?: ShownThread | undefined
  item: Item
  links?: SheetLinks | undefined
  reactions?: MessageReactions | undefined
  /** The board's own messages at the thread's foot. */
  composer: ComposerControls
  /** A long message opened or folded again: where the reader is counts again (the body's scroll). */
  onResize?: (() => void) | undefined
}

/** How long the message a quote led to stays marked. */
const QUOTED_MS = 1600

/** The thread's `nth` message of its side and time, in the middle of the conversation's box and marked for a moment. */
function showMessage(from: HTMLElement, role: string, { at, nth }: { at: number; nth: number }): void {
  const box = from.closest('.sheet-body')
  const el = box?.querySelectorAll(`.msg.${role}[data-at="${at}"]`)[nth]
  if (!box || !el) return
  const [outer, inner] = [box.getBoundingClientRect(), el.getBoundingClientRect()]
  const room = Math.max(24, (outer.height - inner.height) / 2)
  box.scrollTo({
    top: box.scrollTop + inner.top - outer.top - room,
    behavior: reducedMotion.matches ? 'auto' : 'smooth',
  })
  el.classList.add('quoted')
  setTimeout(() => el.classList.remove('quoted'), QUOTED_MS)
}

function Conversation({ detail, thread: read, item, links, reactions, composer, onResize }: ConversationProps) {
  const t = useT()
  const { data, toast } = useBoardContext()
  // ↩ and 🙂 are the computer's; a phone's page only draws what a message says before its words.
  const desk = useMediaQuery(DESK_PAGE_QUERY)
  const actions = useSessionActions()
  const conversation = read?.conversation ?? detail.data?.conversation
  // The foot: the session's queue, then the board's own messages on their way or not sent.
  const queued = detail.data?.queued ?? []
  // What left the queue settles into the conversation (models/settle.ts); a detail not read yet says nothing.
  if (detail.data)
    noteQueue(
      item.key,
      queued.map(m => m.text),
    )
  const own = composer.outbox.waiting(item.key)
  const turns = (conversation ?? []) as readonly { role: string; text?: unknown }[]
  const quoting = anyQuote([
    ...turns.flatMap(m => (m.role === 'user' ? [m.text] : [])),
    ...queued.map(m => m.text),
    ...own.map(e => e.full),
  ])
  const goToQuoted = (quote: FrontQuote, from: HTMLElement) => {
    const at = Number(from.closest('[data-at]')?.getAttribute('data-at')) || undefined
    const found = quotedTurn(turns, quote, at)
    if (found) showMessage(from, quote.role, found)
    else toast(t('reply.far'))
  }
  const onQuote = quoting ? goToQuoted : undefined
  // Send now on a queued message, while the session works and its key is known (#330).
  const sendNow = canSendNow(item) ? (text: string) => actions.sendNow(item.key, text) : undefined
  const foot = (queued.length > 0 || own.length > 0) && (
    <Waiting
      queued={queued}
      own={own}
      sessionKey={item.key}
      onRetry={composer.outbox.retry}
      onEdit={composer.outbox.edit}
      onSendNow={sendNow}
      onQuote={onQuote}
    />
  )
  const placeholder = threadPlaceholder(conversation, detail.status, t)
  if (placeholder !== null || !conversation) return foot || <p className="row-value muted">{placeholder}</p>
  // The thread's links: a helper's conversation, a workflow's agents, another session.
  const thread: ThreadLinks = {
    helpers: detail.data?.helpers ?? [],
    workflows: detail.data?.workflows ?? [],
    items: data?.items ?? [],
    onHelper: (id, el) => links?.onHelper(id, el),
    onRun: (id, el) => links?.onList(id, el),
    onSession: key => links?.onSession(key),
    onResize,
    ...(links?.onPin && { onPin: links.onPin, todos: item.todos ?? [] }),
    onQuote,
    ...(desk && {
      onReply:
        composer.replyTo &&
        ((turn: UserTurn | AssistantTurn) =>
          composer.replyTo?.({
            role: turn.role,
            at: turn.at,
            text: excerpt(saidWords(turn.role, turn.text), REPLY_CHARS),
          })),
      onReact: reactions?.react,
      reactions: reactions?.list,
    }),
  }
  return (
    <>
      <Thread conversation={conversation} placeOf={read?.placeOf} older={read?.older} item={item} links={thread} />
      {foot}
    </>
  )
}

/** A question's options in the sheet (#487). */
function SheetDecision({ item }: { item: Item }) {
  const decisions = useDecisions()
  const d = item.decision
  if (!d) return null
  return (
    <DecisionButtons
      decisions={decisions}
      choice={{
        sessionKey: item.key,
        id: d.id,
        options: d.options,
        recommend: d.recommend,
        defaultAt: d.defaultAt,
        held: d.held !== undefined,
      }}
    />
  )
}

/**
 * Under "Needs me" with no form to answer: why it stopped, what it asks, and the button that waves it
 * off; asked to be done in its browser (`onBrowser`), "Open its browser" first, beside it.
 */
function Asked({
  item,
  disabled,
  onDismiss,
  onBrowser,
  reply,
}: {
  item: Item
  disabled: boolean
  onDismiss?: (() => void) | undefined
  onBrowser?: (() => void) | undefined
  reply?: ReactNode
}) {
  const t = useT()
  const asked = askedView(item, t)
  const dismiss = asked.dismiss && (
    <button
      type="button"
      className="button asked-dismiss"
      data-act="dismiss"
      disabled={disabled}
      onClick={() => onDismiss?.()}
    >
      <CheckGlyph />
      <span>{asked.dismiss}</span>
    </button>
  )
  return (
    <div className="asked">
      <b>{asked.why}</b>
      {/* With an answer's form under it (#1633) the question is one item, whole, at every density. */}
      {reply ? <div>{plainWebLinks(asked.text) ?? asked.text}</div> : (plainWebLinks(asked.text) ?? asked.text)}
      {reply}
      {onBrowser ? (
        <div className="asked-actions">
          <button type="button" className="button desk-ask" data-desk="open" onClick={onBrowser}>
            <ScreenGlyph />
            <span>{t('desk.openIt')}</span>
          </button>
          {dismiss}
        </div>
      ) : (
        dismiss
      )}
    </div>
  )
}
