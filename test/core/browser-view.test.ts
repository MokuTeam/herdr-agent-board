import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mokutabDataDir } from '../../src/adapters/mokutab-viewer.ts'
import {
  appendTakeoverEntry,
  type BrowserMatchItem,
  type BrowserTab,
  browserViewConfig,
  browserViewOn,
  DEFAULT_BRIDGE_URL,
  matchTabsToItems,
  parseBridgeEvent,
  parseBrowserInput,
  parseBrowserTabs,
  parseStreamParams,
  summarizeBrowserTabs,
} from '../../src/core/browser-view.ts'
import { nodePart } from '../../src/core/node-items.ts'

const tab = (fields: Partial<BrowserTab> = {}): BrowserTab => ({
  pane: 'w1:p1',
  session: 's1',
  mcp_session_started: '2026-12-07T17:00:00.000Z',
  profile: 'work',
  tab_id: 101,
  window_id: 1,
  url: 'https://example.com/',
  title: 'Example',
  kind: 'lease',
  since: '2026-12-07T17:01:00.000Z',
  holder: { kind: 'agent', since: '2026-12-07T17:01:00.000Z' },
  ...fields,
})

const item = (fields: Partial<BrowserMatchItem> = {}): BrowserMatchItem => ({
  key: 's1',
  session: 's1',
  pane: 'w1:p1',
  sleeping: false,
  since: Date.parse('2026-12-07T16:55:00.000Z'),
  ...fields,
})

