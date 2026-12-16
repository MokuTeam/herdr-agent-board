// One session: its detail and changes, its history, and the actions on it (services/actions.ts,
// services/answer.ts, its card). A session that is gone is a 404 whatever is asked of it, before
// any guard; what else no route here answers goes on to the page's files and the 405 (main's chain).
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import {
  callEndIdentity,
  callStartIdentity,
  enqueueReport,
  getReceipt,
  reportHash,
  reportIdentity,
} from '../../adapters/call-receipts.ts'
import { type CardPatch, readCard, writeCard } from '../../adapters/cards.ts'
import { type SessionThread, transcriptId } from '../../adapters/claude-home.ts'
import { windowsChildTranscript } from '../../adapters/claude-windows-transcript.ts'
import { checkoutChanges, isCheckout } from '../../adapters/git.ts'
import { helpersOf } from '../../adapters/helpers.ts'
import { herdrText } from '../../adapters/herdr.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { readOlderTurns } from '../../adapters/older-turns.ts'
import { uploadsCheck } from '../../adapters/own-files.ts'
import { pause } from '../../adapters/pacing.ts'
import { paneHolder } from '../../adapters/pane-guard.ts'
import { addEntry, askRestart, endWatches, listEntries, type NewEntry } from '../../adapters/schedule-store.ts'
import { picturesSentTo, rememberPictures } from '../../adapters/sent-pictures-store.ts'
import { sessionCommands } from '../../adapters/slash-commands.ts'
import { readMoveRecord } from '../../adapters/switch-records.ts'
import { isAgyItem } from '../../core/agy.ts'
import { busy, PINS } from '../../core/board.ts'
import { cardCallWaitsOf, parseCallEndInput, parseCallStartInput } from '../../core/call-start.ts'
import { CODEX_AGENT, isCodexItem, isCodexSession } from '../../core/codex.ts'
import { limitText, parseCompactLimit } from '../../core/compact.ts'
import { PICTURE_PATH } from '../../core/dialogs/input-box.ts'
import { type PublicDialog, parseDialog, publicDialog } from '../../core/dialogs/questions.ts'
import { effortFromScreen, meterReads, modelFromScreen } from '../../core/effort.ts'
import { publicHelper } from '../../core/helpers.ts'
import { t } from '../../core/lang.ts'
import { checkName } from '../../core/launch/names.ts'
import type { MessageGate } from '../../core/message-gate.ts'
import { messageKey } from '../../core/message-key.ts'
import { modelFamily } from '../../core/model-check.ts'
import type { Viewer } from '../../core/mokupilot-mode.ts'
import { nodeConfig } from '../../core/nodes.ts'
import { isPiItem } from '../../core/pi.ts'
import { parseReportRequest } from '../../core/pilot-call.ts'
import type { QueuedPrompt, QueueWindow } from '../../core/queue.ts'
import { MAX_REPORT } from '../../core/schedule-rules.ts'
import { picturesBack, type SentPictures } from '../../core/sent-pictures.ts'
import { giveUpHow } from '../../core/session-switch.ts'
import { MOVING_REFUSED } from '../../core/switch-block.ts'
import { MAX_TAIL_TURNS } from '../../core/tail.ts'
import { askedPage } from '../../core/thread-pages.ts'
import type { ConversationTurn } from '../../core/transcript.ts'
import type { Item, Pin } from '../../core/types.ts'
import { watchesConfig } from '../../core/watches.ts'
import { scheduleZone } from '../../core/when.ts'
import {
  checkWake,
  focus,
  NAMED_POLL_MS,
  namedWaitMs,
  send,
  sendUrgent,
  sleepSession,
  wake,
  wakeAnswers,
  wakeSleepsAgy,
} from '../../services/actions.ts'
import {
  answerPermission,
  answerQuestions,
  codexApprovalFingerprint,
  codexApprovalIdentity,
} from '../../services/answer.ts'
import { askArchive, undoMs } from '../../services/archive.ts'
import { askAside } from '../../services/aside.ts'
import { collect } from '../../services/board.ts'
import {
  clearCallStartWaitForSession,
  enqueueCallEnd,
  enqueueCallStart,
  formatCallStartReceiptJson,
} from '../../services/call-start.ts'
import type { Deps } from '../../services/deps.ts'
import { handoffSession } from '../../services/handoff.ts'
import { forkSession } from '../../services/launch/fork.ts'
import type { Launches } from '../../services/launch/launches.ts'
import { renameSession, renameWorkspace } from '../../services/launch/rename.ts'
import { startCall } from '../../services/mokupilot.ts'
import { keptReason } from '../../services/session-switch.ts'
import { sessionSpend } from '../../services/spend.ts'
import { CONTINUATION_TIMEOUT_MS } from '../../services/thread-continuation.ts'
import { hasThreadWait } from '../../services/thread-stop.ts'
import { ownAddresses } from '../../services/tunnel.ts'
import { sendNow, stopTurn, turnIO } from '../../services/turn.ts'
import { type Body, type Handler, json, type Route } from '../http.ts'
import { helperRoute, withSessions } from './helpers.ts'

type Result = { ok: boolean; error?: string; [extra: string]: unknown }

