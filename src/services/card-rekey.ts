// A card that follows its session to another native id (#1118, core/card-chain.ts): when a live
// session moves to another provider (#1108) and gets a new id, everything the board keeps under the
// old key goes under the new one in one operation, and the way back undoes it.
//
// It runs only in the web board's process: part 3 (#1108) reaches it through the web board's API,
// never from the `board` command's own process. The web board's journal holds the cards' states in
// memory, and what this process knows of a move under way (services/card-moving.ts, the retry
// below) is known only here.
//
// The caller's part, before a move:
// - the old session has stopped (its late hooks would write its card again);
// - the new key holds nothing but the card its start hook wrote (and that hook's journal rows);
// - no turn-resume, restart or sleep entry is pending for the old key (it would follow the card).
//
// The order: the old key must hold something, and what the new key holds is checked (nothing but
// the card its start hook wrote and journal rows may be there: anything else refuses the move,
// nothing written); then the marker card-rekey.json in the state folder, made only where there is
// none, so two calls never both begin a move; board.db in one transaction (all old or all new);
// each file store under its own lock; journal.db; the card last, as the commit point (a card with
// the chain is a finished move); then the marker goes. Each step is idempotent: run again with the
// marker there, the same move finishes where it stopped, after the new key is checked again for
// every store whose step has not run (what the new session wrote there meanwhile refuses it,
// nothing merged). The web board does that at its start (finishCardRekey) and, after a step
// failed, a few times on a timer; meanwhile what settles a key's things because its card does not
// carry them leaves both keys alone (services/card-moving.ts). The report of a failed move names
// the stores that moved and the ones left.
//
// What stays under the old key: history (the logs, board.db's `journal` rows) and what belongs to
// the native session (wake's lists, its context file, native ids of Codex and Workdesk, a fork's
// `forkOf`). Handoff, the device move and `board db rekey` do not come here.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getArchived, listArchive, updateArchived } from '../adapters/archive-store.ts'
import { allCards, readCard, removeCard, rewriteCard, sameCardFile } from '../adapters/cards.ts'
import { countDbKeys, rewriteDbKeys } from '../adapters/db-rekey.ts'
import { fileKeyJournal } from '../adapters/journal-store.ts'
import { createFile, isRecord, readJson, replaceFile } from '../adapters/json-store.ts'
import { knobMs } from '../adapters/pacing.ts'
import {
  stateDir,
  teamAgentsFile,
  teamDirectoryFile,
  teamDraftsFile,
  teamOutboxFile,
  teamThreadsFile,
} from '../adapters/paths.ts'
import { listEntries, listWatches, updateEntry, updateWatch } from '../adapters/schedule-store.ts'
import { changeSpawns, readSpawns } from '../adapters/spawn-ledger.ts'
import {
  changeAgents,
  changeDirectoryState,
  changeDrafts,
  changeOutbox,
  changeThreads,
  readAgents,
  readAllOutbox,
  readDirectoryState,
  readDrafts,
  readThreads,
} from '../adapters/team-store.ts'
import {
  type CardMoveFacts,
  chainOf,
  mapArchiveLinks,
  mapCardLinks,
  mapSessionEntry,
  movedCard,
  restoredCards,
} from '../core/card-chain.ts'
import {
  type KeyMap,
  mapOwnerWatchState,
  mapTeamAgents,
  mapTeamThreads,
  sessionKeyMap,
  type TableRekeyCount,
} from '../core/db-rekey.ts'
import type { JournalPrior, KeyJournal } from '../core/journal.ts'
import type { SpawnParty } from '../core/spawn-limits.ts'
import type { Card } from '../core/types.ts'
import { setCardMoving } from './card-moving.ts'
import { forgetOwnerWatch, ownerWatchFile } from './owner-watch.ts'
import { hasThreadTurn, moveThreadTurn } from './thread-stop.ts'
import { withThreadsDb } from './work-threads.ts'

/** A move: the session's old key and new one, the providers on both sides, and when. */
export type CardMove = CardMoveFacts

