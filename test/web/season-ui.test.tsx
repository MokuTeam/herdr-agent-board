// The viewer decides what leaves the browser. One subscription for each city and country, even
// when the viewer, Team, a board card and Calendar all show the same place.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, spyOn, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { Agenda, MonthGrid, TimeGrid } from '../../web/src/components/calendar/CalendarViews.tsx'
import { CardConditions, LocalConditions, PeerConditions } from '../../web/src/components/LocalConditions.tsx'
import { slowFrames } from '../../web/src/components/season-engine.ts'
import { SeasonSettings } from '../../web/src/components/settings/SeasonSettings.tsx'
import { TeamPlaceEditor } from '../../web/src/components/team/TeamPlaceEditor.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { defaults, SEASONS_KEY, seasonSettings } from '../../web/src/models/seasons.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { changeSeasons, SeasonProvider } from '../../web/src/state/SeasonProvider.tsx'
import { board, item, payload } from './support/board.tsx'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'

const dom = new JSDOM('<!doctype html><body></body>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const win = dom.window
const rootEl = win.document.body.appendChild(win.document.createElement('div'))
const saved = new Map<string, PropertyDescriptor | undefined>()
const now = Date.parse('2026-01-01T19:00Z')
const place = { label: 'Berlin', country: 'DE', zone: 'Europe/Berlin', point: { lat: 52.52, lon: 13.41 } }
const peer = { peer: 'member-1', name: 'Alex', place, cards: ['pane-42'] }
const weather = { sky: 'rain', temperature: 4, intensity: 0.23, day: false }
const holidays = [
  { date: '2026-01-01', name: 'Neujahr' },
  { date: '2026-01-03', name: 'Example day' },
]
let root: Root | undefined

beforeAll(() => {
  for (const key of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'localStorage',
    'getComputedStyle',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key),
    })
  }
  setSystemTime(now)
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  slowFrames.set(false)
  restoreFetch()
  win.localStorage.clear()
  Reflect.deleteProperty(win.navigator, 'geolocation')
  Reflect.deleteProperty(win.document, 'hidden')
})
afterAll(() => {
  setSystemTime()
  for (const [key, was] of saved)
    if (was) Object.defineProperty(globalThis, key, was)
    else Reflect.deleteProperty(globalThis, key)
  win.close()
})

async function show(content: ReactNode, team = true, calendar = false) {
  const { createRoot } = await import('react-dom/client')
  root ??= createRoot(rootEl)
  const data = payload({
    items: [item({ key: 'pane-42', name: 'Agent 100% · отчёт' })],
    ...(team && { teamRev: 1 }),
    ...(calendar && { calendar: { rev: 'r', busy: false, failing: 0, next: null } }),
  })
  await act(async () => {
    root?.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board({ data, now })}>
          <SeasonProvider>{content}</SeasonProvider>
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
}

function button(label: string) {
  const found = Array.from(rootEl.querySelectorAll('button')).find(
    b => b.getAttribute('aria-label') === label || b.textContent === label,
  )
  if (!found) throw new Error(`Missing button ${label}`)
  return found
}
async function click(label: string) {
  await act(async () => button(label).click())
}
const prefs = () => seasonSettings(win.localStorage.getItem(SEASONS_KEY), win.localStorage.getItem('board.snow'))
const savedPrefs = (value: object) => win.localStorage.setItem(SEASONS_KEY, JSON.stringify({ ...defaults, ...value }))
async function pick(selector: string, value: string) {
  const field = rootEl.querySelector<HTMLSelectElement>(selector)
  if (!field) throw new Error(selector)
  await act(async () => {
    field.value = value
    field.dispatchEvent(new win.Event('change', { bubbles: true }))
  })
}
async function expand() {
  const details = rootEl.querySelector('details')
  if (!details) throw new Error('Missing location picker')
  await act(async () => {
    details.open = true
    details.dispatchEvent(new win.Event('toggle'))
  })
}

test('the old snow-off browser can turn winter back on. Weather, holidays and animations are independent and slow mode is explained only when automatic', async () => {
  const calls = answers()
  win.localStorage.setItem('board.snow', '0')
  await show(<SeasonSettings />)
  expect(prefs().choice).toBe('off')
  await pick('select[aria-label="Seasonal effects"]', 'winter')
  expect(button('Snow').getAttribute('aria-checked')).toBe('true')
  await act(async () => {
    slowFrames.set(true)
  })
  expect(rootEl.textContent).toContain('Light winter:')
  await click('Full winter effects')
  expect(rootEl.textContent).not.toContain('Light winter:')
  await click('Full winter effects')
  expect(rootEl.textContent).not.toContain('Light winter:')
  await click('Public holidays')
  await click('Live weather')
  await pick('select[aria-label="Seasonal effects"]', 'off')
  expect(prefs()).toMatchObject({ choice: 'off', weather: true, holidays: true })
  await click('Live weather')
  expect(prefs()).toMatchObject({ choice: 'off', weather: false, holidays: true })
  expect(calls).toHaveLength(0)
})

test('restore automatic quality after overriding it without resetting the season or switching off ice', async () => {
  win.localStorage.setItem('board.snow', '1')
  win.localStorage.setItem('board.snowFull', '0')
  await show(<SeasonSettings />)
  expect(button('Full winter effects').getAttribute('aria-checked')).toBe('false')
  await click('Use automatic quality')
  expect(button('Full winter effects').getAttribute('aria-checked')).toBe('true')
  expect(rootEl.textContent).not.toContain('Use automatic quality')
  expect(win.localStorage.getItem('board.snowFull')).toBeNull()
  expect(win.localStorage.getItem('board.snow')).toBe('1')
  expect(button('Icicles').getAttribute('aria-checked')).toBe('true')
})

test('no location prompt until an explicit request. Keep only a rounded fix. Removing the place stops lookups', async () => {
  let prompts = 0
  Object.defineProperty(win.navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition(done: (position: object) => void) {
        prompts++
        done({ coords: { latitude: 52.52057, longitude: 13.40736 } })
      },
    },
  })
  const calls = answers([200, { weather }])
  await show(<SeasonSettings />)
  await expand()
  expect(prompts).toBe(0)
  await click('Use my location')
  expect(prompts).toBe(1)
  expect(prefs().home?.point).toEqual(place.point)
  expect(calls).toHaveLength(0)
  await click('Live weather')
  expect(sent(calls)).toEqual([['/api/seasons', 'POST', '1', { op: 'weather', point: place.point }]])
  await click('Remove location')
  expect(prefs().home).toBeNull()
  expect(calls[0]?.init?.signal?.aborted).toBe(true)
})

