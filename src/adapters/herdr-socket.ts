// Direct socket client for herdr's local JSON-lines API (Unix domain socket on POSIX, named pipe
// on Windows). Avoids spawning a `herdr` child process (and the CLI's extra `ping` connection) on
// the terminal's input/output hot path, and maintains one persistent `events.subscribe` stream per
// board with automatic polling fallback when the socket or an event type is unavailable.
import { existsSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HerdrError, type HerdrSnapshot, herdrText, snapshot } from './herdr.ts'
import { isRecord } from './json-store.ts'

/** Raised when the socket cannot be reached or drops before answering (triggers CLI fallback). */
export class HerdrSocketTransportError extends Error {
  constructor(
    message: string,
    readonly sent = false,
  ) {
    super(message)
    this.name = 'HerdrSocketTransportError'
  }
}

export type HerdrSocketEvent =
  | { event: 'pane_output_changed'; paneId: string; revision: number }
  | { event: 'pane_closed'; paneId: string }
  | { event: 'pane_exited'; paneId: string }

export interface HerdrSubState {
  connected: boolean
  outputEvents: boolean
}

export interface HerdrSocket {
  call<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T>
  subscribe(onEvent: (ev: HerdrSocketEvent) => void, onState?: (state: HerdrSubState) => void): () => void
  close(): void
}

/**
 * Turn a `herdr` socket identifier into the endpoint `node:net.createConnection` takes:
 * on Windows a named pipe (`\\.\pipe\<name>`), on POSIX the Unix domain socket path as-is.
 */
export function formatSocketEndpoint(socketPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return socketPath.startsWith('\\\\.\\pipe\\') ? socketPath : `\\\\.\\pipe\\${socketPath}`
  return socketPath
}

export interface LocateSocketOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  exists?: (path: string) => boolean
  statusJson?: () => Promise<string | null>
}

/**
 * Locate the running herdr server's socket endpoint:
 * 1. `HERDR_SOCKET_PATH` (formatted as a named pipe on Windows, path on POSIX).
 * 2. Returns null when `FAKE_HERDR_STATE` is set (tests stay isolated from host herdr).
 * 3. On POSIX, `$XDG_CONFIG_HOME/herdr[/sessions/<HERDR_SESSION>]/herdr.sock` when present.
 * 4. Fallback: `herdr status --json` -> `.server.socket`.
 */
export async function locateHerdrSocket({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
  statusJson = () => herdrText(['status', '--json'], 3000).catch(() => null),
}: LocateSocketOptions = {}): Promise<string | null> {
  if (env.FAKE_HERDR_STATE) return null
  const fromEnv = env.HERDR_SOCKET_PATH?.trim()
  if (fromEnv) return formatSocketEndpoint(fromEnv, platform)
  if (platform !== 'win32') {
    const cfgBase = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
    const session = env.HERDR_SESSION?.trim()
    const candidate =
      session && session !== 'default'
        ? join(cfgBase, 'herdr', 'sessions', session, 'herdr.sock')
        : join(cfgBase, 'herdr', 'herdr.sock')
    if (exists(candidate)) return candidate
  }
  const raw = await statusJson()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    const server = isRecord(parsed) && isRecord(parsed.server) ? parsed.server : null
    const sock = server && typeof server.socket === 'string' ? server.socket.trim() : ''
    return sock ? formatSocketEndpoint(sock, platform) : null
  } catch {
    return null
  }
}

export interface CreateHerdrSocketOptions {
  endpoint?: string | null | (() => Promise<string | null>)
  reconnectBaseMs?: number
  reconnectMaxMs?: number
}

interface PendingRpc {
  id: string
  method: string
  sent: boolean
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
}

interface RpcConn {
  canReuse: () => boolean
  send: (line: string) => boolean
  destroy: () => void
  pending: Map<string, PendingRpc>
  responses: number
  lastResponseAt: number
  closed: boolean
}

const canUseBunUnix = (addr: string): boolean =>
  typeof Bun !== 'undefined' &&
  typeof Bun.connect === 'function' &&
  process.platform !== 'win32' &&
  !addr.startsWith('\\\\.\\pipe\\')

const OUTPUT_SUBSCRIPTIONS = [{ type: 'pane.output_changed' }, { type: 'pane.closed' }, { type: 'pane.exited' }]
const LIFECYCLE_SUBSCRIPTIONS = [{ type: 'pane.closed' }, { type: 'pane.exited' }]