export interface CardRekeyCtx {
  /**
   * The web board's journal (services/journal.ts `keys`), so its next refresh compares with the
   * moved records. A call without it (the tests) moves journal.db's rows itself, as that journal
   * does while the away journal is off (adapters/journal-store.ts fileKeyJournal).
   */
  journal?: KeyJournal
  log?: (line: string) => void
}

export type CardRekeyReport =
  | {
      ok: true
      from: string
      to: string
      db: { total: number; tables: TableRekeyCount[] }
      files: { store: string; changed: number }[]
    }
  | {
      ok: false
      /**
       * refused: checked before anything was written, or, for a move that stopped half way, before
       * anything more was (the marker stays); failed: a step threw (the marker stays).
       */
      why: 'refused' | 'failed'
      error: string
      /** refused: the stores where the new key holds something already. */
      holders?: string[]
      db: 'old' | 'new'
      moved: string[]
      left: string[]
      /** failed: when the web board tries the move again on its own; none once its tries are used up (its next start tries again). */
      retryAt?: number
    }

/** The marker of a move under way: what it is, the steps done, what journal.db's new key had of its own. */
export interface CardRekeyMarker {
  /** The call that began the move: a refusal takes the marker away only while it is this move's. */
  id?: string
  from: string
  to: string
  at: number
  /** The way back of the move to `from`; else a move with its two sides. */
  back?: true
  source?: CardMove['source']
  target?: CardMove['target']
  done: string[]
  journal?: JournalPrior
}

export const cardRekeyFile = (): string => join(stateDir(), 'card-rekey.json')

const isMarker = (v: unknown): v is CardRekeyMarker =>
  isRecord(v) &&
  typeof v.from === 'string' &&
  typeof v.to === 'string' &&
  typeof v.at === 'number' &&
  Array.isArray(v.done) &&
  v.done.every(s => typeof s === 'string') &&
  (v.id === undefined || typeof v.id === 'string')

/** The move under way, when one did not finish. */
export const pendingCardRekey = (): CardRekeyMarker | null => readJson(cardRekeyFile(), isMarker)

const saveMarker = (m: CardRekeyMarker): void => replaceFile(cardRekeyFile(), JSON.stringify(m))

/**
 * The marker of a move that begins, made whole and only where there is none (json-store.ts
 * createFile): false when one is there already. Its later changes replace it whole (saveMarker).
 */
function createMarker(m: CardRekeyMarker): boolean {
  const file = cardRekeyFile()
  mkdirSync(dirname(file), { recursive: true })
  return createFile(file, JSON.stringify(m))
}

/** The marker taken away, only while it is the one of the move `id`. */
function removeMarker(id: string | undefined): void {
  if (pendingCardRekey()?.id === id) rmSync(cardRekeyFile(), { force: true })
}

// A move a step of which failed is tried again by the web board on its own, this often at most.
const RETRY_MS = 10_000
const RETRIES = 5
let retry: { timer: ReturnType<typeof setTimeout> | null; tries: number } = { timer: null, tries: 0 }

/** The next try of the move under way, when its tries are not used up: when it is due. */
function retryLater(ctx: CardRekeyCtx): number | undefined {
  if (retry.timer) clearTimeout(retry.timer)
  retry.timer = null
  if (retry.tries >= RETRIES) return undefined
  retry.tries++
  const ms = knobMs('BOARD_CARD_REKEY_RETRY_MS', RETRY_MS)
  const timer = setTimeout(() => {
    retry.timer = null
    finishCardRekey(ctx)
  }, ms)
  timer.unref()
  retry.timer = timer
  return Date.now() + ms
}

/** The move under way is over (finished, or dropped before it moved anything): its marker, guard and retry go. */
function moveOver(m: CardRekeyMarker): void {
  removeMarker(m.id)
  setCardMoving(null)
  if (retry.timer) clearTimeout(retry.timer)
  retry = { timer: null, tries: 0 }
}

/**
 * One file store's part: how many of its values `map` changes, written when `write` (else only
 * counted). `from` and `to` for the stores named by key (a thread turn file).
 */
type FileStep = (map: KeyMap, write: boolean, from: string, to: string) => number

const party = (p: SpawnParty | undefined, map: KeyMap): SpawnParty | undefined =>
  p?.session && map(p.session) !== p.session ? { ...p, session: map(p.session) } : p

