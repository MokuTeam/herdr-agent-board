// Shared contracts for the board's optional, per-browser seasons (#1223).
import { isDate, knownZone } from './time.ts'

export const SEASONS = ['winter', 'spring', 'summer', 'autumn'] as const
export type Season = (typeof SEASONS)[number]
export type SeasonChoice = Season | 'auto' | 'off'
export const WEATHER_MS = 20 * 60_000

export interface Coordinates {
  lat: number
  lon: number
}

/** Team clocks can have just a time zone. A country enables holidays, a point enables weather. */
export interface Place {
  label: string
  zone: string
  country: string
  point?: Coordinates
}

export interface Weather {
  sky: 'snow' | 'rain' | 'clear'
  intensity: number
  temperature: number
  /** Depth on the ground, independent of the precipitation rate. Some models omit it. */
  snowDepthCm?: number
  day: boolean
}

export interface Holiday {
  date: string
  name: string
}

export function isPoint(value: unknown): value is Coordinates {
  if (!value || typeof value !== 'object') return false
  const { lat, lon } = value as Coordinates
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180
}

export function isPlace(value: unknown): value is Place {
  if (!value || typeof value !== 'object') return false
  const { label, zone, country, point } = value as Place
  return (
    typeof label === 'string' &&
    label.length <= 180 &&
    typeof zone === 'string' &&
    knownZone(zone) &&
    typeof country === 'string' &&
    (country === '' || /^[A-Z]{2}$/.test(country)) &&
    (point === undefined || isPoint(point))
  )
}

export function isWeather(value: unknown): value is Weather {
  if (!value || typeof value !== 'object') return false
  const { sky, intensity, temperature, day, snowDepthCm } = value as Weather
  return (
    (sky === 'clear' || sky === 'snow' || sky === 'rain') &&
    typeof day === 'boolean' &&
    Number.isFinite(temperature) &&
    (snowDepthCm === undefined || (Number.isFinite(snowDepthCm) && snowDepthCm >= 0)) &&
    Number.isFinite(intensity) &&
    intensity >= 0 &&
    intensity <= 1
  )
}

export function isHoliday(value: unknown): value is Holiday {
  if (!value || typeof value !== 'object') return false
  const { date, name } = value as Holiday
  return typeof date === 'string' && isDate(date) && typeof name === 'string' && name.length > 0 && name.length <= 160
}

/** A coarse location is enough for a forecast. Never send or store a GPS fix at full precision. */
export function pointAt(lat: number, lon: number): Coordinates {
  return { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 }
}
