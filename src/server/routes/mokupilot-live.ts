import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { liveCall } from '../../core/mokupilot-live.ts'
import { json, type Route } from '../http.ts'
import { dictationLoopback } from './local-dictation.ts'

export function coreFile(os = process.platform, env = process.env, home = homedir()) {
  if (os === 'darwin') return join(home, 'Library', 'Application Support', 'MokuPilot Core', 'core.json')
  if (os === 'win32') return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'MokuPilot Core', 'core.json') : null
  if (os !== 'linux') return null
  const base = env.XDG_STATE_HOME
  return join(base && isAbsolute(base) ? base : join(home, '.local', 'state'), 'mokupilot-core', 'core.json')
}

export async function connectCore(
  file: string,
  cursor: string,
  signal: AbortSignal,
  hello: typeof fetch = fetch,
  Socket = WebSocket,
) {
  const { api, port, token } = JSON.parse(await readFile(file, 'utf8'))
  if (
    api !== 1 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof token !== 'string' ||
    !/^[\w.~-]+$/.test(token)
  )
    throw Error('Discovery')
  const host = `127.0.0.1:${port}`
  const nonce = randomUUID()
  const res = await hello(`http://${host}/v1/hello?nonce=${nonce}`, {
    redirect: 'error',
    proxy: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  })
  if (!res.ok) throw Error('Hello')
  const { proof } = (await res.json()) as { proof: unknown }
  if (
    typeof proof !== 'string' ||
    !/^[a-fA-F0-9]{64}$/.test(proof) ||
    !timingSafeEqual(Buffer.from(proof, 'hex'), createHmac('sha256', token).update(nonce).digest())
  )
    throw Error('Proof')
  signal.throwIfAborted()
  return new Socket(`ws://${host}/v1/events${cursor}`, {
    headers: { Authorization: `Bearer ${token}` },
  } as unknown as string[])
}

export function liveStream(file: string, signal: AbortSignal, connect = connectCore) {
  let view = liveCall()
  let socket: WebSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const stop = new AbortController()
  function close() {
    stop.abort()
    clearTimeout(retry)
    socket?.close()
    signal.removeEventListener('abort', close)
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', close, { once: true })
      const write = (value: unknown) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`))
      async function open() {
        if (stop.signal.aborted) return
        try {
          const ws = await connect(file, view.cursor(), stop.signal)
          if (stop.signal.aborted) {
            ws.close()
            return
          }
          socket = ws
          let first = true
          ws.onmessage = event => {
            if (stop.signal.aborted || socket !== ws) return
            try {
              const data = JSON.parse(event.data)
              if (first && data.type !== 'state' && data.type !== 'resume') throw Error('Handshake')
              view.apply(data)
              first = false
              write(view.snapshot())
            } catch {
              view = liveCall()
              socket = undefined
              ws.close()
              reconnect()
            }
          }
          function reconnect() {
            if (stop.signal.aborted) return
            write(null)
            retry = setTimeout(open, 1000)
          }
          ws.onclose = () => {
            if (socket === ws) {
              socket = undefined
              reconnect()
            }
          }
          ws.onerror = () => ws.close()
        } catch {
          if (!stop.signal.aborted) {
            write(null)
            retry = setTimeout(open, 1500)
          }
        }
      }
      if (signal.aborted) close()
      else void open()
    },
    cancel: close,
  })
}

export function liveRoute(port: number): Route {
  return {
    method: 'POST',
    path: '/api/mokupilot/live',
    guard: ['board-header', 'origin', 'fs-token'],
    handle(req, ctx) {
      if (
        ctx.remote ||
        ctx.relayFrom ||
        !dictationLoopback(req, ctx.peer(), port) ||
        req.headers.get('sec-fetch-site') !== 'same-origin' ||
        req.headers.get('origin') !== `http://${req.headers.get('host')}`
      )
        return json(403, { error: 'local' })
      const file = coreFile()
      if (!file) return json(404, { error: 'offline' })
      return new Response(liveStream(file, req.signal), {
        headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
      })
    },
  }
}
