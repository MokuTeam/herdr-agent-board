// One live question per case (#312): a `board thread ask` on a thread that already asks the owner
// closes the older live question as replaced, its card's ask with it, so "Needs me" and the Decisions
// queue hold the newest question alone — whoever asked it.
import { expect, test } from 'bun:test'
import { readCard } from '../../src/adapters/cards.ts'
import { getDecision, openThreadDecisions } from '../../src/adapters/decision-store.ts'
import { getThread } from '../../src/adapters/work-thread-store.ts'
import { type AskSpec, cardDecisionOf } from '../../src/core/decisions.ts'
import type { Card, Item } from '../../src/core/types.ts'
import { threadsConfig } from '../../src/core/work-threads.ts'
import { askDecision, decisionsFromCards, decisionsPayload, withDecisionsDb } from '../../src/services/decisions.ts'
import { askOwner, newThread, type ThreadsCtx } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const NOW = Date.parse('2026-12-01T10:00:00Z')
const ANNA = 'aaaaaaaa-0000-4000-8000-00000000000a'
const BEN = 'bbbbbbbb-0000-4000-8000-00000000000b'
const spec = (over: Partial<AskSpec> = {}): AskSpec => ({
  question: 'Merge now or after the review?',
  options: ['Merge now', 'After review'],
  recommend: 1,
  defaultMs: 2 * 3_600_000,
  ...over,
})
const itemOf = (key: string, name: string): Item => ({ key, session: key, name, attention: '' }) as Item

/** A thread the owner is asked about: the two writes of `board thread ask`, on the same case. */
const makeThread = (now: number) =>
  withDecisionsDb(db => {
    const ctx: ThreadsCtx = {
      db,
      cfg: threadsConfig(true) as NonNullable<ReturnType<typeof threadsConfig>>,
      actor: { kind: 'session', key: ANNA, name: 'anna' },
      now,
    }
    const made = newThread(ctx, { lane: 'atlas', title: 'Release' })
    return { threadId: made.head.id, threadKey: made.head.key }
  })

/** A session asks the owner about `t` — `board thread ask` with decisions on. */
function askOn(t: { threadId: string; threadKey: string }, key: string, name: string, s: AskSpec, now: number) {
  return withDecisionsDb(db => {
    const ctx: ThreadsCtx = {
      db,
      cfg: threadsConfig(true) as NonNullable<ReturnType<typeof threadsConfig>>,
      actor: { kind: 'session', key, name },
      now,
    }
    const head = getThread(db, t.threadId)
    if (!head) throw new Error('no thread')
    const asked = askOwner(ctx, head, s.question)
    const d = askDecision(db, {
      key,
      name,
      lane: 'atlas',
      spec: s,
      ask: asked.head.waitingOn,
      thread: { id: head.id, key: head.key, ask: asked.entry.id },
      now,
    })
    return { ...d, threadId: head.id, threadKey: head.key }
  })
}

test('a newer question on the same case closes the older live one as replaced, its card with it', () => {
  isolatedHome()
  const t1 = makeThread(NOW)
  const first = askOn(t1, ANNA, 'anna', spec(), NOW)
  const second = askOn(
    t1,
    BEN,
    'ben',
    spec({ question: 'Ship it tonight?', defaultMs: null, recommend: null }),
    NOW + 60_000,
  )
  expect(second.threadKey).toBe(first.threadKey)
  expect(getDecisionOf(second.id)?.answeredAt).toBeNull()
  const old = getDecisionOf(first.id)
  expect(old).toMatchObject({ answeredBy: 'withdrawn', via: 'replaced', answeredAt: NOW + 60_000 })
  // The older session asks nothing any more: no ask, no decision on its card.
  expect(readCard(ANNA)?.ask).toBeUndefined()
  expect(cardDecisionOf(readCard(ANNA)?.decision)).toBeNull()
  expect(readCard(BEN)?.ask).toBe('Ship it tonight?')
  // The queue: the live question alone, both from the cards and from the board's payload.
  const cards = new Map<string, Card>([
    [ANNA, readCard(ANNA) as Card],
    [BEN, readCard(BEN) as Card],
  ])
  expect(decisionsFromCards(cards, NOW + 61_000).map(d => [d.who, d.question])).toEqual([['ben', 'Ship it tonight?']])
  const p = decisionsPayload([itemOf(ANNA, 'anna'), itemOf(BEN, 'ben')], cards, {
    now: NOW + 61_000,
    defaults: true,
    seen: 0,
  })
  expect(p.items.map(d => d.who)).toEqual(['ben'])
})

test('a case asked again and again keeps one live question: the record, the cards and "Needs me" do not grow', () => {
  isolatedHome()
  const t2 = makeThread(NOW)
  const asked = [askOn(t2, ANNA, 'anna', spec(), NOW)]
  for (let i = 1; i <= 3; i++) {
    const s = spec({ question: `Round ${i}?`, defaultMs: null, recommend: null })
    asked.push(askOn(t2, i % 2 ? BEN : ANNA, i % 2 ? 'ben' : 'anna', s, NOW + i * 60_000))
  }
  const last = asked[asked.length - 1] as { id: string }
  const live = withDecisionsDb(db => openThreadDecisions(db, t2.threadId))
  expect(live.map(r => r.id)).toEqual([last.id])
  const cards = new Map<string, Card>()
  for (const key of [ANNA, BEN]) {
    const c = readCard(key)
    if (c) cards.set(key, c)
  }
  expect(decisionsFromCards(cards, NOW + 300_000)).toHaveLength(1)
  expect(
    decisionsPayload([itemOf(ANNA, 'anna'), itemOf(BEN, 'ben')], cards, { now: NOW + 300_000, defaults: true, seen: 0 })
      .items,
  ).toHaveLength(1)
})

const getDecisionOf = (id: string) => withDecisionsDb(db => getDecision(db, id))
