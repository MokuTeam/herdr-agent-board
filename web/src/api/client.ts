// The board's HTTP API as the page uses it. POSTs carry the X-Board header the server asks for;
// every answer is checked by a narrowing function before the page uses it.
import type {
  ArchiveDoneOf,
  ArchivedOne,
  ArchiveFailure,
  ArchiveMissing,
  ArchiveOp,
  ArchiveRequest,
  PublicArchiveRecord,
  RemovedOne,
  ReturnedOne,
} from '../../../src/core/archive.ts'
import { type BrowserTakeoverEntry, isTakeoverEntry } from '../../../src/core/browser-view.ts'
import type { PublicDialog } from '../../../src/core/dialogs/questions.ts'
import type { PublicHelper, WorkflowRun } from '../../../src/core/helpers.ts'
import { isReaction, type MessageReaction } from '../../../src/core/message-reactions.ts'
import { parseNodeKey } from '../../../src/core/node-key.ts'
import type { QueuedPrompt } from '../../../src/core/queue.ts'
import type { SlashCommand } from '../../../src/core/slash-commands.ts'
import type { CardSpend, ChainSpendCover, SpendCounts } from '../../../src/core/spend.ts'
import type { OlderPage } from '../../../src/core/thread-pages.ts'
import type { ConversationTurn } from '../../../src/core/transcript.ts'
import type { Item, Translator } from '../../../src/core/types.ts'
import { farAnswer, offlineAnswer } from '../models/devices.ts'
import { hasPlaces } from '../models/thread-history.ts'

export type { BoardCategory, BoardLimits, BoardPayload, BoardProfile, Swatch } from '../../../src/core/payload.ts'

import { type Guard, isListOf, isReply, type Reply } from '../../../src/core/payload-check.ts'

export {
  type Guard,
  isBoardPayload,
  isBoardProfile,
  isReply,
  type Reply,
} from '../../../src/core/payload-check.ts'

/** One session as GET /api/session/<key> answers it (src/server/routes/session.ts). */
export interface SessionDetail {
  item: Item
  /** Its latest turns, oldest first. */
  conversation: ConversationTurn[]
  /**
   * Where its turns are in the transcript (src/core/thread-pages.ts ThreadHistory), for a session
   * whose older turns can be read; checked where it is used (models/thread-history.ts).
   */
  history?: unknown
  /** The user's messages Claude has not taken in yet, oldest first (only while its Claude runs). */
  queued?: QueuedPrompt[]
  /** The terminal's screen while a dialog holds the session. */
  screen: string
  dialog: PublicDialog | null
  /** Its folder is in a git checkout: the sheet offers its changes. */
  checkout: boolean
  /** Its subagents, forks, workflow agents and teammates, newest first, and its workflow runs. */
  helpers?: PublicHelper[]
  workflows?: WorkflowRun[]
  /** Token spend across this session's transcript (#636), or its card's chain (#1119); omitted when absent or 0. */
  spend?: CardSpend | null
  /** Brief history of browser takeover and hand-back actions recorded on the card (#1185). */
  browserLog?: BrowserTakeoverEntry[]
  /** The owner's reactions to its messages; omitted when there are none. */
  reactions?: MessageReaction[]
}

// A notice: a background task reporting back, a board reminder, or a MokuPilot call's results
// (core/notices.ts). A peer: a message from a session or teammate this one works with.
const ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'tool', 'notice', 'peer'])
export const isTurn = (value: unknown): value is ConversationTurn => isReply(value) && ROLES.has(value.role)

/** A message in the session's queue (src/core/queue.ts QueuedPrompt). */
export const isQueued: Guard<QueuedPrompt> = (value): value is QueuedPrompt =>
  isReply(value) && typeof value.text === 'string' && typeof value.at === 'number'

/** A helper as the server lists it (src/core/helpers.ts PublicHelper). */
export const isHelper: Guard<PublicHelper> = (value): value is PublicHelper =>
  isReply(value) && typeof value.id === 'string' && typeof value.kind === 'string' && typeof value.status === 'string'

/** A workflow run of the session (src/core/helpers.ts WorkflowRun). */
export const isWorkflowRun: Guard<WorkflowRun> = (value): value is WorkflowRun =>
  isReply(value) && typeof value.id === 'string' && typeof value.status === 'string'

const numField = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0

