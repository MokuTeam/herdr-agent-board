import { describe, expect, test } from 'bun:test'
import {
  buildHandoffBrief,
  DEFAULT_HANDOFF_BUDGET,
  handoffBlock,
  handoffTargetSpec,
  MAX_HANDOFF_BUDGET,
  MAX_TURN_CHARS,
  MIN_HANDOFF_BUDGET,
  parseHandoffArgs,
  parseHandoffTarget,
  TOOL_DETAIL_MAX,
} from '../../src/core/handoff.ts'

describe('parseHandoffTarget', () => {
  test('parses supported agents and optional claude profile', () => {
    expect(parseHandoffTarget('agy')).toEqual({ ok: true, target: { agent: 'agy' } })
    expect(parseHandoffTarget('CODEX')).toEqual({ ok: true, target: { agent: 'codex' } })
    expect(parseHandoffTarget('pi')).toEqual({ ok: true, target: { agent: 'pi' } })
    expect(parseHandoffTarget('claude')).toEqual({ ok: true, target: { agent: 'claude' } })
    expect(parseHandoffTarget('claude:work')).toEqual({ ok: true, target: { agent: 'claude', profile: 'work' } })
    expect(handoffTargetSpec({ agent: 'claude', profile: 'work' })).toBe('claude:work')
    expect(handoffTargetSpec({ agent: 'agy' })).toBe('agy')
  })

  test('rejects unknown targets, non-claude profiles, and empty profile', () => {
    expect(parseHandoffTarget('')).toEqual({ ok: false, error: expect.any(String) })
    expect(parseHandoffTarget('copilot')).toEqual({ ok: false, error: expect.any(String) })
    expect(parseHandoffTarget('agy:work')).toEqual({ ok: false, error: expect.any(String) })
    expect(parseHandoffTarget('claude:')).toEqual({ ok: false, error: expect.any(String) })
  })
})

describe('parseHandoffArgs', () => {
  test('parses positional session, --to/--to=value, global --session, and trailing note', () => {
    expect(parseHandoffArgs(['--to', 'agy', 'finish', 'PR'])).toEqual({
      ok: true,
      toRaw: 'agy',
      note: 'finish PR',
    })
    expect(parseHandoffArgs(['sess-1', '--to=claude:work', 'keep', 'going'])).toEqual({
      ok: true,
      session: 'sess-1',
      toRaw: 'claude:work',
      note: 'keep going',
    })
    expect(parseHandoffArgs(['--to', 'codex', 'check', 'tests'], 'from-flag')).toEqual({
      ok: true,
      session: 'from-flag',
      toRaw: 'codex',
      note: 'check tests',
    })
    expect(parseHandoffArgs(['sess-1'])).toEqual({ ok: false, error: expect.any(String) })
    expect(parseHandoffArgs(['--to'])).toEqual({ ok: false, error: expect.any(String) })
    expect(parseHandoffArgs(['--to', 'agy', '--unknown'])).toEqual({ ok: false, error: expect.any(String) })
  })
})

describe('handoffBlock', () => {
  const idle = { key: 's1', agent: 'claude', status: 'idle', sleeping: false, cwd: '/repo' }

  test('allows idle/sleeping cards with cwd and refuses starting, missing cwd, working, blocked, or helpers', () => {
    expect(handoffBlock(idle)).toBe('')
    expect(handoffBlock({ ...idle, status: 'sleeping', sleeping: true })).toBe('')
    expect(handoffBlock({ ...idle, launchOnly: true })).toBe('handoff.err.starting')
    expect(handoffBlock({ ...idle, launch: { id: 'l1' } as never })).toBe('handoff.err.starting')
    expect(handoffBlock({ ...idle, cwd: '' })).toBe('handoff.err.noFolder')
    expect(handoffBlock({ ...idle, status: 'working' })).toBe('handoff.err.working')
    expect(handoffBlock({ ...idle, status: 'blocked' })).toBe('handoff.err.dialog')
    expect(handoffBlock({ ...idle, helpers: { running: 1, workflows: 0 } })).toBe('handoff.err.helpers')
    // Helpers count on sleeping items does not block because hooks only track awake state.
    expect(handoffBlock({ ...idle, status: 'sleeping', sleeping: true, helpers: { running: 1, workflows: 0 } })).toBe(
      '',
    )
  })
})

