// An owner service brings the owner's answer to one open question (#1402): `owner_questions` on /mcp
// (entrypoints/mcp-http.ts), for a service holding the grant (adapters/owner-services.ts). A question
// is named exactly: a card's session and decision id, or a thread and its open ask's entry id. The
// check of that id and the record are one step under the database's write lock and the card's lock;
// the session is told after, and a line it did not get waits in the schedule.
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
import { answerHash, askedForServices, noteAnswer, serviceAnswer } from '../adapters/service-answers.ts'
import { audit } from '../adapters/team-store.ts'
import { entriesOf, getThread, listThreads, threadByKey } from '../adapters/work-thread-store.ts'
import { type CardDecision, cardDecisionOf, DECISIONS_FROM, decisionsConfig } from '../core/decisions.ts'
import { t } from '../core/lang.ts'
import { parseNodeKey } from '../core/nodes.ts'
import { isOwnerServiceKey, type OwnerService, ownerServiceBy } from '../core/owner-services.ts'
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

export interface ServiceAnswersApp {
  cfg: Pick<Config, 'decisions' | 'threads'>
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
  answerable: boolean
  /** Why not: `board_only` (marked so, or asked before the grant) or `shared` (a shared thread's). */
  why?: 'board_only' | 'shared'
}

export interface AnswerRequest {
  session?: unknown
  thread?: unknown
  id?: unknown
  option?: unknown
  text?: unknown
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
  board_only: 'that question is answered on the board only',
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

type Granted = OwnerService & { answersSince: number }

/** A service's grant, read again on every call. */
const grantOf = (key: string): Granted | null => {
  const s = ownerServices().find(s => s.key === key)
  return s?.answersSince === undefined ? null : { ...s, answersSince: s.answersSince }
}

/** Asked without --board-only, after this service got its grant. */
const answerable = (id: string, since: number): boolean => (askedForServices(id) ?? -1) >= since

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
  const since = service.answersSince
  return withThreadsDb(false, db => {
    if (!db) return []
    const list: ServiceQuestion[] = []
    if (threadsConfig(app.cfg.threads))
      for (const head of listThreads(db, { status: 'owner' })) {
        const ask = threadAsk(db, head)
        if (ask?.author.kind !== 'session') continue
        const row = decisionOfAsk(db, head, ask)
        const why = sharedOf(head) ? 'shared' : answerable(ask.id, since) ? null : 'board_only'
        list.push({
          id: ask.id,
          session: ask.author.key,
          name: ask.author.name,
          thread: head.key,
          question: ask.text,
          options: row?.options ?? [],
          recommend: row?.recommend ?? null,
          askedAt: ask.at,
          defaultAt: row && row.answeredAt === null ? row.defaultAt : null,
          answerable: !why,
          ...(why && { why }),
        })
      }
    if (decisionsConfig(app.cfg.decisions))
      for (const row of openDecisions(db)) {
        if (row.thread || cardOpen(row.session)?.id !== row.id) continue
        const ok = answerable(row.id, since)
        list.push({
          id: row.id,
          session: row.session,
          name: row.name,
          question: row.question,
          options: row.options,
          recommend: row.recommend,
          askedAt: row.askedAt,
          defaultAt: row.defaultAt,
          answerable: ok,
          ...(!ok && { why: 'board_only' as const }),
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

/** The answer's words: an option's label by its number, or the text. */
function words(req: AnswerRequest, options: readonly string[]): string {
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
  return text
}

/** A repeat of an answer this service already gave writes and types nothing. */
function repeated(service: OwnerService, req: AnswerRequest, id: string, options: readonly string[]): boolean {
  const done = serviceAnswer(id)
  if (!done) return false
  if (done.service === service.key && done.hash === answerHash(words(req, options))) return true
  throw new Refusal('answered')
}

interface Claimed {
  session: string
  name: string
  /** What the session is told, and what waits in the schedule when it was not. */
  line: string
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
): Claimed | 'repeated' {
  const id = typeof req.id === 'string' ? req.id : ''
  const session = typeof req.session === 'string' ? req.session : ''
  const thread = typeof req.thread === 'string' ? req.thread : ''
  if (!id || !session === !thread) throw new Refusal('bad')
  const signed = (text: string): string => t('svc.through', { name: service.name, text })
  const done = (ids: readonly string[], text: string): void => {
    for (const one of ids) noteAnswer(one, { service: service.key, hash: answerHash(text), at: now })
  }

  return db.write('owner', () => {
    const row = session ? getDecision(db, id) : null
    if (session && row?.session !== session) throw new Refusal('gone')
    const head = thread ? threadByKey(db, thread) : row?.thread ? getThread(db, row.thread) : null
    if (thread && !head) throw new Refusal('gone')

    // A card's own question, with no thread.
    if (!head) {
      if (!row || row.thread) throw new Refusal('gone')
      if (repeated(service, req, row.id, row.options)) return 'repeated'
      if (!decisionsConfig(app.cfg.decisions) || row.answeredAt !== null) throw new Refusal('gone')
      if (cardOpen(row.session)?.id !== row.id) throw new Refusal('gone')
      if (!answerable(row.id, service.answersSince)) throw new Refusal('board_only')
      const text = words(req, row.options)
      if (!takeOff(db, row, signed(text), now)) throw new Refusal('gone')
      done([row.id], text)
      const about = serviceWords(oneLine(row.question, 80))
      return { session: row.session, name: row.name, line: `«${about}» — ${signed(text)}`, defaults: [row.entry] }
    }

    const threads = threadsConfig(app.cfg.threads)
    if (!threads) throw new Refusal('gone')
    // Named by session and decision id: the thread's ask that decision was asked with.
    const card = session ? cardOpen(session) : null
    const askId = thread ? id : card?.id === id ? card.thread?.ask : undefined
    const ask = threadAsk(db, head)
    const open = ask && ask.id === askId ? ask : null
    const options = (open ? decisionOfAsk(db, head, open) : row)?.options ?? []
    if (repeated(service, req, askId ?? id, options)) return 'repeated'
    if (head.status === 'owner' && head.proposed) throw new Refusal('closed')
    if (open?.author.kind !== 'session') throw new Refusal('gone')
    if (sharedOf(head)) throw new Refusal('shared')
    if (!answerable(open.id, service.answersSince)) throw new Refusal('board_only')
    const text = words(req, options)
    const decisions = linked(db, head.id, open.id)
    for (const r of decisions) if (answeringOf(readCard(r.session), now)) throw new Refusal('busy')
    const written = answerAsk({ db, cfg: threads, actor: { kind: 'owner' }, now }, head, signed(text))
    for (const r of decisions) takeOff(db, r, signed(text), now)
    // A plain `board thread ask`: the card's ask is the thread's waitingOn, with no decision.
    const question = oneLine(open.text, WAITING_MAX)
    updateCard(open.author.key, c => {
      if (!c || c.ask !== question || c.decision !== undefined) return undefined
      const { ask: _, askSince, ...rest } = c
      return rest
    })
    done([open.id, ...decisions.map(r => r.id)], text)
    return {
      session: open.author.key,
      name: open.author.name,
      line: `thread ${head.key}: ${written.text}`,
      defaults: decisions.map(r => r.entry),
    }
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
    ...(typeof req.id === 'string' && { id: short(req.id) }),
    ...(outcome && ('refused' in outcome ? { reason: outcome.refused } : outcome)),
  })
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
  let claimed: Claimed | 'repeated'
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
  if (claimed === 'repeated') {
    auditAnswer(service, req, { repeated: true })
    return { ok: true, repeated: true }
  }
  auditAnswer(service, req, null)
  const { session, name, line, defaults } = claimed
  for (const entry of defaults) if (entry) removeEntry(entry, 'cancelled')
  app.changed()
  // A node's card is cleared by its own hook, which leaves a board reminder's question open: there
  // the line goes as the owner page's thread answer does.
  const typed = parseNodeKey(session)
    ? `[board answer] ${line}`
    : `[board reminder from ${DECISIONS_FROM.name}] ${line}`
  const told = await app.tell(session, typed).catch(err => ({ ok: false as const, error: String(err) }))
  app.changed()
  if (told.ok) return { ok: true, told: true }
  try {
    addEntry(
      { key: session, name, text: line, at: now, next: now, by: 'decisions', from: { ...DECISIONS_FROM } },
      { overCap: true },
    )
    return { ok: true, told: false, queued: true }
  } catch {
    return { ok: true, told: false }
  }
}
