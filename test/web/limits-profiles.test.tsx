// Claude usage per profile: with two or more profiles shown, the Status button shows one window of
// the profiles with recent usage, a hot one first, its popover names every shown profile over its
// windows, and the popover without the status part gives each its own part, its windows or "No
// session lately". One shown: none of it (single-profile.test.tsx holds the button and the popover
// to a board's without profiles).
import { expect, test } from 'bun:test'
import { createRef } from 'react'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardLimits, BoardPayload, BoardProfile } from '../../src/core/payload.ts'
import { LimitsPop } from '../../web/src/components/LimitsPop.tsx'
import { StatusControl } from '../../web/src/components/StatusControl.tsx'
import { profileUsage } from '../../web/src/models/limits.ts'
import { board as boardContext, payload, renderInBoard } from './support/board.tsx'
import { byId, type Element, findAll, hasClass, type Node } from './support/markup.ts'

const MIN = 60_000
const NOW = Date.now()

/** A reading at `at` of the 5-hour and the weekly window. */
const reading = (at: number, five: number, week: number): BoardLimits => ({
  source: 'statusline',
  observedAt: at,
  stale: false,
  windows: [
    { minutes: 300, usedPercentage: five, resetsAt: null, expired: false },
    { minutes: 10080, usedPercentage: week, resetsAt: null, expired: false },
  ],
})
const FRESH = reading(NOW - MIN, 92, 40.4)
/** Over half an hour old: the windows may have reset since. */
const OLD = reading(NOW - 60 * MIN, 20, 75)

const PRIVATE: BoardProfile = {
  id: 'default',
  title: 'Private',
  color: '#5856D6',
  colorName: 'indigo',
  dir: 'C:\\Users\\me\\.claude',
  hidden: false,
  inherited: true,
  exists: true,
  hooks: true,
  sessions: 2,
  limits: FRESH,
}
const WORK: BoardProfile = {
  id: 'work',
  title: 'Work',
  color: '#30B0C7',
  colorName: 'teal',
  dir: 'C:\\Users\\me\\.claude-work',
  hidden: false,
  inherited: false,
  exists: true,
  hooks: true,
  sessions: 1,
  limits: OLD,
}
/** Hidden: never on the button or in the popover, whatever it used. */
const GAMEDEV: BoardProfile = {
  id: 'gamedev',
  title: 'Gamedev',
  color: '#FF2D55',
  colorName: 'pink',
  dir: 'C:\\Users\\me\\.claude-gamedev',
  hidden: true,
  inherited: false,
  exists: true,
  hooks: null,
  sessions: 0,
  limits: reading(NOW - MIN, 55, 66),
}

/** A board with these profiles; its own usage (the board's profile's) is Private's. */
const data = (...profiles: BoardProfile[]): BoardPayload => payload({ limits: FRESH, profiles })

const button = (value: BoardPayload, connected = true, lang = 'en'): Element =>
  byId(
    renderInBoard(
      <StatusControl anchor={createRef<HTMLButtonElement>()} />,
      boardContext({ data: value, connected }),
      lang,
    ),
    'limits',
  )
const pop = (value: BoardPayload, connected = true, lang = 'en', unified = false): Element =>
  byId(
    renderInBoard(
      <LimitsPop anchor={createRef<HTMLButtonElement>()} unified={unified} />,
      boardContext({ data: value, connected, ui: { limitsOpen: true } }),
      lang,
    ),
    'limits-content',
  )

const textOf = (n: Node): string => (n.kind === 'text' ? n.text : n.children.map(textOf).join(''))
const elementsIn = (el: Element): Element[] => el.children.filter((c): c is Element => c.kind === 'element')
/** The button's one window: its color by use, and its text. */
const shown = (el: Element): (string | undefined)[][] =>
  findAll([el], c => hasClass(c, 'status-usage')).map(c => [c.attrs.get('class'), textOf(c)])
/** The whole Status popover's usage: each provider's name, its windows' values or why there are none. */
const quotas = (el: Element) =>
  findAll([el], c => hasClass(c, 'quota-provider')).map(p => [
    findAll([p], c => c.tag === 'b').map(textOf)[0],
    ...findAll([p], c => hasClass(c, 'quota-value') || hasClass(c, 'quota-wait')).map(textOf),
  ])
/** The popover's parts: each profile's section, its heading and its paragraphs. */
const sections = (el: Element) =>
  elementsIn(el).map(s => {
    const [head, ...rest] = elementsIn(s)
    return {
      tag: s.tag,
      class: s.attrs.get('class'),
      profile: s.attrs.get('data-profile'),
      head: head && [head.tag, textOf(head), head.attrs.get('style')],
      paragraphs: rest.map(p => [p.tag, p.attrs.get('class') ?? '', textOf(p)]),
    }
  })

const when = (at: number) => new Date(at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })

