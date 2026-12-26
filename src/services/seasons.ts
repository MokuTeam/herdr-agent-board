// A board shares recent, normalized provider results across tabs. No timers, disk writes or
// external calls until a viewer requests a city, a forecast or a country's public holidays.
import { isRecord } from '../adapters/json-store.ts'
import {
  type Holiday,
  isHoliday,
  isPlace,
  isPoint,
  isWind,
  type Place,
  pointAt,
  WEATHER_MS,
  type Weather,
} from '../core/seasons.ts'

type Fetch = (url: URL, options: RequestInit) => Promise<Response>
const DAY = 86_400_000
const MAX_CACHE = 128
/** Rain and drizzle turn to snow at or below this wet-bulb temperature (°C). Chosen from 2594 METAR
 * reports at 51 airports in 34 countries (#1325): the share of right answers peaks here, 3.6 points
 * above today's. Warmer than this rain is the better guess even when some flakes fall: at +1 °C the
 * board would be wrong more often than it is now. */
export const SNOW_WET_BULB_MAX = -0.2
/** Freezing drizzle and freezing rain: liquid that freezes on the ground, whatever the wet-bulb says. */
const FREEZING = new Set([56, 57, 66, 67])

function cities(raw: unknown): Place[] {
  if (!isRecord(raw)) throw new Error('Invalid city list')
  if (raw.results === undefined) return []
  if (!Array.isArray(raw.results)) throw new Error('Invalid cities')
  const results: Place[] = []
  for (const r of raw.results.slice(0, 8)) {
    if (!isRecord(r) || typeof r.name !== 'string' || !isPoint({ lat: r.latitude, lon: r.longitude })) continue
    const label = [...new Set([r.name, r.admin1, r.country].filter(x => typeof x === 'string' && x))].join(', ')
    const place = {
      label,
      zone: r.timezone,
      country: r.country_code,
      point: pointAt(Number(r.latitude), Number(r.longitude)),
    }
    if (isPlace(place)) results.push(place)
  }
  return results
}

/** Open-Meteo's current values are sums over the reported interval, normally 15 minutes.
 * WMO codes also catch a light shower rounded to zero by the provider. */
export function currentWeather(raw: unknown): Weather {
  const current = isRecord(raw) ? raw.current : null
  if (!isRecord(current)) throw new Error('Missing weather')
  const { weather_code: code, temperature_2m: temp, precipitation, snowfall, is_day: day, interval } = current
  const wetBulb = current.wet_bulb_temperature_2m
  if (
    typeof code !== 'number' ||
    !Number.isInteger(code) ||
    code < 0 ||
    code > 99 ||
    typeof temp !== 'number' ||
    !Number.isFinite(temp) ||
    typeof precipitation !== 'number' ||
    !Number.isFinite(precipitation) ||
    precipitation < 0 ||
    typeof snowfall !== 'number' ||
    !Number.isFinite(snowfall) ||
    snowfall < 0 ||
    (day !== 0 && day !== 1)
  )
    throw new Error('Invalid weather')
  const rain = precipitation > 0 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95
  // Rain or drizzle that falls through air this cold is snow. A thunderstorm and freezing rain keep their
  // meaning, and a missing or bad wet-bulb value changes nothing: the sky is what it was before (#1325).
  const wet =
    rain &&
    code < 95 &&
    !FREEZING.has(code) &&
    typeof wetBulb === 'number' &&
    Number.isFinite(wetBulb) &&
    wetBulb <= SNOW_WET_BULB_MAX
  const snow = snowfall > 0 || (code >= 71 && code <= 77) || code === 85 || code === 86 || wet
  const rate =
    (Math.max(precipitation, snowfall) * 3600) / (typeof interval === 'number' && interval > 0 ? interval : 900)
  const intensity = snow || rain ? Math.min(1, 0.22 + Math.sqrt(rate / (snow ? 4 : 10))) : 0
  const wind = { speed: current.wind_speed_10m, from: current.wind_direction_10m }
  // Keep the reported sky in a breeze. A strong wind gets its own scene on an otherwise clear day.
  let sky: Weather['sky'] = 'clear'
  if (snow) sky = 'snow'
  else if (code >= 95) sky = 'storm'
  else if (rain) sky = 'rain'
  else if (code === 45 || code === 48) sky = 'fog'
  else if (code === 3) sky = 'overcast'
  else if (code === 2) sky = 'partly'
  else if (isWind(wind) && wind.speed >= 25) sky = 'wind'
  // Keep air temperature unrounded until display, so +0.3 °C is still above freezing.
  const weather: Weather = {
    sky,
    temperature: temp,
    intensity,
    day: day === 1,
  }
  if (isWind(wind)) weather.wind = wind
  // Snowfall is a sum in cm over the interval. The existing cover is a depth in metres.
  const depth = current.snow_depth
  if (typeof depth === 'number' && Number.isFinite(depth) && depth >= 0) weather.snowDepthCm = Math.round(depth * 100)
  return weather
}

