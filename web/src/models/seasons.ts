// Seasons are local to each viewer. A saved winter preference predating #1223 must not start
// other effects or quietly enable a lookup.
import {
  isPlace,
  type Place,
  pointAt,
  SEASONS,
  type Season,
  type SeasonChoice,
  type Weather,
} from '../../../src/core/seasons.ts'
import { clockIn, dateIn } from '../../../src/core/time.ts'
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

/** Weather takes precedence over the seasonal backdrop. On a dry day there's no precipitation. */
export function sceneAt(settings: SeasonSettings, now: number, weather?: Weather): Season | null {
  const { choice, home } = settings
  if (choice === 'off') return null
  if (settings.weather && weather) return weather.sky === 'snow' ? 'winter' : weather.sky === 'rain' ? 'spring' : null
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
