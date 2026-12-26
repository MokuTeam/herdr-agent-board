import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { missingKeys, translator } from '../../src/core/i18n/translator.ts'
import { type SpendReport, spendBreakdown } from '../../src/core/spend.ts'
import { isSessionDetail } from '../../web/src/api/client.ts'
import { Card } from '../../web/src/components/Card.tsx'
import { NavRail } from '../../web/src/components/NavRail.tsx'
import { SheetHead } from '../../web/src/components/sheet/SheetHead.tsx'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { byId, findAll } from './support/markup.ts'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'IS_REACT_ACT_ENVIRONMENT',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'ResizeObserver',
  'matchMedia',
  'devicePixelRatio',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch
const rafTimers = new Set<ReturnType<typeof setTimeout>>()

let createRoot: typeof import('react-dom/client').createRoot
let SpendPanel: typeof import('../../web/src/components/spend/SpendPanel.tsx').SpendPanel
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let PanelProvider: typeof import('../../web/src/state/PanelProvider.tsx').PanelProvider

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  for (const k of DOM_GLOBALS) {
    saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  }
  for (const k of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'MutationObserver',
    'getComputedStyle',
    'matchMedia',
  ] as const) {
    Object.defineProperty(g, k, { configurable: true, writable: true, value: win[k] })
  }
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.requestAnimationFrame = (f: (now: number) => void) => {
    const id = setTimeout(() => {
      rafTimers.delete(id)
      f(performance.now())
    }, 16)
    rafTimers.add(id)
    return id
  }
  g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => {
    rafTimers.delete(id)
    clearTimeout(id)
  }
  g.devicePixelRatio = 1
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;({ createRoot } = await import('react-dom/client'))
  ;({ SpendPanel } = await import('../../web/src/components/spend/SpendPanel.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ PanelProvider } = await import('../../web/src/state/PanelProvider.tsx'))
})

afterAll(() => {
  for (const id of rafTimers) clearTimeout(id)
  rafTimers.clear()
  globalThis.fetch = realFetch
  for (const k of DOM_GLOBALS) {
    const desc = saved.get(k)
    if (desc) Object.defineProperty(g, k, desc)
    else delete g[k]
  }
})

let root: Root | null = null
afterEach(() => {
  globalThis.fetch = realFetch
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  // The springs' loop is shared with the files after this one (#1176).
  stopAllSprings()
})

