import { describe, expect, test } from 'bun:test'
import {
  aggregateSpend,
  codexProfiles,
  formatTokens,
  isSpendReport,
  mergeSpendReports,
  parseClaudeSpend,
  parseCodexSpend,
  parsePiSpend,
  type SpendReport,
  spendBreakdown,
} from '../../src/core/spend.ts'

const line = (obj: unknown): string => JSON.stringify(obj)

describe('Claude spend parser', () => {
  test('sums input, output, cache read and write once per response by local day', () => {
    const lines = [
      line({
        type: 'assistant',
        timestamp: '2026-11-23T04:30:00.000Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 200,
          },
          content: [{ type: 'thinking', thinking: 'hmm' }],
        },
      }),
      // Same streaming response, later chunk with higher output tokens: counted once with max.
      line({
        type: 'assistant',
        timestamp: '2026-11-23T04:30:02.000Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 100,
            output_tokens: 85,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 200,
          },
          content: [{ type: 'text', text: 'Done.' }],
        },
      }),
      // Synthetic error message and sidechain helper must be skipped.
      line({
        type: 'assistant',
        timestamp: '2026-11-23T04:31:00.000Z',
        message: {
          id: 'msg-syn',
          model: '<synthetic>',
          usage: { input_tokens: 999, output_tokens: 999 },
          content: [{ type: 'text', text: 'err' }],
        },
      }),
      line({
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-11-23T04:32:00.000Z',
        message: {
          id: 'msg-side',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, output_tokens: 100 },
          content: [{ type: 'text', text: 'sub' }],
        },
      }),
      '{malformed',
      // Second response, after UTC midnight vs New York local day boundary.
      line({
        type: 'assistant',
        timestamp: '2026-11-23T23:30:00.000Z',
        requestId: 'req-2',
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: 'text', text: 'Next' }],
        },
      }),
    ]

    // In America/New_York (UTC-5): 04:30Z is 2026-11-22 23:30; 23:30Z is 2026-11-23 18:30.
    const ny = parseClaudeSpend(lines, { zone: 'America/New_York' })
    expect(ny.total).toEqual({
      input: 150,
      output: 95,
      cacheRead: 500,
      cacheWrite: 200,
      total: 945,
      responses: 2,
    })
    expect(Object.keys(ny.byDay).sort()).toEqual(['2026-11-22', '2026-11-23'])
    expect(ny.byDay['2026-11-22']?.total).toBe(885)
    expect(ny.byDay['2026-11-23']?.total).toBe(60)

    // In Asia/Tokyo (UTC+9): 04:30Z is 2026-11-23 13:30; 23:30Z is 2026-11-24 08:30.
    const tokyo = parseClaudeSpend(lines, { zone: 'Asia/Tokyo' })
    expect(Object.keys(tokyo.byDay).sort()).toEqual(['2026-11-23', '2026-11-24'])
  })

  test('minAt ignores copied parent history in forked transcripts', () => {
    const t0 = Date.parse('2026-11-22T10:00:00Z')
    const t1 = Date.parse('2026-11-23T10:00:00Z')
    const lines = [
      line({
        type: 'assistant',
        timestamp: new Date(t0).toISOString(),
        message: { id: 'old', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 100 } },
      }),
      line({
        type: 'assistant',
        timestamp: new Date(t1).toISOString(),
        message: { id: 'new', model: 'claude-sonnet-4-6', usage: { input_tokens: 200, output_tokens: 50 } },
      }),
    ]
    const fork = parseClaudeSpend(lines, { zone: 'UTC', minAt: t1 })
    expect(fork.total).toEqual({ input: 200, output: 50, cacheRead: 0, cacheWrite: 0, total: 250, responses: 1 })
  })

  test("adds the advisor's iterations (#1110), which the top-level usage leaves out, once per response, at the advisor's model", () => {
    const at = '2026-11-23T10:00:00.000Z'
    const executor = {
      input_tokens: 10,
      output_tokens: 40,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 0,
    }
    const advisor = {
      type: 'advisor_message',
      model: 'claude-opus-5-5',
      input_tokens: 5,
      output_tokens: 600,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 900,
    }
    const advised = (output: number, iterations: unknown[]) =>
      line({
        type: 'assistant',
        timestamp: at,
        message: {
          id: 'msg-adv',
          model: 'claude-sonnet-5-5',
          // The top level sums the executor's iterations only, as the API reports it.
          usage: { ...executor, output_tokens: output, iterations },
          content: [{ type: 'text', text: 'ok' }],
        },
      })
    const lines = [
      // An early streaming chunk, before the advisor answered; then the final one with it.
      advised(20, [{ type: 'message', ...executor, output_tokens: 20 }]),
      advised(40, [
        { type: 'message', ...executor, output_tokens: 15 },
        advisor,
        { type: 'message', ...executor, input_tokens: 0, output_tokens: 25, cache_read_input_tokens: 0 },
      ]),
      // A response as Claude Code writes it today: one message iteration, the same as the top level.
      line({
        type: 'assistant',
        timestamp: at,
        message: {
          id: 'msg-plain',
          model: 'claude-sonnet-5-5',
          usage: { ...executor, iterations: [{ type: 'message', ...executor }] },
          content: [{ type: 'text', text: 'ok' }],
        },
      }),
    ]
    const spend = parseClaudeSpend(lines, { zone: 'UTC' })
    // The consultation is a response of its own model, so it is priced at the advisor's rates.
    expect(spend.total).toEqual({
      input: 10 + 5 + 10,
      output: 40 + 600 + 40,
      cacheRead: 1000 + 0 + 1000,
      cacheWrite: 0 + 900 + 0,
      total: 1050 + 1505 + 1050,
      responses: 3,
    })
    const opus = spend.models?.find(m => m.model === 'claude-opus-5-5')
    expect(opus?.counts).toEqual({ input: 5, output: 600, cacheRead: 0, cacheWrite: 900, total: 1505, responses: 1 })
    expect(opus?.estimateUsd).toBeCloseTo((5 * 4 + 600 * 20 + 900 * 5) / 1e6, 10)
    expect(spend.models?.find(m => m.model === 'claude-sonnet-5-5')?.counts.total).toBe(2100)
  })
})

