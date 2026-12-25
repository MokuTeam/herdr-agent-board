// An owner service brings the owner's answer to one open question (#1402): `owner_questions` on /mcp
// (entrypoints/mcp-http.ts), for a service holding the grant (adapters/owner-services.ts). A question
// is named exactly: a card's session and decision id, or a thread and its open ask's entry id. The
// check of that id and the record are one step under the database's write lock and the card's lock;
// the session is told after, and a line it did not get waits in the schedule. Only a question its
// author marked for services can be answered, and the line names it: a hook clears that question and no
// other. A confirmation (--service-confirm) needs a further grant and is answered by an option only.
import { readCard, updateCard } from '../adapters/cards.ts'
import type { BoardDb } from '../adapters/db.ts'
import {
  closeDecision,
  closedDecisions,
  type DecisionRow,
  getDecision,
  openDecisions,
} from '../adapters/decision-store.ts'
import { ownerServices } from '../adapters/owner-services.ts'
import { addEntry, removeEntry } from '../adapters/schedule-store.ts'
import { answerHash, markOf, noteAnswer, type ServiceAnswer, serviceAnswer } from '../adapters/service-answers.ts'
import { audit } from '../adapters/team-store.ts'
import { entriesOf, getThread, listThreads, threadByKey } from '../adapters/work-thread-store.ts'
import {
  answeredQuestions,
  answerLine,
  type CardDecision,
  CONFIRM_MAX,
  cardDecisionOf,
  DECISIONS_FROM,
  decisionsConfig,
  SERVICE_TAG,
  type ServiceMark,
} from '../core/decisions.ts'
import { t } from '../core/lang.ts'
import { isOwnerServiceKey, type OwnerService, ownerServiceBy } from '../core/owner-services.ts'
import type { PresenceState } from '../core/presence.ts'
import { secretHit } from '../core/team-agents.ts'
import type { Config } from '../core/types.ts'
import {
  oneLine,
  sharedOf,
  type ThreadEntry,
  type ThreadHead,
  threadsConfig,
  WAITING_MAX,
} from '../core/work-threads.ts'
import { answeringOf } from './decisions.ts'
import { answerAsk, openAsk, withThreadsDb } from './work-threads.ts'

const ANSWER_MAX = 2000
const QUOTE_MAX = 200