describe('Spend UI and detail', () => {
  test('i18n has no missing Russian keys for spend.*', () => {
    expect(missingKeys('ru')).toEqual([])
    const t = translator('en')
    expect(t('spend.title')).toBe('Token spend')
  })

  test('isSessionDetail accepts legacy detail and detail with spend, rejects malformed spend', () => {
    const base = {
      item: { key: 's1' },
      conversation: [],
      screen: '',
      dialog: null,
      checkout: false,
    }
    expect(isSessionDetail(base)).toBe(true)
    expect(
      isSessionDetail({
        ...base,
        spend: {
          total: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, responses: 1 },
          byDay: { '2026-11-23': { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, responses: 1 } },
        },
      }),
    ).toBe(true)
    expect(isSessionDetail({ ...base, spend: { total: { input: 'bad' }, byDay: {} } })).toBe(false)
  })

  test('SheetHead renders #sheet-spend only when spend > 0; compact Card never shows spend', () => {
    const it = item({ key: 's1', name: 'anna', context: 4000, activity: Date.now() })
    const withoutSpend = renderInBoard(<SheetHead item={it} missing={false} />, board(), 'en')
    expect(findAll(withoutSpend, n => n.attrs.get('id') === 'sheet-spend')).toHaveLength(0)

    const spend = {
      total: { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 0, total: 6500, responses: 3 },
      byDay: { '2026-11-23': { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 0, total: 6500, responses: 3 } },
    }
    const withSpend = renderInBoard(<SheetHead item={it} missing={false} spend={spend} />, board(), 'en')
    const el = byId(withSpend, 'sheet-spend')
    expect(JSON.stringify(el)).toContain('Spend 6.5k')

    const compactCard = renderInBoard(
      <Card
        item={it}
        selected={false}
        busy={undefined}
        placeholder={false}
        launch={undefined}
        onPointerDown={() => {}}
        onClick={() => {}}
        onKeyDown={() => {}}
      />,
      board(),
      'en',
    )
    expect(JSON.stringify(compactCard)).not.toContain('Spend')
  })

  test('NavRail shows spend-open only when onSpend is supplied', () => {
    const base = {
      expanded: true,
      onToggleExpand() {},
      drawerOpen: false,
      onCloseDrawer() {},
      activePlace: 'board' as const,
      onBoard() {},
      onSchedule() {},
      onCategories() {},
      onArchive() {},
      onSettings() {},
    }
    const without = renderInBoard(<NavRail {...base} />, board(), 'en')
    expect(findAll(without, n => n.attrs.get('id') === 'spend-open')).toHaveLength(0)

    const withBtn = renderInBoard(<NavRail {...base} onSpend={() => {}} />, board(), 'en')
    expect(byId(withBtn, 'spend-open')).toBeTruthy()
  })

  test('SpendPanel fetches nothing while closed and renders per-lane per-day table when opened', async () => {
    const fetched: string[] = []
    const sampleReport: SpendReport = {
      from: '2026-11-17',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      total: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, total: 5500, responses: 5 },
      lanes: [
        {
          lane: 'atlas',
          counts: { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 },
          byDay: {
            '2026-11-23': { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 },
          },
          sessions: 1,
        },
        {
          lane: 'personal',
          counts: { input: 200, output: 100, cacheRead: 1000, cacheWrite: 0, total: 1300, responses: 2 },
          byDay: {
            '2026-11-22': { input: 200, output: 100, cacheRead: 1000, cacheWrite: 0, total: 1300, responses: 2 },
          },
          sessions: 1,
        },
      ],
      days: [
        {
          day: '2026-11-22',
          counts: { input: 200, output: 100, cacheRead: 1000, cacheWrite: 0, total: 1300, responses: 2 },
          byLane: { personal: { input: 200, output: 100, cacheRead: 1000, cacheWrite: 0, total: 1300, responses: 2 } },
        },
        {
          day: '2026-11-23',
          counts: { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 },
          byLane: { atlas: { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 } },
        },
      ],
      sessions: [
        {
          key: 's1',
          name: 'anna-api',
          lane: 'atlas',
          agent: 'claude',
          counts: { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 },
          byDay: {
            '2026-11-23': { input: 800, output: 400, cacheRead: 3000, cacheWrite: 0, total: 4200, responses: 3 },
          },
        },
      ],
    }

    const first = sampleReport.sessions[0]
    if (!first) throw new Error('test setup')
    first.usage = [
      {
        agent: 'claude',
        model: 'claude-opus-5-5',
        profile: 'work',
        day: '2026-11-23',
        counts: first.counts,
        estimateUsd: 2,
      },
    ]
    const personal = sampleReport.lanes[1]
    if (!personal) throw new Error('test setup')
    // Fewer tokens than Claude but twice the cost. The unpriced model still has real usage.
    sampleReport.sessions.push({
      key: 's2',
      name: 'other',
      lane: personal.lane,
      agent: 'agy',
      counts: personal.counts,
      byDay: personal.byDay,
      usage: [
        {
          agent: 'agy',
          model: 'gemini-4-neon',
          day: '2026-11-22',
          profile: null,
          counts: { ...personal.counts, input: 100, total: 1200, responses: 1 },
          estimateUsd: 4,
        },
        {
          agent: 'agy',
          model: 'new-model',
          day: '2026-11-22',
          profile: null,
          counts: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100, responses: 1 },
          estimateUsd: null,
        },
      ],
    })
    sampleReport.breakdown = spendBreakdown(sampleReport.sessions, sampleReport.from, sampleReport.to, [], ['pi'])
    sampleReport.hourly = [{ lane: 'atlas', day: '2026-11-23', seconds: 1800, estimateUsd: 2, estimateUsdPerHour: 4 }]
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input))
      return new Response(JSON.stringify(sampleReport), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const host = dom.window.document.getElementById('root') as HTMLElement
    const ctx = board({
      data: payload({
        categories: [
          {
            id: 'atlas',
            title: 'Atlas',
            color: '#007AFF',
            colorName: 'blue',
            paths: [],
            configured: true,
            fallback: false,
          },
          {
            id: 'personal',
            title: 'Personal',
            color: '#34C759',
            colorName: 'green',
            paths: [],
            configured: true,
            fallback: false,
          },
        ],
        time: { seq: 1, date: '2026-11-23', today: {} },
      }),
    })

    root = createRoot(host)
    act(() => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={false} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
    })
    expect(fetched).toEqual([])

    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={true} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
      await Promise.resolve()
    })
    expect(fetched).toEqual(['/api/spend?from=2026-11-17&to=2026-11-23'])
    const tabs = Array.from(host.querySelectorAll('.time-views [role="tab"]'))
    expect(tabs.map(tab => tab.textContent)).toEqual(['Day', '7 days', 'Month', 'Range'])
    expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false'])
    const text = host.textContent ?? ''
    expect(text).toContain('Token spend')
    expect(text).toContain('5.5k')
    expect(text).toContain('Atlas')
    expect(text).toContain('Personal')
    expect(text).toContain('anna-api')
    expect(text).toContain('piNo data')
    expect(text).toContain('Opus 5.5')
    expect(host.querySelector('[title="claude-opus-5-5"]')?.textContent).toBe('Opus 5.5')
    expect(text).not.toContain('Codex')
    expect(host.querySelector('.spend-legend')?.textContent).toContain('Claude Code 33%')
    const rowBars = (title: string) =>
      host.querySelectorAll<HTMLButtonElement>(`[title="${title}"] ~ td .spend-spark button`)
    const height = (title: string, index: number) =>
      rowBars(title)[index]?.querySelector<HTMLElement>('.spend-mark')?.style.height
    const bars = rowBars('claude-opus-5-5')
    expect(bars).toHaveLength(7)
    expect(height('Claude Code', 6)).toBe('9px')
    expect(height('Antigravity', 5)).toBe('18px')
    expect(height('claude-opus-5-5', 6)).toBe('9px')
    expect(rowBars('pi')[0]?.getAttribute('aria-label')).toContain('No data')
    expect(rowBars('pi')[0]?.querySelector('[data-empty="missing"]')).toBeTruthy()
    expect(rowBars('new-model')[5]?.getAttribute('aria-label')).toContain('No price · Tokens 100')
    expect(rowBars('new-model')[5]?.querySelector('[data-unpriced]')).toBeTruthy()
    expect(bars[0]?.getAttribute('aria-label')).toContain('No usage')
    expect(bars[0]?.querySelector('[data-empty="idle"]')).toBeTruthy()
    expect(bars[6]?.getAttribute('aria-label')).toContain('$2.00 · Tokens')
    expect(host.querySelector('.time-total')?.textContent).toBe('$6.00*')
    await act(async () => {
      bars[0]?.focus()
    })
    expect(host.querySelector('.spend-model td')?.textContent).toBe('No usage')
    await act(async () => {
      bars[6]?.focus()
    })
    expect(host.querySelector('.spend-model td:nth-child(3)')?.textContent).toBe('$2.00')
    expect(text).toContain('work')
    expect(text).toContain('Subscriptions have a fixed fee.')
    expect(text).toContain('$4.00/h')
    const click = async (selector: string) => {
      const button = host.querySelector<HTMLButtonElement>(selector)
      if (!button) throw new Error(`missing ${selector}`)
      await act(async () => button.click())
    }
    const edit = async (field: number, date: string) => {
      const input = host.querySelectorAll<HTMLInputElement>('input[type=date]')[field]
      if (!input) throw new Error('missing date field')
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, date)
        input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
    }
    sampleReport.from = '2026-11-01'
    await click('[data-id="month"]')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-11-01&to=2026-11-23')
    expect(host.querySelector('.time-date')?.textContent).toBe('November 2026')
    expect(rowBars('claude-opus-5-5')).toHaveLength(23)
    expect(height('Claude Code', 22)).toBe('9px')
    expect(height('Antigravity', 21)).toBe('18px')
    await click('.spend-model button:last-child')
    expect(fetched.at(-1)).toBe('/api/spend?day=2026-11-23')
    expect(host.querySelector('[data-id="day"]')?.getAttribute('aria-selected')).toBe('true')
    const dates = () => Array.from(host.querySelectorAll<HTMLInputElement>('input[type=date]'), input => input.value)
    await click('[data-id="custom"]')
    expect(dates()).toEqual(['2026-11-23', '2026-11-23'])
    await click('[data-id="month"]')
    await click('[aria-label="Previous month"]')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-10-01&to=2026-10-31')
    await click('[aria-label="Next month"]')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-11-01&to=2026-11-23')
    await click('.time-prev')
    await click('.time-today')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-11-01&to=2026-11-23')
    await click('.time-chips button:nth-child(2)')
    expect(host.querySelector('.time-total')?.textContent).toBe('$2.00')
    expect(host.textContent).toContain('$4.00/h')

    await click('[data-id="custom"]')
    expect(dates()).toEqual(['2026-11-01', '2026-11-23'])
    const beforeFuture = fetched.length
    await edit(1, '2026-12-01')
    expect(dates()).toEqual(['2026-11-01', '2026-11-23'])
    await edit(0, '2026-11-24')
    expect(host.textContent).toContain('start date cannot be in the future')
    expect(fetched).toHaveLength(beforeFuture)
    sampleReport.from = '2026-10-24'
    await edit(0, sampleReport.from)
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-10-24&to=2026-11-23')
    expect(rowBars('Claude Code')).toHaveLength(31)
    expect(host.querySelector('.time-total')?.textContent).toBe('$2.00')
    await click('.time-chips button')
    sampleReport.from = '2026-10-23'
    await edit(0, sampleReport.from)
    expect(rowBars('Claude Code')).toHaveLength(5)
    expect(height('Claude Code', 4)).toBe('9px')
    expect(height('Antigravity', 4)).toBe('18px')
    expect(rowBars('Claude Code')[0]?.getAttribute('aria-label')).toContain('Fri, Oct 23 - Mon, Oct 26')
    await click('.spend-model button:first-child')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-10-23&to=2026-10-26')
    await click('.time-prev')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-10-19&to=2026-10-22')
    await click('.time-today')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-11-20&to=2026-11-23')
    const count = fetched.length
    await edit(1, '2026-11-19')
    expect(host.textContent).toContain('on or after')
    await edit(1, '')
    expect(host.textContent).toContain('Choose a start and end date')
    await edit(0, '2026-08-23')
    await edit(1, '2026-11-23')
    expect(host.textContent).toContain('92 days')
    expect(fetched).toHaveLength(count)
    sampleReport.from = '2026-08-24'
    await edit(0, sampleReport.from)
    expect(rowBars('Claude Code')).toHaveLength(14)
    await click('.spend-model button:last-child')
    expect(fetched.at(-1)).toBe('/api/spend?from=2026-11-17&to=2026-11-23')
    expect(host.querySelector('[data-id="week"]')?.getAttribute('aria-selected')).toBe('true')
  })

  for (const [zone, at, month] of [
    ['America/Los_Angeles', '2027-01-01T04:00:00Z', 'from=2026-12-01&to=2026-12-31'],
    ['Asia/Tokyo', '2026-12-31T18:00:00Z', 'from=2027-01-01&to=2027-01-01'],
  ] as const) {
    test(`Month follows the first report's day without Time in ${zone}`, async () => {
      const fetched: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetched.push(String(input))
        const params = new URL(String(input), 'http://localhost').searchParams
        return Response.json({
          from: params.get('from'),
          to: params.get('to'),
          zone,
          lane: null,
          total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 },
          lanes: [],
          days: [],
          sessions: [],
        })
      }) as typeof fetch
      const host = dom.window.document.getElementById('root') as HTMLElement
      root = createRoot(host)
      setSystemTime(Date.parse(at))
      try {
        await act(async () => {
          root?.render(
            <I18nProvider lang="en">
              <BoardContext.Provider value={board()}>
                <PanelProvider>
                  <SpendPanel open={true} onClose={() => {}} />
                </PanelProvider>
              </BoardContext.Provider>
            </I18nProvider>,
          )
        })
        await act(async () => host.querySelector<HTMLButtonElement>('[data-id="month"]')?.click())
        expect(fetched.at(-1)).toBe(`/api/spend?${month}`)
      } finally {
        setSystemTime()
      }
    })
  }

  test('SpendPanel cancels superseded requests, including a pending local fallback', async () => {
    const calls: { url: string; signal: AbortSignal; reply(res: Response): void }[] = []
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal
      if (!signal) throw new Error('missing signal')
      return new Promise<Response>(reply => {
        calls.push({ url: String(input), signal, reply })
      })
    }) as typeof fetch

    const host = dom.window.document.getElementById('root') as HTMLElement
    const ctx = board({ data: payload({ time: { seq: 1, date: '2026-11-23', today: {} } }) })
    root = createRoot(host)
    const render = (open: boolean) =>
      act(async () => {
        root?.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={ctx}>
              <PanelProvider>
                <SpendPanel open={open} onClose={() => {}} />
              </PanelProvider>
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
    const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)?.click())
    const offline = () => Response.json({ error: 'node-master-offline' }, { status: 503 })
    await render(true)
    await click('[data-id="month"]')
    expect(calls[0]?.signal.aborted).toBe(true)
    await act(async () => calls[1]?.reply(offline()))
    expect(calls[2]?.url).toBe('/api/spend?from=2026-11-01&to=2026-11-23&local=1')
    expect(calls[2]?.signal.aborted).toBe(false)
    await click('.time-prev')
    expect(calls[2]?.signal.aborted).toBe(true)
    expect(calls[3]?.signal.aborted).toBe(false)

    await click('[data-id="custom"]')
    const input = host.querySelector<HTMLInputElement>('input[type=date]')
    if (!input) throw new Error('missing date field')
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, '')
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    expect(calls[3]?.signal.aborted).toBe(true)
    // A delayed response must not start a local read while the dates are invalid.
    await act(async () => calls[3]?.reply(offline()))
    expect(calls).toHaveLength(4)

    await click('[data-id="week"]')
    await render(false)
    expect(calls[4]?.signal.aborted).toBe(true)
    await render(true)
    act(() => root?.unmount())
    root = null
    expect(calls[5]?.signal.aborted).toBe(true)
  })

  test('SpendPanel clears prior error immediately when reloading starts', async () => {
    let resolveSecond: ((res: Response) => void) | null = null
    let call = 0
    globalThis.fetch = (() => {
      call++
      if (call === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'boom-first' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }
      return new Promise<Response>(resolve => {
        resolveSecond = resolve
      })
    }) as unknown as typeof fetch

    const host = dom.window.document.getElementById('root') as HTMLElement
    const ctx = board({
      data: payload({ time: { seq: 1, date: '2026-11-23', today: {} } }),
    })

    root = createRoot(host)
    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={true} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
      await Promise.resolve()
    })
    expect(host.textContent).toContain('boom-first')

    // Close and reopen: stale error must not linger while second request is in flight.
    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={false} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
    })
    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={true} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
    })
    expect(host.textContent).not.toContain('boom-first')

    await act(async () => {
      resolveSecond?.(
        new Response(
          JSON.stringify({
            from: '2026-11-17',
            to: '2026-11-23',
            zone: 'UTC',
            lane: null,
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, responses: 0 },
            lanes: [],
            days: [],
            sessions: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await Promise.resolve()
    })
  })

  test('SpendPanel renders By device section, offline/old labels, device badges, and updates device counts on lane filter', async () => {
    const multiReport: SpendReport = {
      from: '2026-11-17',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      total: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500, responses: 3 },
      lanes: [
        {
          lane: 'atlas',
          counts: { input: 600, output: 300, cacheRead: 0, cacheWrite: 0, total: 900, responses: 2 },
          byDay: { '2026-11-23': { input: 600, output: 300, cacheRead: 0, cacheWrite: 0, total: 900, responses: 2 } },
          sessions: 2,
        },
        {
          lane: 'personal',
          counts: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 },
          byDay: { '2026-11-23': { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 } },
          sessions: 1,
        },
      ],
      days: [
        {
          day: '2026-11-23',
          counts: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500, responses: 3 },
          byLane: {
            atlas: { input: 600, output: 300, cacheRead: 0, cacheWrite: 0, total: 900, responses: 2 },
            personal: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 },
          },
        },
      ],
      sessions: [
        {
          key: '@server-1:s2',
          name: 'node-atlas',
          lane: 'atlas',
          agent: 'claude',
          device: 'server-1',
          counts: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 },
          byDay: { '2026-11-23': { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 } },
        },
        {
          key: 's3',
          name: 'laptop-pers',
          lane: 'personal',
          agent: 'claude',
          device: 'laptop',
          counts: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 },
          byDay: { '2026-11-23': { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 } },
        },
        {
          key: 's1',
          name: 'laptop-atlas',
          lane: 'atlas',
          agent: 'claude',
          device: 'laptop',
          counts: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, total: 300, responses: 1 },
          byDay: { '2026-11-23': { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, total: 300, responses: 1 } },
        },
      ],
      devices: [
        {
          id: 'laptop',
          title: 'Laptop',
          status: 'ok',
          counts: { input: 600, output: 300, cacheRead: 0, cacheWrite: 0, total: 900, responses: 2 },
          sessions: 2,
        },
        {
          id: 'server-1',
          title: 'Server 1',
          status: 'ok',
          counts: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600, responses: 1 },
          sessions: 1,
        },
        { id: 'server-2', title: 'Server 2', status: 'offline' },
        { id: 'server-3', title: 'Server 3', status: 'old' },
        { id: 'server-4', title: 'Server 4', status: 'old', detail: 'range' },
        { id: 'server-5', title: 'Server 5', status: 'error', detail: 'timeout' },
      ],
    }

    for (const row of multiReport.sessions) {
      row.agent = 'codex'
      row.usage = [
        {
          agent: 'codex',
          day: multiReport.to,
          counts: row.counts,
          model: 'gpt-6.3-astra',
          profile: row.lane === 'atlas' ? 'Codex · bbbbbbbbbb' : 'Codex · aaaaaaaaaa',
          estimateUsd: 1,
        },
      ]
    }
    multiReport.breakdown = spendBreakdown(multiReport.sessions, multiReport.from, multiReport.to)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify(multiReport), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch

    const host = dom.window.document.getElementById('root') as HTMLElement
    const ctx = board({
      data: payload({
        categories: [
          {
            id: 'atlas',
            title: 'Atlas',
            color: '#007AFF',
            colorName: 'blue',
            paths: [],
            configured: true,
            fallback: false,
          },
          {
            id: 'personal',
            title: 'Personal',
            color: '#34C759',
            colorName: 'green',
            paths: [],
            configured: true,
            fallback: false,
          },
        ],
        time: { seq: 1, date: '2026-11-23', today: {} },
      }),
    })

    root = createRoot(host)
    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={true} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
      await Promise.resolve()
    })

    const text = host.textContent ?? ''
    expect(text).toContain('By device')
    expect(text).toContain('Laptop')
    expect(text).toContain('Server 1')
    expect(text).toContain('Server 2')
    expect(text).toContain('not counted, offline')
    expect(text).toContain('Server 3')
    expect(text).toContain('not counted, too old')
    expect(text).toContain("This computer's board is too old for ranges over 6 weeks.")
    expect(text).toContain('Still counting, try again in a minute.')
    expect(text).not.toContain('not counted, error')
    expect(text).toContain('1.5k')

    const accounts = () =>
      Array.from(host.querySelectorAll('.spend-comparison th[title^="Codex "]'), th => th.textContent)
    expect(accounts()).toEqual(['Codex 2', 'Codex 1'])
    // Click Atlas lane chip -> Laptop updates from 900 to 300
    const atlasBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Atlas'))
    expect(atlasBtn).toBeTruthy()
    await act(async () => {
      atlasBtn?.click()
    })
    const laptopRow = Array.from(host.querySelectorAll('.spend-device-row')).find(el =>
      el.textContent?.includes('Laptop'),
    )
    expect(accounts()).toEqual(['Codex 2'])
    expect(laptopRow?.textContent).toContain('300')
    expect(laptopRow?.textContent).toContain('1 session')
  })

  test('SpendPanel on a node falls back to &local=1 with a local-only note when master relay returns 503/504', async () => {
    const requested: string[] = []
    const localReport: SpendReport = {
      from: '2026-11-17',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      total: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 },
      lanes: [
        {
          lane: 'atlas',
          counts: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 },
          byDay: { '2026-11-23': { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 } },
          sessions: 1,
        },
      ],
      days: [
        {
          day: '2026-11-23',
          counts: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 },
          byLane: { atlas: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 } },
        },
      ],
      sessions: [
        {
          key: 's-node',
          name: 'node-local',
          lane: 'atlas',
          agent: 'claude',
          counts: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 },
          byDay: { '2026-11-23': { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, total: 450, responses: 2 } },
        },
      ],
    }

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      requested.push(url)
      if (!url.includes('local=1')) {
        return new Response(JSON.stringify({ ok: false, error: 'node-master-offline' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(localReport), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const host = dom.window.document.getElementById('root') as HTMLElement
    const ctx = board({
      data: payload({
        categories: [
          {
            id: 'atlas',
            title: 'Atlas',
            color: '#007AFF',
            colorName: 'blue',
            paths: [],
            configured: true,
            fallback: false,
          },
        ],
        time: { seq: 1, date: '2026-11-23', today: {} },
      }),
    })

    root = createRoot(host)
    await act(async () => {
      root?.render(
        <I18nProvider lang="en">
          <BoardContext.Provider value={ctx}>
            <PanelProvider>
              <SpendPanel open={true} onClose={() => {}} />
            </PanelProvider>
          </BoardContext.Provider>
        </I18nProvider>,
      )
      await Promise.resolve()
    })

    expect(requested).toEqual([
      '/api/spend?from=2026-11-17&to=2026-11-23',
      '/api/spend?from=2026-11-17&to=2026-11-23&local=1',
    ])
    const text = host.textContent ?? ''
    expect(text).toContain('Master is unreachable: showing this device only.')
    expect(text).toContain('450')
    expect(text).toContain('node-local')
  })
})
