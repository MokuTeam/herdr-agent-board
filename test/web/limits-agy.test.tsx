// Antigravity (Gemini) usage on the Status button and in its popover (#647):
// - Omitted `agyLimits` (boards without agy): button and popover are 100% identical to plain Claude.
// - `agyLimits: null` (agy installed, usage unknown): the popover without the status part shows Gemini (agy) as
//   unknown, never invents 0%.
// - Fresh `agyLimits`: the button shows a Gemini window while Claude has none, the popover shows percentages,
//   reset time / forecast, source and reading time.
import { describe, expect, test } from 'bun:test'
import { createRef } from 'react'
import { boardAgyLimitsFrom, parseAgyLimits, pickAgyLimits } from '../../src/core/agy-limits.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardAgyLimits, BoardLimits, BoardPayload } from '../../src/core/payload.ts'
import { LimitsPop } from '../../web/src/components/LimitsPop.tsx'
import { StatusControl } from '../../web/src/components/StatusControl.tsx'
import { agyLimitInfo, agyWindowLabel, pendingAgyWindows } from '../../web/src/models/limits.ts'
import { board as boardContext, payload, renderInBoard } from './support/board.tsx'
import { byId, type Element, findAll, hasClass, type Node } from './support/markup.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.now()

const CLAUDE_FRESH: BoardLimits = {
  source: 'statusline',
  observedAt: NOW - MIN,
  stale: false,
  windows: [
    { minutes: 300, usedPercentage: 35, resetsAt: NOW + 3 * HOUR, expired: false },
    { minutes: 10080, usedPercentage: 20, resetsAt: NOW + 72 * HOUR, expired: false },
  ],
}

const AGY_FRESH: BoardAgyLimits = {
  source: 'statusline',
  observedAt: NOW - MIN,
  stale: false,
  planTier: 'Pro',
  windows: [
    { id: 'gemini-5h', label: '5h', minutes: 300, usedPercentage: 91, resetsAt: NOW + 2 * HOUR, expired: false },
    { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 14, resetsAt: NOW + 96 * HOUR, expired: false },
    { id: 'gemini-flash', label: 'Flash', minutes: null, usedPercentage: 72, resetsAt: NOW + HOUR, expired: false },
  ],
}

const AGY_OLD: BoardAgyLimits = {
  ...AGY_FRESH,
  observedAt: NOW - 2 * HOUR,
  stale: true,
}

/** The one window the Status button shows: its color by use, and its text. */
const shown = (value: BoardPayload, connected = true, lang = 'en'): (string | undefined)[] | undefined =>
  findAll(
    renderInBoard(
      <StatusControl anchor={createRef<HTMLButtonElement>()} />,
      boardContext({ data: value, connected }),
      lang,
    ),
    el => hasClass(el, 'status-usage'),
  ).map(el => [el.attrs.get('class'), textOf(el)])[0]
const NOTHING = ['status-usage status-usage-empty', 'Usage —']
const popFrame = (value: BoardPayload, connected = true, lang = 'en', unified = false): Node[] =>
  renderInBoard(
    <LimitsPop anchor={createRef<HTMLButtonElement>()} unified={unified} />,
    boardContext({ data: value, connected, ui: { limitsOpen: true } }),
    lang,
  )

const textOf = (n: Node): string => (n.kind === 'text' ? n.text : n.children.map(textOf).join(''))
/** The Status popover's rows of a provider: each window's name, its tooltip if any, and what is left of it. */
const rows = (value: BoardPayload, provider: string, lang = 'en') =>
  findAll(
    findAll(popFrame(value, true, lang, true), el => el.attrs.get('data-provider') === provider),
    el => hasClass(el, 'quota-row'),
  ).map(row => {
    const name = row.children[0] as Element
    const [left] = findAll([row], el => hasClass(el, 'quota-value'))
    return [textOf(name), name.attrs.get('title'), left && textOf(left)]
  })

