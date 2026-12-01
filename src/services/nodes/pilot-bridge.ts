// Master-side runner for node-to-master MokuPilot calls (#700).
//
// For each online node link, holds `GET /api/node/pilot-bridge` open, reads incoming bridge
// requests from the node's MokuPilot, runs them through `NodePilotCalls` (against the master's
// own local sessions or a third node's door), and posts responses / SSE stream chunks back to
// the calling node's door. Made by server/app.ts only once `nodes` is configured.
import { pace } from '../../adapters/pacing.ts'
import { takeEvents } from '../../core/event-stream.ts'
import { t } from '../../core/lang.ts'
import {
  MAX_BRIDGE_RESPONSE_BYTES,
  MAX_BRIDGE_STREAM_BATCH_BYTES,
  MAX_CALL_FILES_REQUEST_BYTES,
  PILOT_BRIDGE_NDJSON_TYPE,
  PILOT_BRIDGE_STREAM_HEADER,
  PILOT_BRIDGE_STREAM_NDJSON,
  type PilotBridgeRequest,
  type PilotBridgeStreamEvent,
  parseBridgeRequest,
} from '../../core/pilot-call.ts'
import type { Link } from './link.ts'
import type { NodeLinks } from './links.ts'
import type { NodePilotCalls } from './pilot-call.ts'

export interface PilotBridgeRunner {
  sync(): void
  close(): Promise<void>
}

export interface PilotBridgeRunnerOptions {
  links: Pick<NodeLinks, 'link' | 'onChange'>
  pilotCalls: NodePilotCalls
  log(text: string): void
  deviceIds?: () => readonly string[]
  maxInflightPerDevice?: number
  maxBodyFetchesPerDevice?: number
  maxStreamsPerDevice?: number
}

const AGAIN_MS = 2000
const NONE_MS = 60_000
const MOST_EVENT_CHARS = 1 << 20
const DEFAULT_MAX_INFLIGHT_PER_DEVICE = 32
const DEFAULT_MAX_BODY_FETCHES_PER_DEVICE = 2
const DEFAULT_MAX_STREAMS_PER_DEVICE = 16
const STREAM_EVENT_NAMES: ReadonlySet<string> = new Set<PilotBridgeStreamEvent['name']>([
  'line',
  'stderr',
  'mcp',
  'exit',
])

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const jsonStr = (body: unknown): string => JSON.stringify(body)

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

async function readTextBounded(res: Response, maxBytes: number): Promise<string | null> {
  const told = Number(res.headers.get('content-length'))
  if (Number.isFinite(told) && told > maxBytes) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  if (!res.body) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > maxBytes) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    chunks.push(chunk)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

type RpcReply = { status: number; contentType: string; body: string }

