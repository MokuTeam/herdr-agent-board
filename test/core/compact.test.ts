// Auto-compact's rules (#1052, core/compact.ts): token limits as the owner writes them,
// and which limit is in force.
import { describe, expect, test } from 'bun:test'
import {
  compactConfig,
  compactDefaultText,
  compactRule,
  compactView,
  compactWindowTokens,
  limitText,
  parseCompactLimit,
} from '../../src/core/compact.ts'

const own = (at: unknown) => ({ compactAt: at }) as never

describe('limits', () => {
  test('tokens (at least 100k) and never as the owner writes them; percentages, smaller limits and nonsense are refused', () => {
    expect(parseCompactLimit('300k')).toEqual({ tokens: 300_000 })
    expect(parseCompactLimit(' 1.2M ')).toEqual({ tokens: 1_200_000 })
    expect(parseCompactLimit('1,5m')).toEqual({ tokens: 1_500_000 })
    expect(parseCompactLimit('250000')).toEqual({ tokens: 250_000 })
    expect(parseCompactLimit(400_000)).toEqual({ tokens: 400_000 })
    expect(parseCompactLimit('100k')).toEqual({ tokens: 100_000 })
    expect(parseCompactLimit('Never')).toBe('never')
    for (const bad of [
      '',
      'off',
      '60%',
      '50%',
      'native',
      '50k',
      '99999',
      '5k',
      'k',
      '300 tokens',
      '-300k',
      null,
      undefined,
      {},
      Number.NaN,
    ])
      expect(parseCompactLimit(bad)).toBeNull()
    expect(limitText({ tokens: 300_000 })).toBe('300k')
    expect(limitText({ tokens: 1_200_000 })).toBe('1.2m')
    expect(limitText(parseCompactLimit('1.25m') as never)).toBe('1.25m')
    expect(limitText(parseCompactLimit('125000') as never)).toBe('125k')
    expect(limitText(parseCompactLimit('123456') as never)).toBe('123456')
    expect(limitText('never')).toBe('never')
  })
})

describe('which limit is in force', () => {
  test("off unless set: Settings' default, a session's own beats it, its own never beats both", () => {
    expect(compactRule(null, undefined)).toEqual({ limit: null, source: 'off' })
    expect(compactRule(null, { at: '300k' })).toEqual({ limit: { tokens: 300_000 }, source: 'default' })
    expect(compactRule(own('300k'), { at: '400k' })).toEqual({ limit: { tokens: 300_000 }, source: 'session' })
    expect(compactRule(own('never'), { at: '400k' })).toEqual({ limit: null, source: 'never' })
    // A limit the card holds that is no limit (e.g. a legacy share) is ignored: the default applies.
    expect(compactRule(own('60%'), { at: '300k' })).toEqual({ limit: { tokens: 300_000 }, source: 'default' })
    expect(compactConfig('400k').at).toEqual({ tokens: 400_000 })
    expect(compactConfig({ at: 'never' }).at).toBeNull()
    expect(compactDefaultText({ at: '400k' })).toBe('400k')
    expect(compactDefaultText({ at: '60%' })).toBe('')
  })

  test('compactWindowTokens resolves token limit for card, default, never, and off', () => {
    expect(compactWindowTokens(own('300k'), { at: '400k' })).toBe(300_000)
    expect(compactWindowTokens(null, { at: '400k' })).toBe(400_000)
    expect(compactWindowTokens(own('never'), { at: '400k' })).toBeNull()
    expect(compactWindowTokens(null, undefined)).toBeNull()
  })

  test('the view: nothing for a card with nothing set and no default, so other boards send what they sent', () => {
    expect(compactView({ key: 's1', doing: 'x' }, undefined)).toBeNull()
    expect(compactView(own('300k'), undefined)).toEqual({
      own: '300k',
      limit: '300k',
      source: 'session',
      tokens: 300_000,
    })
    expect(compactView(null, { at: '400k' })).toEqual({
      own: '',
      limit: '400k',
      source: 'default',
      tokens: 400_000,
    })
    expect(compactView(own('never'), { at: '400k' })).toEqual({
      own: 'never',
      limit: '',
      source: 'never',
      tokens: null,
    })
  })
})