test('a dry forecast reports snow on the ground without saying it is snowing (#1260)', async () => {
  savedPrefs({ choice: 'auto', home: place, weather: true })
  answers([200, { weather: { sky: 'clear', intensity: 0, day: true, temperature: -16.4, snowDepthCm: 16 } }])
  await show(
    <>
      <SeasonSettings />
      <LocalConditions />
    </>,
  )
  expect(rootEl.textContent).toContain('16 cm')
  expect(rootEl.querySelector('.season-weather')?.getAttribute('title')).toContain('16 cm')
  expect(rootEl.querySelector('.season-weather')?.textContent).toContain('-16°C')
})

test('a zone alone needs no provider and a card must be linked explicitly. Team hidden means no card, no peer traffic', async () => {
  const calls = answers()
  const content = (
    <>
      <TeamPlaceEditor peer={peer.peer} name={peer.name} />
      <PeerConditions peer={peer.peer} />
      <CardConditions cardKey="pane-42" />
    </>
  )
  await show(content)
  await expand()
  expect(rootEl.textContent).not.toContain('Use my location')
  await pick('.season-fields label select', 'Europe/Berlin')
  expect(rootEl.querySelector('.season-clock')?.textContent).toContain('20:00 · Evening')
  expect(rootEl.querySelector('.card-meter')).toBeNull()
  await pick('.season-fields label:last-of-type select', 'pane-42')
  expect(rootEl.querySelector('.card-meter')?.textContent).toContain('Alex')
  expect(prefs().people[0]?.cards).toEqual(['pane-42'])
  await click('Remove from Agent 100% · отчёт')
  expect(rootEl.querySelector('.card-meter')).toBeNull()
  await show(<CardConditions cardKey="pane-42" />, false)
  await act(async () => changeSeasons({ people: [peer], weather: true, holidays: true }))
  expect(rootEl.textContent).toBe('')
  expect(calls).toHaveLength(0)
})

