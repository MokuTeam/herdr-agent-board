// A card's spend over the chain of its native sessions (#1119): the pure half. A history the board
// rendered into a new Claude Code file carries zero usage and counts as nothing; spends of several
// sessions add up by day; a card's earlier sessions go into the card's row of the report.
import { describe, expect, test } from 'bun:test'
import { type ChainLink, earlierLinks } from '../../src/core/card-chain.ts'
import {
  type AggregateSessionInput,
  aggregateSpend,
  emptyCounts,
  parseClaudeSpend,
  parseCodexSpend,
  sumSpends,
} from '../../src/core/spend.ts'

const line = (obj: unknown): string => JSON.stringify(obj)
const turn = (id: string, at: string, input: number, output: number): string =>
  line({
    type: 'assistant',
    timestamp: at,
    message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: output } },
  })

describe('a history rendered into a new Claude Code file', () => {
  test('its records carry zero usage and count as nothing', () => {
    const lines = [
      line({ type: 'user', timestamp: '2026-11-23T09:00:00Z', message: { role: 'user', content: 'Fix the login' } }),
      line({
        type: 'assistant',
        timestamp: '2026-11-23T09:00:05Z',
        message: {
          id: 'rendered-1',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
      line({
        type: 'assistant',
        timestamp: '2026-11-23T09:00:06Z',
        message: { id: 'rendered-2', model: 'claude-sonnet-4-6', usage: { input_tokens: 0, output_tokens: 0 } },
      }),
    ]
    expect(parseClaudeSpend(lines, { zone: 'UTC' })).toEqual({ total: emptyCounts(), byDay: {} })
    // A turn the session took after the move counts as any other.
    const after = parseClaudeSpend([...lines, turn('real-1', '2026-11-23T10:00:00Z', 30, 7)], { zone: 'UTC' })
    expect([after.total.total, after.total.responses, Object.keys(after.byDay)]).toEqual([37, 1, ['2026-11-23']])
  })
})

describe('whose past an earlier session is (the card its spend is counted into)', () => {
  const link = (session: string, to: number): ChainLink => ({ provider: 'claude', session, to })
  const card = (key: string, to: number) => ({
    key,
    chain: [link('s-old', to), { provider: 'agy', session: key, from: to }],
  })
  const owner = (cards: { key: string }[]) => earlierLinks(new Map(cards.map(c => [c.key, c]))).get('s-old')?.key

  test('the card that left it last, whatever order the cards come in', () => {
    const c = card('c-card', 5)
    const d = card('d-card', 9)
    expect([owner([c, d]), owner([d, c])]).toEqual(['d-card', 'd-card'])
  })

  test("on a tie, the smaller key; a session with a card of its own is no card's past", () => {
    const c = card('Проект 100% c', 5)
    const d = card('pane-12', 5)
    expect([owner([c, d]), owner([d, c])]).toEqual(['pane-12', 'pane-12'])
    expect(owner([c, d, { key: 's-old' }])).toBeUndefined()
  })
})

describe('sumSpends', () => {
  test('adds the sessions up, their days merged', () => {
    const a = parseClaudeSpend(
      [turn('a1', '2026-11-22T12:00:00Z', 100, 50), turn('a2', '2026-11-23T12:00:00Z', 200, 20)],
      { zone: 'UTC' },
    )
    const b = parseClaudeSpend([turn('b1', '2026-11-23T15:00:00Z', 300, 30)], { zone: 'UTC' })
    const sum = sumSpends([a, b])
    expect(sum.total).toEqual({ input: 600, output: 100, cacheRead: 0, cacheWrite: 0, total: 700, responses: 3 })
    expect(sum.byDay).toEqual({
      '2026-11-22': { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150, responses: 1 },
      '2026-11-23': { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, total: 550, responses: 2 },
    })
    expect(sumSpends([a])).toEqual(a)
    expect(sumSpends([])).toEqual({ total: emptyCounts(), byDay: {} })
  })
})

describe('aggregateSpend over a card that followed its session to other ids', () => {
  const old = parseClaudeSpend(
    [turn('o1', '2026-11-22T12:00:00Z', 100, 50), turn('o2', '2026-11-23T12:00:00Z', 200, 20)],
    { zone: 'UTC' },
  )
  const head = parseClaudeSpend([turn('h1', '2026-11-23T15:00:00Z', 300, 30)], { zone: 'UTC' })
  const other = parseCodexSpend(
    [
      line({
        timestamp: '2026-11-23T14:00:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50 } },
        },
      }),
    ],
    { zone: 'UTC' },
  )
  const range = { from: '2026-11-22', to: '2026-11-23', zone: 'UTC' }

  test("its earlier session is counted into the card's row, with the card's key, name and lane", () => {
    const sessions: AggregateSessionInput[] = [
      { key: 's-old', name: 'old title', lane: 'other', agent: 'claude', spend: old, card: 's new 100% Проект' },
      { key: 's new 100% Проект', name: 'Проект 100% anna', lane: 'atlas', agent: 'claude', spend: head },
      { key: 'pane-7', name: 'ben', lane: 'personal', agent: 'codex', spend: other },
    ]
    const report = aggregateSpend({ ...range, sessions })
    expect(report.sessions.map(s => [s.key, s.name, s.lane, s.agent, s.counts.total])).toEqual([
      ['s new 100% Проект', 'Проект 100% anna', 'atlas', 'claude', 700],
      ['pane-7', 'ben', 'personal', 'codex', 550],
    ])
    expect(report.sessions[0]?.byDay['2026-11-22']?.total).toBe(150)
    expect(report.sessions[0]?.byDay['2026-11-23']?.total).toBe(550)
    expect(report.total.total).toBe(1250)
    expect(report.lanes.map(l => [l.lane, l.counts.total, l.sessions])).toEqual([
      ['atlas', 700, 1],
      ['personal', 550, 1],
    ])
    expect(report.days.map(d => [d.day, d.byLane.atlas?.total])).toEqual([
      ['2026-11-22', 150],
      ['2026-11-23', 550],
    ])
    // The lane filter goes by the card's lane, not by what its earlier session would have had.
    const atlas = aggregateSpend({ ...range, lane: 'atlas', sessions })
    expect(atlas.sessions.map(s => [s.key, s.counts.total])).toEqual([['s new 100% Проект', 700]])
    expect(aggregateSpend({ ...range, lane: 'other', sessions }).sessions).toEqual([])
  })

  test('with no row of its own session (agy, or nothing in the range), its earlier sessions make one row under its key', () => {
    const report = aggregateSpend({
      ...range,
      sessions: [
        { key: 's-a', name: 'Moved card', lane: 'atlas', agent: 'claude', spend: old, card: 'agy-head' },
        { key: 's-b', name: 'Moved card', lane: 'atlas', agent: 'claude', spend: head, card: 'agy-head' },
      ],
    })
    expect(report.sessions.map(s => [s.key, s.name, s.lane, s.agent, s.counts.total])).toEqual([
      ['agy-head', 'Moved card', 'atlas', 'claude', 700],
    ])
    expect(report.sessions[0]).not.toHaveProperty('card')
    expect(report.lanes.map(l => l.sessions)).toEqual([1])
  })
})