export interface SessionApp {
  deps: Deps
  /** The board's launches, for a fork or handoff of a session (services/launch/fork.ts, services/handoff.ts). */
  launches?: Pick<Launches, 'start' | 'list' | 'state'>
  find(key: string): Item | undefined
  /** The board's items, for the sessions on the other end of a message. */
  items(): Item[]
  refresh(): void
  /** One message in flight per session (core/message-gate.ts). */
  gate: MessageGate
  /** Sessions with an answer being typed into their dialog. */
  answering: Set<string>
  /** Registered node addresses, used to allow node viewers to open secondary-profile links (#700). */
  nodeAddresses?: () => readonly string[]
  /** Move open threads and time entries from old key to new key on handoff (#634). */
  rekeyCardState?(from: string, to: string, name: string): { threads: number; time: number }
  /** Open thread keys assigned to `key`, included in the handoff brief (#634). */
  openThreads?(key: string): string[]
}

const changed = (item: Item): Result => ({ ok: false, error: t('err.sessionChanged', { name: item.name }) })
const PIN_NAMES: ReadonlySet<string> = PINS
const isPin = (column: string): column is Pin => PIN_NAMES.has(column)

/**
 * The window a Claude session's queue is read in (core/queue.ts): only a running Claude has a
 * queue, and once it said its turn was over (its registry: idle, or a background shell) it had
 * none. The registry is the one of the session's own profile.
 */
function queueWindow(deps: Deps, item: Item): QueueWindow {
  const home = deps.homes.forDir(item.claudeRoot ?? deps.claude.root)
  const reg = item.alive && item.session ? home.liveSessions().get(item.session) : null
  const idleSince =
    reg && ['idle', 'shell'].includes(reg.status ?? '') && typeof reg.statusUpdatedAt === 'number'
      ? reg.statusUpdatedAt
      : 0
  return { since: item.since ?? 0, idleSince }
}

/** The user's messages still in a running Claude session's queue, as its detail shows them (Send now, #330). */
function queueOf(deps: Deps, item: Item): QueuedPrompt[] {
  if (!item.alive || isCodexItem(item) || isPiItem(item) || isAgyItem(item)) return []
  // As far back as the detail reads it, so both see the same queue, a sent picture's path given back
  // as there: Send now names a message by the text the page shows.
  const { queued } = deps.claude.sessionThread(item.transcript ?? '', 60, queueWindow(deps, item))
  return item.session ? queued.map(picturesBackFor(item.session)) : queued
}

function tailLimit(params?: URLSearchParams): number | undefined {
  const raw = params?.get('tail') ?? ''
  if (!/^\d+$/.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, MAX_TAIL_TURNS) : undefined
}

/** A session's transcript: the one its card knows, else on a node its Windows child's. */
async function transcriptOf(deps: Deps, item: Item): Promise<string | null> {
  if (item.transcript != null || !nodeConfig(deps.cfg.node)) return item.transcript ?? null
  return windowsChildTranscript(item, () => {
    const profiles = deps.profiles()
    return deps.homes.liveSessions([profiles.inheritedDir, ...profiles.list.map(profile => profile.dir)])
  })
}

/** Whether a session's conversation is a Claude transcript. */
const isClaudeItem = (item: Item): boolean => !isAgyItem(item) && !isCodexItem(item) && !isPiItem(item)

/**
 * The page of a Claude session's conversation before a place in it (core/thread-pages.ts), its turns
 * as the detail shows them. Asked only with what that session's detail or an earlier page said: the
 * transcript is the session's own, and another one there by now (or no such place in it) is a 409
 * `cursor`, for the page to start over from the detail.
 */
async function older(app: SessionApp, item: Item, at: ReturnType<typeof askedPage>): Promise<Response> {
  if (!at || at === 'bad') return json(400, { error: 'cursor' })
  const transcript = isClaudeItem(item) ? await transcriptOf(app.deps, item) : null
  const st = transcript ? await stat(transcript).catch(() => null) : null
  if (!transcript || !st || at.before > st.size || at.file !== transcriptId(transcript, st))
    return json(409, { error: 'cursor' })
  const page = await readOlderTurns(transcript, at.before, { compactions: !!item.compact })
  const back = item.session ? picturesBackFor(item.session) : null
  const turns = back ? page.conversation.map(m => (m.role === 'user' ? back(m) : m)) : page.conversation
  return json(200, { ...page, conversation: withSessions(app.items(), turns) })
}

