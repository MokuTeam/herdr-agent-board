// An owner service brings the owner's answer to one open question (#1402): `owner_questions` on /mcp
// (entrypoints/mcp-http.ts), for a service holding the grant (adapters/owner-services.ts). A question
// is named exactly: a card's session and decision id, or a thread and its open ask's entry id. The
// check of that id and the record are one step under the database's write lock and the card's lock;
// the session is told after, and a line it did not get waits in the schedule. Only a question its
// author marked for services can be answered, only while its session's card still shows it (answered
// in the terminal, withdrawn or replaced: not any more), and the line names it: a hook clears that
// question and no other. A confirmation (--service-confirm) needs a further grant and is answered by
// an option only.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readCard, updateCard, writeCard } from '../adapters/cards.ts'
import { loadConfig } from '../adapters/config-file.ts'
import type { BoardDb } from '../adapters/db.ts'
import {
  closeDecision,
  closedDecisions,
  type DecisionRow,
  getDecision,
  openDecisions,
  voidAnswer,
} from '../adapters/decision-store.ts'
import { ownerServices } from '../adapters/owner-services.ts'
import { knobMs } from '../adapters/pacing.ts'
import { addEntry, getEntry, removeEntry } from '../adapters/schedule-store.ts'
import {
  answerHash,
  type DroppedAnswer,
  dropAnswers,
  markOf,
  noteAnswer,
  type ServiceAnswer,
  serviceAnswer,
  waitingConfirms,
} from '../adapters/service-answers.ts'
import { audit } from '../adapters/team-store.ts'
import { entriesOf, getThread, listThreads, threadByKey } from '../adapters/work-thread-store.ts'
import {
  answeredQuestions,
  answerLine,
  askEntryOf,
  type CardDecision,
  CONFIRM_MAX,
  cardDecisionOf,
  DECISIONS_FROM,
  decisionAnswerOf,
  decisionsConfig,
  quotedAsk,
  SERVICE_TAG,
  type ServiceMark,
  serviceWords,
} from '../core/decisions.ts'
import { t } from '../core/lang.ts'
import { parseNodeKey } from '../core/nodes.ts'
import { isOwnerServiceKey, type OwnerService, ownerServiceBy } from '../core/owner-services.ts'
import { isPiSessionFile, piProvider } from '../core/pi.ts'
import type { PresenceState } from '../core/presence.ts'
import { CODEX_DELIVERY_UNKNOWN } from '../core/schedule-rules.ts'
import { secretHit } from '../core/team-agents.ts'
import type { Config } from '../core/types.ts'
import { oneLine, sharedOf, type ThreadEntry, type ThreadHead, threadsConfig } from '../core/work-threads.ts'
import { answeringOf } from './decisions.ts'
import { answerAsk, askOwner, openAsk, postEntry, withThreadsDb } from './work-threads.ts'

const ANSWER_MAX = 2000

export { serviceWords }

export interface ServiceAnswersApp {
  cfg: Pick<Config, 'decisions' | 'threads'>
  /** Whether the session's board takes a named answer: this one does, a node of an older one not. */
  takes(session: string, mark: ServiceMark): boolean
  /** Where the owner is; null on a board that does not know. */
  presence(): PresenceState | null
  /** A node session's card as its node shows it now; null for this board's own. */
  nodeCard(session: string): { decision?: unknown; decisionAnswer?: unknown; askEntry?: unknown } | null
  /** Types `line` into the session, waking it (the board's send). */
  tell(
    session: string,
    line: string,
    check: AnswerCheck,
  ): Promise<{ ok: true } | { ok: false; error: string; closed?: true }>
  /** The board's payload goes out again. */
  changed(): void
  now?: () => number
}

/** One open question as a service reads it. `session` or `thread`, with `id`, names it in an answer. */
export interface ServiceQuestion {
  id: string
  session: string
  name: string
  thread?: string
  question: string
  options: string[]
  recommend: number | null
  askedAt: number
  defaultAt: number | null
  /** `confirm`: the answer confirms what the question names, once; null: not marked. */
  mark?: ServiceMark | null
  answerable: boolean
  /**
   * Why not: `board_only` (not marked, or before the grant), `confirm_grant` (no grant for
   * confirmations then), `gone` (its session's card no longer shows it), `shared` (a shared thread's)
   * or `old_node`.
   */
  why?: Why
}

export interface AnswerRequest {
  session?: unknown
  thread?: unknown
  id?: unknown
  option?: unknown
  text?: unknown
}

type Why = 'board_only' | 'confirm_grant' | 'gone' | 'shared' | 'old_node'