function publicHolidays(raw: unknown, country: string, year: number): Holiday[] {
  if (!Array.isArray(raw)) throw new Error('Invalid holidays')
  const holidays: Holiday[] = []
  for (const row of raw) {
    // A country alone cannot tell us which regional holidays apply.
    if (
      !isRecord(row) ||
      row.countryCode !== country ||
      row.global !== true ||
      !Array.isArray(row.types) ||
      !row.types.includes('Public')
    )
      continue
    const holiday = { date: row.date, name: row.localName || row.name }
    if (isHoliday(holiday) && holiday.date.startsWith(`${year}-`)) holidays.push(holiday)
  }
  return holidays
}

type Result = { cities: Place[] } | { weather: Weather } | { holidays: Holiday[] }
type Entry = { until: number; pending: Promise<Result> }

export function seasonService(request: Fetch = fetch, now: () => number = Date.now) {
  const cache = new Map<string, Entry>()
  function read(url: URL, ttl: number, parse: (raw: unknown) => Result): Promise<Result> {
    const key = url.href
    const hit = cache.get(key)
    if (hit && hit.until > now()) return hit.pending
    cache.delete(key)
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest) cache.delete(oldest)
    }
    const pending = request(url, { redirect: 'error', signal: AbortSignal.timeout(6500) })
      .then(async res => {
        if (!res.ok) throw new Error('Provider unavailable')
        return parse(await res.json())
      })
      .catch(err => {
        // Avoid a burst of retries from other tabs, but don't cache a transient outage for a day.
        const entry = cache.get(key)
        if (entry?.pending === pending) entry.until = now() + 30_000
        throw err
      })
    cache.set(key, { until: now() + ttl, pending })
    return pending
  }
  return (body: Record<string, unknown>): Promise<Result> | null => {
    if (body.op === 'cities' && typeof body.query === 'string') {
      const query = body.query.trim()
      if (query.length < 2 || query.length > 90) return null
      const url = new URL('https://geocoding-api.open-meteo.com/v1/search')
      url.searchParams.set('name', query)
      url.searchParams.set('language', body.lang === 'ru' ? 'ru' : 'en')
      url.searchParams.set('count', '8')
      return read(url, DAY, raw => ({ cities: cities(raw) }))
    }
    if (body.op === 'weather' && isPoint(body.point)) {
      const point = pointAt(body.point.lat, body.point.lon)
      const url = new URL('https://api.open-meteo.com/v1/forecast')
      url.searchParams.set('latitude', String(point.lat))
      url.searchParams.set('longitude', String(point.lon))
      url.searchParams.set(
        'current',
        'temperature_2m,wet_bulb_temperature_2m,precipitation,snowfall,snow_depth,weather_code,is_day,wind_speed_10m,wind_direction_10m',
      )
      return read(url, WEATHER_MS, raw => ({ weather: currentWeather(raw) }))
    }
    const { country, year } = body
    if (
      body.op === 'holidays' &&
      typeof country === 'string' &&
      /^[A-Z]{2}$/.test(country) &&
      typeof year === 'number' &&
      Number.isInteger(year) &&
      year >= 1970 &&
      year <= 2100
    ) {
      const url = new URL(`https://date.nager.at/api/v3/PublicHolidays/${year}/${country}`)
      return read(url, DAY, raw => ({ holidays: publicHolidays(raw, country, year) }))
    }
    return null
  }
}
