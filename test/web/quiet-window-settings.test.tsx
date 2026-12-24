// Settings, Board & Agents: the quiet window (#1096). Off shows the switch alone; on shows its
// hours and zone. Turning it on posts 23:00 to 08:00 in this machine's zone; the times post when
// the field is left, the zone when it is picked, off posts null. Read-only where the owner cannot edit.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { BoardPayload } from '../../src/core/payload.ts'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { PanelProvider } from '../../web/src/state/PanelProvider.tsx'
import { board, payload } from './support/board.tsx'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'

afterEach(restoreFetch)

const VP = { w: 1440, h: 900 }
const noop = () => {}

function props() {
  return {
    open: true,
    onClose: noop,
    onOpenProfiles: noop,
    onOpenWake: noop,
    onOpenPhones: noop,
    onOpenMokupilot: noop,
    onOpenAccess: noop,
    onOpenBackup: noop,
    onOpenUpdates: noop,
    onOpenHousekeeping: noop,
    onOpenTimeSettings: noop,
    onOpenCalendarSettings: noop,
    onOpenLocalPaths: noop,
    onOpenTeam: noop,
    onOpenDevices: noop,
  }
}

const OFF = { on: false, start: '23:00', end: '08:00', timeZone: 'Asia/Tokyo', localZone: 'Asia/Tokyo' }
const ON = { on: true, start: '23:00', end: '08:00', timeZone: 'Europe/Berlin', localZone: 'Asia/Tokyo' }

describe('SettingsPanel Board & Agents quiet window (#1096)', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const g = globalThis as Record<string, unknown>
  const KEYS = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'localStorage',
  ] as const
  const OWN = [
    'devicePixelRatio',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'addEventListener',
    'removeEventListener',
    'matchMedia',
  ] as const
  const saved = new Map<string, PropertyDescriptor | undefined>()

  beforeAll(() => {
    const win = dom.window as unknown as Record<string, unknown>
    for (const k of [...KEYS, ...OWN, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    for (const k of KEYS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
    g.IS_REACT_ACT_ENVIRONMENT = true
    Object.defineProperty(g, 'devicePixelRatio', { value: 1, configurable: true, writable: true })
    Object.defineProperty(g, 'ResizeObserver', {
      value: class {
        observe() {}
        disconnect() {}
      },
      configurable: true,
    })
    Object.defineProperty(g, 'requestAnimationFrame', { value: () => 0, configurable: true })
    Object.defineProperty(g, 'cancelAnimationFrame', { value: () => {}, configurable: true })
    Object.defineProperty(g, 'addEventListener', {
      value: dom.window.addEventListener.bind(dom.window),
      configurable: true,
    })
    Object.defineProperty(g, 'removeEventListener', {
      value: dom.window.removeEventListener.bind(dom.window),
      configurable: true,
    })
    Object.defineProperty(g, 'matchMedia', {
      value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      configurable: true,
    })
  })

  afterAll(() => {
    // The springs' loop is shared with the files after this one (#1176).
    stopAllSprings()
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(g, k, d)
      else delete g[k]
    }
  })

  test('the switch, the hours and the zone post through /api/settings; read-only without edit', async () => {
    const { createRoot } = await import('react-dom/client')
    const { SettingsPanel } = await import('../../web/src/components/settings/SettingsPanel.tsx')

    const host = dom.window.document.getElementById('root')
    if (!host) throw new Error('expected #root')
    const root = createRoot(host)

    const renderPanel = async (data: BoardPayload, canEdit = true) => {
      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={board({ data, canEdit })}>
              <PanelProvider viewport={() => VP}>
                <SettingsPanel {...props()} />
              </PanelProvider>
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
    }
    const fire = async (el: Element | null | undefined, type: string) => {
      if (!el) throw new Error('expected element')
      await act(async () => {
        el.dispatchEvent(new dom.window.Event(type, { bubbles: true }))
      })
    }
    const click = async (el: Element | null | undefined) => {
      if (!el) throw new Error('expected element')
      await act(async () => {
        el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
    }
    const sw = () => host.querySelector('button[role="switch"][aria-label="Quiet window"]') as HTMLButtonElement
    const start = () => host.querySelector('input[aria-label="Quiet window starts"]') as HTMLInputElement | null
    const end = () => host.querySelector('input[aria-label="Quiet window ends"]') as HTMLInputElement | null
    const zone = () => host.querySelector('select[aria-label="Time zone"]') as HTMLSelectElement | null
    /** A value typed into a field React controls: through the native setter, then input. */
    const type = async (el: HTMLInputElement | HTMLSelectElement | null, value: string, event: string) => {
      if (!el) throw new Error('expected field')
      const proto =
        el instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement : dom.window.HTMLInputElement
      Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set?.call(el, value)
      await fire(el, event)
    }

    // A board before the quiet window sent none: no row.
    await renderPanel(payload({}))
    await click([...host.querySelectorAll('.set-tab')][1])
    expect(sw()).toBeNull()

    // Off: the switch alone; turning it on posts 23:00 to 08:00 in this machine's zone.
    await renderPanel(payload({ quietWindow: OFF }))
    expect(sw().getAttribute('aria-checked')).toBe('false')
    expect(start()).toBeNull()
    let calls = answers([200, { ok: true }])
    await click(sw())
    await Bun.sleep(10)
    expect(sent(calls)).toEqual([
      ['/api/settings', 'POST', '1', { quietWindow: { start: '23:00', end: '08:00', timeZone: 'Asia/Tokyo' } }],
    ])

    // On: its hours and zone; a time goes when the field is left, the zone when picked, off is null.
    await renderPanel(payload({ quietWindow: ON }))
    expect(sw().getAttribute('aria-checked')).toBe('true')
    expect([start()?.value, end()?.value, zone()?.value]).toEqual(['23:00', '08:00', 'Europe/Berlin'])
    calls = answers([200, { ok: true }], [200, { ok: true }], [200, { ok: true }])
    await type(start(), '22:30', 'input')
    await fire(start(), 'focusout')
    await type(zone(), 'Asia/Tokyo', 'change')
    await click(sw())
    await Bun.sleep(10)
    expect(sent(calls).map(c => c[3])).toEqual([
      { quietWindow: { start: '22:30', end: '08:00', timeZone: 'Europe/Berlin' } },
      { quietWindow: { start: '23:00', end: '08:00', timeZone: 'Asia/Tokyo' } },
      { quietWindow: null },
    ])

    // Left unchanged, a time posts nothing.
    calls = answers()
    await renderPanel(payload({ quietWindow: ON }))
    await fire(end(), 'focusout')
    await Bun.sleep(10)
    expect(sent(calls)).toEqual([])

    // A window config.json has wrong is said under the switch.
    await renderPanel(payload({ quietWindow: { ...OFF, error: true } }))
    expect(host.textContent).toContain('The quiet window in config.json is not valid and is ignored')

    // Where the owner cannot edit: shown, not changed.
    await renderPanel(payload({ quietWindow: ON }), false)
    expect(sw().disabled).toBe(true)
    expect(start()?.disabled).toBe(true)
    expect(zone()?.disabled).toBe(true)

    await act(async () => root.unmount())
  })
})