const sessionOf = <T extends { session?: { key: string; name?: string } }>(x: T, map: KeyMap): T =>
  x.session && map(x.session.key) !== x.session.key ? { ...x, session: { ...x.session, key: map(x.session.key) } } : x

/** Keys in their order, each through `map` (a map with no prototype, as team-store keeps them). */
const remapKeys = <V>(m: Record<string, V>, map: KeyMap): Record<string, V> =>
  Object.assign(
    Object.create(null) as Record<string, V>,
    Object.fromEntries(Object.entries(m).map(([k, v]) => [map(k), v])),
  )

const FILE_STEPS: [string, FileStep][] = [
  [
    'schedule',
    (map, write) => {
      let n = 0
      for (const e of listEntries()) {
        if (!mapSessionEntry(e, map).changed) continue
        n++
        if (write)
          updateEntry(e.id, cur => {
            const r = mapSessionEntry(cur, map)
            return r.changed ? r.entry : undefined
          })
      }
      return n
    },
  ],
  [
    'watches',
    (map, write) => {
      let n = 0
      for (const w of listWatches()) {
        if (!mapSessionEntry(w, map).changed) continue
        n++
        if (write)
          updateWatch(w.id, cur => {
            const r = mapSessionEntry(cur, map)
            return r.changed ? r.entry : undefined
          })
      }
      return n
    },
  ],
  [
    'owner-watch',
    (map, write) => {
      const file = ownerWatchFile()
      const raw = readJson(file, isRecord)
      if (!raw) return 0
      const r = mapOwnerWatchState(raw, map)
      if (!r.changed) return 0
      if (write) {
        // The web board is the file's one writer (services/owner-watch.ts), and this runs in it.
        replaceFile(file, JSON.stringify(r.state), undefined, 0o600)
        forgetOwnerWatch()
      }
      return r.sessions + r.cards
    },
  ],
  [
    'team-agents',
    (map, write) => {
      if (!existsSync(teamAgentsFile())) return 0
      const n = mapTeamAgents({ listener: readAgents().listener }, map).changed ? 1 : 0
      if (n && write)
        changeAgents(s => {
          const r = mapTeamAgents({ listener: s.listener }, map)
          if (r.changed) s.listener = r.state.listener as typeof s.listener
        })
      return n
    },
  ],
  [
    'team-threads',
    (map, write) => {
      if (!existsSync(teamThreadsFile())) return 0
      const n = mapTeamThreads({ threads: readThreads() }, map).handlers
      if (n && write)
        changeThreads(threads => {
          const r = mapTeamThreads({ threads }, map)
          if (r.changed) Object.assign(threads, r.state.threads as typeof threads)
        })
      return n
    },
  ],
  [
    'team-directory',
    (map, write) => {
      if (!existsSync(teamDirectoryFile())) return 0
      const d = readDirectoryState()
      const n = [...Object.keys(d.handles), ...Object.keys(d.aliases)].filter(k => map(k) !== k).length
      if (n && write)
        changeDirectoryState(s => {
          s.handles = remapKeys(s.handles, map)
          s.aliases = remapKeys(s.aliases, map)
        })
      return n
    },
  ],
  [
    'team-drafts',
    (map, write) => {
      if (!existsSync(teamDraftsFile())) return 0
      const n = readDrafts().filter(d => sessionOf(d, map) !== d).length
      if (n && write)
        changeDrafts(drafts => {
          for (const [id, d] of Object.entries(drafts)) drafts[id] = sessionOf(d, map)
        })
      return n
    },
  ],
  [
    'team-outbox',
    (map, write) => {
      if (!existsSync(teamOutboxFile())) return 0
      const n = Object.values(readAllOutbox())
        .flat()
        .filter(i => sessionOf(i, map) !== i).length
      if (n && write)
        changeOutbox(peers => {
          for (const [p, list] of Object.entries(peers)) peers[p] = list.map(i => sessionOf(i, map))
        })
      return n
    },
  ],
  [
    'spawns',
    (map, write) => {
      const n = readSpawns().filter(e => party(e.by, map) !== e.by || party(e.child, map) !== e.child).length
      if (n && write)
        changeSpawns(entries =>
          entries.map(e => {
            const by = party(e.by, map) as SpawnParty
            const child = party(e.child, map)
            return by === e.by && child === e.child ? e : { ...e, by, ...(child && { child }) }
          }),
        )
      return n
    },
  ],
  ['thread-turns', (_map, write, from, to) => (write ? Number(moveThreadTurn(from, to)) : Number(hasThreadTurn(from)))],
  [
    'cards',
    (map, write, from, to) => {
      let n = 0
      for (const [key, card] of allCards()) {
        if (key === from || key === to || !mapCardLinks(card, map).changed) continue
        n++
        if (write)
          rewriteCard(key, saved => {
            const r = saved && mapCardLinks(saved, map)
            return r?.changed ? r.card : undefined
          })
      }
      return n
    },
  ],
  [
    'archive',
    (map, write, from, to) => {
      let n = 0
      for (const r of listArchive()) {
        if (r.key === from || r.key === to || !mapArchiveLinks(r, map).changed) continue
        n++
        if (write)
          updateArchived(r.key, cur => {
            const out = cur && mapArchiveLinks(cur, map)
            return out?.changed ? out.record : undefined
          })
      }
      return n
    },
  ],
]