export const isSpendCounts: Guard<SpendCounts> = (value): value is SpendCounts =>
  isReply(value) &&
  numField(value.input) &&
  numField(value.output) &&
  numField(value.cacheRead) &&
  numField(value.cacheWrite) &&
  numField(value.total) &&
  numField(value.responses)

/** What a card's spend covers over its chain (src/core/spend.ts ChainSpendCover). */
const isChainSpendCover: Guard<ChainSpendCover> = (value): value is ChainSpendCover =>
  isReply(value) &&
  numField(value.sessions) &&
  numField(value.counted) &&
  numField(value.agy) &&
  numField(value.missing) &&
  numField(value.elsewhere)

export const isSessionSpend: Guard<CardSpend> = (value): value is CardSpend =>
  isReply(value) &&
  isSpendCounts(value.total) &&
  isReply(value.byDay) &&
  Object.values(value.byDay).every(isSpendCounts) &&
  (value.chain === undefined || isChainSpendCover(value.chain))

export const isSessionDetail: Guard<SessionDetail> = (value): value is SessionDetail =>
  isReply(value) &&
  isReply(value.item) &&
  typeof value.item.key === 'string' &&
  Array.isArray(value.conversation) &&
  value.conversation.every(isTurn) &&
  // The session's queue (a board before it sent none).
  isListOf(value.queued, isQueued) &&
  typeof value.screen === 'string' &&
  (value.dialog === null || isReply(value.dialog)) &&
  typeof value.checkout === 'boolean' &&
  isListOf(value.helpers, isHelper) &&
  isListOf(value.workflows, isWorkflowRun) &&
  (value.spend === undefined || value.spend === null || isSessionSpend(value.spend)) &&
  isListOf(value.browserLog, isTakeoverEntry) &&
  isListOf(value.reactions, isReaction)

/** The server said no (status, or `ok: false`); `message` is its `error` when it gave one. */
export class ApiError extends Error {
  readonly status: number
  readonly reply: Reply
  constructor(status: number, reply: Reply) {
    super(typeof reply.error === 'string' ? reply.error : '')
    this.status = status
    this.reply = reply
  }
}

/** The text a toast shows for a failed call, as the board words it. */
export function errorText(err: unknown, t: Translator): string {
  // An action on an offline device's card (#502): "server-1 is not reachable"; or one the way there refused (#1573).
  if (err instanceof ApiError)
    return farAnswer(err.reply, err.status, t) ?? (err.message || t('err.status', { code: err.status }))
  return t('err.offline', { why: err instanceof Error ? err.message : String(err) })
}

/**
 * A failed call that got no answer of the board's: none at all (the connection dropped, the page went
 * offline, a proxy cut it), a server error with no board reply in it (a proxy's own page in its
 * place), or a master's word that its link to the node dropped once it had asked (deliveryUnknown,
 * server/routes/node-proxy.ts). What it asked for may have run all the same.
 */
export function answerLost(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true
  if (err.reply.deliveryUnknown === true) return true
  return err.status >= 500 && typeof err.reply.ok !== 'boolean' && typeof err.reply.error !== 'string'
}

/**
 * A refusal's words as a panel shows them: an offline device's card or the shared board away (#780)
 * in plain words, else the answer's own error, else `fallback`.
 */
export function refusalText(value: unknown, fallback: string, t: Translator): string {
  const reply = isReply(value) ? value : {}
  return offlineAnswer(reply, t) ?? (typeof reply.error === 'string' && reply.error ? reply.error : fallback)
}

/** An answer's JSON, {} when it has none. */
export async function replyOf(res: Response): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    return {}
  }
}

/** The header the server asks of every POST (a page of another site cannot send it). */
const BOARD_HEADER = { 'x-board': '1' }

/** POST `body` as JSON, with the board's header. */
export const postJson = (path: string, body: unknown, init: RequestInit = {}): Promise<Response> =>
  fetch(path, {
    ...init,
    method: 'POST',
    headers: { ...(isReply(init.headers) ? init.headers : {}), 'content-type': 'application/json', ...BOARD_HEADER },
    body: JSON.stringify(body),
  })

async function get<T>(path: string, accept: Guard<T>, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, init)
  const value = await replyOf(res)
  if (!res.ok || !accept(value)) throw new ApiError(res.status, isReply(value) ? value : {})
  return value
}

function post(path: string, body?: unknown): Promise<Reply>
function post<T>(path: string, body: unknown, accept: Guard<T>): Promise<T>
async function post(path: string, body: unknown = {}, accept: Guard<unknown> = isReply): Promise<unknown> {
  const res = await postJson(path, body)
  const value = await replyOf(res)
  const reply = isReply(value) ? value : {}
  if (!res.ok || reply.ok === false || !accept(value)) throw new ApiError(res.status, reply)
  return value
}

