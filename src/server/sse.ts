// Live updates as Server-Sent Events: each client gets the current board when it connects, every
// new one after (whole, or what changed for a client that asked with `?delta=1`), and a comment now
// and then that keeps an idle connection from being dropped.
type Client = ReadableStreamDefaultController<Uint8Array>

export interface Broadcaster {
  response(req: Request): Response
  /** A string is JSON already and goes as it is; anything else is serialised. */
  send(payload: unknown): void
  /** A named event (`event: <name>`) with its data serialised, to every client. */
  event(name: string, data: unknown): void
  size(): number
  /** Connected viewers matching `isViewer` (defaults to every client). */
  viewers(): number
}

const HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' }

/** One named event as the stream carries it. */
export const namedEvent = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

export interface BroadcasterOptions {
  pingMs?: number
  /** What a new client is told right after the payload it starts with ('' for nothing). */
  greet?: () => string
  /**
   * For a client that asked with `?delta=1`: what changed from one payload to the next, sent as a
   * `patch` event in place of the payload; null sends the payload whole. Without it, and to every
   * other client, each payload goes whole.
   */
  patch?: (prev: string, next: string) => string | null
  /** Called whenever a viewer stream opens or closes, with the current viewer count. */
  onClients?: (size: number) => void
  /** Whether an incoming SSE client counts toward `viewers()` / `onClients` (defaults to true). */
  isViewer?: (req: Request) => boolean
}

/** `current`: the payload a new client starts with. Call close() to stop the pings and end every stream. */
export function createBroadcaster(
  current: () => string,
  { pingMs = 20_000, greet, patch, onClients, isViewer }: BroadcasterOptions = {},
): Broadcaster & { close(): void } {
  // For a client that takes patches, the payload it was given last ('' for none yet); null for one
  // that takes every payload whole.
  const clients = new Map<Client, string | null>()
  const viewerClients = new Set<Client>()
  const encoder = new TextEncoder()

  function write(client: Client, text: string): void {
    try {
      client.enqueue(encoder.encode(text))
    } catch {
      // Closed under us: the client left between its last event and this one.
      clients.delete(client)
      if (viewerClients.delete(client)) onClients?.(viewerClients.size)
    }
  }
  const all = (text: string): void => {
    for (const client of clients.keys()) write(client, text)
  }
  const ping = setInterval(() => all(': ping\n\n'), pingMs)

  return {
    response(req) {
      let client: Client | undefined
      const isPageViewer = isViewer ? isViewer(req) : true
      const leave = (): void => {
        if (client && clients.delete(client)) {
          if (viewerClients.delete(client)) onClients?.(viewerClients.size)
        }
      }
      const patching = !!patch && new URL(req.url).searchParams.get('delta') === '1'
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          client = controller
          const first = current()
          clients.set(controller, patching ? first : null)
          if (isPageViewer) {
            viewerClients.add(controller)
            onClients?.(viewerClients.size)
          }
          write(controller, `retry: 2000\ndata: ${first}\n\n`)
          const more = greet?.()
          if (more) write(controller, more)
        },
        cancel: leave,
      })
      req.signal.addEventListener('abort', leave, { once: true })
      return new Response(stream, { headers: HEADERS })
    },
    send(payload) {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
      const whole = `data: ${text}\n\n`
      // Each patch is made once, however many clients are at the same payload.
      const made = new Map<string, string>()
      for (const [client, base] of clients) {
        if (base === null) {
          write(client, whole)
          continue
        }
        let out = made.get(base)
        if (out === undefined) {
          const change = base ? patch?.(base, text) : null
          out = change ? `event: patch\ndata: ${change}\n\n` : whole
          made.set(base, out)
        }
        clients.set(client, text)
        write(client, out)
      }
    },
    event(name, data) {
      all(namedEvent(name, data))
    },
    size: () => clients.size,
    viewers: () => viewerClients.size,
    close() {
      clearInterval(ping)
      for (const client of clients.keys()) {
        try {
          client.close()
        } catch {}
      }
      clients.clear()
      viewerClients.clear()
    },
  }
}

/** A replay stream only reads a page when the client is ready for it. */
export function replayResponse<T extends { id: number; type: string }>(
  req: Request,
  since: number,
  read: (cursor: number) => readonly T[],
  listen: (changed: () => void) => () => void,
): Response {
  const encoder = new TextEncoder()
  let cursor = since
  let wake: (() => void) | undefined
  let ended = false
  const unlisten = listen(() => wake?.())
  const close = () => {
    ended = true
    req.signal.removeEventListener('abort', close)
    unlisten()
    wake?.()
  }
  req.signal.addEventListener('abort', close, { once: true })
  if (req.signal.aborted) close()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'))
    },
    async pull(controller) {
      try {
        while (!ended) {
          const rows = read(cursor)
          const last = rows.at(-1)
          if (last) {
            cursor = last.id
            controller.enqueue(encoder.encode(rows.map(row => `id: ${row.id}\n${namedEvent(row.type, row)}`).join('')))
            return
          }
          const pinged = await new Promise<boolean>(resolve => {
            const timer = setTimeout(() => resolve(true), 15_000)
            timer.unref()
            wake = () => {
              clearTimeout(timer)
              resolve(false)
            }
          })
          wake = undefined
          if (pinged && !ended) {
            controller.enqueue(encoder.encode(': ping\n\n'))
            return
          }
        }
        controller.close()
      } catch (error) {
        close()
        if (!req.signal.aborted) controller.error(error)
      }
    },
    cancel: close,
  })
  return new Response(stream, { headers: { ...HEADERS, 'x-accel-buffering': 'no' } })
}
