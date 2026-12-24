// Browser viewer routes (#1185): `/api/browser/<key>/(tabs|stream|input)`. Mirrors the
// terminal's guards: X-Board header, the board's own Origin and fresh herdr data on input POSTs,
// the per-run fs-token + Origin on `/tabs` and `/stream`, and `x-browser-order` input ordering.
// `"browserView": false` in config.json turns every route here into a 404.
import { type BrowserStreamEvent, browserViewOn, parseStreamParams } from '../../core/browser-view.ts'
import { t } from '../../core/lang.ts'
import type { Config, Item } from '../../core/types.ts'
import type { BrowserInputOrder, BrowserInputResult, BrowserViewService } from '../../services/browser-view.ts'
import { json, type Route } from '../http.ts'
import { sentAt, tooLate } from './terminal.ts'

export interface BrowserRouteApp {
  cfg: Config
  browserView: BrowserViewService
  find(key: string): Item | undefined
}

const BROWSER_PATH = /^\/api\/browser\/([^/]+)\/(tabs|stream|input)$/
const ORDER_HEADER = /^([A-Za-z0-9_-]{1,64}):([1-9]\d{0,8})$/
const MAX_QUEUED = 2 << 20
const PING_MS = 20_000

const SSE_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
}

/** Whether an input only lets go: the tab given back, a button or a key that comes up. */
function letsGo(body: unknown): boolean {
  const { type, event } = (body ?? {}) as { type?: unknown; event?: unknown }
  return type === 'release' || event === 'up'
}

function orderOf(req: Request): BrowserInputOrder | undefined {
  const m = ORDER_HEADER.exec(req.headers.get('x-browser-order') ?? '')
  return m?.[1] ? { client: m[1], seq: Number(m[2]) } : undefined
}

export function browserRoute(app: BrowserRouteApp): Route {
  const { browserView } = app

  async function stream(req: Request, item: Item, search: URLSearchParams): Promise<Response> {
    const parsed = parseStreamParams(search)
    if (!parsed.ok) return json(400, { ok: false, error: t('browser.err.params', { why: parsed.error }) })

    const encoder = new TextEncoder()
    const queued: { ev: BrowserStreamEvent; onAck?: (() => void) | undefined }[] = []
    const pendingAcks: (() => void)[] = []
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    let done = false
    let heartbeat: ReturnType<typeof setInterval> | null = null
    let stopBridge = () => {}

    const flushAcks = (c: ReadableStreamDefaultController<Uint8Array>) => {
      if (done || (c.desiredSize ?? 0) <= 0) return
      while (pendingAcks.length) pendingAcks.shift()?.()
    }

    const finish = () => {
      if (done) return
      done = true
      pendingAcks.length = 0
      queued.length = 0
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = null
      }
      stopBridge()
    }

    const writeEvent = (ev: BrowserStreamEvent, onAck?: () => void): boolean => {
      if (done) return false
      if (!controller) {
        queued.push({ ev, onAck })
        return true
      }
      if (-(controller.desiredSize ?? 0) > MAX_QUEUED) {
        finish()
        try {
          controller.error(new Error('the page stopped reading'))
        } catch {}
        return false
      }
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
        if (onAck) {
          pendingAcks.push(onAck)
          flushAcks(controller)
        }
        return true
      } catch {
        finish()
        return false
      }
    }

    const onEnd = () => {
      finish()
      try {
        controller?.close()
      } catch {}
    }

    const opened = await browserView.openStream(item, parsed.params, writeEvent, onEnd)
    if (!opened.ok) return json(opened.status, { ok: false, error: opened.error })
    stopBridge = opened.stop

    if (req.signal.aborted) {
      finish()
      return new Response(null, { status: 499 })
    }

    const body = new ReadableStream<Uint8Array>(
      {
        start(c) {
          controller = c
          try {
            c.enqueue(encoder.encode('retry: 3000\n\n'))
          } catch {
            finish()
            return
          }
          for (const entry of queued.splice(0)) {
            if (!writeEvent(entry.ev, entry.onAck)) return
          }
          flushAcks(c)
          heartbeat = setInterval(() => {
            if (done) return
            try {
              c.enqueue(encoder.encode(': ping\n\n'))
            } catch {
              finish()
            }
          }, PING_MS)
          heartbeat.unref?.()
          if (done) {
            try {
              c.close()
            } catch {}
          }
        },
        pull(c) {
          flushAcks(c)
        },
        cancel: finish,
      },
      // High-water mark of 1 byte ensures desiredSize stays <= 0 whenever an unread frame sits in
      // the stream queue, deferring bridge acks until pull() drains the downstream consumer.
      new ByteLengthQueuingStrategy({ highWaterMark: 1 }),
    )
    req.signal.addEventListener('abort', finish, { once: true })
    return new Response(body, { headers: SSE_HEADERS })
  }

  return {
    method: 'ANY',
    path: /^\/api\/browser\//,
    async handle(req, ctx) {
      if (!browserViewOn(app.cfg)) return json(404, { error: t('browser.off') })
      const m = BROWSER_PATH.exec(ctx.rawPath)
      if (!m) return json(404, { error: 'not found' })
      const item = app.find(decodeURIComponent(m[1] ?? ''))
      if (!item) return json(404, { error: t('err.gone') })
      const op = m[2] ?? ''

      if (op === 'tabs') {
        if (req.method !== 'GET') return json(405, { error: 'method' })
        const refused = ctx.refuse('fs-token') ?? ctx.refuse('origin')
        if (refused) return refused
        return json(200, await browserView.tabsFor(item))
      }

      if (op === 'stream') {
        if (req.method !== 'GET') return json(405, { error: 'method' })
        const refused = ctx.refuse('fs-token') ?? ctx.refuse('origin')
        if (refused) return refused
        return stream(req, item, ctx.url.searchParams)
      }

      if (req.method !== 'POST') return json(405, { error: 'method' })
      const refused = ctx.refuse('board-header') ?? ctx.refuse('origin') ?? ctx.refuse('fresh-data')
      if (refused) return refused
      const order = orderOf(req)
      const body = await ctx.rawBody()
      const sent = sentAt(req)
      // Held up on the link from the master (#1605): a click or a key is not done late, as in a terminal
      // (#1500). What lets go still is while its page waits, or a button would stay down on the tab.
      const late = sent !== null && (await tooLate(req, sent, letsGo(body) ? Number.POSITIVE_INFINITY : undefined))
      const result: BrowserInputResult = late
        ? { ok: false, status: 409, error: t('term.err.held') }
        : await browserView.sendInput(item, body, { ...(order && { order }), signal: req.signal })
      const res = json(result.ok ? 200 : (result.status ?? 409), result)
      if (order) res.headers.set('x-browser-order', `${order.client}:${order.seq}`)
      return res
    },
  }
}