describe('Antigravity (Gemini) usage in the board UI (#647)', () => {
  test('omitted agyLimits leaves plain Claude button and popover unchanged', () => {
    expect(agyLimitInfo(undefined)).toBeNull()
    const data = payload({ limits: CLAUDE_FRESH })
    expect(shown(data)).toEqual(['status-usage', '7d 20%'])
    expect(rows(data, 'agy')).toEqual([])
    const frame = popFrame(data)
    expect(textOf(byId(frame, 'limits-title'))).toBe('Claude usage')
    expect(findAll(frame, el => el.attrs.get('data-provider') === 'agy')).toHaveLength(0)
  })

  test('fresh Gemini windows: on the button while Claude has none, in the popover beside Claude', () => {
    // Claude's windows go first on the button, whatever Gemini used.
    const both = payload({ limits: CLAUDE_FRESH, agyLimits: AGY_FRESH })
    expect(shown(both)).toEqual(['status-usage', '7d 20%'])
    expect(rows(both, 'claude').map(r => r[2])).toEqual(['65%', '80%'])
    expect(rows(both, 'agy').map(r => r[2])).toEqual(['9%', '86%', '28%'])

    // When Claude has no reading, Gemini shows on the button, the hot window first.
    const agyOnly = payload({ limits: null, agyLimits: AGY_FRESH })
    expect(shown(agyOnly)).toEqual(['status-usage hot', '5h 91%'])
    expect(rows(agyOnly, 'claude')).toEqual([])

    // Russian labels localize 5h / 7d.
    expect(shown(agyOnly, true, 'ru')).toEqual(['status-usage hot', '5ч 91%'])
  })

  test('popover shows Gemini (agy) section with percentages, reset/forecast, unknown and stale states', () => {
    // Fresh reading with plan tier.
    const frame = popFrame(payload({ limits: CLAUDE_FRESH, agyLimits: AGY_FRESH }))
    expect(textOf(byId(frame, 'limits-title'))).toBe('Usage')
    const agySection = findAll(frame, el => el.attrs.get('data-provider') === 'agy')[0]
    expect(agySection).toBeDefined()
    const agyText = textOf(agySection as Element)
    expect(agyText).toContain('Gemini (agy) · Pro')
    expect(agyText).toContain('Used: 5h: 91% · 7d: 14% · Flash: 72%')
    expect(agyText).toContain('Antigravity CLI')
    expect(agyText).toContain('Flash: resets')

    // Installed with no reading yet (null): shows unknown, never invents 0%.
    const unknownFrame = popFrame(payload({ limits: CLAUDE_FRESH, agyLimits: null }))
    const unknownSection = findAll(unknownFrame, el => el.attrs.get('data-provider') === 'agy')[0]
    expect(textOf(unknownSection as Element)).toContain('unknown')
    expect(textOf(unknownSection as Element)).not.toContain('0%')

    // Stale reading: dropped from the button, shown with stale warning in popover.
    expect(shown(payload({ limits: null, agyLimits: AGY_OLD }))).toEqual(NOTHING)
    const staleFrame = popFrame(payload({ limits: null, agyLimits: AGY_OLD }))
    const staleSection = findAll(staleFrame, el => el.attrs.get('data-provider') === 'agy')[0]
    expect(textOf(staleSection as Element)).toContain('old reading')

    // Disconnected with fresh reading: the button drops Gemini, the popover marks it stale.
    expect(shown(payload({ limits: null, agyLimits: AGY_FRESH }), false)).toEqual(NOTHING)
    const offlineFrame = popFrame(payload({ limits: null, agyLimits: AGY_FRESH }), false)
    expect(textOf(findAll(offlineFrame, el => el.attrs.get('data-provider') === 'agy')[0] as Element)).toContain(
      'old reading',
    )

    // Expired windows are filtered out, and minutes: undefined is normalized to null (never produces false forecast).
    const mixed = agyLimitInfo(
      {
        source: 'statusline',
        observedAt: NOW - MIN,
        stale: false,
        windows: [
          { id: 'expired', label: '5h', minutes: 300, usedPercentage: 50, resetsAt: NOW - 1000 },
          { id: 'gemini-flash', label: 'Flash', usedPercentage: 0, resetsAt: NOW + HOUR },
        ],
      },
      { connected: true, now: NOW },
    )
    expect(mixed?.windows).toEqual([
      { id: 'gemini-flash', label: 'Flash', minutes: null, usedPercentage: 0, resetsAt: NOW + HOUR },
    ])
    const undefFrame = popFrame(
      payload({
        limits: null,
        agyLimits: {
          source: 'statusline',
          observedAt: NOW - MIN,
          stale: false,
          windows: [
            {
              id: 'gemini-flash',
              label: 'Flash',
              minutes: undefined as unknown as null,
              usedPercentage: 0,
              resetsAt: NOW + HOUR,
              expired: false,
            },
          ],
        },
      }),
    )
    const undefText = textOf(findAll(undefFrame, el => el.attrs.get('data-provider') === 'agy')[0] as Element)
    expect(undefText).toContain('Flash: resets')
    expect(undefText).not.toContain('at this pace')
  })

  test('names, translates, orders, and tooltips third-party 3p windows in English and Russian (#664)', () => {
    const en = translator('en')
    const ru = translator('ru')

    const cases: Array<[string, string, number | null, string, string]> = [
      ['gemini-5h', '5h', 300, '5h', '5ч'],
      ['gemini-weekly', '7d', 10080, '7d', '7д'],
      ['gemini-pro-weekly', 'Pro 7d', 10080, 'Pro 7d', 'Pro 7д'],
      ['claude-5h', 'Claude 5h', 300, 'Claude 5h', 'Claude 5ч'],
      ['gemini-flash', 'Flash', null, 'Flash', 'Flash'],
      ['3p-5h', 'Other models 5h', 300, 'Other models 5h', 'Другие модели 5ч'],
      ['3p-5h', '3p 5h', 300, 'Other models 5h', 'Другие модели 5ч'],
      ['3p-weekly', 'Other models 7d', 10080, 'Other models 7d', 'Другие модели 7д'],
      ['3p-weekly', '3p 7d', 10080, 'Other models 7d', 'Другие модели 7д'],
      ['3p', 'Other models', null, 'Other models', 'Другие модели'],
    ]
    for (const [id, label, minutes, expectedEn, expectedRu] of cases) {
      const reading = { id, label, minutes, usedPercentage: 10 }
      expect(agyWindowLabel(reading, en)).toBe(expectedEn)
      expect(agyWindowLabel(reading, ru)).toBe(expectedRu)
    }

    // 0% third-party windows are hidden while 0% Gemini windows stay visible.
    const zero3p: BoardAgyLimits = {
      source: 'statusline',
      observedAt: NOW - MIN,
      stale: false,
      windows: [
        {
          id: '3p-5h',
          label: 'Other models 5h',
          minutes: 300,
          usedPercentage: 0,
          resetsAt: NOW + 2 * HOUR,
          expired: false,
        },
        { id: 'gemini-5h', label: '5h', minutes: 300, usedPercentage: 0, resetsAt: NOW + 2 * HOUR, expired: false },
        {
          id: 'gemini-weekly',
          label: '7d',
          minutes: 10080,
          usedPercentage: 9,
          resetsAt: NOW + 96 * HOUR,
          expired: false,
        },
        {
          id: '3p-weekly',
          label: 'Other models 7d',
          minutes: 10080,
          usedPercentage: 0,
          resetsAt: NOW + 96 * HOUR,
          expired: false,
        },
      ],
    }
    expect(shown(payload({ limits: null, agyLimits: zero3p }), true, 'en')).toEqual(['status-usage', '5h 0%'])
    expect(shown(payload({ limits: null, agyLimits: zero3p }), true, 'ru')).toEqual(['status-usage', '5ч 0%'])
    expect(rows(payload({ limits: null, agyLimits: zero3p }), 'agy').map(r => r[2])).toEqual(['100%', '91%'])
    const zeroEnPop = findAll(
      popFrame(payload({ limits: null, agyLimits: zero3p }), true, 'en'),
      el => el.attrs.get('data-provider') === 'agy',
    )[0] as Element
    expect(textOf(zeroEnPop)).toContain('Used: 5h: 0% · 7d: 9%')
    expect(textOf(zeroEnPop)).not.toContain('Other models')
    const zeroRuPop = findAll(
      popFrame(payload({ limits: null, agyLimits: zero3p }), true, 'ru'),
      el => el.attrs.get('data-provider') === 'agy',
    )[0] as Element
    expect(textOf(zeroRuPop)).toContain('Израсходовано: 5ч: 0% · 7д: 9%')
    expect(textOf(zeroRuPop)).not.toContain('Другие модели')

    // Non-zero 3p window appears after Gemini windows, localized and carrying the explanatory tooltip.
    const active3p: BoardAgyLimits = {
      source: 'statusline',
      observedAt: NOW - MIN,
      stale: false,
      windows: [
        { id: '3p-5h', label: '3p 5h', minutes: 300, usedPercentage: 12, resetsAt: NOW + 2 * HOUR, expired: false },
        {
          id: '3p-weekly',
          label: '3p 7d',
          minutes: 10080,
          usedPercentage: 0,
          resetsAt: NOW + 96 * HOUR,
          expired: false,
        },
        {
          id: 'gemini-weekly',
          label: '7d',
          minutes: 10080,
          usedPercentage: 9,
          resetsAt: NOW + 96 * HOUR,
          expired: false,
        },
        { id: 'gemini-5h', label: '5h', minutes: 300, usedPercentage: 35, resetsAt: NOW + 2 * HOUR, expired: false },
      ],
    }

    const quota = (lang: string) => rows(payload({ limits: null, agyLimits: active3p }), 'agy', lang)
    expect(quota('en')).toEqual([
      ['5 h', undefined, '65%'],
      ['Week', undefined, '91%'],
      ['Other models 5h', 'Third-party models in Antigravity, such as Claude', '88%'],
    ])
    expect(quota('ru').at(-1)?.slice(0, 2)).toEqual([
      'Другие модели 5ч',
      'Сторонние модели в Antigravity, например Claude',
    ])

    const enSection = findAll(
      popFrame(payload({ limits: null, agyLimits: active3p }), true, 'en'),
      el => el.attrs.get('data-provider') === 'agy',
    )[0] as Element
    expect(textOf(enSection)).toContain('Used: 5h: 35% · 7d: 9% · Other models 5h: 12%')
    const enTips = findAll(enSection.children, el => el.attrs.has('title'))
    expect(enTips.length).toBeGreaterThanOrEqual(1)
    for (const el of enTips) {
      expect(el.attrs.get('title')).toBe('Third-party models in Antigravity, such as Claude')
      expect(textOf(el)).toContain('Other models 5h')
    }

    const ruSection = findAll(
      popFrame(payload({ limits: null, agyLimits: active3p }), true, 'ru'),
      el => el.attrs.get('data-provider') === 'agy',
    )[0] as Element
    expect(textOf(ruSection)).toContain('Израсходовано: 5ч: 35% · 7д: 9% · Другие модели 5ч: 12%')
    const ruTips = findAll(ruSection.children, el => el.attrs.has('title'))
    expect(ruTips.length).toBeGreaterThanOrEqual(1)
    for (const el of ruTips) {
      expect(el.attrs.get('title')).toBe('Сторонние модели в Antigravity, например Claude')
      expect(textOf(el)).toContain('Другие модели 5ч')
    }
  })
})