async function detail(app: SessionApp, item: Item, params?: URLSearchParams) {
  const { deps } = app
  const { transcript: _t, claudeRoot, alive, since, paneStartedAt: _p, pipe, apiError, ...shown } = item
  const transcript = await transcriptOf(deps, item)
  const tail = tailLimit(params)
  const limit = tail ?? 60
  const textOnly = tail !== undefined
  const textOpts = textOnly ? { textOnly: true } : undefined
  // queued: the user's messages Claude has not taken in yet (queueWindow).
  // A pi session's turns are in its session file, its key.
  const claude = isClaudeItem(item)
  const read: SessionThread = isAgyItem(item)
    ? deps.agy.sessionThread(item.session ?? '', limit, textOpts)
    : isCodexItem(item)
      ? deps.codex.sessionThread(item.session ?? '', limit, textOpts)
      : isPiItem(item)
        ? deps.pi.sessionThread(item.session ?? '', limit, textOpts)
        : deps.claude.sessionThread(transcript ?? '', limit, queueWindow(deps, item), {
            compactions: !!item.compact,
            ...(textOnly ? { textOnly: true } : { places: true }),
          })
  const thread = claude && item.session ? withPicturesBack(read, item.session) : read
  const conversation = withSessions(app.items(), thread.conversation)
  // helpers: every subagent, fork, workflow agent and teammate, newest first (adapters/helpers.ts).
  const own = isAgyItem(item)
    ? deps.agy.sessionHelpers(item.session)
    : helpersOf(transcript, { alive: !!alive, since: since ?? null })
  // checkout: whether its folder is in git, for the sheet's Changes button.
  const checkout = await isCheckout(item.cwd)
  let screen = ''
  let dialog: PublicDialog | null = null
  if (item.status === 'blocked' && item.pane) {
    try {
      const text = await herdrText(['agent', 'read', item.pane, '--source', 'visible'], 5000)
      screen = text
        .split('\n')
        .map(l => l.trimEnd())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .split('\n')
        .slice(-30)
        .join('\n')
      // The dialog on it, for the sheet to answer: a permission prompt, or pi's menu or text
      // input in a pane herdr says runs pi, goes by its fingerprint.
      const parsed = parseDialog(text, item.agent)
      if (isCodexItem(item) && parsed?.kind === 'permission') {
        const identity = await codexApprovalIdentity(item)
        if (identity) {
          const current = await herdrText(['agent', 'read', item.pane, '--source', 'visible'], 5000)
          const same = parseDialog(current, item.agent)
          if (same?.kind === 'permission' && same.fingerprint === parsed.fingerprint)
            dialog = publicDialog({ ...parsed, fingerprint: codexApprovalFingerprint(identity, parsed.fingerprint) })
        }
      } else dialog = publicDialog(parsed)
    } catch {}
  }
  const helpers = own.helpers.map(publicHelper)
  const queued = alive ? thread.queued : []
  // Token spend from this session's transcript (#636); omitted when absent or unreadable.
  const spend = await sessionSpend(deps, item).catch(() => null)
  const browserLog = readCard(item.key)?.browserLog
  return {
    item: shown,
    conversation,
    queued,
    helpers,
    workflows: own.workflows,
    screen,
    dialog,
    checkout,
    ...(spend ? { spend } : {}),
    ...(browserLog?.length ? { browserLog } : {}),
    // Where its turns are, for the page to read back from them (core/thread-pages.ts).
    ...(thread.history && { history: thread.history }),
  }
}

/**
 * A Claude thread whose messages sent while it worked show their pictures as the others do: the
 * board's record of what it sent gives back the paths Claude Code kept no line for
 * (core/sent-pictures.ts). The record is read only for a message with a mark left.
 */
function withPicturesBack<T extends { conversation: ConversationTurn[]; queued: QueuedPrompt[] }>(
  thread: T,
  session: string,
): T {
  const back = picturesBackFor(session)
  return {
    ...thread,
    conversation: thread.conversation.map(m => (m.role === 'user' ? back(m) : m)),
    queued: thread.queued.map(back),
  }
}

/** A message of `session` with its sent pictures' paths back (withPicturesBack); the record read once, for the first with a mark left. */
function picturesBackFor(session: string): <M extends { text: string; at: number }>(m: M) => M {
  let sent: SentPictures[] | null = null
  const records = (): SentPictures[] => {
    sent ??= picturesSentTo(session)
    return sent
  }
  return m => {
    const text = picturesBack(m.text, m.at, records)
    return text === m.text ? m : { ...m, text }
  }
}

function message(app: SessionApp, item: Item, body: Body): Promise<Result> {
  const { deps } = app
  // Attached files go as their paths: Claude reads them, and picks up image paths as images.
  // Only files the board took in its uploads (#401): one outside refuses the message.
  const files = (Array.isArray(body.files) ? body.files : []).filter((p): p is string => typeof p === 'string')
  if (files.length && !files.every(uploadsCheck()))
    return Promise.resolve({ ok: false, error: t('msg.err.file'), code: 'file' })
  const list = files.length ? `${t('msg.files', { n: files.length })}:\n${files.join('\n')}` : ''
  // The card is for one session: a pane that holds another one now gets nothing. Panes with
  // no Claude session id (other agents) are matched by the card alone.
  if ((body.session ?? null) !== (item.session ?? null)) return Promise.resolve(changed(item))
  const budget = body.continuationBudgetMs
  const legacyDeadline = body.continuationDeadline
  const continued = budget !== undefined || legacyDeadline !== undefined
  const deadline =
    typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0 && budget <= CONTINUATION_TIMEOUT_MS
      ? Date.now() + budget
      : budget === undefined && typeof legacyDeadline === 'number'
        ? legacyDeadline
        : null
  const canContinue = () => deadline !== null && Date.now() < deadline && !hasThreadWait(item.key)
  if (
    continued &&
    (!item.session ||
      item.key !== item.session ||
      !isCodexSession(item.session) ||
      !isCodexItem(item) ||
      !canContinue())
  )
    return Promise.resolve(changed(item))
  // "Send anyway" (#164): herdr says a dialog holds the session, but the screen shows none.
  const anyway = body.anyway === true
  const draft = body.draft === true
  const verifyDelivery = (continued || body.verifyDelivery === true) && isCodexItem(item)
  const free = verifyDelivery && (continued || body.idleOnly === true)
  const payload = [
    body.session ?? null,
    body.text,
    files,
    ...(anyway ? [true] : []),
    ...(verifyDelivery ? ['verify-delivery', free] : []),
    ...(continued ? [budget ?? legacyDeadline] : []),
  ]
  return app.gate(item.key, body.requestId ?? randomUUID(), payload, async () => {
    // Always collect a new snapshot before accepting a message, even if SSE is connected: a
    // board that cannot reach herdr fails here rather than send on old data.
    const fresh = await freshItem(deps, item)
    // A card shown asleep is for its session wherever it woke meanwhile: a new tab (#204) too.
    const moved = item.sleeping && !!item.session
    if (
      !fresh ||
      fresh.session !== item.session ||
      (fresh.pane !== item.pane && !moved) ||
      (continued && (fresh.key !== item.key || !isCodexItem(fresh) || !canContinue()))
    )
      return changed(item)
    const typed = [String(body.text ?? '').trim(), list].filter(Boolean).join('\n\n')
    const pictures = files.filter(p => PICTURE_PATH.test(p))
    // What its thread needs should the message reach the session while it works (core/sent-pictures.ts).
    if (pictures.length && fresh.session && !isCodexItem(fresh) && !isPiItem(fresh) && !isAgyItem(fresh))
      rememberPictures({ session: fresh.session, key: messageKey(typed), pictures, at: Date.now() }, deps.log)
    return send(deps, fresh, typed, {
      look: true,
      anyway,
      verifyDelivery,
      free,
      ...(draft && { draft: true }),
      pictures: pictures.length > 0,
      ...(continued && { requireAgent: CODEX_AGENT, permitCodexDelivery: canContinue }),
    })
  })
}