describe('Codex spend parser', () => {
  test('computes deltas from total_token_usage without double counting cached input or duplicate events', () => {
    const ev = (timestamp: string, info: Record<string, unknown>) =>
      line({ timestamp, type: 'event_msg', payload: { type: 'token_count', info } })

    const lines = [
      // Turn 1: input_tokens=2000 includes cached_input_tokens=1500 -> uncached=500, cacheRead=1500, out=100.
      ev('2026-11-22T20:00:00Z', {
        total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 100 },
        last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 100 },
      }),
      // Duplicate emission of same total_token_usage: ignored.
      ev('2026-11-22T20:00:01Z', {
        total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 100 },
        last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 100 },
      }),
      // Turn 2: cumulative total grows by (in=1000, cached=800, out=50) -> uncached=200, cacheRead=800, out=50.
      ev('2026-11-23T12:00:00Z', {
        total_token_usage: { input_tokens: 3000, cached_input_tokens: 2300, output_tokens: 150 },
        last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
      }),
      // Counter reset in same rollout: falls back to last_token_usage.
      ev('2026-11-23T12:05:00Z', {
        total_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 40 },
        last_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 40 },
      }),
    ]

    const res = parseCodexSpend(lines, { zone: 'UTC' })
    expect(res.total).toEqual({
      input: 1000,
      output: 190,
      cacheRead: 2400,
      cacheWrite: 0,
      total: 3590,
      responses: 3,
    })
    expect(res.byDay['2026-11-22']?.total).toBe(2100)
    expect(res.byDay['2026-11-23']?.total).toBe(1490)
  })
})

