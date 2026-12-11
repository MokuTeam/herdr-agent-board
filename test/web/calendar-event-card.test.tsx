// DOM tests for EventCard details (#1244): organizer, attendees with RSVP answers, description
// with http(s)-only linkification, folding/expanding long lists and descriptions, legacy cached
// events, board notes, EN/RU localization, and XSS resistance.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { CalEvent } from '../../src/core/calendar.ts'

let createRoot: typeof import('react-dom/client').createRoot
let EventCard: typeof import('../../web/src/components/calendar/CalendarViews.tsx').EventCard
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const g = globalThis as Record<string, unknown>
const win = dom.window as unknown as Record<string, unknown> & {
  HTMLElement: typeof HTMLElement
}
const NAMES = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'PointerEvent',
  'getComputedStyle',
  'innerWidth',
  'innerHeight',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const set = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true })

const NOW = Date.parse('2026-11-04T14:30:00Z')

beforeAll(async () => {
  for (const k of NAMES) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
  ])
    set(k, win[k])
  set('PointerEvent', win.MouseEvent)
  set('innerWidth', 1200)
  set('innerHeight', 800)
  set('IS_REACT_ACT_ENVIRONMENT', true)
  set('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
  Object.defineProperty(win.navigator, 'language', { value: 'en-GB', configurable: true })
  setSystemTime(NOW)
  ;({ createRoot } = await import('react-dom/client'))
  ;({ EventCard } = await import('../../web/src/components/calendar/CalendarViews.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
})

afterAll(() => {
  setSystemTime()
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
})

async function mount(lang: 'en' | 'ru', node: React.ReactNode) {
  if (!root) root = createRoot(document.getElementById('root') as HTMLElement)
  await act(async () =>
    root?.render(
      <I18nProvider key={lang} lang={lang}>
        {node}
      </I18nProvider>,
    ),
  )
}

const MARKS = { color: () => '#336699', label: () => 'Work' }

const RICH_EVENT: CalEvent = {
  source: 'work',
  id: 'ev-rich',
  title: 'Quarterly Planning',
  start: '2026-11-04T15:00:00Z',
  end: '2026-11-04T16:00:00Z',
  allDay: false,
  status: 'confirmed',
  organizer: { name: 'Alice Example', email: 'alice@example.com' },
  people: [
    { name: 'Alice Example', email: 'alice@example.com', response: 'accepted' },
    { name: 'Bob Smith', email: 'bob@example.com', response: 'declined', optional: true },
    { name: 'Carol Vance', email: 'carol@example.com', response: 'tentative' },
    { email: 'dan@example.com', response: 'needsAction' },
  ],
  attendees: 4,
  description:
    'Review docs at https://example.com/docs.\nDo not run javascript:alert(1) or <img src=x onerror=alert(1)>',
}

test('EventCard renders organizer, attendees with RSVP answers, and linkified description in EN and RU', async () => {
  const anchor = document.createElement('button')
  await mount(
    'en',
    <EventCard
      e={RICH_EVENT}
      from={anchor}
      marks={MARKS}
      now={NOW}
      lang="en"
      sourceLine="Fetched just now"
      onClose={() => {}}
    />,
  )

  expect(document.querySelector('.cal-card-org')?.textContent).toContain('Alice Example')
  expect(document.querySelector('.cal-card-org')?.textContent).toContain('alice@example.com')

  const guests = [...document.querySelectorAll<HTMLElement>('.cal-person')]
  expect(guests.length).toBe(4)
  expect(guests[0]?.textContent).toContain('Accepted')
  expect(guests[1]?.textContent).toContain('optional')
  expect(guests[1]?.textContent).toContain('Declined')
  expect(guests[2]?.textContent).toContain('Maybe')
  expect(guests[3]?.textContent).toContain('dan@example.com')
  expect(guests[3]?.textContent).toContain('No reply')

  const desc = document.querySelector('.cal-card-desc') as HTMLElement
  expect(desc.textContent).toContain('<img src=x onerror=alert(1)>')
  expect(desc.querySelector('img')).toBeNull()
  const links = [...desc.querySelectorAll('a')]
  expect(links.length).toBe(1)
  expect(links[0]?.getAttribute('href')).toBe('https://example.com/docs')

  await mount(
    'ru',
    <EventCard
      e={RICH_EVENT}
      from={anchor}
      marks={MARKS}
      now={NOW}
      lang="ru"
      sourceLine="Загружен"
      onClose={() => {}}
    />,
  )
  const cardText = document.querySelector('.cal-card')?.textContent ?? ''
  expect(cardText).toContain('Организатор')
  expect(cardText).toContain('Гости')
  expect(cardText).toContain('Описание')
  expect(cardText).toContain('Принял')
  expect(cardText).toContain('Отказался')
  expect(cardText).toContain('необяз.')
  expect(cardText).toContain('Возможно')
  expect(cardText).toContain('Без ответа')
})

test('EventCard folds and expands long guest lists and long descriptions, supports legacy cache and board notes', async () => {
  const anchor = document.createElement('button')
  const manyPeople = Array.from({ length: 8 }, (_, i) => ({
    name: `Person ${i + 1}`,
    email: `p${i + 1}@example.com`,
    response: 'accepted' as const,
  }))
  const bigEvent: CalEvent = {
    source: 'work',
    id: 'ev-big',
    title: 'All Hands',
    start: '2026-11-04T15:00:00Z',
    end: '2026-11-04T16:00:00Z',
    allDay: false,
    status: 'confirmed',
    people: manyPeople,
    attendees: 8,
    description: `${'Long text '.repeat(35)}\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6`,
  }
  await mount(
    'en',
    <EventCard e={bigEvent} from={anchor} marks={MARKS} now={NOW} lang="en" sourceLine="Fetched" onClose={() => {}} />,
  )
  expect(document.querySelectorAll('.cal-person').length).toBe(6)
  expect(document.querySelector('.cal-card-desc.clamped')).not.toBeNull()

  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.cal-card-more')]
  expect(buttons.length).toBe(2)
  expect(buttons[0]?.textContent).toBe('Show all 8')
  expect(buttons[1]?.textContent).toBe('Show more')

  await act(async () => {
    buttons[0]?.click()
    buttons[1]?.click()
  })
  expect(document.querySelectorAll('.cal-person').length).toBe(8)
  expect(document.querySelector('.cal-card-people.expanded')).not.toBeNull()
  expect(document.querySelector('.cal-card-desc.expanded')).not.toBeNull()

  // Legacy cached event (attendees count only, no people) and board event note
  const legacy: CalEvent = {
    source: 'board',
    id: 'ev-old',
    title: 'Board Reminder',
    start: '2026-11-04T15:00:00Z',
    end: '2026-11-04T16:00:00Z',
    allDay: false,
    status: 'confirmed',
    attendees: 4,
    note: 'Check https://example.com/notes before start',
    by: 'Agent',
  }
  await mount(
    'en',
    <EventCard e={legacy} from={anchor} marks={MARKS} now={NOW} lang="en" sourceLine="Board" onClose={() => {}} />,
  )
  expect(document.querySelector('.cal-card-facts')?.textContent).toContain('4 invited')
  const noteWrap = document.querySelector('.cal-card-desc-wrap')
  expect(noteWrap?.textContent).toContain('Note')
  expect(noteWrap?.querySelector('a')?.getAttribute('href')).toBe('https://example.com/notes')
})
