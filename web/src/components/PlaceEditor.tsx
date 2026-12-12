// Shared by Settings (the viewer) and Team (an optional local label for a peer). The closed
// control does not build a time-zone list, load Calendar or ask for geolocation.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { isPoint, type Place, pointAt } from '../../../src/core/seasons.ts'
import { api, isReply } from '../api/client.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { activeExtraZones, allIanaZones, browserZone, type CalZone } from '../models/calendar-zones.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { findCity } from '../state/SeasonProvider.tsx'

interface Props {
  home?: boolean
  value: Place | null
  onChange(next: Place | null): void
  children?: ReactNode
}

export function PlaceEditor(props: Props) {
  const t = useT()
  const [open, setOpen] = useState(false)
  return (
    <details className="season-place" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>
        {t(props.home ? 'season.location' : 'season.local')}
        <span>{props.value?.label || props.value?.zone || t('season.choose')}</span>
      </summary>
      {open && <PlaceFields {...props} />}
    </details>
  )
}

function PlaceFields({ home, value, onChange, children }: Props) {
  const t = useT()
  const calendar = !!useBoardContext().data?.calendar
  const [pinned, setPinned] = useState<CalZone[]>([])
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Place[]>([])
  const [note, setNote] = useState('')
  const [country, setCountry] = useState(value?.country ?? '')
  const current = useRef<AbortController | null>(null)
  const zone = value?.zone ?? ''
  const zones = useMemo(
    () =>
      allIanaZones([zone, browserZone()].filter(Boolean))
        .filter(z => !pinned.some(p => p.zone === z))
        .map(z => (
          <option key={z} value={z}>
            {z}
          </option>
        )),
    [zone, pinned],
  )

  useEffect(() => {
    setCountry(value?.country ?? '')
  }, [value?.country])
  useEffect(() => () => current.current?.abort(), [])
  useEffect(() => {
    if (!calendar) return
    const controller = new AbortController()
    api
      .get('/api/calendar?zones=only', isReply, { signal: controller.signal, cache: 'no-store' })
      .then(answer => {
        if (controller.signal.aborted || !Array.isArray(answer.zones)) return
        const extra = answer.zones.filter(
          (z): z is CalZone => isReply(z) && typeof z.zone === 'string' && typeof z.label === 'string',
        )
        setPinned(activeExtraZones(browserZone(), extra))
      })
      .catch(() => {}) // All local IANA zones remain available offline.
    return () => controller.abort()
  }, [calendar])

  function choose(place: Place | null) {
    current.current?.abort()
    setResults([])
    setQuery('')
    setCountry(place?.country ?? '')
    setNote('')
    onChange(place)
  }
  function start() {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setResults([])
    setNote('season.wait')
    return controller.signal
  }
  async function search() {
    const signal = start()
    try {
      const list = await findCity(query.trim(), t.lang, signal)
      if (signal.aborted) return
      setResults(list)
      setNote(list.length ? '' : 'season.none')
    } catch {
      if (!signal.aborted) setNote('season.failed')
    }
  }
  function locate() {
    const signal = start()
    function fail() {
      if (!signal.aborted) setNote('season.noGeo')
    }
    try {
      const geo = window.navigator.geolocation
      if (!geo) return fail()
      geo.getCurrentPosition(
        ({ coords }) => {
          if (signal.aborted) return
          const point = pointAt(coords.latitude, coords.longitude)
          if (!isPoint(point)) return fail()
          choose({ label: t('season.here'), zone: browserZone(), country: '', point })
        },
        fail,
        { enableHighAccuracy: false, maximumAge: 900_000, timeout: 10_000 },
      )
    } catch {
      fail()
    }
  }
  return (
    <div className="season-fields">
      {!home && <small>{t('season.teamHint')}</small>}
      <form
        className="season-search"
        onSubmit={e => {
          e.preventDefault()
          void search()
        }}
      >
        <input
          type="search"
          className="set-select"
          maxLength={90}
          required
          minLength={2}
          aria-label={t('season.city')}
          placeholder={t('season.city')}
          value={query}
          onChange={e => {
            current.current?.abort()
            setNote('')
            setResults([])
            setQuery(e.currentTarget.value)
          }}
        />
        <button className="mini" type="submit" disabled={query.trim().length < 2 || note === 'season.wait'}>
          {t('season.search')}
        </button>
      </form>
      {note && <small role="status">{t(note)}</small>}
      {results.length > 0 && (
        <div className="season-results">
          {results.map(city => (
            <button
              type="button"
              key={`${city.label}/${city.point?.lat},${city.point?.lon}`}
              onClick={() => choose(city)}
            >
              {city.label}
            </button>
          ))}
        </div>
      )}
      {home && (
        <button type="button" className="mini" onClick={locate} disabled={note === 'season.wait'}>
          {t('season.geo')}
        </button>
      )}
      <label>
        {t('season.zone')}
        <select
          className="set-select"
          value={zone}
          onChange={e => {
            const zone = e.currentTarget.value
            choose({ ...value, label: value?.label || '', zone, country: value?.country ?? '' })
          }}
        >
          <option value="" disabled>
            {t('season.chooseZone')}
          </option>
          {pinned.length > 0 && (
            <optgroup label={t('season.calendar')}>
              {pinned.map(z => (
                <option key={z.zone} value={z.zone}>
                  {z.label} · {z.zone}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label={t('season.zones')}>{zones}</optgroup>
        </select>
      </label>
      <label title={t('season.countryHint')}>
        {t('season.country')}
        <input
          className="set-select"
          value={country}
          size={4}
          maxLength={2}
          placeholder={t.lang === 'ru' ? 'RU' : 'US'}
          onChange={e => {
            const code = e.currentTarget.value.toUpperCase().replace(/[^A-Z]/g, '')
            setCountry(code)
            if (code.length === 2 || (!code && value))
              choose({ ...value, label: value?.label || '', zone: zone || browserZone(), country: code })
          }}
          onBlur={() => setCountry(value?.country ?? '')}
        />
      </label>
      {children}
      {value && (
        <button type="button" className="mini" onClick={() => choose(null)}>
          {t('season.remove')}
        </button>
      )}
      <small>{t('season.privacy')}</small>
      <small>{t('season.source')}</small>
    </div>
  )
}