describe('pi spend parser', () => {
  test('sums pi assistant usage and deduplicates by entry id', () => {
    const t0 = Date.parse('2026-11-23T09:00:00Z')
    const lines = [
      line({ type: 'session', version: 3, id: 's1', timestamp: new Date(t0).toISOString(), cwd: '/work' }),
      line({
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: new Date(t0).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input: 10, output: 50, cacheRead: 1000, cacheWrite: 25 },
        },
      }),
      line({
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: new Date(t0).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hi again' }],
          usage: { input: 10, output: 60, cacheRead: 1000, cacheWrite: 25 },
        },
      }),
      line({
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: new Date(t0 + 60_000).toISOString(),
        message: {
          role: 'assistant',
          timestamp: t0 + 60_000,
          content: [{ type: 'text', text: 'done' }],
          usage: { input: 5, output: 20, cacheRead: 500, cacheWrite: 0 },
        },
      }),
    ]
    const res = parsePiSpend(lines, { zone: 'UTC' })
    expect(res.total).toEqual({
      input: 15,
      output: 80,
      cacheRead: 1500,
      cacheWrite: 25,
      total: 1620,
      responses: 2,
    })
    expect(res.byDay['2026-11-23']?.total).toBe(1620)
  })
})

describe('formatTokens and aggregateSpend', () => {
  test('formats tokens cleanly without 1000k or 1000M artifacts', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(-5)).toBe('0')
    expect(formatTokens(640)).toBe('640')
    expect(formatTokens(1500)).toBe('1.5k')
    expect(formatTokens(42_400)).toBe('42k')
    expect(formatTokens(999_500)).toBe('1M')
    expect(formatTokens(1_250_000)).toBe('1.3M')
    expect(formatTokens(120_400_000)).toBe('120M')
    expect(formatTokens(999_500_000)).toBe('1B')
  })

  test('aggregates by lane and day across agents, including Cyrillic and % names', () => {
    const s1 = parseClaudeSpend(
      [
        line({
          type: 'assistant',
          timestamp: '2026-11-22T12:00:00Z',
          message: { id: 'a1', usage: { input_tokens: 100, output_tokens: 50 } },
        }),
        line({
          type: 'assistant',
          timestamp: '2026-11-23T12:00:00Z',
          message: { id: 'a2', usage: { input_tokens: 300, output_tokens: 100 } },
        }),
      ],
      { zone: 'UTC' },
    )
    const s2 = parseCodexSpend(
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

    const report = aggregateSpend({
      from: '2026-11-22',
      to: '2026-11-23',
      zone: 'UTC',
      sessions: [
        { key: 's1', name: 'Проект 100% anna', lane: 'atlas', agent: 'claude', spend: s1 },
        { key: 'pane-1', name: 'ben', lane: 'personal', agent: 'codex', spend: s2 },
      ],
    })
    expect(report.total.total).toBe(1100)
    expect(report.lanes.map(l => [l.lane, l.counts.total, l.sessions])).toEqual([
      ['atlas', 550, 1],
      ['personal', 550, 1],
    ])
    expect(report.days.map(d => d.day)).toEqual(['2026-11-22', '2026-11-23'])

    const filtered = aggregateSpend({
      from: '2026-11-22',
      to: '2026-11-23',
      zone: 'UTC',
      lane: 'atlas',
      sessions: [
        { key: 's1', name: 'Проект 100% anna', lane: 'atlas', agent: 'claude', spend: s1 },
        { key: 'pane-1', name: 'ben', lane: 'personal', agent: 'codex', spend: s2 },
      ],
    })
    expect(filtered.total.total).toBe(550)
    expect(filtered.sessions).toHaveLength(1)
    expect(filtered.sessions[0]?.name).toBe('Проект 100% anna')
  })

  test('handles Object.prototype key names like constructor and toString as lanes', () => {
    const s1 = parseClaudeSpend(
      [
        line({
          type: 'assistant',
          timestamp: '2026-11-23T10:00:00Z',
          message: { id: 'p1', usage: { input_tokens: 100, output_tokens: 25 } },
        }),
      ],
      { zone: 'UTC' },
    )
    const report = aggregateSpend({
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      sessions: [
        { key: 's-ctor', name: 'ctor', lane: 'constructor', agent: 'claude', spend: s1 },
        { key: 's-str', name: 'str', lane: 'toString', agent: 'claude', spend: s1 },
      ],
    })
    expect(report.total.total).toBe(250)
    expect(report.lanes.map(l => [l.lane, l.counts.total])).toEqual([
      ['constructor', 125],
      ['toString', 125],
    ])
    const ctorKey = 'constructor'
    const strKey = 'toString'
    expect(report.days[0]?.byLane[ctorKey]?.total).toBe(125)
    expect(report.days[0]?.byLane[strKey]?.total).toBe(125)
  })
})

