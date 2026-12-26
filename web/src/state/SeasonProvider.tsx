// Local settings and one subscription per *place*, shared by cards, Team, Calendar and the
// effects layer. Only the requested coordinates or country travel to the board, never a peer id.
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  type Holiday,
  isHoliday,
  isPlace,
  isWeather,
  type Place,
  WEATHER_MS,
  type Weather,
} from '../../../src/core/seasons.ts'
import { dateIn } from '../../../src/core/time.ts'
import { postJson } from '../api/client.ts'
import { useMinute } from '../hooks/useMinute.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import {
  defaults,
  forecastKey,
  SEASONS_KEY,
  type SeasonSettings,
  seasonSettings,
  type TeamPlace,
} from '../models/seasons.ts'
import { offersTeam } from '../models/team.ts'
import { SNOW_KEY } from '../models/winter-choice.ts'
import { useBoardContext } from './BoardProvider.tsx'
import { storage } from './storage.ts'

const changed = 'board-seasons-changed'
function subscribe(listener: () => void) {
  const sync = (e: StorageEvent) => {
    if (!e.key || e.key === SEASONS_KEY || e.key === SNOW_KEY) listener()
  }
  window.addEventListener('storage', sync)
  window.addEventListener(changed, listener)
  return () => {
    window.removeEventListener('storage', sync)
    window.removeEventListener(changed, listener)
  }
}
const read = () => storage.read(SEASONS_KEY)
const oldSnow = () => storage.read(SNOW_KEY)
export function useSeasonSettings(): SeasonSettings {
  const raw = useSyncExternalStore(subscribe, read, read)
  const legacy = useSyncExternalStore(subscribe, oldSnow, oldSnow)
  return useMemo(() => seasonSettings(raw, legacy), [raw, legacy])
}

export function changeSeasons(patch: Partial<SeasonSettings>) {
  storage.set(SEASONS_KEY, JSON.stringify({ ...seasonSettings(read(), oldSnow()), ...patch }))
  window.dispatchEvent(new window.Event(changed))
}

async function lookup(body: object, signal: AbortSignal) {
  const res = await postJson('/api/seasons', body, { signal })
  if (!res.ok) throw new Error('Season lookup failed')
  return res.json()
}

export async function findCity(query: string, lang: string, signal: AbortSignal): Promise<Place[]> {
  const { cities } = await lookup({ op: 'cities', query, lang }, signal)
  if (!Array.isArray(cities) || !cities.every(isPlace)) throw new Error('Invalid city list')
  return cities
}

async function forecast(key: string, signal: AbortSignal) {
  const [lat, lon] = key.split(',').map(Number)
  const { weather } = await lookup({ op: 'weather', point: { lat, lon } }, signal)
  if (!isWeather(weather)) throw new Error('Invalid forecast')
  return weather
}

async function holidays(key: string, signal: AbortSignal): Promise<Holiday[]> {
  const [country, year] = key.split('/')
  const { holidays } = await lookup({ op: 'holidays', country, year: Number(year) }, signal)
  if (!Array.isArray(holidays) || !holidays.every(isHoliday)) throw new Error('Invalid holidays')
  return holidays
}

/** Stable across board updates. Drop stale responses after a location change. A hidden tab
 * makes no requests; becoming visible checks freshness instead of polling in the background. */
function useLookups<T>(keys: string[], every: number, load: (key: string, signal: AbortSignal) => Promise<T>) {
  const wanted = [...new Set(keys.filter(Boolean))].sort().join('|')
  const [results, setResults] = useState(() => new Map<string, T | null>())
  useEffect(() => {
    if (!wanted) {
      setResults(prev => (prev.size ? new Map() : prev))
      return
    }
    const list = wanted.split('|')
    let controller = new AbortController()
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let next = 0
    let offline = window.navigator?.onLine === false
    const disconnect = () => {
      offline = true
      controller.abort()
      busy = false
      clearTimeout(timer)
      // Holiday dates are still true without a connection. A live forecast isn't.
      if (every === WEATHER_MS) setResults(new Map(list.map(key => [key, null])))
    }
    const refresh = async () => {
      clearTimeout(timer)
      if (offline || document.hidden || busy) return
      if (Date.now() >= next) {
        const { signal } = controller
        busy = true
        let failed = false
        // A teammate's provider can time out while the viewer's forecast is already here.
        await Promise.all(
          list.map(async key => {
            const value = await load(key, signal).catch(() => null)
            if (signal.aborted) return
            if (value === null) failed = true
            setResults(prev => {
              const updated = new Map<string, T | null>()
              for (const k of list) if (prev.has(k)) updated.set(k, prev.get(k) ?? null)
              return updated.set(key, value)
            })
          }),
        )
        if (signal.aborted) return
        busy = false
        next = Date.now() + (failed ? Math.min(every, 5 * 60_000) : every)
      }
      timer = setTimeout(refresh, Math.max(0, next - Date.now()))
    }
    const reconnect = () => {
      offline = false
      if (controller.signal.aborted) controller = new AbortController()
      next = 0
      void refresh()
    }
    if (offline) disconnect()
    else void refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', reconnect)
    window.addEventListener('offline', disconnect)
    return () => {
      clearTimeout(timer)
      controller.abort()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', reconnect)
      window.removeEventListener('offline', disconnect)
    }
  }, [wanted, every, load])
  return results
}