function parseSocketEvent(msg: Record<string, unknown>): HerdrSocketEvent | null {
  const kind = typeof msg.event === 'string' ? msg.event : null
  const data = isRecord(msg.data) ? msg.data : null
  if (!kind || !data) return null
  const paneId = typeof data.pane_id === 'string' ? data.pane_id : ''
  if (!paneId) return null
  if (kind === 'pane_output_changed' || kind === 'pane.output_changed') {
    return { event: 'pane_output_changed', paneId, revision: typeof data.revision === 'number' ? data.revision : 0 }
  }
  if (kind === 'pane_closed' || kind === 'pane.closed') return { event: 'pane_closed', paneId }
  if (kind === 'pane_exited' || kind === 'pane.exited') return { event: 'pane_exited', paneId }
  return null
}

export function createHerdrSocket({
  endpoint = () => locateHerdrSocket(),
  reconnectBaseMs = 250,
  reconnectMaxMs = 5000,
}: CreateHerdrSocketOptions = {}): HerdrSocket {
  let seq = 0
  let cachedEndpoint: string | null | undefined
  let cachedNullAt = 0
  let resolving: Promise<string | null> | null = null
  let rpcConn: RpcConn | null = null
  let singleShotServer = false
  const NULL_ENDPOINT_TTL_MS = 10_000

  // Persistent subscription state (ref-counted across listeners).
  const listeners = new Set<{ onEvent: (ev: HerdrSocketEvent) => void; onState?: (state: HerdrSubState) => void }>()
  let subSock: Socket | null = null
  let subTimer: ReturnType<typeof setTimeout> | null = null
  let subBackoff = reconnectBaseMs
  let outputEventsSupported: boolean | null = null
  let subState: HerdrSubState = { connected: false, outputEvents: false }

  async function resolveEndpoint(fresh = false): Promise<string | null> {
    if (typeof endpoint !== 'function') return endpoint ?? null
    if (!fresh) {
      if (typeof cachedEndpoint === 'string') return cachedEndpoint
      if (cachedEndpoint === null && Date.now() - cachedNullAt < NULL_ENDPOINT_TTL_MS) return null
    }
    if (!resolving) {
      resolving = endpoint()
        .then(v => {
          cachedEndpoint = v
          cachedNullAt = v === null ? Date.now() : 0
          return v
        })
        .catch(() => {
          cachedEndpoint = null
          cachedNullAt = Date.now()
          return null
        })
        .finally(() => {
          resolving = null
        })
    }
    return resolving
  }

  function openRpcConn(addr: string, initial: { req: PendingRpc; line: string }): RpcConn {
    let rawDestroy = () => {}
    let canWrite = () => false
    let writeLine = (_line: string) => false

    const conn: RpcConn = {
      canReuse: () => !conn.closed && canWrite(),
      send: line => writeLine(line),
      destroy: () => rawDestroy(),
      pending: new Map([[initial.req.id, initial.req]]),
      responses: 0,
      lastResponseAt: 0,
      closed: false,
    }
    let buf = ''
    let promoteTimer: ReturnType<typeof setTimeout> | null = null

    const teardown = (why: string) => {
      if (conn.closed) return
      conn.closed = true
      if (promoteTimer) {
        clearTimeout(promoteTimer)
        promoteTimer = null
      }
      if (rpcConn === conn) rpcConn = null
      if (conn.responses === 1 && conn.pending.size === 0 && Date.now() - conn.lastResponseAt < 200) {
        singleShotServer = true
      }
      const rest = [...conn.pending.values()]
      conn.pending.clear()
      for (const req of rest) {
        if (req.timer) clearTimeout(req.timer)
        // Never retry a request after its bytes were written to the socket.
        req.reject(new HerdrSocketTransportError(why, req.sent))
      }
      rawDestroy()
    }

    const onChunk = (text: string) => {
      buf += text
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line) continue
        let msg: unknown
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(msg) || typeof msg.id !== 'string') continue
        const req = conn.pending.get(msg.id)
        if (!req) continue
        conn.pending.delete(msg.id)
        conn.responses++
        conn.lastResponseAt = Date.now()
        // Wait briefly before exposing a new socket for reuse so single-shot EOF arrives first.
        if (!singleShotServer && rpcConn !== conn && !promoteTimer) {
          promoteTimer = setTimeout(() => {
            promoteTimer = null
            if (!conn.closed && !singleShotServer && (!rpcConn || rpcConn.closed)) rpcConn = conn
          }, 1)
          promoteTimer.unref?.()
        }
        if (req.timer) clearTimeout(req.timer)
        if (isRecord(msg.error)) {
          const code = typeof msg.error.code === 'string' ? msg.error.code : undefined
          const message = typeof msg.error.message === 'string' ? msg.error.message : 'socket error'
          req.reject(new HerdrError([req.method], code, message))
        } else {
          req.resolve(msg.result ?? null)
        }
      }
    }

    if (canUseBunUnix(addr)) {
      const decoder = new TextDecoder()
      let bunSock: { write(data: string): number; flush(): void; end(): void; terminate(): void } | null = null
      canWrite = () => bunSock !== null
      writeLine = (line: string) => {
        if (!bunSock || conn.closed) return false
        try {
          const wrote = bunSock.write(line)
          if (wrote <= 0) return false
          bunSock.flush()
          return true
        } catch {
          return false
        }
      }
      rawDestroy = () => {
        const s = bunSock
        bunSock = null
        try {
          s?.terminate()
        } catch {}
      }
      void Bun.connect({
        unix: addr,
        socket: {
          open(s) {
            if (conn.closed) {
              s.terminate()
              return
            }
            bunSock = s
            const ok = writeLine(initial.line)
            if (ok) initial.req.sent = true
            else teardown('herdr socket write failed')
          },
          data(_, chunk) {
            onChunk(decoder.decode(chunk, { stream: true }))
          },
          end() {
            teardown('herdr socket closed')
          },
          close() {
            teardown('herdr socket closed')
          },
          error(_, err) {
            teardown(err instanceof Error ? err.message : String(err))
          },
          connectError(_, err) {
            teardown(err instanceof Error ? err.message : String(err))
          },
        },
      }).catch(err => teardown(err instanceof Error ? err.message : String(err)))
      return conn
    }

    const sock = createConnection(addr)
    let connected = false
    canWrite = () => connected && sock.writable && !sock.writableEnded && !sock.destroyed && sock.readyState === 'open'
    writeLine = (line: string) => {
      if (!canWrite()) return false
      try {
        sock.write(line)
        return true
      } catch {
        return false
      }
    }
    rawDestroy = () => sock.destroy()
    sock.on('connect', () => {
      if (conn.closed) return
      connected = true
      const ok = writeLine(initial.line)
      if (ok) initial.req.sent = true
      else teardown('herdr socket write failed')
    })
    sock.setEncoding('utf8') // a letter can come in two chunks
    sock.on('data', chunk => onChunk(String(chunk)))
    sock.on('end', () => teardown('herdr socket closed'))
    sock.on('close', () => teardown('herdr socket closed'))
    sock.on('error', err => teardown(err instanceof Error ? err.message : String(err)))
    return conn
  }

  async function call<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<T> {
    const addr = await resolveEndpoint()
    if (!addr) throw new HerdrSocketTransportError('herdr socket path unavailable')

    const attempt = (allowRetry: boolean): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = `b${++seq}`
        const line = `${JSON.stringify({ id, method, params })}\n`
        const req: PendingRpc = {
          id,
          method,
          sent: false,
          timer: null,
          resolve: v => resolve(v as T),
          reject,
        }
        const reused = !singleShotServer && !!rpcConn && rpcConn.canReuse()
        const conn = reused && rpcConn ? rpcConn : openRpcConn(addr, { req, line })

        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                conn.pending.delete(id)
                conn.destroy()
                reject(new HerdrError([method], 'timeout', `herdr ${method}: timed out`))
              }, timeoutMs)
            : null
        timer?.unref?.()
        req.timer = timer

        if (reused) {
          conn.pending.set(id, req)
          const ok = conn.send(line)
          if (ok) {
            req.sent = true
          } else {
            conn.pending.delete(id)
            if (timer) clearTimeout(timer)
            conn.destroy()
            if (rpcConn === conn) rpcConn = null
            if (allowRetry) attempt(false).then(resolve, reject)
            else reject(new HerdrSocketTransportError('herdr socket write failed', false))
          }
        }
      })

    try {
      return await attempt(true)
    } catch (err) {
      // If a cached socket path became stale (e.g. herdr restarted), clear endpoint cache once.
      if (
        err instanceof HerdrSocketTransportError &&
        typeof endpoint === 'function' &&
        typeof cachedEndpoint === 'string'
      ) {
        cachedEndpoint = undefined
        singleShotServer = false
      }
      throw err
    }
  }

  function setSubState(next: HerdrSubState): void {
    if (subState.connected === next.connected && subState.outputEvents === next.outputEvents) return
    subState = next
    for (const l of [...listeners]) l.onState?.(next)
  }

  function scheduleSubReconnect(ms?: number): void {
    if (!listeners.size || subTimer) return
    const wait = ms ?? subBackoff
    if (ms === undefined) subBackoff = Math.min(reconnectMaxMs, subBackoff * 2)
    subTimer = setTimeout(() => {
      subTimer = null
      void connectSub()
    }, wait)
    subTimer.unref?.()
  }

  async function connectSub(): Promise<void> {
    if (!listeners.size || subSock) return
    const addr = await resolveEndpoint()
    if (!listeners.size) return
    if (!addr) {
      scheduleSubReconnect()
      return
    }
    const wantOutput = outputEventsSupported !== false
    const subId = `sub${++seq}`
    const sock = createConnection(addr)
    subSock = sock
    let buf = ''
    let downgrade = false
    let closed = false

    const cleanup = (reconnect: boolean) => {
      if (closed) return
      closed = true
      const isCurrent = subSock === sock
      if (isCurrent) subSock = null
      sock.destroy()
      if (downgrade) {
        void connectSub()
        return
      }
      if (!isCurrent) return
      if (typeof endpoint === 'function' && typeof cachedEndpoint === 'string') cachedEndpoint = undefined
      setSubState({ connected: false, outputEvents: false })
      if (reconnect) scheduleSubReconnect()
    }

    sock.on('connect', () => {
      if (sock !== subSock) return
      const subscriptions = wantOutput ? OUTPUT_SUBSCRIPTIONS : LIFECYCLE_SUBSCRIPTIONS
      try {
        sock.write(`${JSON.stringify({ id: subId, method: 'events.subscribe', params: { subscriptions } })}\n`)
      } catch {
        cleanup(true)
      }
    })

    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line) continue
        let msg: unknown
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(msg)) continue
        if (msg.id === subId) {
          if (isRecord(msg.error)) {
            const code = typeof msg.error.code === 'string' ? msg.error.code : ''
            if (wantOutput && code === 'invalid_request') {
              outputEventsSupported = false
              downgrade = true
              cleanup(false)
              return
            }
            cleanup(true)
            return
          }
          if (isRecord(msg.result) && msg.result.type === 'subscription_started') {
            subBackoff = reconnectBaseMs
            setSubState({ connected: true, outputEvents: wantOutput })
          }
          continue
        }
        const ev = parseSocketEvent(msg)
        if (!ev) continue
        for (const l of [...listeners]) {
          try {
            l.onEvent(ev)
          } catch {}
        }
      }
    })

    sock.on('end', () => cleanup(true))
    sock.on('close', () => cleanup(true))
    sock.on('error', () => cleanup(true))
  }

  function subscribe(onEvent: (ev: HerdrSocketEvent) => void, onState?: (state: HerdrSubState) => void): () => void {
    const entry = { onEvent, ...(onState && { onState }) }
    listeners.add(entry)
    if (subState.connected) onState?.(subState)
    if (listeners.size === 1 && !subSock && !subTimer) void connectSub()
    return () => {
      listeners.delete(entry)
      if (!listeners.size) {
        if (subTimer) {
          clearTimeout(subTimer)
          subTimer = null
        }
        if (subSock) {
          const s = subSock
          subSock = null
          s.destroy()
        }
        subState = { connected: false, outputEvents: false }
      }
    }
  }

  function close(): void {
    listeners.clear()
    subBackoff = reconnectBaseMs
    subState = { connected: false, outputEvents: false }
    if (subTimer) {
      clearTimeout(subTimer)
      subTimer = null
    }
    if (subSock) {
      subSock.destroy()
      subSock = null
    }
    if (rpcConn) {
      const c = rpcConn
      rpcConn = null
      c.closed = true
      for (const req of c.pending.values()) {
        if (req.timer) clearTimeout(req.timer)
        req.reject(new HerdrSocketTransportError('herdr socket closed', req.sent))
      }
      c.pending.clear()
      c.destroy()
    }
  }

  return { call, subscribe, close }
}

/** How long the CLI alone is asked after the socket did not answer a snapshot. */
const CLI_ONLY_MS = 60_000

/**
 * herdr.ts snapshot() without a process for each (#1463), for the web board, which asks at every
 * refresh: the socket gives what `herdr api snapshot` prints. Where it does not (an older herdr, no
 * socket, one that just ended) the CLI is asked at once, as everywhere else, and for the next minute.
 */
export function createSnapshots(
  socket: Pick<HerdrSocket, 'call'> = createHerdrSocket(),
  now: () => number = () => performance.now(),
): () => Promise<HerdrSnapshot> {
  let cliUntil = Number.NEGATIVE_INFINITY
  return async () => {
    if (now() < cliUntil) return snapshot()
    try {
      return await snapshot(await socket.call('session.snapshot', {}, 30_000))
    } catch (err) {
      // The CLI waits as long on the same socket: it is not asked to wait again.
      if (err instanceof HerdrError && err.code === 'timeout') throw err
      cliUntil = now() + CLI_ONLY_MS
      return snapshot()
    }
  }
}
