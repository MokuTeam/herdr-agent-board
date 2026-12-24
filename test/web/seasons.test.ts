import { describe, expect, test } from 'bun:test'
import type { Place, Weather } from '../../src/core/seasons.ts'
import { SeasonClock } from '../../web/src/models/season-clock.ts'
import { LIGHT_AFTER, SLOW_REST_MS, viewScale } from '../../web/src/models/season-pace.ts'
import { particleCount, SeasonParticles } from '../../web/src/models/season-particles.ts'
import {
  crosswind,
  defaults,
  forecastKey,
  localClock,
  previewWeather,
  sceneAt,
  seasonAt,
  seasonSettings,
  skyScene,
} from '../../web/src/models/seasons.ts'
import {
  createSnowWorld,
  MAX_ROWS,
  SCALE,
  snowBandHeight,
  snowBandTop,
  stepSnow,
  TILE,
} from '../../web/src/models/snow.ts'

const north: Place = { label: 'Berlin', zone: 'Europe/Berlin', point: { lat: 52.52, lon: 13.41 }, country: 'DE' }
const south: Place = { label: 'Sydney', zone: 'Australia/Sydney', point: { lat: -33.87, lon: 151.21 }, country: 'AU' }

describe('viewer settings and local date (#1223)', () => {
  test('same instant, different local months. Southern seasons are shifted by six months', () => {
    const boundary = Date.parse('2026-11-30T18:30Z')
    expect(seasonAt(boundary, north)).toBe('autumn')
    expect(seasonAt(boundary, south)).toBe('summer')
    expect([0, 2, 5, 8, 11].map(m => seasonAt(Date.UTC(2026, m, 10), north))).toEqual([
      'winter',
      'spring',
      'summer',
      'autumn',
      'winter',
    ])
    expect([0, 2, 5, 8, 11].map(m => seasonAt(Date.UTC(2026, m, 10), south))).toEqual([
      'summer',
      'autumn',
      'winter',
      'spring',
      'summer',
    ])
  })
  test('legacy choices, invalid settings and corrupted data never turn on a provider by default', () => {
    expect(seasonSettings(null, null)).toEqual(defaults)
    expect(seasonSettings(null, '0').choice).toBe('off')
    expect(seasonSettings(null, '1').choice).toBe('winter')
    expect(seasonSettings('oops', '1').choice).toBe('winter')
    expect(
      seasonSettings(
        JSON.stringify({
          choice: 'storm',
          weather: 'yes',
          holidays: 1,
          home: { ...north, zone: 'bad' },
          people: [{ place: north }],
        }),
        null,
      ),
    ).toEqual(defaults)
    expect(seasonSettings(JSON.stringify({ choice: 'autumn', home: south }), '0')).toEqual({
      ...defaults,
      home: south,
      choice: 'autumn',
    })
  })
  test('live precipitation, a dry sky, offline fallback and the master switch', () => {
    const now = Date.UTC(2026, 11, 12)
    const weather: Weather = { sky: 'rain', intensity: 0.9, temperature: 3, day: true }
    const prefs = { ...defaults, home: south, weather: true }
    expect(sceneAt(prefs, now, weather)).toBe('spring')
    expect(sceneAt(prefs, now, { ...weather, sky: 'snow' })).toBe('winter')
    expect(sceneAt(prefs, now, { ...weather, sky: 'clear' })).toBe('day')
    expect(sceneAt(prefs, now)).toBe('summer')
    expect(sceneAt({ ...prefs, choice: 'off' }, now, weather)).toBeNull()
    expect(sceneAt({ ...prefs, choice: 'autumn' }, now)).toBe('autumn')
    expect(sceneAt({ ...prefs, weather: false, choice: 'autumn' }, now, weather)).toBe('autumn')
  })
  test('dry freezing air or surviving snow keeps winter on the board without precipitation (#1260)', () => {
    const now = Date.UTC(2026, 11, 12)
    const prefs = { ...defaults, home: north, weather: true }
    const dry: Weather = { sky: 'clear', day: true, temperature: -5, intensity: 0 }
    expect(sceneAt(prefs, now, dry)).toBe('winter')
    expect(sceneAt(prefs, now, { ...dry, temperature: 0, snowDepthCm: 0 })).toBe('winter')
    expect(sceneAt(prefs, now, { ...dry, temperature: 2, snowDepthCm: 6 })).toBe('winter')
    expect(sceneAt(prefs, now, { ...dry, temperature: 0.3, snowDepthCm: 0 })).toBe('day')
    expect(sceneAt({ ...prefs, choice: 'off' }, now, dry)).toBeNull()
    expect(sceneAt({ ...prefs, weather: false, choice: 'summer' }, now, dry)).toBe('summer')
  })
  test('live skies, still winter backdrops, Off and local previews (#1320)', () => {
    const live = { ...defaults, weather: true }
    const preview = (sky: string, hostname = 'localhost') => previewWeather({ hostname, search: `?weather=${sky}` })
    for (const kind of ['day', 'night', 'partly', 'overcast', 'fog', 'wind', 'storm'] as const) {
      const weather = preview(kind)
      if (!weather) throw new Error(kind)
      expect(sceneAt(live, 0, weather)).toBe(kind)
      expect(sceneAt({ ...live, choice: 'off' }, 0, weather)).toBeNull()
      expect(sceneAt({ ...defaults, choice: 'summer' }, 0, weather)).toBe('summer')
      const cold = { ...weather, snowDepthCm: 3 }
      expect(sceneAt(live, 0, cold)).toBe(kind === 'storm' ? 'storm' : 'winter')
      expect(skyScene(cold)).toBe(kind)
    }
    expect(preview('other')).toBeUndefined()
    expect(preview('wind', 'example.com')).toBeUndefined()
  })
  test('a forecast uses coarse coordinates even if a stored fix has extra digits', () => {
    expect(forecastKey({ ...north, point: { lat: 52.52413, lon: 13.41182 } })).toBe('52.52,13.41')
  })
  test('peer clocks use Calendar time zones, including DST jumps and non-hour offsets', () => {
    const before = Date.parse('2026-03-29T00:59Z')
    expect(localClock(before, north.zone, 'en')).toEqual({ text: '01:59', part: 'night' })
    expect(localClock(before + 60_000, north.zone, 'ru')).toEqual({ text: '03:00', part: 'night' })
    expect(localClock(Date.UTC(2026, 11, 1, 14), 'Asia/Kathmandu', 'ru')).toEqual({ text: '19:45', part: 'evening' })
  })
})