test('exhausted Gemini has a dedicated status and explains a passed reset', () => {
  const full = { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 100, expired: false }
  const render = (resetsAt: number | null, lang = 'en') =>
    popFrame(payload({ agyLimits: { ...AGY_FRESH, windows: [{ ...full, resetsAt }] } }), true, lang)
      .map(textOf)
      .join(' ')
  expect(render(NOW + HOUR)).toContain('Gemini limit exhausted')
  expect(render(NOW + HOUR)).toContain('0% remaining')
  const passed = render(NOW - MIN)
  expect(passed).toContain('Gemini · waiting for updated data')
  expect(passed).toContain('Reset time passed. Waiting for updated data.')
  expect(passed).not.toContain('Gemini limit exhausted')
  const passedRu = render(NOW - MIN, 'ru')
  expect(passedRu).toContain('Gemini · ждём обновления')
  expect(passedRu).not.toContain('Лимит Gemini исчерпан')
  expect(render(null, 'ru')).toContain('Время сброса неизвестно')
})

test('only exact exhaustion in a Gemini bucket gets the dedicated status', () => {
  const reading = {
    ...AGY_OLD,
    windows: [
      { id: 'gemini-pro-weekly', label: 'Pro 7d', minutes: 10080, usedPercentage: 100, expired: false, resetsAt: null },
      { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 99.9, expired: false, resetsAt: null },
      {
        id: '3p-weekly',
        label: 'Other models 7d',
        minutes: 10080,
        usedPercentage: 100,
        expired: false,
        resetsAt: null,
      },
    ],
  }
  const text = popFrame(payload({ agyLimits: reading }))
    .map(textOf)
    .join(' ')
  expect(text).toContain('Gemini limit exhausted · Pro 7d')
  expect(text).toContain('Used: 7d: 100% · Other models 7d: 100%')
  expect(text.match(/Last observed:/g)).toHaveLength(1)
  expect(text).toContain('(stale)')
})