/** What an answer's line must pass right before it is typed: the grant, and on a node the question. */
export interface AnswerCheck {
  asked: string[]
  allowed: () => boolean
}

export type AnswerResult =
  | { ok: true; repeated?: true; told?: boolean; queued?: boolean }
  | { ok: false; code: string; error: string }

const ERRORS = {
  no_grant: 'this service may not answer: the owner gives that in Settings → Integrations → Owner services',
  bad: 'name one question (session or thread, with id) and give option (its number) or text',
  gone: 'that question is not open any more (answered, withdrawn or replaced): read the list again',
  answered: 'that question already has another answer',
  busy: 'another answer to that question is on its way',
  old_node: 'that session runs on a node with an older board: answer on the board',
  stale: 'the session never got that answer, and has withdrawn the question or asked another since: nothing typed',
  board_only: 'that question is answered on the board only',
  confirm_grant: 'the owner has not let this service bring confirmations: that question is answered on the board',
  confirm_option: 'a confirmation is answered with option (its number), not with text',
  secret: 'the answer looks like it carries a password or a key: those never go through a service',
  shared: 'a shared thread is answered on the board only',
  closed: 'the thread waits for Confirm or Keep open on the board',
  long: `the answer has more than ${ANSWER_MAX} characters`,
  option: 'no such option',
  undelivered: 'the answer did not reach the session: its question was closed there meanwhile',
  unknown:
    'it is not known whether the line arrived: the question is not open again, look at the session before asking',
  pick: 'that question has options: answer with option (its number), not with text',
} as const
type Code = keyof typeof ERRORS

class Refusal extends Error {
  constructor(readonly code: Code) {
    super(ERRORS[code])
  }
}

/** A question as the line its answer gets will quote it: what the owner reads is what they confirm. */
const shown = (question: string): string => serviceWords(oneLine(question, question.length))

type Granted = OwnerService & { answersSince: number }

/** A service's grant, read again on every call. */
const grantOf = (key: string): Granted | null => {
  const s = ownerServices().find(s => s.key === key)
  return s?.answersSince === undefined ? null : { ...s, answersSince: s.answersSince }
}

/** Why a service may not answer that session's question; null when it may. */
function whyNot(app: ServiceAnswersApp, session: string, id: string, service: Granted): Why | null {
  const marked = markOf(id)
  if (!marked) return 'board_only'
  const since = marked.mark === 'confirm' ? service.confirmsSince : service.answersSince
  if (since === undefined) return 'confirm_grant'
  // Asked before this service got that grant.
  if (marked.at < since) return marked.mark === 'confirm' ? 'confirm_grant' : 'board_only'
  return app.takes(session, marked.mark) ? null : 'old_node'
}

/** The open question of a thread, when a session asked it (never a service: none answers its own). */
function threadAsk(db: BoardDb, head: ThreadHead): ThreadEntry | null {
  if (head.status !== 'owner' || head.proposed) return null
  const ask = openAsk(head, entriesOf(db, head.id))
  return ask?.author.kind === 'session' && !isOwnerServiceKey(ask.author.key) ? ask : null
}

/** The card's decision while its question still shows. */
function cardOpen(key: string): CardDecision | null {
  const card = readCard(key)
  return card?.ask ? cardDecisionOf(card.decision) : null
}

/** The decisions a thread's open ask is on the cards with. */
const linked = (db: BoardDb, thread: string, ask: string): DecisionRow[] =>
  openDecisions(db).filter(r => {
    const cd = r.thread === thread ? cardOpen(r.session) : null
    return cd?.id === r.id && cd.thread?.ask === ask
  })

/** A thread question's decision, also one its card dropped since: its options. */
function decisionOfAsk(db: BoardDb, head: ThreadHead, ask: ThreadEntry): DecisionRow | null {
  const [open] = linked(db, head.id, ask.id)
  if (open) return open
  const flat = (s: string) => oneLine(s, Number.MAX_SAFE_INTEGER)
  return (
    [...openDecisions(db), ...closedDecisions(db, { limit: 200 })]
      .filter(r => r.thread === head.id && flat(r.question) === flat(ask.text))
      .sort((a, b) => b.askedAt - a.askedAt)[0] ?? null
  )
}

/**
 * Whether the session's card still shows this very question: by its decision's id, or for a plain
 * one by its thread entry's, never by the words; a card without an id is refused. A node's also as
 * the node shows it: the copy here follows an answer typed there only later.
 */