describe('season engine frame budget (#1215, #1216)', () => {
  test('30 paintings per second at common display refresh rates, no burst to catch up after a stall', () => {
    for (const hz of [60, 75, 90, 120, 144, 165]) {
      const clock = new SeasonClock()
      let paints = 0
      for (let i = 0; i < 10 * hz; i++) {
        clock.frame(1000 + (i * 1000) / hz, 0, 0, false, true)
        if (clock.due) paints++
      }
      expect(paints).toBe(300)
      clock.frame(12_000, 0, 0, false, true)
      expect(clock.due).toBe(true)
      clock.frame(12_001, 0, 0, false, true)
      expect(clock.due).toBe(false)
    }
  })
  test('a late callback yields one paint to the board, without starving the next or skipping frame samples', () => {
    const clock = new SeasonClock()
    clock.frame(1000, 0, 0, false, true, 0)
    expect(clock.due).toBe(true)
    clock.frame(1100, 0, 0, false, true, 50)
    expect(clock.due).toBe(false)
    clock.frame(1180, 0, 0, false, true, 60)
    expect(clock.due).toBe(true)
    expect(clock.gap).toBe(80)
    clock.frame(1196, 0, 0, false, true, 0)
    expect(clock.due).toBe(false)
    clock.frame(1213, 0, 0, false, true, 0)
    expect(clock.due).toBe(true)
  })
  test('do not count a rebuild, a gesture or the first 10 seconds. Retry after five minutes, never override a manual preference', () => {
    const clock = new SeasonClock()
    let t = 10
    const frame = (light = false, auto = true, y = 0) => {
      t += 55
      return clock.frame(t, 0, y, light, auto)
    }
    for (let i = 0; i < 180; i++) expect(frame()).toBeUndefined()
    clock.resume()
    for (let i = 0; i < 180; i++) expect(frame()).toBeUndefined()
    for (let i = 1; i < 110; i++) expect(frame(false, true, i)).toBeUndefined()
    for (let i = 0; i < 80; i++) {
      clock.rebuilt()
      expect(frame()).toBeUndefined()
      expect(frame()).toBeUndefined()
    }
    for (let i = 0; i < LIGHT_AFTER; i++) expect(frame()).toBeUndefined()
    expect(frame()).toBe('light')
    t += SLOW_REST_MS - 100
    expect(frame(true)).toBeUndefined()
    expect(frame(true)).toBe('retry')
    for (let i = 0; i < 220; i++) expect(frame(false, false)).toBeUndefined()
  })
  test('delayed touch scroll frames cannot put a phone to sleep even between position updates', () => {
    const clock = new SeasonClock()
    let t = 10
    clock.frame(t, 0, 0, true, true)
    t += 10_000
    for (let i = 0; i < 110; i++) {
      t += 60
      clock.gesture(t)
      expect(clock.frame(t, 0, 0, true, true)).toBeUndefined()
      expect(clock.scrolling).toBe(true)
      t += 220
      expect(clock.frame(t, 0, 0, true, true)).toBeUndefined()
      expect(clock.scrolling).toBe(false)
    }
  })

  test('limit raster memory independently of device scale and keep a full viewport of whole heap tiles', () => {
    for (const [w, h] of [
      [320, 568],
      [390, 844],
      [1920, 937],
      [3840, 2160],
    ] as const) {
      const size = snowBandHeight(w, h)
      expect(size % (TILE * SCALE)).toBe(0)
      expect(size).toBeGreaterThan(h)
      expect(size).toBeLessThanOrEqual(MAX_ROWS * SCALE)
      expect(w * h * viewScale(3, false, w, h) ** 2).toBeLessThanOrEqual(3_200_001)
      expect(w * h * viewScale(3, true, w, h) ** 2).toBeLessThanOrEqual(1_800_001)
      const height = 12000
      let top = 0
      for (const y of [0, 177, 1200, 3600, 8200, height - h, 2400, 0]) {
        top = snowBandTop(top, y, h, size, height)
        expect(top % (TILE * SCALE)).toBe(0)
        expect(top).toBeLessThanOrEqual(y)
        expect(top + size).toBeGreaterThanOrEqual(y + h)
        expect(snowBandTop(top, y + 1, h, size, height)).toBe(top)
      }
      expect(snowBandTop(800, 0, h, size, h)).toBe(0)
    }
  })
})