test('the Status button: one window of the profiles with recent usage, a hot one first', () => {
  // Work's reading is old: left out, as is hidden Gamedev's.
  const one = button(data(PRIVATE, { ...WORK, limits: reading(NOW - 60 * MIN, 99, 75) }, GAMEDEV))
  expect(one.attrs.get('class')).toBe('status-control')
  expect(shown(one)).toEqual([['status-usage hot', '5h 92%']])
  expect([one.attrs.get('aria-label'), one.attrs.get('title')]).toEqual([
    'Status and usage',
    'Show usage, source and reading time',
  ])
  // Both recent: the hot window is found in whichever profile has it, then a warm one.
  const cool = { ...PRIVATE, limits: reading(NOW - MIN, 20, 40.4) }
  const second = (five: number, week: number) => ({ ...WORK, limits: reading(NOW - 2 * MIN, five, week) })
  expect(shown(button(data(cool, second(20, 95))))).toEqual([['status-usage hot', '7d 95%']])
  expect(shown(button(data(cool, second(75, 20))))).toEqual([['status-usage warm', '5h 75%']])
  // Nothing near its limit: the last one read; a hidden profile's is never shown.
  const hidden = { ...GAMEDEV, limits: reading(NOW - MIN, 99, 99) }
  expect(shown(button(data(cool, { ...WORK, limits: null }, hidden)))).toEqual([['status-usage', '7d 40%']])
  // In Russian.
  expect(shown(button(data(PRIVATE, WORK), true, 'ru'))).toEqual([['status-usage hot', '5ч 92%']])

  // The model: every shown profile in the list's order, recent when it has windows and they are fresh.
  const usage = profileUsage([PRIVATE, WORK, GAMEDEV], { connected: true, now: NOW })
  expect(usage?.map(u => [u.id, u.title, u.color, u.recent, u.lim.windows.length])).toEqual([
    ['default', 'Private', '#5856D6', true, 2],
    ['work', 'Work', '#30B0C7', false, 2],
  ])
  expect(profileUsage([PRIVATE, { ...WORK, limits: null }], { connected: true, now: NOW })?.[1]?.recent).toBe(false)
  // Not connected: nothing is recent.
  expect(profileUsage([PRIVATE, WORK], { connected: false, now: NOW })?.map(u => u.recent)).toEqual([false, false])
  // Fewer than two shown: none, the board's own usage is read.
  expect(profileUsage([PRIVATE, { ...WORK, hidden: true }, GAMEDEV], { connected: true })).toBeNull()
  expect(profileUsage([PRIVATE], { connected: true })).toBeNull()
  expect(profileUsage([], { connected: true })).toBeNull()
  expect(profileUsage(undefined, { connected: true })).toBeNull()
})

test('the Status popover: every shown profile by name over its windows, an old reading waiting for news', () => {
  const both = data(PRIVATE, { ...WORK, limits: reading(NOW - 2 * MIN, 20, 75) }, GAMEDEV)
  expect(quotas(pop(both, true, 'en', true))).toEqual([
    ['Claude · Private', '8%', '59.6%'],
    ['Claude · Work', '80%', '25%'],
  ])
  const waiting = translator('en')('quota.pending')
  expect(quotas(pop(data(PRIVATE, WORK, GAMEDEV), true, 'en', true))).toEqual([
    ['Claude · Private', '8%', '59.6%'],
    ['Claude · Work', waiting, waiting],
  ])
})

test('the popover without the status part: every shown profile, its windows or "No session lately"', () => {
  const fresh = when(NOW - MIN)
  const old = when(NOW - 60 * MIN)
  const content = pop(data(PRIVATE, { ...WORK, limits: null }, GAMEDEV))
  expect(sections(content)).toEqual([
    {
      tag: 'section',
      class: 'limits-for',
      profile: 'default',
      head: ['h4', 'Private', '--c:#5856D6'],
      paragraphs: [
        ['p', '', 'Used: 5h: 92% · 7d: 40%'],
        ['p', '', `Claude usage of this account, ${fresh}, as Claude Code reported it to the status line.`],
        ['p', '', 'Last available local report. These percentages show consumption, not remaining allowance.'],
      ],
    },
    {
      tag: 'section',
      class: 'limits-for',
      profile: 'work',
      head: ['h4', 'Work', '--c:#30B0C7'],
      paragraphs: [['p', 'limits-none', 'No session lately']],
    },
  ])
  // An old reading still lists its windows, with today's warning.
  const stale = sections(pop(data(PRIVATE, WORK)))[1]
  expect(stale?.paragraphs).toEqual([
    ['p', '', 'Used: 5h: 20% · 7d: 75%'],
    ['p', '', `Claude usage of this account, ${old}, as Claude Code reported it to the status line.`],
    ['p', 'limits-warning', `Claude usage, ${old}: an old reading, the windows may have reset since.`],
  ])
  // In Russian.
  const ru = sections(pop(data(PRIVATE, { ...WORK, limits: null }), true, 'ru'))
  expect(ru.map(s => s.head?.[1])).toEqual(['Private', 'Work'])
  expect(ru[1]?.paragraphs).toEqual([['p', 'limits-none', 'Сессий давно не было']])
  // The popover's frame is today's.
  const frame = renderInBoard(
    <LimitsPop anchor={createRef<HTMLButtonElement>()} />,
    boardContext({ data: data(PRIVATE, WORK), ui: { limitsOpen: true } }),
  )
  expect(textOf(byId(frame, 'limits-title'))).toBe('Claude usage')
  expect(findAll(frame, el => hasClass(el, 'limits-for')).length).toBe(2)
})

test('no recent usage in any profile: "Usage —"', () => {
  for (const [value, connected] of [
    [data(PRIVATE, WORK), false],
    [data({ ...PRIVATE, limits: OLD }, WORK), true],
    [data({ ...PRIVATE, limits: null }, { ...WORK, limits: null }, GAMEDEV), true],
  ] as const) {
    expect(shown(button(value, connected))).toEqual([['status-usage status-usage-empty', 'Usage —']])
  }
  const none = button(data({ ...PRIVATE, limits: null }, { ...WORK, limits: null }), true, 'ru')
  expect(shown(none)).toEqual([['status-usage status-usage-empty', 'Лимиты —']])
  // The popover still lists each, the old reading with its warning.
  const offline = sections(pop(data(PRIVATE, { ...WORK, limits: null }), false))
  expect(offline.map(s => s.paragraphs.at(-1)?.[1])).toEqual(['limits-warning', 'limits-none'])
})