describe('mergeSpendReports (#1003)', () => {
  const counts = (total: number, responses = 1) => ({
    input: Math.floor(total / 2),
    output: total - Math.floor(total / 2),
    cacheRead: 0,
    cacheWrite: 0,
    total,
    responses,
  })

  const makeReport = (
    sessions: SpendReport['sessions'],
    opts: { from?: string; to?: string; lane?: string | null } = {},
  ): SpendReport => ({
    from: opts.from ?? '2026-11-23',
    to: opts.to ?? '2026-11-23',
    zone: 'UTC',
    lane: opts.lane ?? null,
    total: counts(sessions.reduce((sum, s) => sum + s.counts.total, 0)),
    lanes: [],
    days: [],
    sessions,
  })

  test('sums online devices, tracks offline/old/error devices, and prefixes remote session keys', () => {
    const laptop = makeReport([
      {
        key: 's-laptop',
        name: 'laptop-sess',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(500, 2),
        byDay: { '2026-11-23': counts(500, 2) },
      },
    ])
    const s1 = makeReport([
      {
        key: 's-node1',
        name: 'node1-sess',
        lane: 'centium',
        agent: 'codex',
        counts: counts(700, 3),
        byDay: { '2026-11-23': counts(700, 3) },
      },
    ])

    const merged = mergeSpendReports({
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      masterId: 'laptop',
      parts: [
        { id: 'laptop', title: 'Laptop', local: true, status: 'ok', report: laptop },
        { id: 'server-1', title: 'Server 1', status: 'ok', report: s1 },
        { id: 'server-2', title: 'Server 2', status: 'offline' },
        { id: 'server-3', title: 'Server 3', status: 'old' },
        { id: 'server-4', title: 'Server 4', status: 'error', detail: 'timeout' },
      ],
    })

    expect(isSpendReport(merged)).toBe(true)
    expect(merged.total.total).toBe(1200)
    expect(merged.total.responses).toBe(5)
    expect(merged.sessions.map(s => [s.key, s.device, s.counts.total])).toEqual([
      ['@server-1:s-node1', 'server-1', 700],
      ['s-laptop', 'laptop', 500],
    ])
    expect(merged.devices).toEqual([
      { id: 'laptop', title: 'Laptop', status: 'ok', counts: counts(500, 2), sessions: 1 },
      { id: 'server-1', title: 'Server 1', status: 'ok', counts: counts(700, 3), sessions: 1 },
      { id: 'server-2', title: 'Server 2', status: 'offline' },
      { id: 'server-3', title: 'Server 3', status: 'old' },
      { id: 'server-4', title: 'Server 4', status: 'error', detail: 'timeout' },
    ])
  })

  test('deduplicates moved sessions with movedTo, legacy board alias, chain moves, without movedTo, and lane filters', () => {
    const sid = '11111111-1111-4111-8111-111111111111'
    const noMarkSid = '22222222-2222-4222-8222-222222222222'
    const backSid = '33333333-3333-4333-8333-333333333333'

    const laptop = makeReport([
      // Moved laptop -> server-1 -> server-2 (chain)
      {
        key: sid,
        name: 'centium',
        lane: 'centium',
        agent: 'claude',
        counts: counts(400, 1),
        byDay: { '2026-11-23': counts(400, 1) },
        movedTo: 'server-1',
      },
      // Duplicate without movedTo (e.g. older node or manually copied): larger total wins
      {
        key: noMarkSid,
        name: 'copied',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(300, 1),
        byDay: { '2026-11-23': counts(300, 1) },
      },
      // Moved back from server-1 to legacy 'board' (masterId = 'laptop')
      {
        key: backSid,
        name: 'back',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(900, 4),
        byDay: { '2026-11-23': counts(900, 4) },
      },
    ])
    const s1 = makeReport([
      {
        key: sid,
        name: 'centium',
        lane: 'centium',
        agent: 'claude',
        counts: counts(600, 2),
        byDay: { '2026-11-23': counts(600, 2) },
        movedTo: 'server-2',
      },
      {
        key: noMarkSid,
        name: 'copied',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(800, 3),
        byDay: { '2026-11-23': counts(800, 3) },
      },
      {
        key: backSid,
        name: 'back',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(900, 4),
        byDay: { '2026-11-23': counts(900, 4) },
        movedTo: 'board',
      },
    ])
    const s2 = makeReport([
      {
        key: sid,
        name: 'centium',
        lane: 'personal',
        agent: 'claude',
        counts: counts(1000, 5),
        byDay: { '2026-11-23': counts(1000, 5) },
      },
    ])

    const all = mergeSpendReports({
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      masterId: 'laptop',
      parts: [
        { id: 'laptop', title: 'Laptop', local: true, status: 'ok', report: laptop },
        { id: 'server-1', title: 'Server 1', status: 'ok', report: s1 },
        { id: 'server-2', title: 'Server 2', status: 'ok', report: s2 },
      ],
    })

    expect(all.total.total).toBe(1000 + 800 + 900)
    expect(all.sessions.map(s => [s.key, s.device, s.counts.total, s.movedTo])).toEqual([
      [`@server-2:${sid}`, 'server-2', 1000, undefined],
      [backSid, 'laptop', 900, undefined],
      [`@server-1:${noMarkSid}`, 'server-1', 800, undefined],
    ])

    // When filtering by lane 'centium', sid now lives on server-2 in lane 'personal',
    // so superseded copies on laptop/server-1 must NOT resurrect under lane 'centium'.
    const centiumOnly = mergeSpendReports({
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: 'centium',
      masterId: 'laptop',
      parts: [
        { id: 'laptop', title: 'Laptop', local: true, status: 'ok', report: laptop },
        { id: 'server-1', title: 'Server 1', status: 'ok', report: s1 },
        { id: 'server-2', title: 'Server 2', status: 'ok', report: s2 },
      ],
    })
    expect(centiumOnly.total.total).toBe(0)
    expect(centiumOnly.sessions).toEqual([])
  })

  test('preserves Windows paths, machine-local pane-* keys per device, and names with spaces, Cyrillic, and %', () => {
    const winPiKey = 'C:\\Users\\owner\\.pi\\sessions\\2026 11\\a 100%.jsonl'
    const laptop = makeReport([
      {
        key: 'pane-1',
        name: 'Проект 100% laptop',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(300, 1),
        byDay: { '2026-11-23': counts(300, 1) },
      },
      {
        key: winPiKey,
        name: 'Win pi 100% session',
        lane: 'atlas',
        agent: 'pi',
        counts: counts(200, 1),
        byDay: { '2026-11-23': counts(200, 1) },
      },
    ])
    const s1 = makeReport([
      {
        key: 'pane-1',
        name: 'Задача с пробелами 50%',
        lane: 'atlas',
        agent: 'claude',
        counts: counts(400, 2),
        byDay: { '2026-11-23': counts(400, 2) },
      },
    ])
    const merged = mergeSpendReports({
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      masterId: 'laptop',
      parts: [
        { id: 'laptop', title: 'Laptop', local: true, status: 'ok', report: laptop },
        { id: 'server-1', title: 'Server 1', status: 'ok', report: s1 },
      ],
    })
    expect(merged.total.total).toBe(900)
    expect(merged.sessions.map(s => [s.key, s.name, s.device, s.counts.total])).toEqual([
      ['@server-1:pane-1', 'Задача с пробелами 50%', 'server-1', 400],
      ['pane-1', 'Проект 100% laptop', 'laptop', 300],
      [winPiKey, 'Win pi 100% session', 'laptop', 200],
    ])
  })
})