function stillAsked(app: ServiceAnswersApp, session: string, q: { decision: string } | { entry: string }): boolean {
  const node = app.nodeCard(session)
  if ('entry' in q)
    return node ? node.askEntry === q.entry && node.decision === undefined : askEntryOf(readCard(session)) === q.entry
  const decided = (card: ReturnType<ServiceAnswersApp['nodeCard']> | ReturnType<typeof readCard>): boolean =>
    cardDecisionOf(card?.decision)?.id === q.decision && decisionAnswerOf(card?.decisionAnswer)?.id !== q.decision
  const card = readCard(session)
  // A node's decision has its copy here as well.
  return !!card?.ask && decided(card) && (!node || decided(node))
}

/** A thread's open ask still waiting: with options by its open decision, else by the card's words. */
function threadStillAsked(app: ServiceAnswersApp, db: BoardDb, head: ThreadHead, ask: ThreadEntry): boolean {
  if (!decisionOfAsk(db, head, ask))
    return stillAsked(app, ask.author.kind === 'session' ? ask.author.key : '', { entry: ask.id })
  return linked(db, head.id, ask.id).some(r => stillAsked(app, r.session, { decision: r.id }))
}

/** Every open question a service may read; null without the grant. */
export function serviceQuestions(app: ServiceAnswersApp, key: string): ServiceQuestion[] | null {
  const service = grantOf(key)
  if (!service) return null
  return withThreadsDb(false, db => {
    if (!db) return []
    const list: ServiceQuestion[] = []
    if (threadsConfig(app.cfg.threads))
      for (const head of listThreads(db, { status: 'owner' })) {
        const ask = threadAsk(db, head)
        if (ask?.author.kind !== 'session') continue
        const row = decisionOfAsk(db, head, ask)
        const why = sharedOf(head)
          ? 'shared'
          : (whyNot(app, ask.author.key, ask.id, service) ?? (threadStillAsked(app, db, head, ask) ? null : 'gone'))
        list.push({
          id: ask.id,
          session: ask.author.key,
          name: serviceWords(ask.author.name),
          thread: head.key,
          question: shown(ask.text),
          options: (row?.options ?? []).map(serviceWords),
          recommend: row?.recommend ?? null,
          askedAt: ask.at,
          defaultAt: row && row.answeredAt === null ? row.defaultAt : null,
          ...(service.confirmsSince !== undefined && { mark: markOf(ask.id)?.mark ?? null }),
          answerable: !why,
          ...(why && { why }),
        })
      }
    if (decisionsConfig(app.cfg.decisions))
      for (const row of openDecisions(db)) {
        if (row.thread || cardOpen(row.session)?.id !== row.id) continue
        const why =
          whyNot(app, row.session, row.id, service) ??
          (stillAsked(app, row.session, { decision: row.id }) ? null : 'gone')
        list.push({
          id: row.id,
          session: row.session,
          name: serviceWords(row.name),
          question: shown(row.question),
          options: row.options.map(serviceWords),
          recommend: row.recommend,
          askedAt: row.askedAt,
          defaultAt: row.defaultAt,
          ...(service.confirmsSince !== undefined && { mark: markOf(row.id)?.mark ?? null }),
          answerable: !why,
          ...(why && { why }),
        })
      }
    return list.sort((a, b) => a.askedAt - b.askedAt)
  })
}

/** Takes a card's question off it and closes its row as the owner's, inside the card's lock. */
function takeOff(db: BoardDb, row: DecisionRow, answer: string, now: number): boolean {
  let taken = false
  updateCard(row.session, c => {
    const cd = cardDecisionOf(c?.decision)
    if (!c?.ask || cd?.id !== row.id) return undefined
    if (answeringOf(c, now)) throw new Refusal('busy')
    if (!closeDecision(db, row.id, { answer, answeredBy: 'owner', via: 'service', at: now }, 'owner')) return undefined
    taken = true
    const { decision, ask, askSince, ...rest } = c
    return rest
  })
  return taken
}

/** The answer's words: where the question has options, one of them by its number; else the text. */
function words(req: AnswerRequest, options: readonly string[], mark: ServiceMark | undefined): string {
  if (mark === 'confirm' && req.text !== undefined && req.text !== null) throw new Refusal('confirm_option')
  const byNumber = req.option !== undefined && req.option !== null
  const byText = req.text !== undefined && req.text !== null
  if (byNumber === byText) throw new Refusal('bad')
  if (byNumber) {
    const label = typeof req.option === 'number' ? options[req.option - 1] : undefined
    if (label === undefined) throw new Refusal('option')
    return serviceWords(label)
  }
  if (options.length) throw new Refusal('pick')
  const text = typeof req.text === 'string' ? serviceWords(req.text) : ''
  if (!text) throw new Refusal('bad')
  if (text.length > ANSWER_MAX) throw new Refusal('long')
  if (secretHit(text)) throw new Refusal('secret')
  return text
}