function urgent(app: SessionApp, item: Item, body: Body): Promise<Result> {
  const { deps } = app
  if ((body.session ?? null) !== (item.session ?? null))
    return Promise.resolve({ ...changed(item), why: 'session changed in pane' })
  const text = String(body.text ?? '').trim()
  if (!text) return Promise.resolve({ ok: false, error: t('err.emptyMessage'), why: 'empty message' })
  return app.gate(item.key, body.requestId ?? randomUUID(), ['urgent', body.session ?? null, text], async () => {
    const fresh = await freshItem(deps, item)
    const moved = item.sleeping && !!item.session
    if (!fresh || fresh.session !== item.session || (fresh.pane !== item.pane && !moved))
      return { ...changed(item), why: 'session changed in pane' }
    return sendUrgent(deps, fresh, text)
  })
}

/**
 * The card's session in a new snapshot. One the card shows asleep may have just woken (by wake,
 * Telegram or by hand) in a pane herdr does not name it in yet (#267): looked for again for a few
 * seconds before it counts as gone.
 */
async function freshItem(deps: Deps, item: Item): Promise<Item | undefined> {
  for (const deadline = Date.now() + namedWaitMs(); ; await pause(NAMED_POLL_MS)) {
    const fresh = (await collect(deps)).find(next => next.key === item.key)
    if (fresh || !item.sleeping || Date.now() >= deadline) return fresh
  }
}

// A question form, a permission prompt or pi's menu or text input, answered with keys in the pane
// (services/answer.ts).
async function answer(app: SessionApp, item: Item, action: 'answer' | 'permit', body: Body): Promise<Result> {
  const { deps, answering } = app
  if ((body.session ?? null) !== (item.session ?? null)) return changed(item)
  if (answering.has(item.key)) return { ok: false, error: t('err.qa.busy', { name: item.name }) }
  answering.add(item.key)
  try {
    // A new snapshot first, as for a message: the board must not answer on old data.
    let fresh: Item | undefined
    try {
      fresh = (await collect(deps)).find(next => next.key === item.key)
    } catch (err) {
      return { ok: false, error: t('err.qa.herdr', { why: err instanceof Error ? err.message : String(err) }) }
    }
    if (!fresh || fresh.session !== item.session || fresh.pane !== item.pane) return changed(item)
    const r = action === 'answer' ? await answerQuestions(deps, fresh, body) : await answerPermission(fresh, body)
    deps.log(`${action} ${item.name}: ${r.ok ? 'ok' : r.error}`)
    return r
  } finally {
    answering.delete(item.key)
  }
}

async function rename(item: Item, body: Body): Promise<Result> {
  // The board's own name for it, kept on the card; empty gives the automatic one back.
  const name = String(body.name ?? '').trim()
  const bad = name && checkName(name)
  if (bad) return { ok: false, error: t(bad) }
  // Claude and herdr only when the user asked for it: /rename is typed into the session.
  // The board keeps the name only once that went through, so a refusal changes nothing.
  const claude = body.claude && name ? await renameSession(item, name) : { ok: true }
  if (claude.ok) writeCard(item.key, { name })
  return claude
}

/** The board's own workspace, when it opens in one of its own ('' when it opens as a tab or over a pane). */
const boardWorkspace = (cfg: Deps['cfg']): string =>
  (cfg.placement ?? 'workspace') === 'workspace' ? (cfg.workspace ?? 'Board') : ''