describe('buildHandoffBrief', () => {
  test('enforces strict character budget and clamps bounds', () => {
    const bigToolDetail = 'X'.repeat(800)
    const bigTurn = 'Y'.repeat(5_000)
    const turns = [
      { role: 'user' as const, text: 'Initial goal: implement bounded handoff (#634)', at: 1 },
      { role: 'tool' as const, label: 'bash', detail: bigToolDetail, path: '', done: true, at: 2 },
      { role: 'assistant' as const, text: bigTurn, at: 3 },
      { role: 'user' as const, text: 'Also move threads and archive the old card.', at: 4 },
      { role: 'assistant' as const, text: 'Latest status: backend done, wiring tests.', at: 5 },
    ]

    const tiny = buildHandoffBrief({
      sourceName: 'alpha',
      sourceAgent: 'claude',
      sourceKey: 's1-12345678',
      cwd: '/work/repo',
      category: 'eng',
      turns,
      cardNote: 'Watch out for node keys',
      threads: ['agent-board-173'],
      note: 'Continue in agy',
      budget: 50,
    })
    expect(tiny.budget).toBe(MIN_HANDOFF_BUDGET)
    expect(tiny.text.length).toBeLessThanOrEqual(MIN_HANDOFF_BUDGET)
    expect(tiny.chars).toBe(tiny.text.length)

    const medium = buildHandoffBrief({
      sourceName: 'alpha',
      sourceAgent: 'claude',
      sourceKey: 's1-12345678',
      cwd: '/work/repo',
      category: 'eng',
      turns,
      threads: ['agent-board-173'],
      note: 'Finish verification',
      budget: 900,
    })
    expect(medium.budget).toBe(900)
    expect(medium.text.length).toBeLessThanOrEqual(900)
    expect(medium.text).toContain('## Initial goal')
    expect(medium.text).toContain('implement bounded handoff (#634)')
    expect(medium.text).toContain('Latest status: backend done, wiring tests.')
    expect(medium.text).toContain('Threads: agent-board-173')
    expect(medium.text).toContain('Owner note: Finish verification')
    expect(medium.omittedTurns).toBeGreaterThan(0)
    expect(medium.truncated).toBe(true)

    const clamped = buildHandoffBrief({
      sourceName: 'alpha',
      sourceAgent: 'codex',
      sourceKey: 's2-12345678',
      cwd: '/work/repo',
      category: 'other',
      turns,
      budget: 999_999,
    })
    expect(clamped.budget).toBe(MAX_HANDOFF_BUDGET)
    expect(clamped.text.length).toBeLessThanOrEqual(MAX_HANDOFF_BUDGET)

    // Tool output is truncated to TOOL_DETAIL_MAX and turns to MAX_TURN_CHARS even when total budget is huge.
    expect(clamped.text).not.toContain('X'.repeat(TOOL_DETAIL_MAX + 5))
    expect(clamped.text).not.toContain('Y'.repeat(MAX_TURN_CHARS + 5))

    const def = buildHandoffBrief({
      sourceName: 'alpha',
      sourceAgent: 'claude',
      sourceKey: 's1',
      cwd: '/work/repo',
      category: 'other',
      turns,
    })
    expect(def.budget).toBe(DEFAULT_HANDOFF_BUDGET)
  })

  test('deduplicates explicit firstGoal when identical to first user turn', () => {
    const res = buildHandoffBrief({
      sourceName: 'alpha',
      sourceAgent: 'claude',
      sourceKey: 's1',
      cwd: '/work/repo',
      category: 'other',
      firstGoal: 'Fix bug #42',
      turns: [
        { role: 'user', text: 'Fix bug #42', at: 1 },
        { role: 'assistant', text: 'Working on it.', at: 2 },
      ],
    })
    const occurrences = res.text.split('Fix bug #42').length - 1
    expect(occurrences).toBe(1)
    expect(res.text).toContain('Working on it.')
  })
})
