// Seasons are local to each viewer. A saved winter preference predating #1223 must not start
// other effects or quietly enable a lookup.
import {
  isPlace,
  isWeather,
  type Place,
  pointAt,
  SEASONS,
  type Season,
  type SeasonChoice,
  type Weather,
} from '../../../src/core/seasons.ts'
import { clockIn, dateIn, isDate } from '../../../src/core/time.ts'
import type { Translator } from '../../../src/core/types.ts'
import { formatGutterClock } from './calendar-zones.ts'

export interface TeamPlace {
  peer: string
  name: string
  place: Place
  cards: string[]
}

export interface SeasonSettings {
  choice: SeasonChoice
  weather: boolean
  holidays: boolean
  home: Place | null
  people: TeamPlace[]
}

export const SEASONS_KEY = 'board.seasons'
export const defaults: SeasonSettings = { choice: 'auto', weather: false, holidays: false, home: null, people: [] }

function teamPlace(v: unknown): v is TeamPlace {
  if (!v || typeof v !== 'object') return false
  const { peer, name, place, cards } = v as TeamPlace
  return (
    typeof peer === 'string' &&
    !!peer &&
    typeof name === 'string' &&
    isPlace(place) &&
    Array.isArray(cards) &&
    cards.every(c => typeof c === 'string')
  )
}

export function seasonSettings(raw: string | null, oldSnow: string | null): SeasonSettings {
  const choice = oldSnow === '0' ? 'off' : oldSnow === '1' ? 'winter' : 'auto'
  try {
    const s = JSON.parse(raw || '{}')
    return {
      choice: s.choice === 'auto' || s.choice === 'off' || SEASONS.includes(s.choice) ? s.choice : choice,
      weather: s.weather === true,
      holidays: s.holidays === true,
      home: isPlace(s.home) ? s.home : null,
      people: Array.isArray(s.people) ? s.people.filter(teamPlace) : [],
    }
  } catch {
    return { ...defaults, choice }
  }
}

export function seasonAt(now: number, home: Place | null): Season {
  const month = home ? Number(dateIn(now, home.zone).slice(5, 7)) : new Date(now).getMonth() + 1
  return SEASONS[(Math.floor(month / 3) + ((home?.point?.lat ?? 0) < 0 ? 2 : 0)) % 4] ?? 'winter'
}

export function weatherLabel(t: Translator, weather: Weather): string {
  const dryFrost = weather.sky === 'clear' && weather.temperature <= 0
  const sky = t(dryFrost ? 'season.frost' : `season.${weather.sky}`)
  return weather.snowDepthCm ? t('season.groundSnow', { sky, cm: weather.snowDepthCm }) : sky
}

export type SkyScene = Exclude<Weather['sky'], 'rain' | 'snow' | 'clear'> | 'day' | 'night'

export function skyScene(weather: Weather): SkyScene | null {
  if (weather.sky === 'snow' || weather.sky === 'rain') return null
  if (weather.sky === 'clear') return weather.day ? 'day' : 'night'
  return weather.sky
}

/** Meteorological bearings point upwind. Only the east-west component tilts precipitation. */
export function crosswind(wind: Weather['wind']): number | undefined {
  if (!wind) return undefined
  return -Math.sin((wind.from * Math.PI) / 180) * Math.min(1, wind.speed / 60)
}

type PreviewLocation = Pick<Location, 'hostname' | 'search'>

function previewParam({ hostname, search }: PreviewLocation, key: string) {
  if (!search || (hostname !== 'localhost' && hostname !== '127.0.0.1')) return
  return new URLSearchParams(search).get(key)
}

/** ?weather=night&moon=2026-12-18T18:30Z changes only the Moon's clock. */
export function previewMoon(location: PreviewLocation) {
  const iso = previewParam(location, 'moon')
  if (!iso || !isDate(iso.slice(0, 10)) || (iso.length > 10 && iso[10] !== 'T')) return
  const time = Date.parse(iso)
  return Number.isFinite(time) ? time : undefined
}

/** A loopback-only review like ?icicles=age. Never saves a place or starts a lookup. */
export function previewWeather(location: PreviewLocation): Weather | undefined {
  const kind = previewParam(location, 'weather')
  if (!kind) return
  const weather = {
    sky: kind === 'day' || kind === 'night' ? 'clear' : kind,
    temperature: kind === 'snow' ? -3 : 16,
    day: kind !== 'night',
    intensity: kind === 'storm' || kind === 'rain' || kind === 'snow' ? 0.72 : 0,
    wind: { speed: kind === 'wind' ? 42 : 18, from: 255 },
  }
  return isWeather(weather) ? weather : undefined
}

/** The ground can still be frozen or covered in snow under a dry sky. */
export function sceneAt(settings: SeasonSettings, now: number, weather?: Weather): Season | SkyScene | null {
  const { choice, home } = settings
  if (choice === 'off') return null
  if (settings.weather && weather) {
    if (weather.sky === 'rain') return 'spring'
    if (weather.sky === 'storm') return 'storm'
    if (weather.sky === 'snow' || weather.temperature <= 0 || weather.snowDepthCm) return 'winter'
    return skyScene(weather)
  }
  return choice === 'auto' ? seasonAt(now, home) : choice
}

export function localClock(now: number, zone: string, lang: string) {
  const [hour, minute] = clockIn(now, zone)
  const part = hour < 6 || hour >= 22 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'day' : 'evening'
  return { part, text: formatGutterClock(hour, minute, lang, 'h23') }
}

export function forecastKey(place: Place | null): string {
  if (!place?.point) return ''
  const { lat, lon } = pointAt(place.point.lat, place.point.lon)
  return `${lat},${lon}`
}
