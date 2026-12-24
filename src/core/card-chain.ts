// A card that follows its session to another native id (#1118): when a live session moves to
// another provider (#1108) it gets a new id, the card's key, and the card goes with it. The card
// keeps the chain of its native sessions, oldest first: each link names the provider, the profile
// and the session, and when the card was that session's (`from`, `to`). The last link, the head,
// has no `to`, and its session is the card's key. The first link's `from` is not known.
//
// What the owner set or sees as the card (name, lane, pin, tasks, notes, its parent, its open
// question) moves; what belongs to one native session (its profile, the brief it was given, its
// mid-turn mark and the like, NATIVE_FIELDS) stays in that session's link, and the new session's
// own come from the card its start hook wrote. That card, and the new key's journal rows, are kept
// on the head link (`prior`) so the way back is exact. Pure: services/card-rekey.ts does the I/O.
import type { ArchiveRecord } from './archive.ts'
import type { KeyMap } from './db-rekey.ts'
import { mapScheduleEntry } from './db-rekey.ts'
import type { JournalPrior } from './journal.ts'
import type { ScheduleEntry } from './schedule-rules.ts'
import type { Card } from './types.ts'

/** Which provider and profile a session runs in (`claude`, `agy`, `codex`, `pi`, ...). */
export interface ChainSide {
  provider: string
  profile?: string
}

/** What the new key held before the card moved there: the card its start hook wrote, its journal rows. */
export interface ChainPrior {
  card?: Card
  journal?: JournalPrior
}

/** One native session of a card. */
export interface ChainLink extends ChainSide {
  session: string
  /** When the card became this session's; absent on the first link. */
  from?: number
  /** When it moved on; absent on the head. */
  to?: number
  /** This session's own fields of the card (NATIVE_FIELDS), kept for the way back. */
  card?: Partial<Card>
  /** The id of the question form it held (`asking.id`), a reference into its transcript only. */
  askingId?: string
  /** On the link a move made the head: what its key held before, for the way back. */
  prior?: ChainPrior
}

/** A link as the payload shows it: what is kept for the way back left out. */
export type ChainLinkView = Pick<ChainLink, 'provider' | 'profile' | 'session' | 'from' | 'to'>

/**
 * A card's fields that belong to one native session: its profile and what its start asked for,
 * what its hooks noted of it, its fork, its mid-turn mark, what it was briefed and told, and the
 * card's `updatedAt` (the new session's card is new now; the way back gives the old one back).
 */
export const NATIVE_FIELDS = [
  'profile',
  'profileDir',
  'profileWant',
  'modelWant',
  'codexParentClaude',
  'agyParentClaude',
  'agyTurnSteps',
  'agyQuotaStep',
  'agyQuotaTurn',
  'agyQuotaSeen',
  'forkOf',
  'forkAt',
  'midTurn',
  'lastPromptAt',
  'lastStopAt',
  'putToSleep',
  'briefedAt',
  'briefV',
  'presenceSeen',
  'todosSeen',
  'updatedAt',
] as const

const NATIVE: ReadonlySet<string> = new Set(NATIVE_FIELDS)

const isLink = (v: unknown): v is ChainLink =>
  typeof v === 'object' && v !== null && typeof (v as ChainLink).session === 'string' && !!(v as ChainLink).session

/** The card's chain, when it has one of two links or more. */
export function chainOf(card: Card | null | undefined): ChainLink[] | null {
  const chain = card?.chain
  return Array.isArray(chain) && chain.length >= 2 && chain.every(isLink) ? (chain as ChainLink[]) : null
}

/** A card's own fields (everything but NATIVE_FIELDS, its key and chain) and its session's. */
function split(card: Card): { own: Card; native: Partial<Card> } {
  const own: Card = {}
  const native: Partial<Card> = {}
  for (const [k, v] of Object.entries(card)) {
    if (k === 'key' || k === 'chain') continue
    if (NATIVE.has(k)) native[k] = v
    else own[k] = v
  }
  return { own, native }
}

export interface CardMoveFacts {
  from: string
  to: string
  source: ChainSide
  target: ChainSide & { modelWant?: string }
  at: number
}

/**
 * The card under its new key: `old`'s own fields, the new session's own from `target` (the card
 * its start hook wrote, null for none), the chain with a link for the new session. An open question
 * goes along without its id, which only the old session's transcript knows (the link keeps it).
 */
export function movedCard(old: Card, target: Card | null, m: CardMoveFacts, journal?: JournalPrior): Card {
  const { own, native } = split(old)
  const askingId = typeof own.asking?.id === 'string' && own.asking.id ? own.asking.id : ''
  if (askingId && own.asking) own.asking = { ...own.asking, id: '' }
  const chain = chainOf(old)
  const left: ChainLink = {
    ...(chain?.at(-1) ?? {
      provider: m.source.provider,
      ...(m.source.profile && { profile: m.source.profile }),
      session: m.from,
    }),
    to: m.at,
    card: native,
    ...(askingId && { askingId }),
  }
  const prior: ChainPrior = { ...(target && { card: target }), ...(journal && { journal }) }
  const head: ChainLink = {
    provider: m.target.provider,
    ...(m.target.profile && { profile: m.target.profile }),
    session: m.to,
    from: m.at,
    ...((prior.card || prior.journal) && { prior }),
  }
  return {
    key: m.to,
    ...own,
    ...(target && split(target).native),
    ...(m.target.modelWant && { modelWant: m.target.modelWant }),
    updatedAt: m.at,
    chain: [...(chain?.slice(0, -1) ?? []), left, head],
  }
}