const STEPS = ['db', ...FILE_STEPS.map(([name]) => name), 'journal', 'card']

// The steps that write one record at a time: cut short, what they moved so far is under the new key.
const PIECEWISE = new Set(['schedule', 'watches', 'cards', 'archive', 'card'])

/** A map that changes only `key`: counts what holds it, writes nothing. */
const holding = (key: string): KeyMap => sessionKeyMap(key, `${key}\u0000`)

/** The stores of `steps` where `key` is held: board.db's columns and the file stores. */
function heldIn(key: string, steps: ReadonlySet<string>): string[] {
  const out: string[] = []
  if (steps.has('db')) {
    const tables = withThreadsDb(false, db => (db ? countDbKeys(db.db, holding(key)).tables : []))
    for (const t of tables) out.push(`board.db ${t.table}.${t.column}`)
  }
  for (const [name, step] of FILE_STEPS)
    if (steps.has(name) && step(holding(key), false, key, `${key}\u0000`) > 0) out.push(name)
  return out
}

/** What the new key of `m` holds of its own in the stores of `steps`: the move would merge it with what it brings. */
function holdersOf(m: CardRekeyMarker, steps: ReadonlySet<string>): string[] {
  const { from, to } = m
  const out: string[] = []
  if (steps.has('card') && (getArchived(to) || getArchived(from))) out.push('archive record')
  out.push(...heldIn(to, steps))
  if (steps.has('card') && !sameCardFile(from, to)) {
    // The way back goes where the earlier session has no card of its own (a fork woken by hand has
    // one); a move, to a card with no chain yet.
    const card = readCard(to)
    if (m.back ? card : chainOf(card)) out.push('card')
  }
  return out
}

class Refused extends Error {
  constructor(
    message: string,
    readonly holders: string[] = [],
  ) {
    super(message)
  }
}

/**
 * Moves everything the board keeps under `m.from` to `m.to` and gives the card its chain. Only in
 * the web board's process, with its journal (ctx.journal): part 3 reaches it through the web
 * board's API, never from the `board` command's own process. Synchronous, so no refresh runs in
 * between. Refused when nothing is under `m.from`. Run again after a failure, it finishes the same
 * move (the web board's timer does too); another move waits for it.
 */
export function rekeyCard(ctx: CardRekeyCtx, m: CardMove): CardRekeyReport {
  return run(ctx, { from: m.from, to: m.to, at: m.at, source: m.source, target: m.target, done: [] })
}

/**
 * The way back of the last move of the card under `key`: everything goes back under its earlier
 * session's key, the card gets that session's fields back and its chain loses the head link, and
 * `key` gets back what it held before the move (or nothing). Refused when the card has no
 * earlier session, or that session has a card of its own now. Only in the web board's process, as
 * rekeyCard.
 */