const resultOf = (card: ReturnType<typeof readCard>): string => String(card?.result ?? '')

/**
 * Whether the session has moved on from the answered question `id` since `at`: finished, closed the
 * thread, or asked again, anywhere. A line typed now could read as the answer to that other question.
 */
function movedOn(db: BoardDb, to: NonNullable<ServiceAnswer['pending']>, id: string, at: number): boolean {
  const card = readCard(to.session)
  if (card?.ask && Number(card.askSince) >= at) return true
  // `board done` since: its result is another than when the answer was taken.
  if (resultOf(card) !== (to.result ?? '')) return true
  const rows = [...openDecisions(db), ...closedDecisions(db, { limit: 200 })]
  if (rows.some(r => r.session === to.session && r.id !== id && r.askedAt >= at)) return true
  const head = to.thread ? getThread(db, to.thread) : null
  if (head && (head.status === 'done' || head.status === 'dropped')) return true
  if (head && entriesOf(db, head.id).some(e => e.type === 'ask' && e.id !== id && e.at >= at)) return true
  return listThreads(db, { status: 'owner' }).some(h => {
    const ask = openAsk(h, entriesOf(db, h.id))
    return ask?.author.kind === 'session' && ask.author.key === to.session && ask.id !== id && ask.at >= at
  })
}

/**
 * A repeat of an answer this service already gave writes nothing; while its session has not had the
 * line, it is delivered, unless the session has moved on. Null for a question no service answered.
 */
function repeated(
  db: BoardDb,
  service: Granted,
  req: AnswerRequest,
  id: string,
  options: readonly string[],
): Repeat | null {
  const done = serviceAnswer(id)
  if (!done) return null
  if (done.service !== service.key || done.hash !== answerHash(words(req, done.options ?? options, markOf(id)?.mark)))
    throw new Refusal('answered')
  if (done.lost) throw new Refusal('undelivered')
  if (done.pending) {
    // Taken under a grant the owner has since taken away: it does not go under a new one.
    const since = markOf(id)?.mark === 'confirm' ? service.confirmsSince : service.answersSince
    if (since === undefined) throw new Refusal('confirm_grant')
    if (done.at < since) throw new Refusal('stale')
  }
  if (done.pending && !sending.has(id) && movedOn(db, done.pending, id, done.at)) throw new Refusal('stale')
  return { repeat: id, pending: done.pending }
}

/** The question itself in every line, so an answer cannot read as one to another question. */
const quoted = (question: string, mark: ServiceMark | undefined): string =>
  // A confirmation's whole: it holds only for what that says.
  mark === 'confirm'
    ? `«${serviceWords(oneLine(question, CONFIRM_MAX))}»`
    : `«${quotedAsk(oneLine(question, question.length))}»`

interface Repeat {
  repeat: string
  pending: ServiceAnswer['pending']
}

interface Claimed {
  session: string
  name: string
  /** What the session is told, and what waits in the schedule when it was not. */
  line: string
  /** The questions it answers, and the service that did. */
  ids: string[]
  service: string
  /** Defaults that waited in the schedule for the closed decisions. */
  defaults: (string | null)[]
}

/**
 * The check and the record, with no await in them and the database's write lock held: what another
 * answer, the page's click or a session's next question would change cannot change in between.
 */
