// Optional lookups are tested with local responses only. One service instance per board.
import { describe, expect, test } from 'bun:test'
import { isWeather, WEATHER_MS } from '../../src/core/seasons.ts'
import { dispatch } from '../../src/server/http.ts'
import { seasonsRoute } from '../../src/server/routes/seasons.ts'
import { currentWeather, SNOW_WET_BULB_MAX, seasonService } from '../../src/services/seasons.ts'

const dry = { weather_code: 0, temperature_2m: 3.2, precipitation: 0, snowfall: 0, is_day: 1, interval: 900 }
const weather = { op: 'weather', point: { lat: 52.52027, lon: 13.40703 } }
const city = { op: 'cities', query: '  Берлин  ', lang: 'ru' }

describe('season providers (#1223)', () => {
  test('city search is explicit, bounded and language aware. Unknown time zones and invalid locations are dropped', async () => {
    const sent: string[] = []
    const berlin = {
      name: 'Берлин',
      admin1: 'Берлин',
      timezone: 'Europe/Berlin',
      country_code: 'DE',
      country: 'Германия',
      latitude: 52.5202,
      longitude: 13.4074,
    }
    const read = seasonService(async (url, opts) => {
      sent.push(url.href)
      expect(opts.redirect).toBe('error')
      expect(opts.signal).toBeInstanceOf(AbortSignal)
      return Response.json({
        results: [
          null,
          berlin,
          { ...berlin, timezone: 'not/a/zone' },
          { ...berlin, longitude: 210 },
          { ...berlin, country_code: 2 },
        ],
      })
    })
    for (const bad of [
      { op: 'cities', query: ' ' },
      { op: 'cities', query: 'x'.repeat(91) },
      { op: 'weather', point: { lat: 91, lon: 0 } },
      { op: 'weather', point: { lat: '0', lon: 1 } },
      { op: 'weather', point: { lat: 0, lon: Number.NaN } },
      { op: 'holidays', country: 'ZZZ', year: 2026 },
      { op: 'holidays', country: 'US', year: 2026.5 },
      { op: 'holidays', country: 'DE', year: '2026' },
      { op: 'bad' },
    ])
      expect(read(bad)).toBeNull()
    expect(sent).toHaveLength(0)
    const result = await read(city)
    expect(result).toEqual({
      cities: [{ label: 'Берлин, Германия', zone: 'Europe/Berlin', country: 'DE', point: { lat: 52.52, lon: 13.41 } }],
    })
    await read({ ...city, query: 'Берлин' })
    expect(sent).toHaveLength(1)
    const url = new URL(sent[0] ?? '')
    expect(url.origin).toBe('https://geocoding-api.open-meteo.com')
    expect(url.searchParams.get('name')).toBe('Берлин')
    expect(url.searchParams.get('language')).toBe('ru')
  })

  test('the same rounded coordinates share one forecast in flight and for twenty minutes', async () => {
    const sent: URL[] = []
    let now = 1
    const read = seasonService(
      async url => {
        sent.push(url)
        return Response.json({ current: dry })
      },
      () => now,
    )
    const first = read({ ...weather, peer: 'not-for-the-provider' })
    expect(read({ op: 'weather', point: { lat: 52.52, lon: 13.41 } })).toBe(first)
    expect(await first).toEqual({ weather: { sky: 'clear', temperature: 3.2, intensity: 0, day: true } })
    expect(sent[0]?.origin).toBe('https://api.open-meteo.com')
    const fields = sent[0]?.searchParams.get('current')?.split(',')
    for (const name of ['snow_depth', 'wind_speed_10m', 'wind_direction_10m', 'wet_bulb_temperature_2m'])
      expect(fields).toContain(name)
    expect(sent[0]?.searchParams.get('longitude')).toBe('13.41')
    expect(sent[0]?.searchParams.get('latitude')).toBe('52.52')
    expect(sent[0]?.href).not.toContain('peer')
    now = WEATHER_MS
    await read(weather)
    expect(sent.length).toBe(1)
    now++
    await read(weather)
    expect(sent.length).toBe(2)
  })

  test('dry frost and ground snow are independent from precipitation (#1260)', () => {
    const observation = { ...dry, temperature_2m: -16.4, snow_depth: 0.16 }
    const current = currentWeather({ current: observation })
    expect(current).toMatchObject({ sky: 'clear', intensity: 0, snowDepthCm: 16 })
    expect(isWeather(current)).toBe(true)
    expect(currentWeather({ current: { ...dry, snow_depth: 0 } }).snowDepthCm).toBe(0)
    for (const value of [null, '0.16', -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const weather = currentWeather({ current: { ...dry, snow_depth: value } })
      expect(weather.snowDepthCm).toBeUndefined()
      expect(isWeather(weather)).toBe(true)
      expect(isWeather({ ...current, snowDepthCm: value })).toBe(false)
    }
    // Rounding for the temperature badge should never start a frost on the warm side of zero.
    expect(currentWeather({ current: { ...dry, temperature_2m: 0.3 } }).temperature).toBeGreaterThan(0)
  })

  test('current WMO sky and wind share the forecast. Missing or bad wind leaves a usable sky (#1320)', () => {
    const read = (weather_code: number, more = {}) => currentWeather({ current: { ...dry, weather_code, ...more } })
    const windy = { wind_speed_10m: 25, wind_direction_10m: 270 }
    for (const [sky, codes] of [
      ['clear', [0, 1]],
      ['partly', [2]],
      ['overcast', [3]],
      ['fog', [45, 48]],
      ['storm', [95, 96, 97, 99]],
      ['rain', [51, 56, 61, 67, 82]],
      ['snow', [71, 77, 85, 86]],
    ] as const) {
      for (const code of codes) {
        const result = read(code, { is_day: 0 })
        expect(result.sky).toBe(sky)
        expect(result.day).toBe(false)
        expect(result.intensity > 0).toBe(['rain', 'snow', 'storm'].includes(sky))
        expect(isWeather(result)).toBe(true)
        const gust = read(code, windy)
        expect(gust.sky).toBe(sky === 'clear' ? 'wind' : sky)
        expect(gust.wind).toEqual({ speed: 25, from: 270 })
        expect(isWeather(gust)).toBe(true)
      }
    }
    expect(read(0, { ...windy, wind_speed_10m: 24.9 }).sky).toBe('clear')
    expect(read(95, { snowfall: 1 }).sky).toBe('snow')
    expect(read(2, { precipitation: 0.1 }).sky).toBe('rain')
    for (const [speed, from] of [
      [-1, 0],
      [Infinity, 90],
      [30, null],
      [3, 361],
      [2, -1],
      [1, '2'],
    ]) {
      const current = read(3, { wind_speed_10m: speed, wind_direction_10m: from })
      expect(current.wind).toBeUndefined()
      expect(isWeather({ ...current, wind: { speed, from } })).toBe(false)
    }
    expect(isWeather({ ...read(0), sky: 'unknown' })).toBe(false)
  })

  test('the same amount over a shorter interval is stronger. Snow wins over rain, rounded precipitation still has a WMO code', () => {
    const sky = (values: object) => currentWeather({ current: { ...dry, ...values } })
    expect(sky({ weather_code: 61 }).sky).toBe('rain')
    expect(sky({ weather_code: 85 }).sky).toBe('snow')
    expect(sky({ is_day: 0, temperature_2m: -1.8, snowfall: 2, precipitation: 1 })).toEqual({
      sky: 'snow',
      temperature: -1.8,
      intensity: 1,
      day: false,
    })
    expect(sky({ precipitation: 0.2 }).intensity).toBeGreaterThan(sky({ precipitation: 0.2, interval: 3600 }).intensity)
    for (const bad of [
      { weather_code: 180 },
      { precipitation: -1 },
      { temperature_2m: null },
      { snowfall: -2 },
      { is_day: '1' },
    ])
      expect(() => sky(bad)).toThrow()
  })

  test('rain and drizzle are snow when the wet-bulb temperature is low, everything else keeps its meaning (#1325)', () => {
    const read = (values: object) => currentWeather({ current: { ...dry, ...values } })
    const cold = SNOW_WET_BULB_MAX
    const warm = SNOW_WET_BULB_MAX + 0.1
    // The model says rain at +1.4 °C and its wet-bulb temperature is below freezing: the flakes are snow.
    const wet = { weather_code: 61, temperature_2m: 1.4, precipitation: 0.03, snowfall: 0 }
    expect(read(wet).sky).toBe('rain')
    const snowing = read({ ...wet, wet_bulb_temperature_2m: -0.5 })
    expect(snowing).toMatchObject({ sky: 'snow', temperature: 1.4, day: true })
    expect(snowing.intensity).toBeGreaterThan(0)
    expect(isWeather(snowing)).toBe(true)
    // Only the sky and its strength change. Air temperature and the depth on the ground stay as the provider gave them.
    expect(snowing.snowDepthCm).toBeUndefined()
    expect(read({ ...wet, wet_bulb_temperature_2m: -0.5, snow_depth: 0 }).snowDepthCm).toBe(0)
    expect(read({ ...wet, wet_bulb_temperature_2m: -0.5, snow_depth: 0.04 }).snowDepthCm).toBe(4)
    // Above the limit rain stays rain, +1 °C included: there the METAR reports at 51 airports say rain far more often.
    expect(read({ ...wet, wet_bulb_temperature_2m: 1 }).sky).toBe('rain')
    for (const code of [51, 53, 55, 61, 63, 65, 80, 81, 82]) {
      expect(read({ weather_code: code, wet_bulb_temperature_2m: cold }).sky).toBe('snow')
      expect(read({ weather_code: code, wet_bulb_temperature_2m: -4 }).sky).toBe('snow')
      expect(read({ weather_code: code, wet_bulb_temperature_2m: warm }).sky).toBe('rain')
    }
    // Freezing rain and thunderstorms keep their meaning at any wet-bulb temperature.
    for (const code of [56, 57, 66, 67])
      expect(read({ weather_code: code, wet_bulb_temperature_2m: -4 }).sky).toBe('rain')
    for (const code of [95, 96, 99]) expect(read({ weather_code: code, wet_bulb_temperature_2m: -4 }).sky).toBe('storm')
    // Something has to fall: a dry or cloudy sky stays dry, and a measured amount under a quiet code counts as falling.
    for (const code of [0, 2, 3, 45])
      expect(read({ weather_code: code, wet_bulb_temperature_2m: -4 }).intensity).toBe(0)
    expect(read({ weather_code: 3, precipitation: 0.2, wet_bulb_temperature_2m: -1 }).sky).toBe('snow')
    expect(read({ weather_code: 3, precipitation: 0.2, wet_bulb_temperature_2m: 1 }).sky).toBe('rain')
    // A field that is missing or unusable leaves the sky as it was.
    for (const bad of [undefined, null, '0', Number.NaN, Number.NEGATIVE_INFINITY])
      expect(read({ ...wet, wet_bulb_temperature_2m: bad })).toEqual(read(wet))
    // Warm air, and snow the provider already reports, come out as before for every code.
    for (let code = 0; code <= 99; code++) {
      expect(read({ weather_code: code, wet_bulb_temperature_2m: 12 })).toEqual(read({ weather_code: code }))
      if ((code >= 71 && code <= 77) || code === 85 || code === 86)
        expect(read({ weather_code: code, wet_bulb_temperature_2m: -3 })).toEqual(read({ weather_code: code }))
    }
  })

  test('snow made by the wet-bulb rule is as strong as snow the provider reports with the same precipitation (#1325)', () => {
    const read = (values: object) => currentWeather({ current: { ...dry, wet_bulb_temperature_2m: -1, ...values } })
    // snowfall is 0 when the model only rounds the snow into its precipitation sum.
    for (const precipitation of [0, 0.03, 0.4, 2]) {
      const rule = read({ weather_code: 63, precipitation, snowfall: 0 })
      const own = read({ weather_code: 73, precipitation, snowfall: 0 })
      expect(rule.sky).toBe('snow')
      expect(rule.intensity).toBe(own.intensity)
      expect(rule.intensity).toBeGreaterThan(0)
    }
  })

  test('only nationwide public holidays, for the requested country and year, are marked as days off', async () => {
    const entry = {
      countryCode: 'DE',
      global: true,
      date: '2026-01-01',
      name: 'New Year',
      localName: 'Neujahr',
      types: ['Public'],
    }
    const read = seasonService(async url => {
      expect(url.href).toBe('https://date.nager.at/api/v3/PublicHolidays/2026/DE')
      return Response.json([
        entry,
        { ...entry, global: false },
        { ...entry, countryCode: 'US' },
        { ...entry, types: ['Bank'] },
        { ...entry, date: '2027-01-01' },
        { ...entry, date: '2026-02-29' },
      ])
    })
    expect(await read({ op: 'holidays', year: 2026, country: 'DE' })).toEqual({
      holidays: [{ date: '2026-01-01', name: 'Neujahr' }],
    })
  })

  test('the POST has the board guards. Provider failures are short lived and never echo the request', async () => {
    let now = 0
    let count = 0
    const route = seasonsRoute(
      seasonService(
        async () => {
          count++
          if (count === 1) throw new Error('provider detail')
          if (count === 2) return Response.json({ current: {} })
          return Response.json({ current: dry })
        },
        () => now,
      ),
    )
    const url = new URL('http://127.0.0.1:12422/api/seasons')
    function post(body: unknown, headers: Record<string, string> = { 'x-board': '1' }) {
      return dispatch(
        [route],
        new Request(url, { method: 'POST', headers, body: JSON.stringify(body) }),
        url,
        url.pathname,
        { port: 12422, stale: () => false, token: '' },
      )
    }
    expect((await post(weather, {})).status).toBe(403)
    expect((await post(weather, { 'x-board': '1', origin: 'https://example.com' })).status).toBe(403)
    expect((await post({})).status).toBe(400)
    expect(count).toBe(0)
    const failed = await post(weather)
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({ ok: false })
    expect((await post(weather)).status).toBe(503)
    expect(count).toBe(1)
    now += 31_000
    expect((await post(weather)).status).toBe(503)
    now += 31_000
    const good = await post(weather)
    expect(good.status).toBe(200)
    expect(good.headers.get('cache-control')).toBe('no-store')
    expect(count).toBe(3)
  })
})