test('Team, Calendar and cards use one lookup per place. Mark an eventless day in the agenda and in both grids', async () => {
  const calls = answers([200, { weather }], [200, { holidays }])
  savedPrefs({ home: place, people: [peer], weather: true, holidays: true })
  const props = {
    days: ['2026-01-01', '2026-01-02', '2026-01-03'],
    events: [],
    marks: { label: () => '', color: () => '' },
    lang: 'en',
    now,
    onPick: () => {},
    onDay: () => {},
  }
  await show(
    <>
      <LocalConditions />
      <PeerConditions peer={peer.peer} />
      <CardConditions cardKey="pane-42" />
      <Agenda {...props} />
      <MonthGrid {...props} month="2026-01-01" weekStart={1} />
      <TimeGrid {...props} />
    </>,
  )
  expect(sent(calls)).toEqual([
    ['/api/seasons', 'POST', '1', { op: 'weather', point: place.point }],
    ['/api/seasons', 'POST', '1', { op: 'holidays', country: 'DE', year: 2026 }],
  ])
  expect(rootEl.querySelector('.season-here')?.textContent).toContain('Happy New Year!')
  expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(3)
  expect(rootEl.querySelector('.card-meter')?.textContent).toContain('Day off · Neujahr')
  expect(rootEl.querySelector('.cal-agenda')?.textContent).toContain('Alex · Example day')
  expect(rootEl.querySelectorAll('.cal-month-dn .cal-holiday')).toHaveLength(2)
  expect(rootEl.querySelectorAll('.cal-day-head .cal-holiday')).toHaveLength(2)
  await act(async () => changeSeasons({ holidays: false }))
  expect(rootEl.querySelector('.cal-holiday')).toBeNull()
  expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(3)
})

test('a slow teammate forecast never blocks home weather. Disconnect cancels work and stale responses stay gone', async () => {
  let reply: ((res: Response) => void) | undefined
  let signal: AbortSignal | null | undefined
  const delayed = new Promise<Response>(r => {
    reply = r
  })
  const fake = async (_url: string | URL | Request, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).point.lat === 14) {
      signal = init?.signal
      return delayed
    }
    return Response.json({ weather })
  }
  const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fake, { preconnect: fetch.preconnect }))
  try {
    savedPrefs({ home: place, weather: true, people: [{ ...peer, place: { ...place, point: { lat: 14, lon: 20 } } }] })
    await show(
      <>
        <LocalConditions />
        <PeerConditions peer={peer.peer} />
      </>,
    )
    expect(rootEl.querySelector('.season-here')?.textContent).toContain('4°C')
    expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(1)
    await act(async () => {
      win.dispatchEvent(new win.Event('offline'))
    })
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      reply?.(Response.json({ weather }))
    })
    expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(0)
  } finally {
    spy.mockRestore()
  }
})

test('hidden pages wait. A failed forecast gives a visible fallback and reconnection loads fresh data', async () => {
  Object.defineProperty(win.document, 'hidden', { configurable: true, value: true })
  const calls = answers(new Error('offline'), [200, { weather }])
  savedPrefs({ home: place, weather: true })
  await show(
    <>
      <SeasonSettings />
      <LocalConditions />
    </>,
  )
  expect(calls).toHaveLength(0)
  await act(async () => {
    Reflect.deleteProperty(win.document, 'hidden')
    win.document.dispatchEvent(new win.Event('visibilitychange'))
  })
  expect(rootEl.textContent).toContain('Weather unavailable')
  expect(rootEl.querySelector('.season-here')).toBeNull()
  await act(async () => {
    win.dispatchEvent(new win.Event('online'))
  })
  expect(rootEl.querySelector('.season-here')?.textContent).toContain('4°C')
  expect(calls).toHaveLength(2)
})

test('the optional time zone picker reads only the saved extra zones on demand. City search waits for submit', async () => {
  const calls = answers(
    [200, { zones: [{ zone: 'Asia/Tokyo', label: 'Tokyo office' }, { zone: 'Invalid', label: 'bad' }, null] }],
    [200, { cities: [place] }],
  )
  await show(<SeasonSettings />, false, true)
  expect(calls.length).toBe(0)
  await expand()
  expect(calls.map(c => c.url)).toEqual(['/api/calendar?zones=only'])
  expect(rootEl.querySelector('optgroup')?.textContent).toBe('Tokyo office · Asia/Tokyo')
  const field = rootEl.querySelector<HTMLInputElement>('input[type=search]')
  if (!field) throw new Error('Missing search')
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(field, 'Berlin')
    field.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
  expect(calls.length).toBe(1)
  await click('Search')
  expect(sent(calls).at(-1)).toEqual(['/api/seasons', 'POST', '1', { op: 'cities', query: 'Berlin', lang: 'en' }])
  await click('Berlin')
  expect(prefs().home).toEqual(place)
  expect(calls.length).toBe(2)
})