function claim(
  app: ServiceAnswersApp,
  db: BoardDb,
  service: Granted,
  req: AnswerRequest,
  now: number,
): Claimed | Repeat {
  const id = typeof req.id === 'string' ? req.id : ''
  const session = typeof req.session === 'string' ? req.session : ''
  const thread = typeof req.thread === 'string' ? req.thread : ''
  if (!id || !session === !thread) throw new Refusal('bad')
  const signed = (text: string, mark: ServiceMark | undefined): string =>
    t(mark === 'confirm' ? 'svc.confirmed' : 'svc.through', { name: service.name, text })
  // The line is kept with the answer until its session has it.
  type To = { session: string; name: string; thread?: string }
  const done = (to: To, ids: string[], text: string, said: string, options: readonly string[]) => {
    const line = answerLine(ids, `${said} ${t('svc.only')}`)
    const result = resultOf(readCard(to.session))
    const pending = { session: to.session, name: to.name, line, ...(to.thread && { thread: to.thread }), result }
    const thread = to.thread && { thread: to.thread }
    const confirm = isConfirm(ids) && { confirm: { session: to.session, result, ...thread } }
    // This board's card keeps the question as waiting for its line, until the owner writes there.
    if (confirm && !parseNodeKey(to.session))
      updateCard(to.session, c => (c ? { ...c, confirming: [...(c.confirming ?? []), ...ids] } : undefined))
    const hash = answerHash(text)
    const answer = { service: service.key, hash, at: now, options: [...options], ...thread, ...confirm, pending }
    for (const one of ids) noteAnswer(one, answer)
    return { session: to.session, name: to.name, line, ids, service: service.key }
  }
  const mayTake = (key: string, id: string): void => {
    const why = whyNot(app, key, id, service)
    if (why) throw new Refusal(why)
  }

  return db.write('owner', () => {
    const row = session ? getDecision(db, id) : null
    if (session && row?.session !== session) throw new Refusal('gone')
    const head = thread ? threadByKey(db, thread) : row?.thread ? getThread(db, row.thread) : null
    if (thread && !head) throw new Refusal('gone')

    // A card's own question, with no thread.
    if (!head) {
      if (!row || row.thread) throw new Refusal('gone')
      const again = repeated(db, service, req, row.id, row.options)
      if (again) return again
      if (!decisionsConfig(app.cfg.decisions) || row.answeredAt !== null) throw new Refusal('gone')
      if (cardOpen(row.session)?.id !== row.id) throw new Refusal('gone')
      mayTake(row.session, row.id)
      const mark = markOf(row.id)?.mark
      if (!stillAsked(app, row.session, { decision: row.id })) throw new Refusal('gone')
      const text = words(req, row.options, mark)
      if (!takeOff(db, row, signed(text, mark), now)) throw new Refusal('gone')
      const to = { session: row.session, name: row.name }
      const said = `${quoted(row.question, mark)} — ${signed(text, mark)}`
      return { ...done(to, [row.id], text, said, row.options), defaults: [row.entry] }
    }

    const threads = threadsConfig(app.cfg.threads)
    if (!threads) throw new Refusal('gone')
    // Named by session and decision id: the thread's ask that decision was asked with.
    const card = session ? cardOpen(session) : null
    const askId = thread ? id : card?.id === id ? card.thread?.ask : undefined
    const ask = threadAsk(db, head)
    const open = ask && ask.id === askId ? ask : null
    const options = (open ? decisionOfAsk(db, head, open) : row)?.options ?? []
    const again = repeated(db, service, req, askId ?? id, options)
    if (again) return again
    if (head.status === 'owner' && head.proposed) throw new Refusal('closed')
    if (open?.author.kind !== 'session') throw new Refusal('gone')
    if (sharedOf(head)) throw new Refusal('shared')
    mayTake(open.author.key, open.id)
    if (!threadStillAsked(app, db, head, open)) throw new Refusal('gone')
    const mark = markOf(open.id)?.mark
    const text = words(req, options, mark)
    const decisions = linked(db, head.id, open.id)
    for (const r of decisions) if (answeringOf(readCard(r.session), now)) throw new Refusal('busy')
    const written = answerAsk({ db, cfg: threads, actor: { kind: 'owner' }, now }, head, signed(text, mark))
    for (const r of decisions) takeOff(db, r, signed(text, mark), now)
    // A plain `board thread ask`: the card's ask with no decision, written for that entry.
    updateCard(open.author.key, c => {
      if (!c || askEntryOf(c) !== open.id) return undefined
      const { ask: _, askSince, askEntry, ...rest } = c
      return rest
    })
    const to = { session: open.author.key, name: open.author.name, thread: head.id }
    const ids = [open.id, ...decisions.map(r => r.id)]
    const said = `thread ${head.key}: ${quoted(open.text, mark)} — ${written.text}`
    return { ...done(to, ids, text, said, options), defaults: decisions.map(r => r.entry) }
  })
}

/** A refusal or an answer in the Team audit log: who, which question, why not; never the words. */
export function auditAnswer(
  service: Pick<OwnerService, 'key' | 'name'> | null,
  req: AnswerRequest,
  outcome: { refused: string } | { repeated: true } | null,
): void {
  // Only what reads as a key or an id: a caller's own words never go in the log.
  const short = (v: string) => (/^[\w@:.-]{1,100}$/.test(v) ? v : '?')
  audit('owner-service', null, {
    op: outcome && 'refused' in outcome ? 'answer-refused' : 'answer',
    ...(service && { key: service.key, by: ownerServiceBy(service.name) }),
    ...(typeof req.session === 'string' && { session: short(req.session) }),
    ...(typeof req.thread === 'string' && { thread: short(req.thread) }),
    ...(typeof req.id === 'string' && {
      id: short(req.id),
      ...(markOf(req.id)?.mark === 'confirm' && { confirm: true }),
    }),
    ...(outcome && ('refused' in outcome ? { reason: outcome.refused } : outcome)),
  })
}