function card(deps: Deps, item: Item, body: Body): Result {
  const by = body.by === 'agent' ? 'agent' : 'user'
  const patch: CardPatch = {}
  if (typeof body.category === 'string') patch.category = body.category.toLowerCase().replace(/[^a-z0-9_-]/g, '')
  if (typeof body.wait === 'string')
    Object.assign(
      patch,
      body.wait.trim()
        ? { wait: body.wait.trim(), waitSince: Date.now(), callWait: '', callWaits: '' }
        : { wait: '', waitSince: '', callWait: '', callWaits: '' },
      { by },
    )
  if (typeof body.ask === 'string')
    Object.assign(
      patch,
      body.ask.trim() ? { ask: body.ask.trim(), askSince: Date.now(), decision: '' } : { ask: '', askSince: '' },
      { by },
    )
  if (typeof body.doing === 'string') {
    if (by === 'agent')
      Object.assign(patch, {
        doing: body.doing.trim(),
        wait: '',
        waitSince: '',
        callWait: '',
        callWaits: '',
        ask: '',
        askSince: '',
        result: '',
        by,
      })
    else patch.doing = body.doing.trim()
  }
  if (body.done === true)
    Object.assign(patch, {
      doing: '',
      wait: '',
      waitSince: '',
      callWait: '',
      callWaits: '',
      ask: '',
      askSince: '',
      result: typeof body.result === 'string' ? body.result.trim() : '',
      by,
    })
  // Kept in sight, or not any more.
  if (typeof body.favorite === 'boolean') patch.favorite = body.favorite || ''
  // "This model is fine here" (#429): the family it runs now, so another one warns again; false takes it back.
  if (body.modelOk === true) patch.modelOk = modelFamily(item.model) ?? ''
  else if (body.modelOk === false) patch.modelOk = ''
  // Auto-compact (#1052): its own limit ('' or null: Settings' default applies).
  if (body.compactAt !== undefined) {
    const raw = body.compactAt
    const limit = raw === '' || raw === null ? null : parseCompactLimit(raw)
    if (raw !== '' && raw !== null && !limit) return { ok: false, error: t('err.compactAt', { value: String(raw) }) }
    patch.compactAt = limit ? limitText(limit) : ''
  }
  // A card dragged to another column stays there until the session works again; dropped
  // back where the board would put it by itself, it is unpinned.
  if (typeof body.column === 'string') {
    if (body.column === item.auto) Object.assign(patch, { pin: '', pinAt: '', pinBusy: '' })
    else if (isPin(body.column))
      Object.assign(patch, {
        pin: body.column,
        pinAt: Date.now(),
        pinBusy: busy(item.status) ? 1 : '',
        ...(body.column !== 'me' && item.attention === 'question' && item.question && { dismissed: item.question }),
      })
    else return { ok: false, error: t('err.pinWork', { col: t('q', { s: t('col.work') }) }) }
  }
  const unpin = { pin: '', pinAt: '', pinBusy: '' }
  if (body.clear)
    Object.assign(
      patch,
      { doing: '', wait: '', waitSince: '', callWait: '', callWaits: '', ask: '', askSince: '', result: '' },
      unpin,
    )
  // "No reply needed": drop the agent's ask, and stop reading its last question as one.
  if (body.dismiss)
    Object.assign(
      patch,
      { ask: '', askSince: '', dismissed: item.attention === 'question' ? item.question : '' },
      item.pin === 'me' ? unpin : {},
    )
  writeCard(item.key, patch)
  if (
    by === 'agent' &&
    watchesConfig(deps.cfg.watches) &&
    (body.done === true || typeof body.doing === 'string' || typeof body.wait === 'string' || body.clear)
  )
    endWatches(item.key)
  return { ok: true }
}

/**
 * A restart the user asked for: the scheduler does it once the session is free (a schedule entry
 * of kind 'restart'): herdr-wake puts it to sleep and wakes it again. Asleep, waking it is the
 * restart. One the board would not wake again (its profile guard) is refused here, before
 * anything is scheduled.
 */
async function restart(deps: SessionApp['deps'], item: Item, body?: Body): Promise<Result> {
  if (isCodexItem(item) && !wakeSleepsAgy(deps)) return { ok: false, error: t('err.restart.noWake') }
  if (isAgyItem(item) && !wakeSleepsAgy(deps))
    return { ok: false, error: t('err.restart.agyNeedsBoardWake', { name: item.name }) }
  if (!item.session || !item.pane || (item.agent !== 'claude' && !isAgyItem(item) && !isCodexItem(item)))
    return { ok: false, error: t('err.restart.notClaude', { name: item.name }) }
  if (item.sleeping) return { ok: false, error: t('err.restart.asleep', { name: item.name }) }
  const up = await wakeAnswers(deps)
  if (!up.ok) return up
  const guard = await checkWake(deps, item)
  if (!guard.ok) return { ok: false, error: guard.error }
  const note = typeof body?.text === 'string' ? body.text.trim() : ''
  const by = body?.by === 'agent' ? 'agent' : 'user'
  const { entry, again } = askRestart({
    key: item.key,
    name: item.name,
    pane: item.pane,
    ...(item.cwd && { cwd: item.cwd }),
    ...(note && { text: note }),
    by,
  })
  deps.log(`restart ${item.name}: ${again ? 'on its way already' : `asked, ${entry.id}`}`)
  return { ok: true, id: entry.id, again }
}

