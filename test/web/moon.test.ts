import { expect, test } from 'bun:test'
import { moonPercent, moonPhase } from '../../web/src/models/moon.ts'
import { previewMoon } from '../../web/src/models/seasons.ts'

test('December 2026 USNO phases and the evening of December 18, UTC (#1346)', () => {
  for (const [iso, fraction, waxing] of [
    ['2026-12-09T00:52Z', 0, null],
    ['2026-12-17T05:42Z', 0.5, true],
    ['2026-12-18T18:30Z', 0.66, true],
    ['2026-12-24T01:28Z', 1, null],
    ['2026-12-30T18:59Z', 0.5, false],
  ] as const) {
    const time = Date.parse(iso)
    const phase = moonPhase(time)
    expect(Math.abs(phase.fraction - fraction)).toBeLessThan(0.005)
    if (waxing !== null) {
      expect(phase.waxing).toBe(waxing)
      expect(Math.sign(moonPercent(time))).toBe(waxing ? 1 : -1)
      expect(moonPercent(time, -34)).toBe(-moonPercent(time, 42))
    } else expect(moonPercent(time)).toBe(fraction * 100)
  }
})

test('only loopback accepts an ISO Moon preview (#1346)', () => {
  const preview = (iso: string, hostname = 'localhost') =>
    previewMoon({ hostname, search: `?weather=night&moon=${encodeURIComponent(iso)}` })
  expect(preview('2026-12-17')).toBe(Date.UTC(2026, 11, 17))
  expect(preview('2026-12-18T18:30Z', '127.0.0.1')).toBe(Date.UTC(2026, 11, 18, 18, 30))
  expect(preview('2026-12-18', 'localhost.example')).toBeUndefined()
  for (const bad of ['', '0', '2026-02-31', '2026-12-18T30:00Z']) expect(preview(bad)).toBeUndefined()
})