/** Whether any of these questions is a confirmation (#1647). */
export const isConfirm = (ids: readonly string[]): boolean => ids.some(id => markOf(id)?.mark === 'confirm')

/** How long a confirmation waits for its line to be typed: asked for now, not for after a break. */
const confirmTtlMs = (): number => knobMs('BOARD_CONFIRM_TTL_MS', 10 * 60_000)

/**
 * Whether the session has said something since it was confirmed: the owner wrote in its terminal
 * (this board's card; a node looks at its own), it asked again, finished, or closed the thread.
 */
function saidSince(session: string, id: string, a: ServiceAnswer): boolean {
  if (!a.confirm) return true
  if (!parseNodeKey(session) && !readCard(session)?.confirming?.includes(id)) return true
  const to = { ...a.confirm, name: '', line: '' }
  return withThreadsDb(false, db => !db || movedOn(db, to, id, a.at))
}

/**
 * The one look before a confirmation's line is typed, for this board's sends and schedule and for a
 * node's board (the `answer-check` call): recorded for this very session and still waiting in its
 * place, not typed or given up, under a grant the owner has not taken away, not old, and the session
 * has moved on in no way.
 */
export function confirmStands(session: string, ids: readonly string[]): boolean {
  return (
    ids.length > 0 &&
    ids.every(id => {
      const a = serviceAnswer(id)
      if (a?.confirm?.session !== session || a.lost || a.sent) return false
      // Tried by a board that is gone, or ended unknown: never typed a second time.
      if (a.tried !== undefined && a.tried !== RUN) return false
      // pi may have gone over to a model the board does not hear the owner on.
      if (piUnheard(session)) return false
      const since = grantOf(a.service)?.confirmsSince
      if (since === undefined || a.at < since || Date.now() - a.at > confirmTtlMs()) return false
      const entry = a.queued ? getEntry(a.queued) : null
      const inPlace = a.pending ? a.pending.session === session : entry?.key === session && !entry.movedFrom
      return inPlace && !saidSince(session, id, a)
    })
  )
}

/**
 * A pi session that does not run Claude (#1647): the board does not see what the owner types there, so
 * a "no" in the terminal would not stop a confirmation. A node's file is not on this computer: the
 * node's own board looks.
 */
export function piUnheard(key: string): boolean {
  if (!isPiSessionFile(key as unknown)) return key.startsWith('pane-') && !!process.env.PI_CODING_AGENT
  if (!existsSync(key)) return false
  return !piProvider(readFileSync(key, 'utf8').split('\n')).startsWith('claude-bridge')
}

/** This start of the board. The process number would not do: after a restart it often comes back. */
const RUN = randomUUID()

/** `confirmStands`, and the yes is noted: from here on the line may be in the session. */
export function confirmPermits(session: string, ids: readonly string[]): boolean {
  if (!confirmStands(session, ids)) return false
  noteTried(ids, RUN)
  return true
}

/** Whether a line of these may be in its session without anyone having noted it. */
export const maybeTyped = (ids: readonly string[]): boolean => ids.some(id => serviceAnswer(id)?.tried !== undefined)

/** How a try ended: nothing typed (undefined), or nobody knows (0). */
export function noteTried(ids: readonly string[], tried: string | 0 | undefined): void {
  for (const id of ids) {
    const a = serviceAnswer(id)
    if (!a?.confirm || a.tried === tried) continue
    const { tried: _, ...rest } = a
    noteAnswer(id, { ...rest, ...(tried !== undefined && { tried }) })
  }
}

function unmark(session: string, ids: readonly string[]): void {
  updateCard(session, c => {
    if (!c?.confirming) return undefined
    const { confirming, ...rest } = c
    const left = confirming.filter(id => !ids.includes(id))
    return left.length ? { ...rest, confirming: left } : rest
  })
}

/** The schedule typed these lines: nothing is left to take back or to report as lost. */
export function confirmSent(ids: readonly string[]): void {
  for (const id of ids) {
    const done = serviceAnswer(id)
    if (!done?.confirm) continue
    noteAnswer(id, { ...done, sent: true })
    unmark(done.confirm.session, ids)
  }
}

/**
 * A confirmation that no longer stands while its line waits, or whose line left the schedule untyped
 * by whatever way: taken out and recorded as not delivered and not in force. The question goes back to
 * the owner only where the session has neither moved on nor gone elsewhere.
 */