/** What the board does not do to a MokuPilot call agent with no pane (#326) or day session (#331). */
const IN_MOKUPILOT_REFUSED: ReadonlySet<string> = new Set([
  'focus',
  'sleep',
  'restart',
  'archive',
  'mokupilot',
  'fork',
  'handoff',
  'stop',
  'sendnow',
  'urgent',
])

/**
 * What the board does not do to a service agent (#819): it has no pane, no Claude and no transcript;
 * it lives in its own program and reads Team through the board's MCP.
 */
const SERVICE_REFUSED: ReadonlySet<string> = new Set([...IN_MOKUPILOT_REFUSED, 'wake', 'message'])

/**
 * The refusal while a move holds the card (its record) or its pane (another card's move, the target
 * of a move kept as it is running there, say): a kept one names why and the way out. Null: none.
 */
async function moving(item: Item): Promise<Result | null> {
  const own = readMoveRecord(item.key)
  const held = !own && item.pane ? await paneHolder(item.pane) : null
  const rec = own ?? (held ? readMoveRecord(held.key) : null)
  if (!rec) return null
  const kept = keptReason(rec)
  return {
    ok: false,
    code: 'moving',
    error: kept
      ? t('switch.kept', { why: kept, how: giveUpHow(rec) })
      : t('switch.moving', { name: rec.key === item.key ? item.name : rec.name }),
    why: 'session is being moved to the other agent',
  }
}

