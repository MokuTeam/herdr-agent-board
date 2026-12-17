// One readout per person, shared by Team and any cards explicitly linked by this viewer.
import type { Weather } from '../../../src/core/seasons.ts'
import { dateIn } from '../../../src/core/time.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { forecastKey, localClock, type TeamPlace, weatherLabel } from '../models/seasons.ts'
import { holidayAt, useCardPeople, useSeasons } from '../state/SeasonProvider.tsx'

function Sky({ weather }: { weather: Weather }) {
  const t = useT()
  const label = weatherLabel(t, weather)
  return (
    <span className="season-weather" title={label}>
      <svg
        role="img"
        aria-label={label}
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {weather.sky === 'snow' ? (
          <path d="M10 1v18M2 5.5l16 9M2 14.5l16-9M7.5 2.5L10 5l2.5-2.5M7.5 17.5L10 15l2.5 2.5M2 8.5l3.5-1L4.5 4M18 8.5l-3.5-1 1-3.5M2 11.5l3.5 1-1 3.5M18 11.5l-3.5 1 1 3.5" />
        ) : weather.sky === 'rain' ? (
          <path d="M5 12a3.75 3.75 0 010-7.5A5.5 5.5 0 0115.2 6a3 3 0 010 6H5ZM7 15l-1 2m5-2-1.5 4m5.5-4-1 2" />
        ) : weather.sky === 'storm' ? (
          <path d="M6 12H5a3.75 3.75 0 010-7.5A5.5 5.5 0 0115.2 6a3 3 0 010 6H14M11 9l-3.5 5H12l-3 5" />
        ) : weather.sky === 'fog' ? (
          <path d="M4 5h12M1 10h10m3 0h5M4 15h12" />
        ) : weather.sky === 'wind' ? (
          <path d="M2 7h7a2.5 2.5 0 1 0-2.5-2.5M4 10.5h12a2.5 2.5 0 1 0-2.5-2.5M2 14h8a2 2 0 1 1-2 2" />
        ) : weather.sky === 'partly' || weather.sky === 'overcast' ? (
          <>
            {weather.sky === 'partly' && <path d="M3.5 9A3.5 3.5 0 0 1 9 5M5 1v1M1 4l1 1M9 2l-.5 1" />}
            <path d="M5 16a3.5 3.5 0 0 1 0-7 5.4 5.4 0 0 1 10.3 1 3 3 0 0 1 0 6Z" />
          </>
        ) : weather.day ? (
          <>
            <circle cx="10" cy="10" r="4" />
            <path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6L5 5m10 10 1.4 1.4M3.6 16.4 5 15M15 5l1.4-1.4" />
          </>
        ) : (
          <path d="M17.5 12A8 8 0 018 2.5a8 8 0 109.5 9.5Z" />
        )}
      </svg>
      {Math.round(weather.temperature)}°C
    </span>
  )
}

export function LocalConditions() {
  const data = useSeasons()
  const t = useT()
  const { home, weather } = data.settings
  if (!home) return null
  const current = weather && data.forecasts.get(forecastKey(home))
  const holiday = holidayAt(data, home)
  if (!holiday && !current) return null
  const name = holiday && dateIn(data.now, home.zone).endsWith('-01-01') ? t('season.newYear') : holiday
  return (
    <div className="season-here" title={[home.label || home.zone, holiday].filter(Boolean).join(' · ')}>
      {current && <Sky weather={current} />}
      {holiday && <span className="season-holiday">✦ {name}</span>}
    </div>
  )
}

function Clock({ person, card = false }: { person: TeamPlace; card?: boolean }) {
  const data = useSeasons()
  const t = useT()
  const { name, place } = person
  const { text, part } = localClock(data.now, place.zone, t.lang)
  const current = data.settings.weather && data.forecasts.get(forecastKey(place))
  const holiday = holidayAt(data, place)
  return (
    <div
      className={card ? 'season-clock card-meter' : 'season-clock'}
      title={[place.label, place.zone, holiday].filter(Boolean).join(' · ')}
    >
      {card && <span>{name}</span>}
      <span>
        {text} · {t(`season.${part}`)}
      </span>
      {current && <Sky weather={current} />}
      {holiday && <span className="season-holiday">✦ {t('season.holiday', { name: holiday })}</span>}
    </div>
  )
}

export function PeerConditions({ peer }: { peer: string }) {
  const person = useSeasons().settings.people.find(p => p.peer === peer)
  return person ? <Clock person={person} /> : null
}

export function CardConditions({ cardKey }: { cardKey: string }) {
  const people = useCardPeople(cardKey)
  return people?.map(p => <Clock card key={p.peer} person={p} />) ?? null
}
