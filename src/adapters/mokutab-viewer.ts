// MokuTab viewer bridge client (MokuTeam/MokuTab#48 contract v1, #1185): reads the bearer
// token from `<data dir>/view-token`, re-reads it once after a 401, calls `GET /view/tabs`, and
// opens `WS /view/stream`. The token never leaves this module (no URL, no log, no error message).
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type BrowserInputMessage,
  type BrowserStreamEvent,
  type BrowserStreamParams,
  type BrowserTab,
  parseBridgeEvent,
  parseBrowserTabs,
} from '../core/browser-view.ts'

export const VIEW_TOKEN_FILE = 'view-token'

/** `<MokuTab data dir>`: config override, else `MOKUTAB_DATA_DIR`, else `~/.mokutab` (or `~/.workatomcp` if it holds `view-token`). */
export function mokutabDataDir(
  override?: string | null,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const explicit = override?.trim()
  if (explicit) return explicit
  const envDir = env.MOKUTAB_DATA_DIR?.trim()
  if (envDir) return envDir
  const primary = join(home, '.mokutab')
  if (!existsSync(join(primary, VIEW_TOKEN_FILE))) {
    const legacy = join(home, '.workatomcp')
    if (existsSync(join(legacy, VIEW_TOKEN_FILE))) return legacy
  }
  return primary
}

/** Read `<dataDir>/view-token` trimmed; null when missing or empty. Never logged. */
export function readViewToken(dataDir: string): string | null {
  try {
    const raw = readFileSync(join(dataDir, VIEW_TOKEN_FILE), 'utf8').trim()
    return raw || null
  } catch {
    return null
  }
}

export type FetchTabsResult =
  | { kind: 'ok'; tabs: BrowserTab[] }
  | { kind: 'old-bridge' }
  | { kind: 'unreachable' }
  | { kind: 'error'; status: number }

export interface BridgeStreamHandle {
  send(msg: BrowserInputMessage | { type: 'ack'; ts: number }): void
  close(): void
}

export type OpenBridgeStreamResult =
  | ({ ok: true } & BridgeStreamHandle)
  | { ok: false; status: number; code: string; error: string }

export interface MokutabViewerClient {
  fetchTabs(signal?: AbortSignal): Promise<FetchTabsResult>
  openStream(
    params: BrowserStreamParams,
    handlers: {
      onOpen?(handle: BridgeStreamHandle): void
      onEvent(ev: BrowserStreamEvent): void
      onClose(info: { unexpected: boolean }): void
    },
  ): Promise<OpenBridgeStreamResult>
}

export function createMokutabViewerClient({
  url,
  dataDir,
  timeoutMs = 4000,
}: {
  url: () => string
  dataDir: () => string
  timeoutMs?: number
}): MokutabViewerClient {
  let cachedToken: string | null = null

  function readToken(force = false): string | null {
    if (force || !cachedToken) cachedToken = readViewToken(dataDir())
    return cachedToken
  }

  function timeoutSignal(signal?: AbortSignal): AbortSignal {
    const timer = AbortSignal.timeout(timeoutMs)
    return signal ? AbortSignal.any([signal, timer]) : timer
  }

  async function requestTabs(tok: string | null, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {}
    if (tok) headers.authorization = `Bearer ${tok}`
    return fetch(`${url()}/view/tabs`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: timeoutSignal(signal),
    })
  }

  async function fetchTabs(signal?: AbortSignal): Promise<FetchTabsResult> {
    const tok = readToken(false)
    let res: Response
    try {
      res = await requestTabs(tok, signal)
      if (res.status === 401) {
        const fresh = readToken(true)
        if (fresh) {
          await res.body?.cancel().catch(() => {})
          res = await requestTabs(fresh, signal)
        }
      }
    } catch {
      return { kind: 'unreachable' }
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {})
      return { kind: 'old-bridge' }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return { kind: 'error', status: res.status }
    }
    let raw: unknown
    try {
      raw = await res.json()
    } catch {
      return { kind: 'error', status: res.status }
    }
    const tabs = parseBrowserTabs(raw)
    return tabs ? { kind: 'ok', tabs } : { kind: 'error', status: res.status }
  }

  function streamWsUrl(params: BrowserStreamParams): string {
    const u = new URL(url())
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
    const base = u.pathname.replace(/\/+$/, '')
    u.pathname = `${base}/view/stream`
    const query = [
      `profile=${encodeURIComponent(params.profile)}`,
      `tab_id=${encodeURIComponent(String(params.tab_id))}`,
      ...(params.max_width !== undefined ? [`max_width=${encodeURIComponent(String(params.max_width))}`] : []),
      ...(params.max_height !== undefined ? [`max_height=${encodeURIComponent(String(params.max_height))}`] : []),
      ...(params.quality !== undefined ? [`quality=${encodeURIComponent(String(params.quality))}`] : []),
    ].join('&')
    u.search = `?${query}`
    return u.toString()
  }

  function connectOnce(
    wsUrl: string,
    tok: string | null,
    handlers: {
      onOpen?(handle: BridgeStreamHandle): void
      onEvent(ev: BrowserStreamEvent): void
      onClose(info: { unexpected: boolean }): void
    },
  ): Promise<{ ok: true; handle: BridgeStreamHandle } | { ok: false; rejected: boolean }> {
    return new Promise(resolve => {
      let opened = false
      let settled = false
      let closedByCaller = false
      let ws: WebSocket
      try {
        const init = tok ? ({ headers: { authorization: `Bearer ${tok}` } } as unknown as string[]) : undefined
        ws = new WebSocket(wsUrl, init)
      } catch {
        resolve({ ok: false, rejected: false })
        return
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {}
        resolve({ ok: false, rejected: false })
      }, timeoutMs)

      ws.onopen = () => {
        if (settled) return
        settled = true
        opened = true
        clearTimeout(timer)
        const handle: BridgeStreamHandle = {
          send(msg) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
          },
          close() {
            closedByCaller = true
            try {
              ws.close()
            } catch {}
          },
        }
        handlers.onOpen?.(handle)
        resolve({ ok: true, handle })
      }

      ws.onmessage = ev => {
        let parsed: unknown
        try {
          parsed = JSON.parse(String(ev.data))
        } catch {
          return
        }
        const msg = parseBridgeEvent(parsed)
        if (msg) handlers.onEvent(msg)
      }

      ws.onerror = () => {
        if (opened || settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, rejected: true })
      }

      ws.onclose = () => {
        clearTimeout(timer)
        if (!opened) {
          if (!settled) {
            settled = true
            resolve({ ok: false, rejected: true })
          }
          return
        }
        handlers.onClose({ unexpected: !closedByCaller })
      }
    })
  }

  async function openStream(
    params: BrowserStreamParams,
    handlers: {
      onOpen?(handle: BridgeStreamHandle): void
      onEvent(ev: BrowserStreamEvent): void
      onClose(info: { unexpected: boolean }): void
    },
  ): Promise<OpenBridgeStreamResult> {
    const wsUrl = streamWsUrl(params)
    const tok = readToken(false)
    let attempt = await connectOnce(wsUrl, tok, handlers)
    if (!attempt.ok && attempt.rejected) {
      const fresh = readToken(true)
      if (fresh && fresh !== tok) {
        attempt = await connectOnce(wsUrl, fresh, handlers)
      }
    }
    if (!attempt.ok) {
      return { ok: false, status: 502, code: 'bridge_unavailable', error: 'browser.err.unavailable' }
    }
    return { ok: true, ...attempt.handle }
  }

  return { fetchTabs, openStream }
}