describe('spend comparison', () => {
  const range = { from: '2026-11-10', to: '2026-11-23', zone: 'UTC', lane: null }
  test('keeps Codex numbers when the first account is hidden by a lane filter or device deduplication', () => {
    const account = (lane: string, profile: string, total: number) => {
      const counts = { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, responses: 1 }
      return {
        key: lane,
        name: lane,
        lane,
        agent: 'codex' as const,
        profile,
        spend: { total: counts, byDay: { [range.to]: counts } },
      }
    }
    const first = account('atlas', 'Codex · aaaaaaaaaa', 100)
    const second = account('personal', 'Codex · bbbbbbbbbb', 200)
    const sessions = [second, first]
    const all = aggregateSpend({ ...range, sessions })
    expect(all.breakdown?.profiles.map(p => p.name)).toEqual(['Codex 2', 'Codex 1'])
    expect(all.codexProfiles).toBeUndefined()
    const lane = 'personal'
    const filtered = aggregateSpend({ ...range, lane, sessions })
    expect(filtered.breakdown?.profiles).toMatchObject([{ name: 'Codex 2', tokens: 200 }])
    expect(filtered.codexProfiles).toBeUndefined()
    expect(
      spendBreakdown(filtered.sessions, range.from, range.to, [], [], codexProfiles(all.sessions)).profiles,
    ).toEqual(filtered.breakdown?.profiles ?? [])

    const node = aggregateSpend({ ...range, lane, sessions: [first], forMerge: true })
    expect(node.sessions).toEqual([])
    expect(isSpendReport(node)).toBe(true)
    expect(isSpendReport({ ...node, codexProfiles: ['private-id'] })).toBe(false)
    const merge = (report: SpendReport, lane: string | null) =>
      mergeSpendReports({
        ...range,
        lane,
        parts: [
          {
            id: 'local',
            title: 'Local',
            local: true,
            status: 'ok',
            report: aggregateSpend({ ...range, sessions: [second] }),
          },
          { id: 'node', title: 'Node', status: 'ok', report },
        ],
      })
    expect(merge(node, lane).breakdown?.profiles).toEqual(filtered.breakdown?.profiles ?? [])
    const hidden = aggregateSpend({ ...range, sessions: [{ ...first, key: second.key }] })
    const merged = merge(hidden, null)
    expect(merged.breakdown?.profiles).toEqual(filtered.breakdown?.profiles ?? [])
    expect(merged.codexProfiles?.sort()).toEqual([first.profile, second.profile])
  })

  test('prices each request before grouping, keeps unpriced tokens and models without counters distinct', () => {
    const turn = (model: string, day: string, input_tokens: number, cached_input_tokens: number) => [
      line({ type: 'turn_context', timestamp: day, payload: { model } }),
      line({
        type: 'event_msg',
        timestamp: day,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens, cached_input_tokens, output_tokens: 100 },
          },
        },
      }),
    ]
    const spend = parseCodexSpend(
      [
        ...turn('gpt-6.3-astra', '2026-11-16', 300000, 200000),
        ...turn('gpt-6.3-astra', '2026-11-17', 310000, 200000),
        ...turn('new', '2026-11-23', 310200, 200050),
        line({ type: 'turn_context', timestamp: '2026-11-23', payload: { model: 'silent' } }),
      ],
      range,
    )
    const report = aggregateSpend({
      ...range,
      sessions: [{ key: 'pane-1', lane: 'work', name: 'Проект 100%', agent: 'codex', spend }],
    })
    const p = report.breakdown?.providers.find(x => x.name === 'codex')
    expect(p?.tokens).toBe(310300)
    expect(p?.byWeek).toEqual({
      '2026-11-10': { tokens: 300100, usd: 1.766 },
      '2026-11-17': { tokens: 10200, usd: 0.08, partial: true },
    })
    expect(p?.byDay['2026-11-23']).toEqual({ tokens: 200, usd: null })
    expect(report.breakdown?.profiles).toMatchObject([{ name: '', tokens: 310300 }])
    expect(p?.models.map(m => [m.name, m.tokens])).toEqual([
      ['gpt-6.3-astra', 310100],
      ['new', 200],
      ['silent', null],
    ])
    expect(p?.estimateUsd).toBeCloseTo((100000 * 16 + 200000 * 0.8 + 100 * 60 + 10000 * 8) / 1e6, 8)
    expect(p?.unpricedTokens).toBe(200)
    expect(report.breakdown?.providers.map(p => p.name)).toEqual(['codex'])
    expect(isSpendReport({ ...report, schemaVersion: 3 })).toBe(false)
    expect(
      isSpendReport({
        ...report,
        breakdown: { ...report.breakdown, total: { ...p, byWeek: { '2026-11-10': 300100 } } },
      }),
    ).toBe(false)
    expect(isSpendReport(report)).toBe(true)
    expect(isSpendReport({ ...report, breakdown: { ...report.breakdown, providers: [{ models: null }] } })).toBe(false)
    expect(isSpendReport({ ...report, sessions: [{ ...report.sessions[0], usage: [null] }] })).toBe(false)
  })

  test('applies Fast pricing to supported Claude models including the 1M context label', () => {
    const spend = parseClaudeSpend(
      ['claude-opus-5-5[1m]', 'claude-sonnet-5', 'claude-haiku-5-5'].map((model, index) =>
        line({
          type: 'assistant',
          timestamp: '2026-11-23',
          message: {
            id: String(index),
            model,
            usage: {
              speed: 'fast',
              input_tokens: 100000,
              output_tokens: 100,
              cache_read_input_tokens: 100,
            },
          },
        }),
      ),
      range,
    )
    expect(spend.models?.map(m => m.estimateUsd)).toEqual([
      ((400000 + 2000 + 20) * 2) / 1e6,
      (200000 + 1000 + 20) / 1e6,
      ((10000 + 50 + 1) * 5) / 1e6,
    ])
  })

  test('keeps the original profile and model under a moved card, once across devices', () => {
    const spend = parseClaudeSpend(
      [
        line({
          type: 'assistant',
          timestamp: '2026-11-23',
          message: {
            model: 'claude-opus-5-5',
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 80,
              cache_creation: { ephemeral_1h_input_tokens: 30 },
            },
          },
        }),
      ],
      range,
    )
    const report = aggregateSpend({
      ...range,
      sessions: [
        { key: 'card', lane: 'atlas', name: 'card', agent: 'agy', spend: { total: spend.total, byDay: spend.byDay } },
        { key: 'old', lane: 'other', name: 'old', agent: 'claude', profile: 'work', spend, card: 'card' },
      ],
    })
    const merged = mergeSpendReports({
      ...range,
      parts: [
        { id: 'master', title: 'Master', local: true, status: 'ok', report },
        { id: 'node', title: 'Node', status: 'ok', report },
      ],
    })
    expect(merged.breakdown?.profiles[0]).toMatchObject({ name: 'work', tokens: 430 })
    expect(merged.breakdown?.total.tokens).toBe(860)
    expect(merged.breakdown?.total.unpricedTokens).toBe(430)
    expect(merged.breakdown?.total.estimateUsd).toBeCloseTo((400 + 1000 + 40 + 250 + 240) / 1e6, 8)
    expect(merged.breakdown?.providers.find(p => p.name === 'claude')?.models[0]?.name).toBe('claude-opus-5-5')
  })
})
