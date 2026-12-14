import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readTail } from '../../src/adapters/claude-home.ts'
import { createCodexLimits, parseCodexQuota } from '../../src/adapters/codex-limits.ts'
import type { Item } from '../../src/core/types.ts'

const NOW = Date.parse('2026-12-14T12:53:00Z')
const event = (rate_limits: unknown, timestamp: unknown = new Date(NOW).toISOString()) =>
  JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'token_count', rate_limits } })

test('reads only reported Codex quota windows, independent of slot order', () => {
  const valid = event({
    limit_id: 'codex',
    primary: { window_minutes: 10080, used_percent: 85, resets_at: NOW / 1000 + 500 },
    secondary: { window_minutes: 300, used_percent: 0 },
  })
  expect(parseCodexQuota(valid, NOW)).toEqual({
    observedAt: NOW,
    windows: [
      { minutes: 300, usedPercentage: 0, resetsAt: null },
      { minutes: 10080, usedPercentage: 85, resetsAt: NOW + 500_000 },
    ],
  })
  expect(parseCodexQuota(event({ limit_id: 'another' }), NOW)).toBeNull()
  expect(parseCodexQuota(event({ primary: { window_minutes: 300, used_percent: 15 } }, null), NOW)).toBeNull()
  expect(parseCodexQuota(event({ primary: { window_minutes: 300, used_percent: -1 } }), NOW)).toBeNull()
})

test('uses one bounded read per known profile, caches both, and reads a rotated file again', () => {
  const temp = mkdtempSync(join(tmpdir(), 'board-codex-quota-'))
  try {
    const defaultHome = join(temp, 'first')
    const dedicatedHome = join(temp, 'second')
    const now = Date.now()
    const content = (pct: number, when = now) =>
      event(
        {
          limit_id: 'codex',
          primary: { window_minutes: 300, used_percent: pct, resets_at: Math.floor(now / 1000) + 3600 },
        },
        new Date(when).toISOString(),
      )
    const make = (home: string, key: string, value: string) => {
      const file = join(home, 'sessions', '2026', '12', '14', `rollout-${key}.jsonl`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, value)
      return file
    }
    const a = make(defaultHome, 'a', content(90))
    const b = make(
      dedicatedHome,
      'b',
      `${'x'.repeat(1024 * 1024)}
${content(8, now - 60 * 60_000)}
`,
    )
    const older = make(defaultHome, 'older', content(99))
    utimesSync(older, new Date(now - 60_000), new Date(now - 60_000))
    const foreign = make(temp, 'foreign', content(100))
    const reads: number[] = []
    const selected = new Map([
      ['a', a],
      ['b', b],
      ['foreign', foreign],
    ])
    const reader = createCodexLimits(
      {
        knownRollout: id => selected.get(id),
        quotaHomes: () => [
          { profile: 'default', path: defaultHome },
          { profile: 'dedicated', path: dedicatedHome },
        ],
      },
      (file, size, bytes) => {
        reads.push(Math.min(size, bytes))
        return readTail(file, size, bytes)
      },
    )
    const items = ['a', 'b', 'older', 'foreign'].map(session => ({ agent: 'codex', session }) as Item)
    const snapshot = reader(items, now)
    expect(snapshot.map(r => [r.profile, r.windows[0]?.usedPercentage, r.stale])).toEqual([
      ['default', 90, false],
      ['dedicated', 8, true],
    ])
    expect(reader(items, now)).toEqual(snapshot)
    expect(reads).toHaveLength(2)
    expect(Math.max(...reads)).toBe(128 * 1024)
    renameSync(a, `${a}.old`)
    writeFileSync(a, content(20))
    expect(reader(items, now)[0]?.windows[0]?.usedPercentage).toBe(20)
    expect(reads).toHaveLength(3)
    expect(reader([], now)).toEqual([])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
