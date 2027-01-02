// What the session sheet shows around the conversation: its head (status, name, the line under
// it, which buttons show), which of its controls work now, the note over the conversation while
// the detail loads, fails or is out of date, and what the session asks under "Needs me".
import { manualArchiveBlock } from '../../../src/core/archive.ts'
import type { ScheduleEntry } from '../../../src/core/schedule-rules.ts'
import type { Item, Translator } from '../../../src/core/types.ts'
import { longWhen, shortWhen } from '../../../src/core/when-format.ts'
import { inMokupilot } from './call.ts'
import { ago, dismissable, inTurn } from './card.ts'
import type { DetailStatus, DetailValue } from './detail-resource.ts'
import { chainNames, providerName } from './provider.ts'
import { restartOf, restartPending, restartText } from './restart.ts'
import { heldFor } from './switch.ts'

/** The time of a turn, or of the last read: hours and minutes in the board's language. */
export const clockText = (ms: number | null | undefined, t: Translator): string =>
  ms ? new Date(ms).toLocaleTimeString(t.lang, { hour: '2-digit', minute: '2-digit' }) : ''

/** The session is gone: off the board, or its detail says so. Only while one is open. */
export const sessionMissing = (open: string | null, onBoard: boolean, status: DetailStatus | undefined): boolean =>
  !!open && (!onBoard || status === 'missing')

/**
 * A draft goes by the Claude session, else by the card (a session without a Claude id), so it
 * stays with the session through a close, a switch to another one or a reload.
 */
export const draftKey = (it: Pick<Item, 'session' | 'key' | 'device'> | null | undefined): string | null =>
  it?.device ? `@${it.device}:${it.session || it.key}` : it?.session || it?.key || null

export function sameTarget(a: Item, b: Item): boolean {
  return a.key === b.key && a.device === b.device && a.session === b.session
}

// The node proxy forwards the device's own response, with its local key.
export function matchesDetail(target: Item, read: Item): boolean {
  return (
    sameTarget(target, read) ||
    (!!target.device &&
      !read.device &&
      target.key === `@${target.device}:${read.key}` &&
      target.session === read.session)
  )
}

// Even a change in helper PIDs invalidates the detail that offered a startup choice.
export const codexDetailTarget = (it: Item): string =>
  it.agent === 'codex'
    ? JSON.stringify([it.key, it.device, it.session, it.pane, it.terminal, it.codexRun, it.startupRun])
    : ''

/**
 * What the card says that warrants reading its detail again (web/app.js onData). A helper at work
 * changes the sheet too, while the session itself may wait for it.
 */
export const detailStamp = (it: Item): string =>
  `${codexDetailTarget(it) || JSON.stringify([it.device, it.session])}|${it.activity}|${it.status}|${it.column}|${it.wait}|${it.doing}|${it.category}|${it.helpers?.at ?? ''}|${it.helpers?.running ?? ''}${it.browser ? `|${it.browser.holder}` : ''}`

export interface BoardTurn {
  /** The board before this one (none yet: the page starts out of date). */
  before: { stale: boolean } | null
  board: { stale: boolean; items: Item[] }
  /** The open session. */
  key: string
  /** detailStamp() as of the last read ('' right after opening). */
  stamp: string
  status: DetailStatus
}

export type DetailStep = { kind: 'missing' } | { kind: 'load'; stamp: string } | null

/**
 * What a new board means for the open session's detail (web/app.js onData): the session is gone
 * (unless the data is only out of date), or its detail is read again — its card says something
 * new, the data is fresh again, or it is back after it was gone — or nothing.
 */
export function detailOnBoard({ before, board, key, stamp, status }: BoardTurn): DetailStep {
  const it = board.items.find(i => i.key === key)
  if (!it) return board.stale ? null : { kind: 'missing' }
  const now = detailStamp(it)
  const recovered = (before?.stale ?? true) && !board.stale
  return now !== stamp || recovered || status === 'missing' ? { kind: 'load', stamp: now } : null
}

/** How often the open sheet reads a node session's live thread again (#938). */
export const NODE_LIVE_POLL_MS = 3000
/** How long after a message sent to it, or its newest turn, a node session's thread counts as live. */
export const NODE_LIVE_MS = 3 * 60_000
/** As long, while its last turn waits for an answer (a user line, a tool at work): a long step. */
export const NODE_TURN_MS = 30 * 60_000