export function rekeyCardBack(ctx: CardRekeyCtx, key: string, at: number): CardRekeyReport {
  // A way back cut short after its card step: the marker knows the rest.
  const pending = pendingCardRekey()
  if (pending?.back && pending.from === key) return run(ctx, pending, true)
  const back = restoredCards(readCard(key) ?? {})
  if (!back) return refusedReport(new Refused(`the card ${key} has no earlier session to go back to`))
  return run(ctx, {
    from: key,
    to: back.key,
    at,
    back: true,
    done: [],
    ...(back.prior.journal && { journal: back.prior.journal }),
  })
}

/**
 * The move the marker says did not finish, finished; null when there is none. For the web board's
 * start and its timer after a failed step, only in its process, as rekeyCard. It never throws: a
 * try that fails is its report and a line in the log, and the marker stays for the next one.
 */
export function finishCardRekey(ctx: CardRekeyCtx): CardRekeyReport | null {
  const m = pendingCardRekey()
  if (!m) {
    if (existsSync(cardRekeyFile()))
      ctx.log?.(
        'card rekey: card-rekey.json does not read as a move and is left as it is: no card can move until it is removed',
      )
    return null
  }
  let out: CardRekeyReport
  try {
    out = run(ctx, m, true)
  } catch (err) {
    // What run does not catch itself ends this try, not the web board's start or its timer.
    out = {
      ok: false,
      why: 'failed',
      error: err instanceof Error ? err.message : String(err),
      db: m.done.includes('db') ? 'new' : 'old',
      moved: STEPS.filter(s => m.done.includes(s)),
      left: STEPS.filter(s => !m.done.includes(s)),
    }
  }
  ctx.log?.(
    out.ok
      ? `card rekey: finished the move of ${m.from} to ${m.to}`
      : `card rekey: the move of ${m.from} to ${m.to} did not finish: ${out.error}`,
  )
  return out
}

function refusedReport(err: Refused): CardRekeyReport {
  return { ok: false, why: 'refused', error: err.message, holders: err.holders, db: 'old', moved: [], left: [...STEPS] }
}