test('retain elapsed exhaustion when the same server observation loses its bucket, including a null response', () => {
  const raw = {
    fetchedAtMs: NOW - MIN,
    planTier: 'Pro',
    windows: [
      { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 100, resetsAt: NOW },
      { id: 'gemini-5h', label: '5h', minutes: 300, usedPercentage: 20, resetsAt: NOW + HOUR },
    ],
  }
  const read = (now: number, values = raw) => pickAgyLimits([boardAgyLimitsFrom(parseAgyLimits(values, now), now)], now)
  const before = agyLimitInfo(read(NOW - 1), { now: NOW - 1 })
  const after = agyLimitInfo(read(NOW), { now: NOW })
  expect(after?.windows.map(w => w.id)).toEqual(['gemini-5h'])
  expect(pendingAgyWindows(after, before, NOW - 1)).toEqual([])
  expect(pendingAgyWindows(after, before, NOW).map(w => w.id)).toEqual(['gemini-weekly'])
  const empty = read(NOW, { ...raw, windows: raw.windows.slice(0, 1) })
  expect(empty).toBeNull()
  expect(pendingAgyWindows(agyLimitInfo(empty), before, NOW)).toHaveLength(1)
  expect(pendingAgyWindows(null, before, NOW)).toEqual([])
  const next = agyLimitInfo(read(NOW, { ...raw, fetchedAtMs: NOW }), { now: NOW })
  expect(pendingAgyWindows(next, before, NOW)).toEqual([])
  const otherPlan = agyLimitInfo(read(NOW, { ...raw, planTier: 'Ultra' }), { now: NOW })
  expect(pendingAgyWindows(otherPlan, before, NOW)).toEqual([])
  const recoveredWindow = { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 4, resetsAt: NOW + HOUR }
  const recovered = read(NOW, { ...raw, fetchedAtMs: NOW, windows: [recoveredWindow] })
  expect(
    popFrame(payload({ agyLimits: recovered ?? null }))
      .map(textOf)
      .join(' '),
  ).toContain('7d: 4%')
})