export interface NodeLive {
  /** The open session's card. */
  item: Pick<Item, 'device'> | undefined
  /** When the sheet was last asked to read it again (a message sent, Retry); 0: never. */
  nudgedAt: number
  /** Its detail's newest moment (outbox.ts newestAt); 0: none read yet. */
  newest: number
  /** The role of its detail's last turn; '' when none. */
  lastRole: string
  now: number
}

/**
 * Whether the open sheet reads the detail again on its own (#938). A card of another device may say
 * nothing new while it answers (a Codex session on a Windows node keeps its activity, status and
 * column), so detailOnBoard never asks: the reply showed only on reopening, and the message sent
 * went from the thread once the outbox stopped waiting for it. So: a node's card, while its thread is
 * live: a message sent or a turn of late, or a last turn still waiting for its answer (a tool at work
for minutes says nothing). A card of this computer never is: its stamp moves with its turns.
 */
export function nodeLivePoll({ item, nudgedAt, newest, lastRole, now }: NodeLive): boolean {
  if (!item?.device) return false
  const quiet = now - Math.max(nudgedAt, newest)
  return quiet < (lastRole === 'user' || lastRole === 'tool' ? NODE_TURN_MS : NODE_LIVE_MS)
}

// ---------------------------------------------------------------- the head

export type StatusPill = { kind: 'missing' } | { kind: 'asleep' } | { kind: 'column' }

/** The workspace among the facts: its name apart from the words the language puts around it. */
export interface WorkspaceFact {
  before: string
  name: string
  after: string
}

/** A link of a card's chain: its provider's mark, when the card became its session's, what it says. */
export interface ChainMark {
  agent: string
  /** Short, beside the mark; empty for the first link, whose start is not known. */
  when: string
  title: string
}

/**
 * A card that followed its session to other ids (#1118): its native sessions, oldest first (#1119),
 * the newest CHAIN_SHOWN of them as marks and how many came before, so a long chain stays one short
 * fact on the line (its title names them all).
 */
export interface ChainFact {
  chain: ChainMark[]
  /** The sessions before the marks shown. */
  earlier: number
  title: string
}

/** How many of a chain's sessions the sheet shows as marks: a move there and back whole. */
export const CHAIN_SHOWN = 3

export interface SheetHeadView {
  pill: StatusPill
  name: string
  /**
   * Its workspace, last activity and context under the name (its lane has a pill of its own), and
   * the chain of its sessions when it has one, each kept whole on its line (the line breaks between
   * them, after a separator).
   */
  meta: (string | WorkspaceFact | ChainFact)[]
  /** Says what the context number is, when there is one. */
  metaTitle: string
}

/** The context its last request carried: "context 42% · 85k", or nothing when it is not known. */
export function contextText(it: Pick<Item, 'context' | 'contextPct'>, t: Translator): string {
  const context = it.context
  // String(): an unknown size read "undefined" before too.
  const tokens = String(context != null && context >= 1000 ? `${Math.round(context / 1000)}k` : context)
  if (it.contextPct != null) return t('meta.contextPct', { pct: Math.round(it.contextPct), tokens })
  return context ? t('meta.context', { tokens }) : ''
}

/** The chain of the card's sessions, for a card with two or more; else null. */
export function chainFact(it: Pick<Item, 'chain'>, now: number, t: Translator): ChainFact | null {
  const links = it.chain
  if (!links || links.length < 2) return null
  return {
    title: t('prov.chain', { chain: chainNames(links, t) }),
    earlier: Math.max(0, links.length - CHAIN_SHOWN),
    chain: links.slice(-CHAIN_SHOWN).map(link => {
      const provider = providerName(link.provider, t)
      const from = link.from ? longWhen(link.from, t, now) : ''
      const to = link.to ? longWhen(link.to, t, now) : ''
      const title =
        from && to
          ? t('prov.span', { provider, from, to })
          : from
            ? t('prov.since', { provider, when: from })
            : to
              ? t('prov.until', { provider, when: to })
              : provider
      return { agent: link.provider, when: link.from ? shortWhen(link.from, t, now) : '', title }
    }),
  }
}