export function settleConfirms(underway: (session: string) => boolean = () => false): void {
  const lost = new Map<string, { ids: string[]; reopen: boolean }>()
  for (const { id, queued, session } of waitingConfirms()) {
    if (sending.has(id) || underway(session) || confirmStands(session, [id])) continue
    const a = serviceAnswer(id)
    const entry = queued ? getEntry(queued) : null
    // Looked for in Codex's rollout: that look says whether it arrived.
    if (entry?.why === CODEX_DELIVERY_UNKNOWN) continue
    const reopen = !!a && !(entry && (entry.key !== session || entry.movedFrom)) && !saidSince(session, id, a)
    const one = lost.get(queued) ?? { ids: [], reopen }
    lost.set(queued, { ids: [...one.ids, id], reopen: one.reopen && reopen })
  }
  for (const [queued, { ids, reopen }] of lost) {
    if (queued) removeEntry(queued, 'cancelled')
    lostAnswer(ids, reopen)
  }
}

// The questions whose line is on its way right now: a repeat meanwhile types nothing.
const sending = new Set<string>()

/**
 * Types the answer's line into its session, or leaves it in the schedule; until one of the two worked
 * the line stays with the answer, for a repeat to deliver.
 * shortcut: a board stopped between the typing and the note of it types the line once more on a
 * repeat; a send with a request id of its own would be needed to close that.
 */
async function deliver(
  app: ServiceAnswersApp,
  ids: readonly string[],
  { session, name, line }: { session: string; name: string; line: string },
  now: number,
  service: string,
): Promise<AnswerResult> {
  for (const id of ids) sending.add(id)
  try {
    const typed = `${SERVICE_TAG} ${line}`
    // Asked again right before typing: not once the grant it was taken under is gone.
    const taken = serviceAnswer(ids[0] as string)?.at ?? now
    const confirm = isConfirm(ids)
    const granted = () => {
      const grant = grantOf(service)
      return ((confirm ? grant?.confirmsSince : grant?.answersSince) ?? Number.POSITIVE_INFINITY) <= taken
    }
    const takes = () => app.takes(session, confirm ? 'confirm' : 'ok')
    const allowed = () =>
      confirm ? confirmPermits(session, ids) : granted() && !!serviceAnswer(ids[0] as string)?.pending
    const check = { asked: [...ids], allowed }
    const unknown = (): AnswerResult => {
      noteTried(ids, 0)
      lostAnswer(ids)
      return { ok: false, code: 'undelivered', error: ERRORS.unknown }
    }
    // A board was stopped while typing this one: it is not typed again.
    if (confirm && maybeTyped(ids)) return unknown()
    // A node's line is the schedule's from the start: every try of it has one request id, so the node
    // knows a repeat of a send whose reply was lost.
    const told = !takes()
      ? { ok: false as const, error: ERRORS.old_node, closed: true as const }
      : parseNodeKey(session)
        ? { ok: false as const, error: 'queued' }
        : await app.tell(session, typed, check).catch(err => ({ ok: false as const, error: String(err) }))
    app.changed()
    if (!told.ok && confirm && maybeTyped(ids)) {
      if (!('notTyped' in told && told.notTyped)) return unknown()
      noteTried(ids, undefined)
    }
    if (!told.ok && 'closed' in told && told.closed && granted()) {
      lostAnswer(ids, !takes())
      return { ok: false, code: 'undelivered', error: ERRORS.undelivered }
    }
    let queued: string | undefined
    if (!told.ok) {
      // The grant taken away while the send was trying: nothing waits to be typed.
      if (!granted()) {
        lostAnswer(ids, true)
        return { ok: true, told: false }
      }
      try {
        const from = { ...DECISIONS_FROM }
        const entry = { key: session, name, text: line, at: now, next: now, from, asked: check.asked }
        queued = addEntry({ ...entry, by: 'decisions' }, { overCap: true }).id
      } catch {
        return { ok: true, told: false }
      }
    }
    for (const id of ids) {
      const done = serviceAnswer(id)
      if (!done) continue
      const { pending, ...rest } = done
      noteAnswer(id, { ...rest, ...(queued && { queued }) })
    }
    if (told.ok && confirm) confirmSent(ids)
    return told.ok ? { ok: true, told: true } : { ok: true, told: false, queued: true }
  } finally {
    for (const id of ids) sending.delete(id)
  }
}