export interface ServiceAnswersApp {
  cfg: Pick<Config, 'decisions' | 'threads'>
  /** Whether the session's board takes a named answer: this one does, a node of an older one not. */
  takes(session: string, mark: ServiceMark): boolean
  /** Where the owner is; null on a board that does not know. */
  presence(): PresenceState | null
  /** Types `line` into the session, waking it (the board's send). */
  tell(session: string, line: string): Promise<{ ok: true } | { ok: false; error: string }>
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
  mark: ServiceMark | null
  answerable: boolean
  /**
   * Why not: `board_only` (not marked, or before the grant), `confirm_grant` (no grant for
   * confirmations then), `shared` (a shared thread's) or `old_node`.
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

type Why = 'board_only' | 'confirm_grant' | 'shared' | 'old_node'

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
} as const
type Code = keyof typeof ERRORS

class Refusal extends Error {
  constructor(readonly code: Code) {
    super(ERRORS[code])
  }
}

/** The words on one line, nothing in them able to read as a line of the board's own. */
export const serviceWords = (v: unknown): string =>
  String(v ?? '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .replace(/[[［【]\s*board/gi, '(board')
    .replace(/</g, '‹')
    .trim()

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
        const why = sharedOf(head) ? 'shared' : whyNot(app, ask.author.key, ask.id, service)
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
          mark: markOf(ask.id)?.mark ?? null,
          answerable: !why,
          ...(why && { why }),
        })
      }
    if (decisionsConfig(app.cfg.decisions))
      for (const row of openDecisions(db)) {
        if (row.thread || cardOpen(row.session)?.id !== row.id) continue
        const why = whyNot(app, row.session, row.id, service)
        list.push({
          id: row.id,
          session: row.session,
          name: serviceWords(row.name),
          question: shown(row.question),
          options: row.options.map(serviceWords),
          recommend: row.recommend,
          askedAt: row.askedAt,
          defaultAt: row.defaultAt,
          mark: markOf(row.id)?.mark ?? null,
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

/** The answer's words: an option's label by its number, or the text; a confirmation takes an option. */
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
  service: OwnerService,
  req: AnswerRequest,
  id: string,
  options: readonly string[],
): Repeat | null {
  const done = serviceAnswer(id)
  if (!done) return null
  if (done.service !== service.key || done.hash !== answerHash(words(req, options, markOf(id)?.mark)))
    throw new Refusal('answered')
  if (done.pending && !sending.has(id) && movedOn(db, done.pending, id, done.at)) throw new Refusal('stale')
  return { repeat: id, pending: done.pending }
}

/** The question itself in every line, so an answer cannot read as one to another question. */
const quoted = (question: string, mark: ServiceMark | undefined): string =>
  // A confirmation's whole: it holds only for what that says.
  `«${serviceWords(oneLine(question, mark === 'confirm' ? CONFIRM_MAX : QUOTE_MAX))}»`

interface Repeat {
  repeat: string
  pending: ServiceAnswer['pending']
}

interface Claimed {
  session: string
  name: string
  /** What the session is told, and what waits in the schedule when it was not. */
  line: string
  /** The questions it answers. */
  ids: string[]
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
  const done = (to: { session: string; name: string; thread?: string }, ids: string[], text: string, said: string) => {
    const line = answerLine(ids, said)
    const result = resultOf(readCard(to.session))
    const pending = { session: to.session, name: to.name, line, ...(to.thread && { thread: to.thread }), result }
    for (const one of ids) noteAnswer(one, { service: service.key, hash: answerHash(text), at: now, pending })
    return { session: to.session, name: to.name, line, ids }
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
      const text = words(req, row.options, mark)
      if (!takeOff(db, row, signed(text, mark), now)) throw new Refusal('gone')
      const to = { session: row.session, name: row.name }
      const said = `${quoted(row.question, mark)} — ${signed(text, mark)}`
      return { ...done(to, [row.id], text, said), defaults: [row.entry] }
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
    const mark = markOf(open.id)?.mark
    const text = words(req, options, mark)
    const decisions = linked(db, head.id, open.id)
    for (const r of decisions) if (answeringOf(readCard(r.session), now)) throw new Refusal('busy')
    const written = answerAsk({ db, cfg: threads, actor: { kind: 'owner' }, now }, head, signed(text, mark))
    for (const r of decisions) takeOff(db, r, signed(text, mark), now)
    // A plain `board thread ask`: the card's ask is the thread's waitingOn, with no decision.
    const question = oneLine(open.text, WAITING_MAX)
    updateCard(open.author.key, c => {
      if (!c || c.ask !== question || c.decision !== undefined) return undefined
      const { ask: _, askSince, ...rest } = c
      return rest
    })
    const to = { session: open.author.key, name: open.author.name, thread: head.id }
    const ids = [open.id, ...decisions.map(r => r.id)]
    const said = `thread ${head.key}: ${quoted(open.text, mark)} — ${written.text}`
    return { ...done(to, ids, text, said), defaults: decisions.map(r => r.entry) }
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
): Promise<AnswerResult> {
  for (const id of ids) sending.add(id)
  try {
    const typed = `${SERVICE_TAG} ${line}`
    const told = await app.tell(session, typed).catch(err => ({ ok: false as const, error: String(err) }))
    app.changed()
    if (!told.ok)
      try {
        const entry = { key: session, name, text: line, at: now, next: now, from: { ...DECISIONS_FROM } }
        addEntry({ ...entry, by: 'decisions' }, { overCap: true })
      } catch {
        return { ok: true, told: false }
      }
    for (const id of ids) {
      const done = serviceAnswer(id)
      if (!done) continue
      const { pending, ...rest } = done
      noteAnswer(id, rest)
    }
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
    return { ...(await deliver(app, ids, pending, now)), repeated: true } as AnswerResult
  }
  auditAnswer(service, req, null)
  for (const entry of claimed.defaults) if (entry) removeEntry(entry, 'cancelled')
  app.changed()
  return deliver(app, claimed.ids, claimed, now)
}
