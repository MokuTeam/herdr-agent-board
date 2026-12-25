// Pure protocol types, validation, config parsing and tab-to-card matching for the MokuTab
// viewer API (MokuTeam/MokuTab#48 contract v1, #1185). Everything bridge-shaped lives here so
// server routes, adapters, tests and the web viewer share one definition.

import type { Config, Item } from './types.ts'

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:12306'
export const DEFAULT_POLL_MS = 5_000
export const MAX_BROWSER_LOG = 50
export const MAX_BROWSER_TEXT = 16_384
export const MAX_BROWSER_PROFILE = 128

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MOUSE_EVENTS = new Set(['down', 'up', 'move'])
const MOUSE_BUTTONS = new Set(['left', 'middle', 'right', 'none'])
const KEY_EVENTS = new Set(['down', 'up'])
const HOLDERS = new Set(['agent', 'person'])

/** Valid Chrome profile name: trimmed non-empty, up to 128 chars, no ASCII control characters. */
export function isValidProfile(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_BROWSER_PROFILE) return false
  if (!v.trim()) return false
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return false
  }
  return true
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

export interface BrowserTabHolder {
  kind: 'agent' | 'person'
  since: string
}

export interface BrowserTab {
  pane: string | null
  session: string | null
  mcp_session_started: string | null
  profile: string
  tab_id: number
  window_id: number
  url: string
  title: string
  kind: 'lease' | 'opened'
  since: string
  holder: BrowserTabHolder
}

export interface ItemBrowserView {
  count: number
  holder: 'agent' | 'person'
}

export type BrowserStreamEvent =
  | {
      type: 'frame'
      data: string
      width: number
      height: number
      viewport_width?: number
      viewport_height?: number
      device_scale: number
      page_scale_factor?: number
      offset_top?: number
      ts: number
    }
  | { type: 'meta'; url: string; title: string }
  | { type: 'control'; holder: 'agent' | 'person' }
  | { type: 'error'; code: string; message: string }

export type BrowserInputMessage =
  | { type: 'take' }
  | { type: 'release' }
  | {
      type: 'mouse'
      event: 'down' | 'up' | 'move'
      x: number
      y: number
      button: 'left' | 'middle' | 'right' | 'none'
      click_count: number
      modifiers: number
    }
  | { type: 'wheel'; x: number; y: number; delta_x: number; delta_y: number; modifiers: number }
  | {
      type: 'key'
      event: 'down' | 'up'
      key: string
      code: string
      text?: string
      key_code: number
      modifiers: number
    }
  | { type: 'text'; text: string }

/** Whether an input only lets go: the tab given back, a button or a key that comes up. */
export function letsGo(input: unknown): boolean {
  return isRecord(input) && (input.type === 'release' || input.event === 'up')
}

export interface BrowserStreamParams {
  profile: string
  tab_id: number
  max_width?: number
  max_height?: number
  quality?: number
}

export interface BrowserTakeoverEntry {
  op: 'take' | 'release'
  profile: string
  tabId: number
  at: number
  by: 'owner'
  reason?: 'owner' | 'close' | 'bridge' | 'ownership'
}

export interface BrowserViewConfig {
  on: boolean
  url: string
  dataDir: string | null
}

/** Whether the browser viewer is enabled: on unless `browserView: false` or `{ on: false }`. */
export function browserViewOn(cfg: Pick<Config, 'browserView'>): boolean {
  if (cfg.browserView === false) return false
  if (isRecord(cfg.browserView) && cfg.browserView.on === false) return false
  return true
}

function loopbackBridgeUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_BRIDGE_URL
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_BRIDGE_URL
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return DEFAULT_BRIDGE_URL
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return DEFAULT_BRIDGE_URL
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.origin}${path === '/' ? '' : path}`
  } catch {
    return DEFAULT_BRIDGE_URL
  }
}

/** Read `cfg.browserView`: switch, loopback bridge URL, and optional MokuTab data dir override. */
export function browserViewConfig(cfg: Pick<Config, 'browserView'>): BrowserViewConfig {
  const on = browserViewOn(cfg)
  const raw = isRecord(cfg.browserView) ? cfg.browserView : null
  const dataDir = raw && typeof raw.dataDir === 'string' && raw.dataDir.trim() ? raw.dataDir.trim() : null
  return {
    on,
    url: loopbackBridgeUrl(raw?.url),
    dataDir,
  }
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function asHolder(v: unknown): BrowserTabHolder {
  if (!isRecord(v)) return { kind: 'agent', since: '' }
  return {
    kind: v.kind === 'person' ? 'person' : 'agent',
    since: typeof v.since === 'string' ? v.since : '',
  }
}

/** Parse a `GET /view/tabs` answer; null when it is not contract v1's shape. */
export function parseBrowserTabs(raw: unknown): BrowserTab[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.tabs)) return null
  if (raw.version !== undefined && raw.version !== 1) return null
  const tabs: BrowserTab[] = []
  for (const t of raw.tabs) {
    if (!isRecord(t)) continue
    if (!isValidProfile(t.profile)) continue
    if (!isIntIn(t.tab_id, 1, Number.MAX_SAFE_INTEGER)) continue
    tabs.push({
      pane: asNullableStr(t.pane),
      session: asNullableStr(t.session),
      mcp_session_started: asNullableStr(t.mcp_session_started),
      profile: t.profile,
      tab_id: t.tab_id,
      window_id: isIntIn(t.window_id, 0, Number.MAX_SAFE_INTEGER) ? t.window_id : 0,
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      kind: t.kind === 'opened' ? 'opened' : 'lease',
      since: typeof t.since === 'string' ? t.since : '',
      holder: asHolder(t.holder),
    })
  }
  return tabs
}

/** Parse one JSON message from the bridge's `/view/stream` WebSocket. */
export function parseBridgeEvent(raw: unknown): BrowserStreamEvent | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null
  switch (raw.type) {
    case 'frame': {
      if (typeof raw.data !== 'string' || !raw.data) return null
      if (!isFiniteNum(raw.width) || raw.width <= 0 || !isFiniteNum(raw.height) || raw.height <= 0) return null
      const deviceScale = isFiniteNum(raw.device_scale) && raw.device_scale > 0 ? raw.device_scale : 1
      const ts = isFiniteNum(raw.ts) ? raw.ts : 0
      const vw = isFiniteNum(raw.viewport_width) && raw.viewport_width > 0 ? raw.viewport_width : undefined
      const vh = isFiniteNum(raw.viewport_height) && raw.viewport_height > 0 ? raw.viewport_height : undefined
      const pageScale =
        isFiniteNum(raw.page_scale_factor) && raw.page_scale_factor > 0 ? raw.page_scale_factor : undefined
      const offsetTop = isFiniteNum(raw.offset_top) ? raw.offset_top : undefined
      return {
        type: 'frame',
        data: raw.data,
        width: raw.width,
        height: raw.height,
        ...(vw !== undefined && { viewport_width: vw }),
        ...(vh !== undefined && { viewport_height: vh }),
        device_scale: deviceScale,
        ...(pageScale !== undefined && { page_scale_factor: pageScale }),
        ...(offsetTop !== undefined && { offset_top: offsetTop }),
        ts,
      }
    }
    case 'meta':
      if (typeof raw.url !== 'string' || typeof raw.title !== 'string') return null
      return { type: 'meta', url: raw.url, title: raw.title }
    case 'control':
      if (!HOLDERS.has(String(raw.holder))) return null
      return { type: 'control', holder: raw.holder as 'agent' | 'person' }
    case 'error':
      if (typeof raw.code !== 'string') return null
      return { type: 'error', code: raw.code, message: typeof raw.message === 'string' ? raw.message : raw.code }
    default:
      return null
  }
}

/** Validate an inbound `POST /api/browser/<key>/input` message before forwarding to the bridge. */
export function parseBrowserInput(raw: unknown): { ok: true; msg: BrowserInputMessage } | { ok: false; error: string } {
  if (!isRecord(raw) || typeof raw.type !== 'string') return { ok: false, error: 'type' }
  switch (raw.type) {
    case 'take':
      return { ok: true, msg: { type: 'take' } }
    case 'release':
      return { ok: true, msg: { type: 'release' } }
    case 'mouse': {
      if (typeof raw.event !== 'string' || !MOUSE_EVENTS.has(raw.event)) return { ok: false, error: 'mouse.event' }
      if (!isFiniteNum(raw.x) || !isFiniteNum(raw.y) || raw.x < 0 || raw.y < 0 || raw.x > 32_768 || raw.y > 32_768)
        return { ok: false, error: 'mouse.coords' }
      if (typeof raw.button !== 'string' || !MOUSE_BUTTONS.has(raw.button)) return { ok: false, error: 'mouse.button' }
      const clickCount = raw.click_count === undefined ? (raw.event === 'move' ? 0 : 1) : raw.click_count
      if (!isIntIn(clickCount, 0, 10)) return { ok: false, error: 'mouse.click_count' }
      const modifiers = raw.modifiers === undefined ? 0 : raw.modifiers
      if (!isIntIn(modifiers, 0, 15)) return { ok: false, error: 'modifiers' }
      return {
        ok: true,
        msg: {
          type: 'mouse',
          event: raw.event as 'down' | 'up' | 'move',
          x: raw.x,
          y: raw.y,
          button: raw.button as 'left' | 'middle' | 'right' | 'none',
          click_count: clickCount,
          modifiers,
        },
      }
    }
    case 'wheel': {
      if (!isFiniteNum(raw.x) || !isFiniteNum(raw.y) || raw.x < 0 || raw.y < 0 || raw.x > 32_768 || raw.y > 32_768)
        return { ok: false, error: 'wheel.coords' }
      if (
        !isFiniteNum(raw.delta_x) ||
        !isFiniteNum(raw.delta_y) ||
        Math.abs(raw.delta_x) > 50_000 ||
        Math.abs(raw.delta_y) > 50_000
      )
        return { ok: false, error: 'wheel.delta' }
      const modifiers = raw.modifiers === undefined ? 0 : raw.modifiers
      if (!isIntIn(modifiers, 0, 15)) return { ok: false, error: 'modifiers' }
      return {
        ok: true,
        msg: {
          type: 'wheel',
          x: raw.x,
          y: raw.y,
          delta_x: raw.delta_x,
          delta_y: raw.delta_y,
          modifiers,
        },
      }
    }
    case 'key': {
      if (typeof raw.event !== 'string' || !KEY_EVENTS.has(raw.event)) return { ok: false, error: 'key.event' }
      if (typeof raw.key !== 'string' || !raw.key || raw.key.length > 64) return { ok: false, error: 'key.key' }
      if (typeof raw.code !== 'string' || raw.code.length > 64) return { ok: false, error: 'key.code' }
      if (raw.text !== undefined && (typeof raw.text !== 'string' || raw.text.length > 64))
        return { ok: false, error: 'key.text' }
      const keyCode = raw.key_code === undefined ? 0 : raw.key_code
      if (!isIntIn(keyCode, 0, 65_535)) return { ok: false, error: 'key.key_code' }
      const modifiers = raw.modifiers === undefined ? 0 : raw.modifiers
      if (!isIntIn(modifiers, 0, 15)) return { ok: false, error: 'modifiers' }
      return {
        ok: true,
        msg: {
          type: 'key',
          event: raw.event as 'down' | 'up',
          key: raw.key,
          code: raw.code,
          ...(raw.text !== undefined && { text: raw.text }),
          key_code: keyCode,
          modifiers,
        },
      }
    }
    case 'text': {
      if (typeof raw.text !== 'string' || !raw.text || raw.text.length > MAX_BROWSER_TEXT)
        return { ok: false, error: 'text' }
      return { ok: true, msg: { type: 'text', text: raw.text } }
    }
    default:
      return { ok: false, error: 'type' }
  }
}

function optClampedInt(raw: string | null, min: number, max: number): number | undefined | null {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw)) return null
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) return null
  return Math.min(max, Math.max(min, n))
}

/** Validate query params for `GET /api/browser/<key>/stream`. */
export function parseStreamParams(
  search: URLSearchParams,
): { ok: true; params: BrowserStreamParams } | { ok: false; error: string } {
  const profile = search.get('profile') ?? ''
  if (!isValidProfile(profile)) return { ok: false, error: 'profile' }
  const rawTab = search.get('tab_id') ?? ''
  if (!/^[1-9]\d{0,15}$/.test(rawTab)) return { ok: false, error: 'tab_id' }
  const tabId = Number(rawTab)
  if (!Number.isSafeInteger(tabId) || tabId <= 0) return { ok: false, error: 'tab_id' }
  const maxWidth = optClampedInt(search.get('max_width'), 64, 4096)
  if (maxWidth === null) return { ok: false, error: 'max_width' }
  const maxHeight = optClampedInt(search.get('max_height'), 64, 4096)
  if (maxHeight === null) return { ok: false, error: 'max_height' }
  const quality = optClampedInt(search.get('quality'), 1, 100)
  if (quality === null) return { ok: false, error: 'quality' }
  return {
    ok: true,
    params: {
      profile,
      tab_id: tabId,
      ...(maxWidth !== undefined && { max_width: maxWidth }),
      ...(maxHeight !== undefined && { max_height: maxHeight }),
      ...(quality !== undefined && { quality }),
    },
  }
}

export function isTakeoverEntry(v: unknown): v is BrowserTakeoverEntry {
  return (
    isRecord(v) &&
    (v.op === 'take' || v.op === 'release') &&
    typeof v.profile === 'string' &&
    typeof v.tabId === 'number' &&
    typeof v.at === 'number' &&
    v.by === 'owner' &&
    (v.reason === undefined ||
      v.reason === 'owner' ||
      v.reason === 'close' ||
      v.reason === 'bridge' ||
      v.reason === 'ownership')
  )
}

/** Append one takeover/release entry to `card.browserLog`, keeping the newest `max` entries. */
export function appendTakeoverEntry(
  existing: unknown,
  entry: BrowserTakeoverEntry,
  max: number = MAX_BROWSER_LOG,
): BrowserTakeoverEntry[] {
  const list = Array.isArray(existing) ? existing.filter(isTakeoverEntry) : []
  return [...list, entry].slice(-max)
}

export type BrowserMatchItem = Pick<Item, 'key' | 'session' | 'pane' | 'sleeping' | 'device' | 'paneStartedAt'> & {
  since?: number | null | undefined
}

function tabExpiredForItem(tab: BrowserTab, item: BrowserMatchItem): boolean {
  const cutoffs = [item.paneStartedAt, item.since].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  )
  if (!cutoffs.length || !tab.mcp_session_started) return false
  const cutoff = Math.max(...cutoffs)
  const startedMs = Date.parse(tab.mcp_session_started)
  return Number.isFinite(startedMs) && startedMs < cutoff
}

/**
 * Match bridge tabs to local board items:
 * 1. `tab.session` matches `item.session` (preferring an awake card). Never falls back to `tab.pane`
 *    when `tab.session` is present, so another session sharing a recycled pane never claims its tab.
 * 2. Without `tab.session`, `tab.pane` matches a non-sleeping card's `item.pane` (for agy cards).
 * 3. Tabs from an MCP session started before `max(paneStartedAt, since)` are ignored.
 */
export function matchTabsToItems(
  tabs: readonly BrowserTab[],
  items: readonly BrowserMatchItem[],
): Map<string, BrowserTab[]> {
  const local = items.filter(i => !i.device)
  const bySession = new Map<string, BrowserMatchItem>()
  const byPane = new Map<string, BrowserMatchItem>()
  for (const item of local) {
    if (item.session) {
      const prev = bySession.get(item.session)
      if (!prev || (prev.sleeping && !item.sleeping)) bySession.set(item.session, item)
    }
    if (!item.sleeping && item.pane) {
      if (!byPane.has(item.pane)) byPane.set(item.pane, item)
    }
  }
  const matched = new Map<string, BrowserTab[]>()
  for (const tab of tabs) {
    const item = tab.session ? bySession.get(tab.session) : tab.pane ? byPane.get(tab.pane) : undefined
    if (!item || tabExpiredForItem(tab, item)) continue
    const list = matched.get(item.key)
    if (list) list.push(tab)
    else matched.set(item.key, [tab])
  }
  return matched
}

/** Small summary carried on `Item.browser` in the board payload. */
export function summarizeBrowserTabs(tabs: readonly BrowserTab[]): ItemBrowserView | undefined {
  if (!tabs.length) return undefined
  return {
    count: tabs.length,
    holder: tabs.some(t => t.holder.kind === 'person') ? 'person' : 'agent',
  }
}