describe('browserView config', () => {
  test('on by default, false disables, non-loopback url falls back to default', () => {
    expect(browserViewOn({})).toBe(true)
    expect(browserViewOn({ browserView: false })).toBe(false)
    expect(browserViewOn({ browserView: { on: false } })).toBe(false)
    expect(browserViewConfig({ browserView: { url: 'http://127.0.0.1:23456/', dataDir: ' /tmp/mt ' } })).toEqual({
      on: true,
      url: 'http://127.0.0.1:23456',
      dataDir: '/tmp/mt',
    })
    expect(browserViewConfig({ browserView: { url: 'https://evil.example:12306' } }).url).toBe(DEFAULT_BRIDGE_URL)
  })

  test('mokutabDataDir falls back to ~/.workatomcp when ~/.mokutab/view-token is absent', () => {
    const home = mkdtempSync(join(tmpdir(), 'mokutab-home-'))
    try {
      expect(mokutabDataDir(null, {}, home)).toBe(join(home, '.mokutab'))
      const legacy = join(home, '.workatomcp')
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'view-token'), 'tok-legacy\n')
      expect(mokutabDataDir(null, {}, home)).toBe(legacy)

      const primary = join(home, '.mokutab')
      mkdirSync(primary, { recursive: true })
      writeFileSync(join(primary, 'view-token'), 'tok-primary\n')
      expect(mokutabDataDir(null, {}, home)).toBe(primary)
      expect(mokutabDataDir('/custom/dir', {}, home)).toBe('/custom/dir')
      expect(mokutabDataDir(null, { MOKUTAB_DATA_DIR: '/env/dir' }, home)).toBe('/env/dir')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('matching tabs to cards', () => {
  test('matches by session first and does not leak to another session in the same pane', () => {
    const claudeS2 = item({ key: 's2', session: 's2', pane: 'w1:p1' })
    const agyP1 = item({ key: 'pane-w1:p1', session: null, pane: 'w1:p1', since: null })
    const tFromS1 = tab({ session: 's1', pane: 'w1:p1' })
    const tFromAgy = tab({ session: null, pane: 'w1:p1', tab_id: 202 })

    const m1 = matchTabsToItems([tFromS1], [claudeS2])
    expect(m1.size).toBe(0)

    const m2 = matchTabsToItems([tFromAgy], [agyP1])
    expect(m2.get('pane-w1:p1')?.map(t => t.tab_id)).toEqual([202])
  })

  test('ignores tabs of an MCP session started before max(paneStartedAt, since)', () => {
    const oldTab = tab({ mcp_session_started: '2026-12-07T16:00:00.000Z' })
    const midTab = tab({ tab_id: 103, mcp_session_started: '2026-12-07T17:02:00.000Z' })
    const freshTab = tab({ tab_id: 102, mcp_session_started: '2026-12-07T17:05:00.000Z' })

    // When pane restarts after session, paneStartedAt is the stricter cutoff.
    const paneNewer = item({
      paneStartedAt: Date.parse('2026-12-07T17:00:00.000Z'),
      since: Date.parse('2026-12-07T16:30:00.000Z'),
    })
    expect(
      matchTabsToItems([oldTab, freshTab], [paneNewer])
        .get('s1')
        ?.map(t => t.tab_id),
    ).toEqual([102])

    // When pane outlives an agent restart, since is newer than paneStartedAt and must win.
    const agentNewer = item({
      paneStartedAt: Date.parse('2026-12-07T16:00:00.000Z'),
      since: Date.parse('2026-12-07T17:03:00.000Z'),
    })
    expect(
      matchTabsToItems([oldTab, midTab, freshTab], [agentNewer])
        .get('s1')
        ?.map(t => t.tab_id),
    ).toEqual([102])
  })

  test('ignores remote node items and sleeping pane cards without session', () => {
    const remote = item({ key: '@n1:s1', device: 'n1' })
    const sleepingAgy = item({ key: 'pane-w1:p1', session: null, pane: 'w1:p1', sleeping: true })
    const matched = matchTabsToItems(
      [tab({ session: 's1' }), tab({ session: null, pane: 'w1:p1' })],
      [remote, sleepingAgy],
    )
    expect(matched.size).toBe(0)
  })

  test('summarizes count and person holder', () => {
    expect(summarizeBrowserTabs([])).toBeUndefined()
    expect(summarizeBrowserTabs([tab(), tab({ tab_id: 2, holder: { kind: 'person', since: '' } })])).toEqual({
      count: 2,
      holder: 'person',
    })
  })
})

describe('contract parsers & validation', () => {
  test('parseBrowserTabs handles version 1, spaces in profiles, and drops invalid entries', () => {
    expect(parseBrowserTabs({ version: 2, tabs: [] })).toBeNull()
    const got = parseBrowserTabs({
      version: 1,
      tabs: [
        tab(),
        tab({ profile: 'Profile 1', tab_id: 102 }),
        { profile: 'bad\nname', tab_id: 1 },
        { profile: '   ', tab_id: 2 },
        { profile: 'a'.repeat(129), tab_id: 3 },
        { profile: 'work', tab_id: 0 },
      ],
    })
    expect(got?.map(t => [t.profile, t.tab_id])).toEqual([
      ['work', 101],
      ['Profile 1', 102],
    ])
  })

  test('parseBridgeEvent parses frame, meta, control, error', () => {
    expect(
      parseBridgeEvent({
        type: 'frame',
        data: 'abc',
        width: 400,
        height: 300,
        viewport_width: 1200,
        viewport_height: 900,
        device_scale: 2,
        page_scale_factor: 1.5,
        offset_top: 24,
        ts: 42,
      }),
    ).toEqual({
      type: 'frame',
      data: 'abc',
      width: 400,
      height: 300,
      viewport_width: 1200,
      viewport_height: 900,
      device_scale: 2,
      page_scale_factor: 1.5,
      offset_top: 24,
      ts: 42,
    })
    expect(parseBridgeEvent({ type: 'control', holder: 'person' })).toEqual({ type: 'control', holder: 'person' })
    expect(parseBridgeEvent({ type: 'error', code: 'tab_closed', message: 'gone' })).toEqual({
      type: 'error',
      code: 'tab_closed',
      message: 'gone',
    })
    expect(parseBridgeEvent({ type: 'unknown' })).toBeNull()
  })

  test('parseBrowserInput validates types, bounds and modifiers', () => {
    expect(parseBrowserInput({ type: 'take' })).toEqual({ ok: true, msg: { type: 'take' } })
    expect(
      parseBrowserInput({
        type: 'mouse',
        event: 'down',
        x: 100,
        y: 200,
        button: 'left',
        click_count: 1,
        modifiers: 2,
      }).ok,
    ).toBe(true)
    expect(parseBrowserInput({ type: 'mouse', event: 'down', x: -1, y: 10, button: 'left' }).ok).toBe(false)
    expect(parseBrowserInput({ type: 'wheel', x: 10, y: 10, delta_x: 0, delta_y: 120, modifiers: 0 }).ok).toBe(true)
    expect(
      parseBrowserInput({ type: 'key', event: 'down', key: 'a', code: 'KeyA', key_code: 65, modifiers: 0 }).ok,
    ).toBe(true)
    expect(parseBrowserInput({ type: 'text', text: '' }).ok).toBe(false)
    expect(parseBrowserInput({ type: 'text', text: '123456' })).toEqual({
      ok: true,
      msg: { type: 'text', text: '123456' },
    })
  })

  test('parseStreamParams validates profile (incl. spaces), tab_id and clamps optional size/quality', () => {
    expect(parseStreamParams(new URLSearchParams('profile=bad%0Ax&tab_id=1')).ok).toBe(false)
    expect(parseStreamParams(new URLSearchParams('profile=%20%20&tab_id=1')).ok).toBe(false)
    expect(parseStreamParams(new URLSearchParams('profile=work&tab_id=0')).ok).toBe(false)
    expect(parseStreamParams(new URLSearchParams('profile=Profile%201&tab_id=5'))).toEqual({
      ok: true,
      params: { profile: 'Profile 1', tab_id: 5 },
    })
    expect(parseStreamParams(new URLSearchParams('profile=work&tab_id=55&max_width=99999&quality=0'))).toEqual({
      ok: true,
      params: { profile: 'work', tab_id: 55, max_width: 4096, quality: 1 },
    })
  })

  test('appendTakeoverEntry caps history', () => {
    let list = appendTakeoverEntry(undefined, { op: 'take', profile: 'w', tabId: 1, at: 1, by: 'owner' }, 2)
    list = appendTakeoverEntry(list, { op: 'release', profile: 'w', tabId: 1, at: 2, by: 'owner', reason: 'owner' }, 2)
    list = appendTakeoverEntry(list, { op: 'take', profile: 'w', tabId: 1, at: 3, by: 'owner' }, 2)
    expect(list.map(e => e.at)).toEqual([2, 3])
  })

  test('nodePart validates item.browser and drops malformed values', () => {
    const part = nodePart(
      {
        items: [
          { key: 's1', name: 'One', browser: { count: 2, holder: 'person' } },
          { key: 's2', name: 'BadCount', browser: { count: 0, holder: 'agent' } },
          { key: 's3', name: 'BadHolder', browser: { count: 1, holder: 'other' } },
        ],
      },
      'n1',
    )
    expect(part?.items[0]?.browser).toEqual({ count: 2, holder: 'person' })
    expect(part?.items[1]?.browser).toBeUndefined()
    expect(part?.items[2]?.browser).toBeUndefined()
  })
})