export async function answerForOwner(
  app: ServiceAnswersApp,
  service: OwnerService,
  req: AnswerRequest,
): Promise<AnswerResult> {
  const now = app.now?.() ?? Date.now()
  const refuse = (code: Code): AnswerResult => {
    auditAnswer(service, req, { refused: code })
    return { ok: false, code, error: ERRORS[code] }
  }
  const granted = grantOf(service.key)
  if (!granted) return refuse('no_grant')
  let claimed: Claimed | Repeat
  try {
    claimed = withThreadsDb(false, db => {
      if (!db) throw new Refusal('gone')
      return claim(app, db, granted, req, now)
    })
  } catch (err) {
    if (err instanceof Refusal) return refuse(err.code)
    auditAnswer(service, req, { refused: 'error' })
    throw err
  }
  if ('repeat' in claimed) {
    const { repeat, pending } = claimed
    if (pending && sending.has(repeat)) return refuse('busy')
    auditAnswer(service, req, { repeated: true })
    if (!pending) return { ok: true, repeated: true }
    const ids = answeredQuestions(`${SERVICE_TAG} ${pending.line}`)
    return { ...(await deliver(app, ids, pending, now, granted.key)), repeated: true } as AnswerResult
  }
  auditAnswer(service, req, null)
  for (const entry of claimed.defaults) if (entry) removeEntry(entry, 'cancelled')
  app.changed()
  return deliver(app, claimed.ids, claimed, now, claimed.service)
}

/**
 * An answer that was taken and never typed: what it wrote says it is not in force. `reopen`: the
 * question was not closed where the session runs either, so it is the owner's again.
 */
export function lostAnswer(ids: readonly string[], reopen = false): void {
  // A confirmation that may have arrived is not said to be void, and not asked again: it would be
  // confirmed twice.
  const maybe = maybeTyped(ids)
  let first: ServiceAnswer | undefined
  for (const id of ids) {
    const done = serviceAnswer(id)
    if (!done || done.lost) continue
    const { pending: _, queued: _q, ...rest } = done
    noteAnswer(id, { ...rest, lost: true })
    if (done.confirm) unmark(done.confirm.session, [id])
    const service = ownerServices().find(s => s.key === done.service) ?? null
    auditAnswer(service, { id }, { refused: maybe ? 'unknown' : 'undelivered' })
    first ??= done
  }
  if (first) voidRecords(first, ids, reopen && !maybe, maybe)
}

function voidRecords(done: ServiceAnswer, ids: readonly string[], reopen: boolean, maybe: boolean): void {
  const name = ownerServices().find(s => s.key === done.service)?.name ?? done.service
  const words = t(maybe ? 'svc.maybe' : 'svc.lost', { name })
  // A thread was answered, so threads were on: a config that says nothing now still gets the note.
  const threads = threadsConfig(loadConfig().threads || true)
  const now = Date.now()
  const open = withThreadsDb(false, db =>
    db?.write('owner', () => {
      let asked: { session: string; question: string; entry?: string } | undefined
      for (const id of ids) {
        voidAnswer(db, id, words, 'owner')
        const row = getDecision(db, id)
        if (row && !row.thread) asked = { session: row.session, question: row.question }
      }
      const head = done.thread ? getThread(db, done.thread) : null
      if (!head || !threads) return asked
      const entries = entriesOf(db, head.id)
      const ask = entries.find(e => e.type === 'ask' && ids.includes(e.id))
      // Nothing has set its status since our answer did: the thread is as we left it.
      const untouched = !!ask && entries.findLast(e => e.set?.status !== undefined)?.replyTo === ask.id
      const owner = { db, cfg: threads, actor: { kind: 'owner' as const }, now }
      const noted = postEntry(owner, head, { text: words })
      if (!reopen || !untouched || ask.author.kind !== 'session') return undefined
      if (head.status === 'done' || head.status === 'dropped') return undefined
      const again = askOwner({ ...owner, actor: ask.author }, noted.head, ask.text)
      return { session: ask.author.key, question: again.head.waitingOn, entry: again.entry.id }
    }),
  )
  // This board's own card, which the answer cleared: a node keeps its own.
  if (!reopen || !open || parseNodeKey(open.session) || readCard(open.session)?.ask) return
  writeCard(open.session, {
    ask: open.question,
    askSince: now,
    by: 'agent',
    decision: '',
    ...(open.entry && { askEntry: { id: open.entry, since: now } }),
  })
}

/** The grant taken away or the service revoked: its answers not typed yet do not go. */
export function dropWaiting(service: string, confirms = false): void {
  // One answer's ids wait in one entry, taken at one time.
  const answers = new Map<string, DroppedAnswer[]>()
  for (const d of dropAnswers(service, sending, confirms)) {
    const key = d.queued ?? String(d.at)
    answers.set(key, [...(answers.get(key) ?? []), d])
  }
  for (const dropped of answers.values()) {
    const queued = dropped[0]?.queued
    // An entry gone already was typed by the schedule.
    if (queued && !removeEntry(queued, 'cancelled')) continue
    lostAnswer(
      dropped.map(d => d.id),
      true,
    )
  }
}