/**
 * The way back of movedCard: the earlier session's card (its own fields from `head`, its session's
 * from its link) and what the current key held before the move (null: nothing, the card file goes).
 * Null when the card has no earlier session to go back to.
 */
export function restoredCards(head: Card): { key: string; card: Card; prior: ChainPrior } | null {
  const chain = chainOf(head)
  if (!chain) return null
  const last = chain.at(-1) as ChainLink
  const prev = chain.at(-2) as ChainLink
  const { own } = split(head)
  if (prev.askingId && own.asking && own.asking.id === '') own.asking = { ...own.asking, id: prev.askingId }
  const { to: _to, card: stashed, askingId: _id, ...back } = prev
  const rest = [...chain.slice(0, -2), back]
  return {
    key: prev.session,
    card: { key: prev.session, ...own, ...stashed, ...(rest.length >= 2 && { chain: rest }) },
    prior: last.prior ?? {},
  }
}

/** The sessions of earlier links that have no card of their own: they are the card's past, not cards. */
export function earlierSessions(cards: ReadonlyMap<string, Card>): Set<string> {
  return new Set(earlierLinks(cards).keys())
}

/**
 * The same sessions, each with the card it is the past of (its key, the card, its link): what its
 * spend is counted into (#1119). A session two cards name is the past of the card that left it
 * last (its link's `to`), on a tie of the smaller key (code unit order): the same card on every
 * machine, whatever order the cards were read in.
 */
export function earlierLinks(
  cards: ReadonlyMap<string, Card>,
): Map<string, { key: string; card: Card; link: ChainLink }> {
  const out = new Map<string, { key: string; card: Card; link: ChainLink }>()
  const left = (link: ChainLink): number => (typeof link.to === 'number' ? link.to : 0)
  for (const [key, card] of cards) {
    const chain = chainOf(card)
    if (!chain) continue
    for (const link of chain.slice(0, -1)) {
      if (cards.has(link.session)) continue
      const had = out.get(link.session)
      if (had && (left(had.link) > left(link) || (left(had.link) === left(link) && had.key <= key))) continue
      out.set(link.session, { key, card, link })
    }
  }
  return out
}

/** An item's `chain` (the payload's), for a card that has one. */
export function chainField(card: Card): { chain?: ChainLinkView[] } {
  const chain = chainOf(card)
  return chain ? { chain: chainView(chain) } : {}
}

/** The chain as the payload shows it. */
export function chainView(chain: readonly ChainLink[]): ChainLinkView[] {
  return chain.map(({ provider, profile, session, from, to }) => ({
    provider,
    ...(profile !== undefined && { profile }),
    session,
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
  }))
}

/**
 * A schedule entry's session keys through `map`: what mapScheduleEntry moves, and the targets of
 * the owner posts it carries and a `replyTo` that is a bare key (core/agent-send.ts messageEntry).
 */
export function mapSessionEntry<T extends ScheduleEntry>(entry: T, map: KeyMap): { entry: T; changed: boolean } {
  let { entry: next, changed } = mapScheduleEntry(entry, map)
  if (Array.isArray(entry.ownerPosts) && entry.ownerPosts.some(p => p?.target && map(p.target.key) !== p.target.key)) {
    next = {
      ...next,
      ownerPosts: entry.ownerPosts.map(p =>
        p?.target ? { ...p, target: { ...p.target, key: map(p.target.key) } } : p,
      ),
    }
    changed = true
  }
  if (typeof entry.replyTo === 'string' && entry.replyTo && map(entry.replyTo) !== entry.replyTo) {
    next = { ...next, replyTo: map(entry.replyTo) }
    changed = true
  }
  return { entry: next, changed }
}

/** Another card's links to a session through `map`: its parent and its handoff links. */
export function mapCardLinks(card: Card, map: KeyMap): { card: Card; changed: boolean } {
  let next = card
  if (typeof card.parent === 'string' && card.parent && map(card.parent) !== card.parent)
    next = { ...next, parent: map(card.parent) }
  for (const k of ['handoffFrom', 'handoffTo'] as const) {
    const link = card[k]
    if (link && typeof link.key === 'string' && map(link.key) !== link.key)
      next = { ...next, [k]: { ...link, key: map(link.key) } }
  }
  return { card: next, changed: next !== card }
}

/** An archive record's links to a session through `map`: who archived it, who took over, its held entries. */
export function mapArchiveLinks(r: ArchiveRecord, map: KeyMap): { record: ArchiveRecord; changed: boolean } {
  let next = r
  if (r.from && typeof r.from.key === 'string' && map(r.from.key) !== r.from.key)
    next = { ...next, from: { ...r.from, key: map(r.from.key) } }
  if (r.handoffTo && typeof r.handoffTo.key === 'string' && map(r.handoffTo.key) !== r.handoffTo.key)
    next = { ...next, handoffTo: { ...r.handoffTo, key: map(r.handoffTo.key) } }
  const held = r.held.map(e => mapSessionEntry(e, map))
  if (held.some(h => h.changed)) next = { ...next, held: held.map(h => h.entry) }
  return { record: next, changed: next !== r }
}