function run(ctx: CardRekeyCtx, want: CardRekeyMarker, resume = false): CardRekeyReport {
  const { from, to } = want
  if (!from || !to || from === to) return refusedReport(new Refused('a move needs two different keys'))
  const journal = ctx.journal ?? fileKeyJournal
  const pending = pendingCardRekey()
  if (pending && (pending.from !== from || pending.to !== to || !!pending.back !== !!want.back))
    return refusedReport(new Refused(`the move of ${pending.from} to ${pending.to} has not finished`))
  if (!pending && resume) return refusedReport(new Refused(`no move of ${from} to ${to} is under way`))
  let m: CardRekeyMarker
  let checked: ReadonlySet<string>
  if (pending) {
    m = pending
    // What the new key took meanwhile is its own: every store whose step has not run is checked
    // again, but the one the move stopped in when that one moves a record at a time (what it holds
    // under the new key may be what it moved).
    const left = STEPS.filter(s => !m.done.includes(s))
    checked = new Set(left.filter((s, i) => i > 0 || !PIECEWISE.has(s)))
  } else {
    // A key with no card and nothing else under it: no session the board knows (a pane-only one
    // has rows), and the move would only strip the new key's card.
    if (!want.back && !readCard(from) && !heldIn(from, new Set(STEPS)).length && !journal.prior(from, to)?.took)
      return refusedReport(new Refused(`nothing under ${from}`))
    const holders = holdersOf(want, new Set(STEPS))
    if (holders.length) return refusedReport(new Refused(`${to} holds something of its own already`, holders))
    m = { ...want, id: randomUUID(), done: [] }
    if (!createMarker(m)) return refusedReport(new Refused('another move has not finished (card-rekey.json is there)'))
    checked = new Set()
  }
  setCardMoving(m)
  const map = sessionKeyMap(from, to)
  const done = new Set(m.done)
  const files: { store: string; changed: number }[] = []
  let db = { total: 0, tables: [] as TableRekeyCount[] }
  const report = (why: 'refused' | 'failed', error: string, holders?: string[]): CardRekeyReport => ({
    ok: false,
    why,
    error,
    ...(holders && { holders }),
    db: done.has('db') ? 'new' : 'old',
    moved: STEPS.filter(s => done.has(s)),
    left: STEPS.filter(s => !done.has(s)),
  })
  // Refused with nothing moved, the move is dropped with its marker (this move's only); refused
  // half way, it stays under way as it is.
  const refuse = (err: Refused): CardRekeyReport => {
    if (!done.size) moveOver(m)
    return report('refused', err.message, err.holders)
  }
  const step = (name: string, fn: () => number): void => {
    if (done.has(name)) return
    files.push({ store: name, changed: fn() })
    done.add(name)
    m.done = [...done]
    saveMarker(m)
  }
  try {
    // Inside the try, as the steps are: a store that does not read (a board.db that does not open)
    // stops the move as a failed step does, and is not thrown at the web board's start or timer.
    const holders = holdersOf(m, checked)
    if (holders.length) throw new Refused(`${to} took something of its own meanwhile`, holders)
    if (!done.has('db')) {
      db = withThreadsDb(false, d => {
        if (!d) return db
        return d.write('card-rekey', tx => {
          if (countDbKeys(tx.db, holding(to)).total)
            throw new Refused(`${to} holds board.db rows already`, ['board.db'])
          const out = rewriteDbKeys(tx.db, map)
          tx.journal({
            store: 'db',
            op: 'rekey-session',
            ref: to,
            before: { key: from },
            after: { key: to, ...(m.back && { back: true }), total: out.total, tables: out.tables },
          })
          return out
        })
      })
      done.add('db')
      m.done = [...done]
      saveMarker(m)
    }
    for (const [name, fn] of FILE_STEPS) step(name, () => fn(map, true, from, to))
    step('journal', () => {
      if (m.back) {
        journal.rekeyBack(from, to, m.journal ?? { state: null, moves: [], took: true })
        return 1
      }
      if (!m.journal) {
        const prior = journal.prior(from, to)
        if (!prior) return 0
        m.journal = prior
        saveMarker(m)
      }
      journal.rekey(from, to)
      return 1
    })
    step('card', () => (m.back ? cardBack(from, to) : cardForward(m)))
  } catch (err) {
    if (err instanceof Refused) return refuse(err)
    const error = err instanceof Error ? err.message : String(err)
    const retryAt = retryLater(ctx)
    ctx.log?.(
      `card rekey: the move of ${from} to ${to} stopped: ${error}; ${
        retryAt ? 'tried again in a while' : "no more tries, the board's next start tries again"
      }`,
    )
    return { ...report('failed', error), ...(retryAt !== undefined && { retryAt }) }
  }
  moveOver(m)
  return { ok: true, from, to, db, files }
}

/** The card under its new key with the chain, written over what its start hook wrote; the old file goes. */
function cardForward(m: CardRekeyMarker): number {
  const { from, to } = m
  const same = sameCardFile(from, to)
  const moved = (c: Card | null): boolean => {
    const chain = chainOf(c)
    return chain?.at(-1)?.session === to && chain.at(-2)?.session === from
  }
  const old = readCard(from)
  // Keys that share one file: the moved card is in that very file once this step ran.
  if (!moved(old)) {
    const facts: CardMove = {
      from,
      to,
      at: m.at,
      source: m.source ?? { provider: 'unknown' },
      target: m.target ?? { provider: 'unknown' },
    }
    // No card under the old key: the chain still records the move.
    rewriteCard(to, saved =>
      moved(saved) ? undefined : movedCard(old ?? { key: from }, same ? null : saved, facts, m.journal),
    )
  }
  if (!same) removeCard(from)
  return 1
}

/** The earlier session's card back under its key, and what `key` held before the move back under it. */
function cardBack(key: string, earlier: string): number {
  const head = readCard(key)
  const back = head && restoredCards(head)
  if (!back || back.key !== earlier) return 0
  const same = sameCardFile(key, earlier)
  // A card of nothing but its key was no card at all.
  const card = Object.keys(back.card).length > 1 ? back.card : null
  if (!same) rewriteCard(earlier, () => card ?? undefined)
  if (same) rewriteCard(key, () => card)
  else rewriteCard(key, () => back.prior.card ?? null)
  return 1
}