/**
 * The latest board, uncached (a page coming back must not see an old one), as it came: the live
 * connection checks it (models/lifecycle.ts), so one this page cannot read still says by its
 * version that the plugin was updated.
 */
function board(signal?: AbortSignal): Promise<Reply> {
  return get('/api/board', isReply, { cache: 'no-store', ...(signal && { signal }) })
}

/** One session's detail, uncached; a 404 says the session is gone. */
function session(key: string, signal: AbortSignal): Promise<SessionDetail> {
  return get(`/api/session/${encodeURIComponent(key)}`, isSessionDetail, { signal, cache: 'no-store' })
}

const isOlderPage: Guard<OlderPage> = (value): value is OlderPage & Reply =>
  isReply(value) &&
  Array.isArray(value.conversation) &&
  value.conversation.every(isTurn) &&
  hasPlaces(value, value.conversation.length)

/** The page of a session's conversation before `before`, an offset in the transcript `file` (its detail's `history`). */
function older(key: string, at: { before: number; file: string }, signal: AbortSignal): Promise<OlderPage> {
  const query = new URLSearchParams({ before: String(at.before), file: at.file })
  return get(`/api/session/${encodeURIComponent(key)}?${query}`, isOlderPage, { signal, cache: 'no-store' })
}

/** The model and effort the session's screen says now (GET /api/session/<key>/meter). */
export interface SessionMeterInfo {
  effort: string
  model: string
}

const isSessionMeterInfo: Guard<SessionMeterInfo> = (value): value is SessionMeterInfo & Reply =>
  isReply(value) && typeof value.effort === 'string' && typeof value.model === 'string'

function sessionMeter(key: string, signal: AbortSignal): Promise<SessionMeterInfo> {
  return get(`/api/session/${encodeURIComponent(key)}/meter`, isSessionMeterInfo, {
    signal,
    cache: 'no-store',
  })
}

/** The slash commands the session's chat box offers (GET /api/session/<key>/commands, #191). */
const isSessionCommands: Guard<{ commands: SlashCommand[] }> = (value): value is { commands: SlashCommand[] } & Reply =>
  isReply(value) &&
  Array.isArray(value.commands) &&
  value.commands.every(
    (c: unknown) =>
      !!c && typeof (c as SlashCommand).name === 'string' && typeof (c as SlashCommand).description === 'string',
  )

async function sessionCommands(key: string, signal: AbortSignal): Promise<SlashCommand[]> {
  const r = await get(`/api/session/${encodeURIComponent(key)}/commands`, isSessionCommands, {
    signal,
    cache: 'no-store',
  })
  return r.commands
}

/**
 * A file into the uploads folder (of the node for a node session's key, else this board's), under
 * its own name; resolves where it was saved.
 */
async function upload(name: string, file: Blob, key?: string | null): Promise<string> {
  const url = key && parseNodeKey(key) ? `/api/upload?key=${encodeURIComponent(key)}` : '/api/upload'
  return uploadTo(url, name, file)
}

async function uploadTo(url: string, name: string, file: Blob): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...BOARD_HEADER,
      'x-filename': encodeURIComponent(name),
      'content-type': file.type || 'application/octet-stream',
    },
    body: file,
  })
  const value = await replyOf(res)
  const reply = isReply(value) ? value : {}
  if (!res.ok || !reply.ok) throw new ApiError(res.status, reply)
  return typeof reply.path === 'string' ? reply.path : ''
}

/** A line for the board's log (POST /api/log): what the page could not do; a failure to send it is dropped. */
export function pageLog(text: string): void {
  void postJson('/api/log', { text }).catch(() => {})
}

export const api = {
  board,
  get,
  older,
  post,
  session,
  sessionCommands,
  sessionMeter,
  upload,
  uploadTeam: (name: string, file: Blob) => uploadTo('/api/team/upload', name, file),
}

// ---------------------------------------------------------------- the archive

/** A record as GET /api/archive lists it (src/core/archive.ts PublicArchiveRecord), as far as the page relies on it. */
export const isArchiveRecord: Guard<PublicArchiveRecord> = (value): value is PublicArchiveRecord =>
  isReply(value) &&
  typeof value.key === 'string' &&
  typeof value.name === 'string' &&
  typeof value.category === 'string' &&
  typeof value.archivedAt === 'number' &&
  (value.parked === undefined || Array.isArray(value.parked))

