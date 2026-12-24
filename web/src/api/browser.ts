// HTTP + SSE client for `/api/browser/<key>/*` (#1185). Never sees or sends the bridge token;
// authenticated to the board server using the same origin, X-Board header, and fs-token guards
// as web/src/api/terminal.ts.
import {
  type BrowserInputMessage,
  type BrowserStreamEvent,
  type BrowserTab,
  parseBridgeEvent,
} from '../../../src/core/browser-view.ts'
import type { Translator } from '../../../src/core/types.ts'
import { farAnswer } from '../models/devices.ts'
import { STREAM_CLOSED } from './terminal.ts'

export interface BrowserTabsResult {
  ok: boolean
  status: number
  tabs: BrowserTab[]
  supported: boolean
  error?: string | undefined
  /** It did not get to the computer the session runs on (#1605): `error` says why. */
  far?: true
}

export interface BrowserStreamParams {
  profile: string
  tab_id: number
  max_width?: number
  max_height?: number
  quality?: number
}

export type BrowserInputRequest = {
  session: string | null
  profile: string
  tab_id: number
} & BrowserInputMessage

export interface BrowserInputResult {
  ok: boolean
  status: number
  holder?: 'agent' | 'person' | undefined
  code?: string | undefined
  error?: string | undefined
}

export interface BrowserStreamHandlers {
  onOpen(): void
  onEvent(event: BrowserStreamEvent): void
  onDrop?(): void
  onEnd(): void
}

export interface BrowserStreamHandle {
  close(): void
}

export interface BrowserApi {
  fetchTabs(key: string, token: string): Promise<BrowserTabsResult>
  openStream(key: string, params: BrowserStreamParams, token: string, h: BrowserStreamHandlers): BrowserStreamHandle
  sendInput(
    key: string,
    body: BrowserInputRequest,
    opts?: { signal?: AbortSignal; order?: string; keepalive?: boolean; timeoutMs?: number },
  ): Promise<BrowserInputResult>
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function browserApi(t: () => Translator): BrowserApi {
  return {
    async fetchTabs(key, token) {
      try {
        const res = await fetch(`/api/browser/${encodeURIComponent(key)}/tabs?t=${encodeURIComponent(token)}`)
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
        if (!res.ok) {
          const far = body && farAnswer(body, res.status, t())
          if (far) return { ok: false, status: res.status, tabs: [], supported: false, error: far, far: true }
          return {
            ok: false,
            status: res.status,
            tabs: [],
            supported: false,
            error: typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`,
          }
        }
        const rawTabs = Array.isArray(body?.tabs) ? (body.tabs as BrowserTab[]) : []
        return {
          ok: true,
          status: res.status,
          tabs: rawTabs,
          supported: body?.supported !== false,
          ...(typeof body?.error === 'string' && { error: body.error }),
        }
      } catch (err) {
        return {
          ok: false,
          status: 0,
          tabs: [],
          supported: false,
          error: err instanceof Error ? err.message : t()('err.net'),
        }
      }
    },

    openStream(key, params, token, h) {
      const query = [
        `profile=${encodeURIComponent(params.profile)}`,
        `tab_id=${encodeURIComponent(String(params.tab_id))}`,
        `t=${encodeURIComponent(token)}`,
        ...(params.max_width ? [`max_width=${encodeURIComponent(String(params.max_width))}`] : []),
        ...(params.max_height ? [`max_height=${encodeURIComponent(String(params.max_height))}`] : []),
        ...(params.quality ? [`quality=${encodeURIComponent(String(params.quality))}`] : []),
      ].join('&')
      const es = new EventSource(`/api/browser/${encodeURIComponent(key)}/stream?${query}`)
      es.onopen = () => h.onOpen()
      es.onmessage = e => {
        try {
          const ev = parseBridgeEvent(JSON.parse(e.data))
          if (ev) h.onEvent(ev)
        } catch {
          // ignore malformed SSE chunk
        }
      }
      es.onerror = () => {
        if (es.readyState === STREAM_CLOSED) h.onEnd()
        else h.onDrop?.()
      }
      return {
        close() {
          es.close()
        },
      }
    },

    async sendInput(key, body, opts) {
      try {
        const timeoutMs = opts?.timeoutMs !== undefined ? opts.timeoutMs : opts?.keepalive ? 0 : 8000
        const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
        const signal =
          opts?.signal && timeoutSignal
            ? AbortSignal.any([opts.signal, timeoutSignal])
            : (opts?.signal ?? timeoutSignal)
        const res = await fetch(`/api/browser/${encodeURIComponent(key)}/input`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-board': '1',
            ...(opts?.order && { 'x-browser-order': opts.order }),
          },
          body: JSON.stringify(body),
          ...(signal && { signal }),
          ...(opts?.keepalive && { keepalive: true }),
        })
        const raw: unknown = await res.json().catch(() => null)
        const rec = isRecord(raw) ? raw : {}
        // Held up on the link for too long, and nothing was done: the computer of the tab says so by its code, the
        // shared board, on the way there, by this answer (#1605). To the page they are the same.
        const late = rec.code === 'late' || (res.status === 504 && rec.error === 'master-relay-timeout')
        const code = late ? 'late' : rec.code
        const error = late ? t()('term.err.held') : (!res.ok && farAnswer(rec, res.status, t())) || rec.error
        return {
          ok: res.ok && rec.ok !== false,
          status: res.status,
          ...(rec.holder === 'agent' || rec.holder === 'person' ? { holder: rec.holder } : {}),
          ...(typeof code === 'string' && { code }),
          ...(typeof error === 'string' && { error }),
        }
      } catch (err) {
        return {
          ok: false,
          status: 0,
          error: err instanceof Error ? err.message : t()('err.net'),
        }
      }
    },
  }
}