interface SeasonData {
  settings: SeasonSettings
  now: number
  forecasts: Map<string, Weather | null>
  daysOff: Map<string, Holiday[] | null>
  /** Keys owned by this provider, including requests still in flight. */
  currentYears: string[]
}

const CardPeople = createContext(new Map<string, TeamPlace[]>())
export const useCardPeople = (key: string) => useContext(CardPeople).get(key)

const Context = createContext<SeasonData>({
  settings: defaults,
  now: 0,
  forecasts: new Map(),
  daysOff: new Map(),
  currentYears: [],
})
export const useSeasons = () => useContext(Context)
const DAY_MS = 86_400_000
const placesOf = (s: SeasonSettings) => [s.home, ...s.people.map(p => p.place)].filter((p): p is Place => !!p)

export function SeasonProvider({ children }: { children: ReactNode }) {
  const { data, now: boardTime } = useBoardContext()
  const prefs = useSeasonSettings()
  const team = offersTeam(data)
  const settings = useMemo(() => (team || !prefs.people.length ? prefs : { ...prefs, people: [] }), [prefs, team])
  const minute = useMinute(!!settings.people.length)
  const now = settings.people.length ? minute : Math.floor(boardTime / 60_000) * 60_000
  const byCard = useMemo(() => {
    const map = new Map<string, TeamPlace[]>()
    for (const person of settings.people)
      for (const key of person.cards) map.set(key, [...(map.get(key) ?? []), person])
    return map
  }, [settings.people])
  const places = useMemo(() => placesOf(settings), [settings])
  const forecasts = useLookups(settings.weather ? places.map(forecastKey) : [], WEATHER_MS, forecast)
  const years = useMemo(
    () =>
      settings.holidays
        ? places.filter(p => p.country).map(p => `${p.country}/${dateIn(now, p.zone).slice(0, 4)}`)
        : [],
    [places, now, settings.holidays],
  )
  const daysOff = useLookups(years, DAY_MS, holidays)
  const value = useMemo(
    () => ({ settings, now, forecasts, daysOff, currentYears: years }),
    [settings, now, forecasts, daysOff, years],
  )
  return (
    <Context.Provider value={value}>
      <CardPeople.Provider value={byCard}>{children}</CardPeople.Provider>
    </Context.Provider>
  )
}

export function holidayAt(data: SeasonData, place: Place): string {
  if (!data.settings.holidays || !place.country) return ''
  const date = dateIn(data.now, place.zone)
  return (
    data.daysOff
      .get(`${place.country}/${date.slice(0, 4)}`)
      ?.filter(d => d.date === date)
      .map(d => d.name)
      .join(', ') ?? ''
  )
}

/** Calendar navigation can leave this year, including a week that spans New Year. */
export function useCalendarHolidays(days: readonly string[]) {
  const { settings, daysOff, currentYears } = useSeasons()
  const t = useT()
  const years = [...new Set(days.map(d => d.slice(0, 4)))]
  const keys = settings.holidays
    ? placesOf(settings)
        .filter(p => p.country)
        .flatMap(p => years.map(y => `${p.country}/${y}`))
    : []
  const extra = useLookups(
    keys.filter(k => !currentYears.includes(k)),
    DAY_MS,
    holidays,
  )
  const labels = new Map<string, string>()
  if (settings.holidays) {
    const people = [{ name: t('season.you'), place: settings.home }, ...settings.people]
    for (const { name, place } of people) {
      if (!place?.country) continue
      for (const year of years) {
        const key = `${place.country}/${year}`
        const list = daysOff.get(key) ?? extra.get(key) ?? []
        for (const h of list) {
          const before = labels.get(h.date)
          labels.set(h.date, [before, `${name} · ${h.name}`].filter(Boolean).join(', '))
        }
      }
    }
  }
  return labels
}