export function sheetHead(
  it: Item,
  { missing, now, t }: { missing: boolean; now: number; t: Translator },
): SheetHeadView {
  const pill: StatusPill = missing ? { kind: 'missing' } : it.sleeping ? { kind: 'asleep' } : { kind: 'column' }
  const context = contextText(it, t)
  const active = it.activity ? ago(it.activity, now, t) : ''
  // The name alone renames the workspace in the sheet: the words around it are the text's, untouched.
  const [before = '', after = ''] = t('meta.workspace').split('{name}')
  const meta = [
    it.workspace && { before, name: it.workspace, after },
    active && (active === t('ago.now') ? t('meta.activeNow') : t('meta.active', { ago: active })),
    context,
    chainFact(it, now, t),
  ].filter((s): s is string | WorkspaceFact | ChainFact => !!s)
  return { pill, name: it.name, meta, metaTitle: context ? t('meta.contextHint') : '' }
}

/** Which of the session's buttons show: History needs a Claude project, Wake a sleeping session. */
export interface HeadButtons {
  historyHidden: boolean
  wakeHidden: boolean
  sleepHidden: boolean
  /** Why it cannot sleep now, or what sleeping does; none before a session was ever open. */
  sleepTitle: string | undefined
  /** "Restart": for a Claude session with an id in herdr that is not asleep (waking it is the restart). */
  restartHidden: boolean
  /** What a restart does, or the one on its way and how it stands; none before a session was ever open. */
  restartTitle: string | undefined
  /** "Call in MokuPilot": with MokuPilot here, for a Claude session with an id. */
  mokupilotHidden: boolean
  /** "Fork": where the board can fork, for a Claude session with an id (its conversation is resumed by it). */
  forkHidden: boolean
  /** "Archive": for a Claude session with an id (Return resumes it by that id). */
  archiveHidden: boolean
  /** Why it cannot go to the archive now (as in its menu), or what archiving does; none before a session was ever open. */
  archiveTitle: string | undefined
}

/** Before a session was ever open, the buttons as the page starts. */
export const NO_HEAD_BUTTONS: HeadButtons = {
  historyHidden: false,
  wakeHidden: true,
  sleepHidden: false,
  sleepTitle: undefined,
  restartHidden: true,
  restartTitle: undefined,
  mokupilotHidden: true,
  forkHidden: true,
  archiveHidden: true,
  archiveTitle: undefined,
}

export function itemAgyFork(
  it: Pick<Item, 'device'>,
  data:
    | {
        agyFork?: boolean | undefined
        devices?: readonly { id: string; agyFork?: boolean | undefined }[] | undefined
      }
    | null
    | undefined,
): boolean {
  if (!data) return false
  if (it.device) return data.devices?.find(d => d.id === it.device)?.agyFork === true
  const local = data.devices?.find(d => d.id === 'local')
  return local ? local.agyFork === true : data.agyFork === true
}

/**
 * `mokupilot`: the board says MokuPilot is here for calls with a fork of a session; `schedules`:
 * the board's (a restart of it on its way says so on Restart); `fork`: the board can fork a
 * session into a new tab.
 */
export function headButtons(
  it: Item,
  t: Translator,
  mokupilot = false,
  schedules: readonly ScheduleEntry[] = [],
  fork = false,
  codexFork = false,
  agyFork = false,
): HeadButtons {
  const pending = restartPending(schedules, it.key) ? restartOf(schedules, it.key) : undefined
  // Gray with the reason while it works (a turn, a dialog, its helpers), as in its menu.
  const why = manualArchiveBlock(it, schedules)
  // A MokuPilot call agent with no pane (#326): none of herdr's buttons.
  const away = inMokupilot(it)
  return {
    historyHidden: !it.session,
    wakeHidden: !it.sleeping,
    sleepHidden: !!it.sleeping || !it.session || away,
    sleepTitle: t(inTurn(it) ? 'sheet.sleepBusy' : 'sheet.sleepHint'),
    restartHidden:
      !!it.sleeping || !it.session || (it.agent !== 'claude' && it.agent !== 'agy' && it.agent !== 'codex') || away,
    restartTitle: pending ? `${t('sheet.restartPending')}. ${restartText(pending, t)}` : t('sheet.restartHint'),
    mokupilotHidden: !(mokupilot && it.session && (it.agent === 'claude' || (agyFork && it.agent === 'agy'))) || away,
    forkHidden:
      !(
        it.session &&
        ((fork && it.agent === 'claude') || (codexFork && it.agent === 'codex') || (agyFork && it.agent === 'agy'))
      ) || away,
    archiveHidden:
      (!it.session && !it.pane) || (it.agent !== 'claude' && it.agent !== 'agy' && it.agent !== 'codex') || away,
    archiveTitle: why ? t(why) : t(it.session ? 'archive.sheetHint' : 'archive.sheetHintNoReturn'),
  }
}