describe('season particles', () => {
  test('wind from the west carries drops and flakes east. Rain trails follow the same slope as the drops', () => {
    const motion = (from: number, speed: number) => {
      const wind = crosswind({ from, speed })
      const rain = new SeasonParticles('spring', () => 0.5)
      rain.crosswind = wind
      rain.resize(600, 400, false, 1)
      const snow = createSnowWorld(600, 400, { rand: () => 0.5 })
      snow.crosswind = wind
      rain.step(0.04, 0, 0, 400)
      stepSnow(snow, 0.04, () => 0.5)
      const drop = rain.particles[0]
      const flake = snow.flakes[0]
      if (!drop || !flake) throw new Error('Missing precipitation')
      expect(drop.x - 300).toBeCloseTo(-rain.rainSlope * (drop.y - 200))
      return [drop.x, flake.x] as const
    }
    const west = motion(270, 60)
    const east = motion(90, 60)
    const breeze = motion(270, 20)
    for (const i of [0, 1] as const) {
      expect(west[i]).toBeGreaterThan(breeze[i])
      expect(breeze[i]).toBeGreaterThan(300)
      expect(east[i]).toBeLessThan(300)
    }
    expect(motion(0, 60)[0]).toBe(300)
    expect(crosswind(undefined)).toBeUndefined()
  })
  test('light mode and weaker rain reduce particle counts. No new pool on a repeated resize', () => {
    for (const sky of ['spring', 'summer', 'autumn'] as const) {
      const world = new SeasonParticles(sky)
      world.resize(1920, 1080, false, 1)
      const count = world.particles.length
      const first = world.particles[0]
      world.resize(1920, 1080, true, 1)
      expect(world.particles.length).toBeLessThan(count)
      expect(world.particles[0]).toBe(first)
    }
    expect(particleCount('spring', 390, 844, true, 0.25)).toBeLessThan(particleCount('spring', 390, 844, true, 1))
  })
  test('rain hits the top of a card in document coordinates and ripples expire in place', () => {
    const rain = new SeasonParticles('spring', () => 0.8)
    rain.resize(400, 600, true, 0.3)
    rain.setEdges([
      { x: 310, right: 500, y: 818 },
      { x: 310, right: 500, y: 720 },
      { x: 10, right: 295, y: 806 },
      { x: 310, right: 500, y: 814 },
    ])
    rain.step(0.04, 30, 320, 2100)
    const hit = rain.splashes[0]
    expect(hit?.y).toBe(813)
    expect(hit?.age).toBe(0)
    expect(rain.particles[0]?.y).toBeLessThan(0)
    for (let i = 0; i < 11; i++) rain.step(0.05, 30, 360, 2100)
    expect(hit?.age).toBeGreaterThanOrEqual(1)
  })
  test('drops in front of a card keep falling and can reach a lower ledge', () => {
    let sample = 0.6
    const rain = new SeasonParticles('spring', () => sample)
    rain.resize(400, 600, true, 0.5)
    rain.setEdges([
      { x: 0, right: 400, y: 365 },
      { x: 0, right: 400, y: 390 },
    ])
    rain.step(0.035, 0, 0, 600)
    expect(rain.splashes.every(s => s.age >= 1)).toBe(true)
    sample = 0.8
    rain.step(0.05, 0, 0, 600)
    expect(rain.splashes[0]?.y).toBe(389)
  })
  test('the autumn frog sweeps the floor and returns home. A smaller viewport never retains a desktop pile', () => {
    const leaves = new SeasonParticles('autumn', () => 0.65)
    leaves.resize(1900, 900, false, 1)
    expect(leaves.leaves.length).toBeGreaterThan(56)
    leaves.resize(390, 844, true, 1)
    expect(leaves.leaves.length).toBeLessThanOrEqual(56)
    leaves.clear()
    leaves.step(0.45, 0, 0, 844)
    expect(leaves.frog).toBeCloseTo(0.5)
    expect(leaves.leaves.some(l => l.flight > 0)).toBe(true)
    for (let i = 0; i < 100; i++) leaves.step(1 / 60, 0, 0, 844)
    expect(leaves.clearing).toBe(false)
    expect(leaves.frog).toBe(1)
    expect(leaves.leaves).toHaveLength(0)
  })
})