function collectStreamBatches(events: readonly { name: string; data: string }[]): PilotBridgeStreamEvent[][] {
  const batches: PilotBridgeStreamEvent[][] = []
  let batch: PilotBridgeStreamEvent[] = []
  let batchBytes = 0
  for (const ev of events) {
    if (!STREAM_EVENT_NAMES.has(ev.name)) continue
    if (ev.data.includes('\n') || ev.data.includes('\r')) continue
    const item: PilotBridgeStreamEvent = { name: ev.name as PilotBridgeStreamEvent['name'], data: ev.data }
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
    if (batch.length > 0 && (batch.length >= 2000 || batchBytes + itemBytes > MAX_BRIDGE_STREAM_BATCH_BYTES - 1024)) {
      batches.push(batch)
      batch = []
      batchBytes = 0
    }
    batch.push(item)
    batchBytes += itemBytes
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

export function createPilotBridgeRunner(o: PilotBridgeRunnerOptions): PilotBridgeRunner {
  const following = new Map<string, { ac: AbortController; done: Promise<void> }>()
  const activeStreams = new Map<string, AbortController>()
  const inflightByDevice = new Map<string, number>()
  const bodyFetchesByDevice = new Map<string, number>()
  const stdinChains = new Map<string, Promise<void>>()
  const maxInflightPerDevice = Math.max(1, o.maxInflightPerDevice ?? DEFAULT_MAX_INFLIGHT_PER_DEVICE)
  const maxBodyFetchesPerDevice = Math.max(1, o.maxBodyFetchesPerDevice ?? DEFAULT_MAX_BODY_FETCHES_PER_DEVICE)
  const maxStreamsPerDevice = Math.max(1, o.maxStreamsPerDevice ?? DEFAULT_MAX_STREAMS_PER_DEVICE)
  let closed = false

  const online = (id: string): boolean => o.links.link(id)?.state().state === 'online'
  const shouldFollow = (id: string): boolean => online(id) && o.pilotCalls.bridgeEnabled(id)

  const inc = (map: Map<string, number>, id: string): void => {
    map.set(id, (map.get(id) ?? 0) + 1)
  }

  const dec = (map: Map<string, number>, id: string): void => {
    const next = (map.get(id) ?? 0) - 1
    if (next <= 0) map.delete(id)
    else map.set(id, next)
  }

  function streamsForDevice(id: string): number {
    const prefix = `${id}:`
    let count = 0
    for (const k of activeStreams.keys()) {
      if (k.startsWith(prefix)) count++
    }
    return count
  }

  function abortDeviceStreams(id: string): void {
    const prefix = `${id}:`
    for (const [k, ac] of [...activeStreams.entries()]) {
      if (k.startsWith(prefix)) {
        activeStreams.delete(k)
        ac.abort()
      }
    }
  }

  function changed(id: string): void {
    if (closed) return
    const held = following.get(id)
    if (shouldFollow(id)) {
      if (!held || held.ac.signal.aborted) follow(id)
    } else {
      held?.ac.abort()
      abortDeviceStreams(id)
      if (!o.pilotCalls.bridgeEnabled(id)) o.pilotCalls.revokeForNode(id)
    }
  }

  async function postRes(
    link: Link,
    reqId: string,
    status: number,
    contentType: string,
    body: string,
    signal: AbortSignal,
  ): Promise<void> {
    const oversize = Buffer.byteLength(body, 'utf8') > MAX_BRIDGE_RESPONSE_BYTES
    const clipped = oversize ? jsonStr({ ok: false, error: 'bridge response too large' }) : body
    const finalStatus = oversize ? 502 : status
    await link
      .fetch(`/api/node/pilot-bridge/res/${reqId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: finalStatus, contentType, body: clipped }),
        signal,
      })
      .then(r => r.body?.cancel())
      .catch(() => {})
  }

  async function responseToReply(res: Response): Promise<RpcReply> {
    const body = await res.text().catch(() => '')
    const contentType = res.headers.get('content-type') || 'application/json'
    return { status: res.status, contentType, body }
  }

  async function postChunk(
    link: Link,
    streamId: string,
    chunk: { events?: PilotBridgeStreamEvent[]; done?: boolean; error?: string },
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const res = await link.fetch(`/api/node/pilot-bridge/stream/${streamId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chunk),
        signal,
      })
      await res.body?.cancel()
      return res.ok
    } catch {
      return false
    }
  }

  async function runStream(
    deviceId: string,
    link: Link,
    req: PilotBridgeRequest,
    streamAc: AbortController,
    linkSignal: AbortSignal,
    streamNdjson: boolean,
  ): Promise<void> {
    const streamId = req.streamId
    if (!streamId) return
    const key = `${deviceId}:${streamId}`
    const onLinkAbort = (): void => streamAc.abort()
    linkSignal.addEventListener('abort', onLinkAbort, { once: true })

    let postedDone = false
    try {
      const grant = req.grantId ? o.pilotCalls.authorizeForNode(deviceId, req.grantId) : null
      if (!grant || !req.runId) {
        await postChunk(link, streamId, { done: true, error: !grant ? 'unauthorized' : 'run not found' }, linkSignal)
        postedDone = true
        return
      }
      const res = await o.pilotCalls.events(
        grant,
        req.runId,
        new Request('http://127.0.0.1/events', { signal: streamAc.signal }),
      )
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '')
        let msg = `HTTP ${res.status}`
        try {
          const parsed = JSON.parse(text) as { error?: unknown }
          if (typeof parsed?.error === 'string' && parsed.error) msg = parsed.error
        } catch {}
        await postChunk(link, streamId, { done: true, error: msg }, linkSignal)
        postedDone = true
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      const stopReader = (): void => void reader.cancel().catch(() => {})
      streamAc.signal.addEventListener('abort', stopReader, { once: true })
      let rest = ''
      if (streamNdjson) {
        const bodyEncoder = new TextEncoder()
        // Initial newline flushes HTTP headers immediately (before the first CLI event arrives).
        const pending: Uint8Array[] = [bodyEncoder.encode('\n')]
        let streamEnded = false
        const outStream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            while (pending.length === 0 && !streamEnded) {
              if (streamAc.signal.aborted) {
                streamEnded = true
                break
              }
              let next: Awaited<ReturnType<typeof reader.read>>
              try {
                next = await reader.read()
              } catch (err) {
                if (!streamAc.signal.aborted && !postedDone) {
                  postedDone = true
                  pending.push(bodyEncoder.encode(`${JSON.stringify({ done: true, error: messageOf(err) })}\n`))
                }
                streamEnded = true
                break
              }
              if (next.done || streamAc.signal.aborted) {
                if (!streamAc.signal.aborted && !postedDone) {
                  postedDone = true
                  pending.push(bodyEncoder.encode(`${JSON.stringify({ done: true })}\n`))
                }
                streamEnded = true
                break
              }
              const decoded = decoder.decode(next.value, { stream: true })
              const got = takeEvents(rest + decoded)
              rest = got.rest
              for (const batch of collectStreamBatches(got.events)) {
                pending.push(bodyEncoder.encode(`${JSON.stringify({ events: batch })}\n`))
              }
              if (pending.length === 0 && decoded.includes(': ping')) {
                pending.push(bodyEncoder.encode('\n'))
              }
            }
            if (pending.length > 0) {
              controller.enqueue(pending.shift() as Uint8Array)
              return
            }
            try {
              controller.close()
            } catch {}
          },
          cancel() {
            streamEnded = true
            void reader.cancel().catch(() => {})
          },
        })
        try {
          const postResponse = await link.fetch(`/api/node/pilot-bridge/stream/${streamId}`, {
            method: 'POST',
            headers: { 'content-type': PILOT_BRIDGE_NDJSON_TYPE },
            body: outStream,
            signal: streamAc.signal,
          })
          await postResponse.body?.cancel().catch(() => {})
          if (!postResponse.ok) streamAc.abort()
        } finally {
          streamAc.signal.removeEventListener('abort', stopReader)
          await reader.cancel().catch(() => {})
        }
      } else {
        try {
          for (;;) {
            if (streamAc.signal.aborted) break
            const next = await reader.read()
            if (next.done || streamAc.signal.aborted) break
            const got = takeEvents(rest + decoder.decode(next.value, { stream: true }))
            rest = got.rest
            for (const batch of collectStreamBatches(got.events)) {
              const ok = await postChunk(link, streamId, { events: batch }, streamAc.signal)
              if (!ok) {
                streamAc.abort()
                break
              }
            }
          }
        } finally {
          streamAc.signal.removeEventListener('abort', stopReader)
          await reader.cancel().catch(() => {})
        }

        if (!streamAc.signal.aborted && !postedDone) {
          await postChunk(link, streamId, { done: true }, linkSignal)
        }
      }
    } catch (err) {
      if (!streamAc.signal.aborted && !postedDone) {
        await postChunk(link, streamId, { done: true, error: messageOf(err) }, linkSignal)
      }
    } finally {
      if (activeStreams.get(key) === streamAc) activeStreams.delete(key)
      linkSignal.removeEventListener('abort', onLinkAbort)
    }
  }

  async function executeRpc(
    deviceId: string,
    link: Link,
    req: PilotBridgeRequest,
    signal: AbortSignal,
    onBodyDone: () => void,
  ): Promise<RpcReply | null> {
    try {
      let bodyText = req.body ?? ''
      if (req.hasBody) {
        try {
          const bodyRes = await link.fetch(`/api/node/pilot-bridge/req/${req.id}/body`, { signal })
          if (!bodyRes.ok) {
            await bodyRes.body?.cancel()
            return {
              status: bodyRes.status,
              contentType: 'application/json',
              body: jsonStr({ ok: false, error: 'body fetch failed' }),
            }
          }
          const fetched = await readTextBounded(bodyRes, MAX_CALL_FILES_REQUEST_BYTES)
          if (fetched === null) {
            return { status: 413, contentType: 'application/json', body: jsonStr({ ok: false, error: 'too large' }) }
          }
          bodyText = fetched
        } finally {
          onBodyDone()
        }
      }

      if (req.op === 'open') {
        let parsed: unknown = {}
        try {
          parsed = JSON.parse(bodyText || '{}')
        } catch {
          return { status: 400, contentType: 'application/json', body: jsonStr({ ok: false, error: 'invalid json' }) }
        }
        const r = await o.pilotCalls.openForNode(deviceId, parsed)
        return { status: r.status, contentType: 'application/json', body: jsonStr(r.body) }
      }

      if (req.op === 'sessions') {
        if (!o.pilotCalls.bridgeEnabled(deviceId)) {
          return {
            status: 403,
            contentType: 'application/json',
            body: jsonStr({ ok: false, error: t('mokupilot.err.bridgeOff') }),
          }
        }
        const sessions = o.pilotCalls.listSessions()
        return {
          status: 200,
          contentType: 'application/json',
          body: jsonStr({ ok: true, sessions, masterOnline: true }),
        }
      }

      const grant = req.grantId ? o.pilotCalls.authorizeForNode(deviceId, req.grantId) : null
      if (!grant) {
        return { status: 401, contentType: 'application/json', body: jsonStr({ ok: false, error: 'unauthorized' }) }
      }

      if (req.op === 'start') {
        let parsed: unknown = {}
        try {
          parsed = JSON.parse(bodyText || '{}')
        } catch {
          return { status: 400, contentType: 'application/json', body: jsonStr({ ok: false, error: 'invalid json' }) }
        }
        return await responseToReply(await o.pilotCalls.startRun(grant, parsed))
      }

      if (req.op === 'stdin' || req.op === 'mcp-reply' || req.op === 'close') {
        return await responseToReply(await o.pilotCalls.runPost(grant, req.runId ?? '', req.op, bodyText || '{}'))
      }

      if (req.op === 'files') {
        return await responseToReply(await o.pilotCalls.uploadFiles(grant, bodyText || '{}'))
      }

      if (req.op === 'report') {
        let parsed: unknown = {}
        try {
          parsed = JSON.parse(bodyText || '{}')
        } catch {
          return { status: 400, contentType: 'application/json', body: jsonStr({ ok: false, error: 'invalid json' }) }
        }
        return await responseToReply(await o.pilotCalls.deliverReport(grant, parsed))
      }

      if (req.op === 'call-start') {
        let parsed: unknown = {}
        try {
          parsed = JSON.parse(bodyText || '{}')
        } catch {
          return { status: 400, contentType: 'application/json', body: jsonStr({ ok: false, error: 'invalid json' }) }
        }
        return await responseToReply(await o.pilotCalls.deliverCallStart(grant, parsed))
      }

      if (req.op === 'call-end') {
        let parsed: unknown = {}
        try {
          parsed = JSON.parse(bodyText || '{}')
        } catch {
          return { status: 400, contentType: 'application/json', body: jsonStr({ ok: false, error: 'invalid json' }) }
        }
        return await responseToReply(await o.pilotCalls.deliverCallEnd(grant, parsed))
      }

      if (req.op === 'end') {
        return await responseToReply(await o.pilotCalls.end(grant))
      }
      return null
    } catch (err) {
      if (!signal.aborted) {
        return { status: 500, contentType: 'application/json', body: jsonStr({ ok: false, error: messageOf(err) }) }
      }
      return null
    }
  }

  function scheduleReq(
    deviceId: string,
    link: Link,
    req: PilotBridgeRequest,
    signal: AbortSignal,
    streamNdjson: boolean,
  ): void {
    if (req.op === 'events-close') {
      if (req.streamId) {
        const key = `${deviceId}:${req.streamId}`
        const ac = activeStreams.get(key)
        if (ac) {
          activeStreams.delete(key)
          ac.abort()
        }
      }
      return
    }
    if (req.op === 'events') {
      if (!req.streamId) return
      const key = `${deviceId}:${req.streamId}`
      if (activeStreams.has(key)) {
        void postChunk(link, req.streamId, { done: true, error: 'duplicate stream id' }, signal)
        return
      }
      if (streamsForDevice(deviceId) >= maxStreamsPerDevice) {
        void postChunk(link, req.streamId, { done: true, error: 'too many active streams' }, signal)
        return
      }
      const streamAc = new AbortController()
      activeStreams.set(key, streamAc)
      void runStream(deviceId, link, req, streamAc, signal, streamNdjson)
      return
    }
    if ((inflightByDevice.get(deviceId) ?? 0) >= maxInflightPerDevice) {
      void postRes(
        link,
        req.id,
        429,
        'application/json',
        jsonStr({ ok: false, error: 'too many bridge requests' }),
        signal,
      )
      return
    }
    if (req.hasBody && (bodyFetchesByDevice.get(deviceId) ?? 0) >= maxBodyFetchesPerDevice) {
      void postRes(
        link,
        req.id,
        429,
        'application/json',
        jsonStr({ ok: false, error: 'too many large bridge requests' }),
        signal,
      )
      return
    }
    inc(inflightByDevice, deviceId)
    let bodyHeld = req.hasBody === true
    if (bodyHeld) inc(bodyFetchesByDevice, deviceId)
    const releaseBody = (): void => {
      if (!bodyHeld) return
      bodyHeld = false
      dec(bodyFetchesByDevice, deviceId)
    }
    const run = async (): Promise<void> => {
      let reply: RpcReply | null = null
      try {
        if (!signal.aborted) {
          reply = await executeRpc(deviceId, link, req, signal, releaseBody)
        }
      } finally {
        releaseBody()
      }
      if (reply && !signal.aborted) {
        void postRes(link, req.id, reply.status, reply.contentType, reply.body, signal).finally(() => {
          dec(inflightByDevice, deviceId)
        })
        return
      }
      dec(inflightByDevice, deviceId)
    }
    if (req.op === 'stdin' && req.runId) {
      const chainKey = `${deviceId}\u0000${req.grantId ?? ''}\u0000${req.runId}`
      const prev = stdinChains.get(chainKey) ?? Promise.resolve()
      const tail = prev.then(run, run)
      stdinChains.set(chainKey, tail)
      void tail.then(() => {
        if (stdinChains.get(chainKey) === tail) stdinChains.delete(chainKey)
      })
      return
    }
    void run()
  }

  function follow(id: string): void {
    const ac = new AbortController()
    const done = (async () => {
      while (!closed && !ac.signal.aborted && shouldFollow(id)) {
        const link = o.links.link(id)
        if (!link) break
        let wait = AGAIN_MS
        try {
          const res = await link.fetch('/api/node/pilot-bridge', { signal: ac.signal })
          if (res.status === 404) wait = NONE_MS
          if (!res.ok || !res.body) {
            await res.body?.cancel()
          } else {
            const streamNdjson = res.headers.get(PILOT_BRIDGE_STREAM_HEADER) === PILOT_BRIDGE_STREAM_NDJSON
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            const stop = (): void => void reader.cancel().catch(() => {})
            ac.signal.addEventListener('abort', stop, { once: true })
            let rest = ''
            try {
              for (;;) {
                const next = await reader.read()
                if (next.done || ac.signal.aborted) break
                const got = takeEvents(rest + decoder.decode(next.value, { stream: true }))
                rest = got.rest
                if (rest.length > MOST_EVENT_CHARS) {
                  o.log(`node ${id}: pilot-bridge event too large, dropping`)
                  break
                }
                for (const e of got.events) {
                  if (e.name !== 'req') continue
                  let raw: unknown = null
                  try {
                    raw = JSON.parse(e.data)
                  } catch {}
                  const req = parseBridgeRequest(raw)
                  if (req) scheduleReq(id, link, req, ac.signal, streamNdjson)
                }
              }
            } finally {
              ac.signal.removeEventListener('abort', stop)
              await reader.cancel().catch(() => {})
              reader.releaseLock()
            }
          }
        } catch (err) {
          if (!ac.signal.aborted) o.log(`node ${id}: pilot-bridge: ${messageOf(err)}`)
        }
        abortDeviceStreams(id)
        if (closed || ac.signal.aborted) break
        await sleep(Math.round(wait * pace()), ac.signal)
      }
    })().finally(() => {
      if (following.get(id)?.ac === ac) following.delete(id)
    })
    following.set(id, { ac, done })
  }

  const off = o.links.onChange(changed)

  return {
    sync() {
      if (closed) return
      const ids = new Set<string>([...following.keys(), ...(o.deviceIds?.() ?? [])])
      for (const id of ids) changed(id)
    },
    async close() {
      closed = true
      off()
      for (const ac of activeStreams.values()) ac.abort()
      activeStreams.clear()
      const waiting = [...following.values()].map(f => {
        f.ac.abort()
        return f.done
      })
      following.clear()
      await Promise.all(waiting)
    },
  }
}