// ---------------------------------------------------------------- the card's own fields

/**
 * A card field being edited: what is typed, in which session, over the card's value when the typing
 * began; `took`: the card took this text.
 */
export type FieldEdit = { text: string; from: string; session: string; took?: boolean }

/** The field as the page has it now: whether it has the focus, the card's value, the session it is for. */
export interface FieldScene {
  focused: boolean
  saved: string
  session: string
}

/**
 * The edit still in force, or null once it is over: the typing stays while the field is focused,
 * and after that until the card's own value moves on (a save that went through, another value
 * from the board: the old page drew the field again then). Once over it stays over, and it never
 * goes with the field to another session.
 */
export const liveEdit = (edit: FieldEdit | null, { focused, saved, session }: FieldScene): FieldEdit | null =>
  edit && edit.session === session && (focused || edit.from === saved) ? edit : null

/**
 * Whether the edit in force is not on the card yet. One the card took is, also while the board still
 * has the old value, or the card words the same one its own way ("300000" for "300k").
 */
export const unsaved = (edit: FieldEdit | null, { saved }: FieldScene): boolean =>
  !!edit && !edit.took && edit.text.trim() !== saved.trim()

/** The edit after a keystroke. */
export const typing = (edit: FieldEdit | null, scene: FieldScene, text: string): FieldEdit => ({
  text,
  from: liveEdit(edit, scene)?.from ?? scene.saved,
  session: scene.session,
})

// ---------------------------------------------------------------- what works now

export interface SheetAvailability {
  /** No fresh herdr data: the banner says why. */
  blocked: boolean
  banner: string
  /** Disabled, each: */
  focus: boolean
  wake: boolean
  sleep: boolean
  /** It waits until the session is free by itself: a turn does not gray it, a restart on its way does. */
  restart: boolean
  /** Not while it works, waits on a dialog, has helpers at work or a restart under way (src/core/archive.ts archiveBlock). */
  archive: boolean
  /** The card's chips, fields and schedule buttons, and the clip. */
  edit: boolean
  /** "No reply needed" / "Seen" under the question. */
  dismiss: boolean
  newHere: boolean
  newHereTitle: string
  /** Changes and History. */
  files: boolean
  /**
   * Why what types into the open session's pane, ends or wakes it waits: a move to the other agent
   * holds it (#1119, models/switch.ts switchHeld), as the service words it; '' when none does. The
   * buttons it grays (wake, sleep, restart, archive, send) by heldFor.
   */
  held: string
}

export interface AvailabilityScene {
  canMutate: boolean
  canEdit: boolean
  /** sessionMissing() */
  missing: boolean
  /** The open session is in a turn (it cannot sleep now). */
  turn: boolean
  /** A restart of the open session is on its way. */
  restarting?: boolean
  /** The open session cannot go to the archive now (src/core/archive.ts archiveBlock). */
  archiveBlocked?: boolean
  /** The open session is on a device the master does not hear (#502): why ("server-1 is not reachable"). */
  unreachable?: string
  /** A move to the other agent holds the open session (#1119, models/switch.ts switchHeld): why. */
  held?: string
}

/**
 * Edits the board keeps itself need only the board; what goes through herdr also needs fresh
 * herdr data. A session that is gone takes every session action with it (web/app.js
 * syncAvailability).
 */