/** `body`: its fields, taken only by the actions that read them (as main's did, so a null body fails only there). */
async function act(
  app: SessionApp,
  item: Item,
  action: string,
  body: () => Promise<Body>,
  viewer?: Viewer,
): Promise<Result> {
  const { deps } = app
  // A MokuPilot call agent with no pane (#326) or day session (#331) runs in MokuPilot: nothing of
  // herdr's for it, and no fork or call of a session MokuPilot is running. Every other session goes
  // on as before.
  if ((item.call || item.day) && !item.pane && IN_MOKUPILOT_REFUSED.has(action))
    return { ok: false, error: t('err.noPane') }
  if (item.service && !item.pane && SERVICE_REFUSED.has(action)) return { ok: false, error: t('err.noPane') }
  if (MOVING_REFUSED.has(action)) {
    const held = await moving(item)
    if (held) return held
  }
  switch (action) {
    case 'focus':
      return focus(deps, item, { raise: deps.cfg.raiseTerminal !== false })
    case 'wake':
      return item.sleeping ? wake(deps, item).finally(() => deps.wake.forget()) : { ok: true }
    case 'sleep':
      return sleepSession(deps, item).finally(() => deps.wake.forget())
    case 'restart':
      return restart(deps, item, await body())
    case 'message':
      return message(app, item, await body())
    case 'urgent':
      return urgent(app, item, await body())
    case 'answer':
    case 'permit':
      return answer(app, item, action, await body())
    // Stop and Send now (#330): the program's own keys in its pane (services/turn.ts).
    case 'stop':
      return stopTurn(deps, item, { io: turnIO(item.pane ?? '', item.transcript, () => queueOf(deps, item)) })
    case 'sendnow':
      return sendNow(deps, item, (await body()).text, {
        io: turnIO(item.pane ?? '', item.transcript, () => queueOf(deps, item)),
      })
    case 'rename':
      return rename(item, await body())
    // herdr's name for the workspace it is in, which every session there shows.
    case 'workspace':
      return renameWorkspace(item, String((await body()).name ?? ''), boardWorkspace(deps.cfg))
    case 'card':
      return card(deps, item, await body())
    // Off the board: hidden at once, its pane closed a few seconds later by the scheduler (services/archive.ts).
    case 'archive': {
      const grace = undoMs(deps.cfg)
      const r = await askArchive(deps, item, { by: 'user', grace })
      if (!r.ok) return { ok: false, why: r.why, error: t(r.why, { name: item.name, why: r.detail ?? '' }) }
      deps.log(
        `archive ${item.name}: asked, its pane closes in ${grace / 1000} s${r.held ? `, ${r.held} schedule entries held` : ''}`,
      )
      return {
        ok: true,
        held: r.held,
        dropped: r.dropped,
        closeAt: r.record.closeAt,
        ...(!item.session && { noReturn: true }),
      }
    }
    // A MokuPilot call whose agent is a fork of this session, in the session's own profile; no herdr in it.
    // Here or on the viewer's computer by the mode, and under `auto` by who asks (core/mokupilot-mode.ts).
    case 'mokupilot':
      return startCall(deps.cfg, item, {
        profiles: deps.profiles(),
        viewer,
        own: ownAddresses,
        ...(app.nodeAddresses && { nodeAddresses: app.nodeAddresses }),
      })
    // A new session in a new tab with a copy of this one's conversation; this one stays as it is.
    case 'fork':
      return app.launches
        ? forkSession(deps, { launches: app.launches, items: app.items }, item, await body())
        : { ok: false, error: `unknown action ${action}` }
    // Continue a card in another agent or profile with a bounded handoff (#634).
    case 'handoff':
      return app.launches
        ? handoffSession(
            deps,
            {
              launches: app.launches,
              items: app.items,
              refresh: app.refresh,
              rekeyCardState: app.rekeyCardState,
              openThreads: app.openThreads,
            },
            item,
            await body(),
          )
        : { ok: false, error: `unknown action ${action}` }
    case 'callstart': {
      const b = await body()
      const session = (typeof item.session === 'string' && item.session) || item.key
      if (b.status === true) {
        const callId = typeof b.callId === 'string' ? b.callId : ''
        if (!callId) return { ok: false, code: 'file', error: '--status requires --call-id' }
        try {
          callStartIdentity(session, callId)
        } catch (err) {
          return { ok: false, code: 'file', error: err instanceof Error ? err.message : String(err) }
        }
        const receipt = getReceipt(session, callId, 'start')
        if (!receipt) return { ok: false, error: 'no receipt for this session and call-id' }
        return { ok: true, receipt: formatCallStartReceiptJson(receipt) }
      }
      const parsed = parseCallStartInput({
        session,
        fork: b.fork,
        title: b.title,
        start: b.start,
        callId: b.callId,
        harness: b.harness,
      })
      if ('error' in parsed) return { ok: false, code: 'file', error: parsed.error }
      const effectiveZone = scheduleZone(deps.cfg.time) ?? (typeof b.zone === 'string' && b.zone ? b.zone : undefined)
      try {
        const r = enqueueCallStart(parsed, { item, name: item.name, zone: effectiveZone })
        return {
          ok: true,
          id: r.id,
          name: r.name,
          ...(r.receipt && { receipt: formatCallStartReceiptJson(r.receipt, r.updated) }),
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    case 'callend': {
      const b = await body()
      const session = (typeof item.session === 'string' && item.session) || item.key
      if (b.status === true) {
        const callId = typeof b.callId === 'string' ? b.callId : ''
        if (!callId) return { ok: false, code: 'file', error: '--status requires --call-id' }
        try {
          callEndIdentity(session, callId)
        } catch (err) {
          return { ok: false, code: 'file', error: err instanceof Error ? err.message : String(err) }
        }
        const receipt = getReceipt(session, callId, 'end')
        if (!receipt) return { ok: false, error: 'no receipt for this session and call-id' }
        return { ok: true, receipt: formatCallStartReceiptJson(receipt) }
      }
      const parsed = parseCallEndInput({
        session,
        callId: b.callId,
        reason: b.reason,
        harness: b.harness,
      })
      if ('error' in parsed) return { ok: false, code: 'file', error: parsed.error }
      if (b.onlyIfKnown === true) {
        const hasReceipt = !!getReceipt(session, parsed.callId, 'start')
        const hasWait = cardCallWaitsOf(readCard(item.key)).some(w => w.callId === parsed.callId)
        if (!hasReceipt && !hasWait) return { ok: true, found: false }
      }
      try {
        const r = enqueueCallEnd({ ...parsed, session }, { item, name: item.name })
        return {
          ok: true,
          found: true,
          id: r.id,
          name: r.name,
          receipt: formatCallStartReceiptJson(r.receipt),
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    case 'callreport': {
      const b = await body()
      const session = (typeof item.session === 'string' && item.session) || item.key
      if (b.status === true) {
        const reportId = typeof b.reportId === 'string' ? b.reportId : ''
        if (!reportId) return { ok: false, code: 'file', error: '--status requires --report-id' }
        try {
          reportIdentity(session, reportId)
        } catch (err) {
          return { ok: false, code: 'file', error: err instanceof Error ? err.message : String(err) }
        }
        const receipt = getReceipt(session, reportId)
        if (!receipt) return { ok: false, error: 'no receipt for this session and report-id' }
        return {
          ok: true,
          receipt: {
            reportId: receipt.reportId,
            session: receipt.session,
            entryId: receipt.entryId,
            state: receipt.state,
            reused: false,
          },
        }
      }
      const parsed = parseReportRequest({
        session,
        report: b.report,
        reportId: b.reportId,
        callId: b.callId,
        harness: b.harness,
      })
      if ('error' in parsed) return { ok: false, code: 'file', error: parsed.error }
      let report = parsed.report
      const contentHash = reportHash(report)
      if (report.length > MAX_REPORT) {
        const note = '\n\n[the report was truncated to fit the board limit]'
        report = `${report.slice(0, MAX_REPORT - note.length).trimEnd()}${note}`
      }
      const now = Date.now()
      const fields: NewEntry = {
        key: parsed.reportId ? session.toLowerCase() : item.key,
        name: item.name,
        ...(item.pane && { pane: item.pane }),
        ...(item.cwd && { cwd: item.cwd }),
        ...(parsed.harness && { harness: parsed.harness }),
        kind: 'call',
        idle: true,
        text: report,
        at: now,
        next: now,
        by: 'mokupilot',
      }
      try {
        if (parsed.reportId) {
          const identity = reportIdentity(session, parsed.reportId, contentHash)
          const receipt = enqueueReport(identity, {
            findEntry: key => listEntries().find(e => isRecord(e.receipt) && e.receipt.key === key),
            createEntry: r => addEntry({ ...fields, receipt: r }),
          })
          if (!receipt.reused) clearCallStartWaitForSession(session, item.key, parsed.callId)
          return {
            ok: true,
            id: receipt.entryId,
            name: item.name,
            receipt: {
              reportId: receipt.reportId,
              session: receipt.session,
              entryId: receipt.entryId,
              state: receipt.state,
              reused: !!receipt.reused,
            },
          }
        }
        const entry = addEntry(fields)
        clearCallStartWaitForSession(session, item.key, parsed.callId)
        return { ok: true, id: entry.id, name: item.name }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    default:
      return { ok: false, error: `unknown action ${action}` }
  }
}

const gone = () => json(404, { error: t('err.gone') })

export function sessionRoutes(app: SessionApp): Route[] {
  /** The handler with the session its path names; gone by now answers as gone before. */
  const withItem =
    (handle: (item: Item, ...rest: Parameters<Handler>) => Promise<Response>): Handler =>
    (req, ctx) => {
      const item = app.find(ctx.params[0] ?? '')
      return item ? handle(item, req, ctx) : gone()
    }
  const action = withItem(async (item, req, ctx) => {
    const what = ctx.params[1] ?? ''
    // Read for every action (too large or not JSON is a 500), its fields only where they are used.
    await ctx.rawBody()
    if (what === 'rename' && (await ctx.body()).claude) {
      const refused = ctx.refuse('fresh-data')
      if (refused) return refused
    }
    const viewer =
      what === 'mokupilot' ? { peer: ctx.peer(), forwardedFor: req.headers.get('x-forwarded-for') } : undefined
    const r = await act(app, item, what, ctx.body, viewer)
    app.refresh()
    return json(r.ok ? 200 : r.code === 'file' ? 400 : 409, r)
  })
  return [
    {
      method: 'ANY',
      path: /^\/api\/session\/([^/]+)(?:\/(\w+))?$/,
      handle: (_req, ctx) => (app.find(ctx.params[0] ?? '') ? undefined : gone()),
    },
    {
      method: 'GET',
      path: /^\/api\/session\/([^/]+)\/changes$/,
      // Through the tunnel, not for a card working in the board's own files: a session starts anywhere.
      handle: withItem(async (item, _req, ctx) =>
        ctx.ownFile(item.cwd) ? json(403, { error: t('err.fs.own') }) : json(200, await checkoutChanges(item.cwd)),
      ),
    },
    {
      method: 'GET',
      path: /^\/api\/session\/([^/]+)\/history$/,
      // In the session's own profile: the folder its records were read from.
      handle: withItem(async (item, _req, ctx) => {
        if (isAgyItem(item))
          return json(200, await app.deps.agy.searchHistory(item.cwd, ctx.url.searchParams.get('q'), item.session))
        const home = app.deps.homes.forDir(item.claudeRoot ?? app.deps.claude.root)
        return json(200, await home.searchHistory(item.cwd, ctx.url.searchParams.get('q'), item.session))
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/session\/([^/]+)\/commands$/,
      // The slash commands its chat box offers (#191): asked only once the box starts with a slash.
      // Claude's from the session's own profile; a card working in the board's own files gets the agent's alone.
      handle: withItem(async (item, _req, ctx) => {
        const claudeRoot = item.claudeRoot ?? app.deps.claude.root
        const own = ctx.ownFile(item.cwd)
        return json(200, { commands: await sessionCommands(own ? { ...item, cwd: '' } : item, { claudeRoot }) })
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/session\/([^/]+)\/meter$/,
      // The model and effort the session is on now: their /model and /effort lines change before a turn.
      // Only an awake Claude's screen has them (core/effort.ts meterReads); any other answers empty, unread.
      handle: withItem(async item => {
        const text =
          item.pane && meterReads(item)
            ? await herdrText(['agent', 'read', item.pane, '--source', 'visible'], 5000).catch(() => '')
            : ''
        return json(200, { effort: effortFromScreen(text), model: modelFromScreen(text) })
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/session\/([^/]+)$/,
      // With `?before=`: an older page of its conversation instead.
      handle: withItem(async (item, _req, ctx) => {
        const at = askedPage(ctx.url.searchParams)
        return at ? older(app, item, at) : json(200, await detail(app, item, ctx.url.searchParams))
      }),
    },
    helperRoute(app),
    // Answering a dialog presses keys in a session, and so do Stop and Send now (#330), an archive
    // closes a pane, a workspace's new name is every session's there, a fork starts one: like a
    // launch, only from this page.
    {
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/(answer|permit|archive|workspace|fork|handoff|stop|sendnow)$/,
      guard: ['board-header', 'origin', 'fresh-data'],
      handle: action,
    },
    // A call starts a program: like a launch, only from this page; it needs no herdr.
    {
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/(mokupilot)$/,
      guard: ['board-header', 'origin'],
      handle: action,
    },
    // A side question types /btw into the session and reads its answer (services/aside.ts): it
    // presses keys in a session, so only from this page and through a herdr the board reaches; the
    // page going away closes the overlay.
    {
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/aside$/,
      guard: ['board-header', 'origin', 'fresh-data'],
      handle: withItem(async (item, req, ctx) => {
        const held = await moving(item)
        if (held) return json(409, held)
        const r = await askAside(app.deps, item, (await ctx.body()).question, { signal: req.signal })
        return json(r.ok ? 200 : 409, r)
      }),
    },
    // Actions that go through herdr wait for a board that can reach it; card edits and the rest do not.
    {
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/(focus|wake|sleep|restart|message|urgent)$/,
      guard: ['board-header', 'fresh-data'],
      handle: action,
    },
    { method: 'POST', path: /^\/api\/session\/([^/]+)\/(\w+)$/, guard: ['board-header'], handle: action },
  ]
}