/** GET /api/archive: what the archive holds, newest first, and how long a session keeps its pane for Return. */
export interface ArchiveListing {
  records: PublicArchiveRecord[]
  /** Absent from a board that did not say. */
  undoMs?: number
  /** The machines whose archive is not in it (#1576); absent while every one's is. */
  missing?: ArchiveMissing[]
}

const isArchiveMissing: Guard<ArchiveMissing> = (value): value is ArchiveMissing =>
  isReply(value) && typeof value.device === 'string'

const isArchiveListing: Guard<ArchiveListing> = (value): value is ArchiveListing =>
  isReply(value) &&
  Array.isArray(value.records) &&
  value.records.every(isArchiveRecord) &&
  (value.undoMs === undefined || typeof value.undoMs === 'number') &&
  (value.missing === undefined || (Array.isArray(value.missing) && value.missing.every(isArchiveMissing)))

/** A session a POST /api/archive did, by its op (src/core/archive.ts ArchiveDoneOf), or did not do. */
const isNamed = (value: unknown): value is Reply & { key: string; name: string } =>
  isReply(value) && typeof value.key === 'string' && typeof value.name === 'string'
const DONE: { [O in ArchiveOp]: Guard<ArchiveDoneOf[O]> } = {
  archive: (value): value is ArchivedOne =>
    isNamed(value) && typeof value.held === 'number' && typeof value.closeAt === 'number',
  return: (value): value is ReturnedOne => isNamed(value) && value.ok === true,
  remove: (value): value is RemovedOne => isNamed(value),
}
const isArchiveFailure: Guard<ArchiveFailure> = (value): value is ArchiveFailure =>
  isReply(value) && typeof value.key === 'string' && typeof value.error === 'string'

/** POST /api/archive's answer as the page reads it: what it did, what it did not, and the first error as text. */
export interface ArchiveReply<O extends ArchiveOp> {
  ok: boolean
  done: ArchiveDoneOf[O][]
  failed: ArchiveFailure[]
  error: string
}

/** The answer's lists; an entry it cannot read is left out. */
function archiveLists<O extends ArchiveOp>(op: O, reply: Reply): Pick<ArchiveReply<O>, 'done' | 'failed'> {
  const accept: Guard<ArchiveDoneOf[O]> = DONE[op]
  return {
    done: Array.isArray(reply.done) ? reply.done.filter(accept) : [],
    failed: Array.isArray(reply.failed) ? reply.failed.filter(isArchiveFailure) : [],
  }
}

/** GET /api/archive, uncached; `own`: this computer's part of it only. */
function archiveList(own = false): Promise<ArchiveListing> {
  return get(own ? '/api/archive?local=1' : '/api/archive', isArchiveListing, { cache: 'no-store' })
}

/**
 * POST /api/archive: archive, bring back or remove sessions, one or many. Never throws: a refusal
 * (409 with what it did and did not do) or a failed request comes back as `ok: false` with its text.
 */
async function archivePost<O extends ArchiveOp>(
  op: O,
  keys: readonly string[],
  t: Translator,
): Promise<ArchiveReply<O>> {
  const body: ArchiveRequest = { op, keys: [...keys] }
  try {
    const reply = await post('/api/archive', body)
    return { ...archiveLists(op, reply), ok: true, error: typeof reply.error === 'string' ? reply.error : '' }
  } catch (err) {
    const reply = err instanceof ApiError ? err.reply : {}
    return { ...archiveLists(op, reply), ok: false, error: errorText(err, t) }
  }
}

/** POST /api/archive/held: what the page asks of an entry parked with an archived session. */
export type HeldAsk = { op: 'drop'; key: string; id: string } | { op: 'move'; key: string; id: string; to: string }

/** Its answer as the page reads it: the session it went to (a move), or why not, as text. Never throws. */
export interface HeldReply {
  ok: boolean
  name: string
  error: string
}

async function archiveHeld(ask: HeldAsk, t: Translator): Promise<HeldReply> {
  try {
    const reply = await post('/api/archive/held', ask)
    return { ok: true, name: typeof reply.name === 'string' ? reply.name : '', error: '' }
  } catch (err) {
    return { ok: false, name: '', error: errorText(err, t) }
  }
}

export const archiveApi = { list: archiveList, post: archivePost, held: archiveHeld }