export function sheetAvailability(
  {
    canMutate,
    canEdit,
    missing,
    turn,
    restarting = false,
    archiveBlocked = false,
    unreachable = '',
    held = '',
  }: AvailabilityScene,
  t: Translator,
): SheetAvailability {
  // An offline device's session (#502) is blocked as stale data blocks it, and says why.
  const blocked = !canMutate || !!unreachable
  const herdr = blocked || missing
  const noEdit = !canEdit || missing || !!unreachable
  const waits = (action: string): boolean => !!heldFor(action, held)
  return {
    blocked,
    banner: canMutate && unreachable ? unreachable : t(canEdit ? 'mobile.readOnly' : 'live.off'),
    focus: herdr,
    wake: herdr || waits('wake'),
    sleep: herdr || turn || waits('sleep'),
    restart: herdr || restarting || waits('restart'),
    archive: herdr || archiveBlocked || waits('archive'),
    edit: noEdit,
    dismiss: noEdit,
    newHere: herdr,
    newHereTitle: canMutate && unreachable ? unreachable : t(blocked ? 'mobile.readOnly' : 'launch.hereHint'),
    files: missing,
    held,
  }
}

// ---------------------------------------------------------------- over the conversation

export interface DetailNotice {
  /** Empty: the note is hidden. */
  text: string
  /** "Last read at 12:04", once read. */
  stamp: string
  retryDisabled: boolean
}

export interface NoticeScene {
  /** The session is gone (off the board, or its detail says so). */
  missing: boolean
  onBoard: boolean
  /** No connection, or herdr data out of date. */
  outdated: boolean
  canEdit: boolean
}

/** The note over the conversation (web/app.js renderDetailState). */
export function detailNotice<T>(value: DetailValue<T>, scene: NoticeScene, t: Translator): DetailNotice {
  const { status, data, error } = value
  const text = scene.missing
    ? t('detail.missing')
    : status === 'error'
      ? t('detail.error', { error })
      : scene.outdated && data
        ? t('detail.stale')
        : status === 'loading' && data
          ? t('detail.refreshing')
          : ''
  const stamp = value.at ? t('detail.readAt', { time: clockText(value.at, t) }) : ''
  return { text, stamp, retryDisabled: !scene.canEdit || !scene.onBoard || status === 'loading' }
}

/** What the conversation says while there is none to show: why, or that it is empty. Null: there is one. */
export function threadPlaceholder(
  conversation: readonly unknown[] | null | undefined,
  status: DetailStatus | undefined,
  t: Translator,
): string | null {
  if (!conversation) return t(status === 'error' || status === 'missing' ? 'detail.noTranscript' : 'loading')
  return conversation.length ? null : t('thread.empty')
}

/** Under "Needs me" with no form to answer: why it stopped, what it asks, and the button that takes it off the column. */
export interface AskedView {
  why: string
  text: string
  /** The dismiss button's label, when the question does not need an answer. */
  dismiss: string | null
}

export function askedView(it: Item, t: Translator): AskedView {
  const later = it.attention === 'later'
  return {
    why: t(it.attention ? `why.${it.attention}` : 'why.default'),
    text: later ? t('asked.later') : it.question || t('asked.terminal'),
    dismiss: dismissable(it) ? t(later ? 'asked.seen' : 'asked.noReply') : null,
  }
}

/**
 * The label of the card's "doing": what the session does, while a turn is on; once the turn is over
 * (it asks, waits, is done or asleep) the task it stopped in, which the newer question or wait stands
 * over, so it does not read as the step it is on now (#113).
 */
export const doingLabel = (item: Partial<Pick<Item, 'status'>>, t: Translator): string =>
  t(item.status && inTurn({ status: item.status }) ? 'row.doing' : 'row.task')

/** The one line a phone's folded head shows for the card's fields: its label and its text. */
export interface FoldLine {
  label: string
  text: string
}

/**
 * What matters most of the card's fields, for a phone's head where they fold (#100): what it waits
 * for, else what it does, else the sessions it works with, else its reminders. Null with none.
 */
export function foldLine(
  item: Pick<Item, 'wait' | 'doing'> & Partial<Pick<Item, 'status'>>,
  { sessions, reminders }: { sessions: readonly string[]; reminders: number },
  t: Translator,
): FoldLine | null {
  if (item.wait) return { label: t('row.wait'), text: item.wait }
  if (item.doing) return { label: doingLabel(item, t), text: item.doing }
  if (sessions.length) return { label: t('rel.row'), text: sessions.join(', ') }
  if (reminders) return { label: t('sched.title'), text: String(reminders) }
  return null
}
