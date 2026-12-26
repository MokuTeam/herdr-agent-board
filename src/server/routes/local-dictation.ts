import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DICTATION_BYTES, DICTATION_PATH, DICTATION_RATE, DICTATION_TIMEOUT_MS } from '../../core/dictation.ts'
import { json, type Route } from '../http.ts'
import { streamDecoder } from './stream-decoder.ts'

export function dictationCommand(raw: unknown, platform = process.platform): string[] | null {
  if (
    platform !== 'darwin' ||
    !Array.isArray(raw) ||
    !raw.length ||
    !raw.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\0')) ||
    !isAbsolute(raw[0] ?? '')
  )
    return null
  return [...raw]
}

/** Only the canonical mono PCM16 WAV emitted by the browser. The duration follows from its samples. */
function validWav(bytes: Buffer): boolean {
  return (
    bytes.length > 44 &&
    bytes.length <= DICTATION_BYTES &&
    bytes.length % 2 === 0 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString('ascii', 8, 16) === 'WAVEfmt ' &&
    bytes.readUInt32LE(16) === 16 &&
    bytes.readUInt16LE(20) === 1 &&
    bytes.readUInt16LE(22) === 1 &&
    bytes.readUInt32LE(24) === DICTATION_RATE &&
    bytes.readUInt32LE(28) === DICTATION_RATE * 2 &&
    bytes.readUInt16LE(32) === 2 &&
    bytes.readUInt16LE(34) === 16 &&
    bytes.toString('ascii', 36, 40) === 'data' &&
    bytes.readUInt32LE(40) === bytes.length - 44
  )
}

async function readAudio(req: Request, signal: AbortSignal): Promise<Buffer | null> {
  const reader = req.body?.getReader()
  if (!reader) return null
  const stop = () => void reader.cancel().catch(() => undefined)
  const chunks: Uint8Array[] = []
  let size = 0
  signal.addEventListener('abort', stop, { once: true })
  try {
    while (!signal.aborted) {
      const part = await reader.read()
      if (part.done) return signal.aborted ? null : Buffer.concat(chunks, size)
      size += part.value.byteLength
      if (size > DICTATION_BYTES) return null
      chunks.push(part.value)
    }
    return null
  } finally {
    stop()
    signal.removeEventListener('abort', stop)
  }
}

function recognize(command: string[], file: string, dir: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1) (allow default) (deny network*)', ...command, file],
      {
        cwd: dir,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: dir, PYTHONDONTWRITEBYTECODE: '1' },
      },
    )
    const chunks: Buffer[] = []
    let size = 0
    const kill = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The entire process group already exited.
      }
    }
    signal.addEventListener('abort', kill, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 32_768) kill()
      else chunks.push(chunk)
    })
    child.once('error', reject)
    child.once('close', code => {
      signal.removeEventListener('abort', kill)
      // Also reap descendants which closed their stdio and outlived the recognizer.
      kill()
      if (code !== 0 || signal.aborted || size > 32_768) return reject(new Error('engine'))
      resolve(Buffer.concat(chunks).toString('utf8').trim())
    })
  })
}

export function dictationLoopback(req: Request, peer: string, port: number): boolean {
  const host = req.headers.get('host')
  return (
    (host === `127.0.0.1:${port}` || host === `localhost:${port}`) &&
    ['127.0.0.1', '::1'].includes(peer) &&
    !['forwarded', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'via'].some(h => req.headers.has(h))
  )
}

/** Mounted only on the browser loopback listener, outside all proxy and relay route tables. */
export function localDictation(command: string[] | null, port: number, stream: string[] | null = null): Route {
  let live: ReturnType<typeof streamDecoder> | null = null
  const token = randomUUID()
  let running: { id: string; abort: AbortController } | null = null
  return {
    method: 'ANY',
    path: DICTATION_PATH,
    guard: ['board-header', 'origin'],
    async handle(req, ctx) {
      const host = req.headers.get('host')
      if (
        ctx.remote ||
        ctx.relayFrom ||
        ctx.rawPath !== DICTATION_PATH ||
        !dictationLoopback(req, ctx.peer(), port) ||
        req.headers.get('sec-fetch-site') !== 'same-origin'
      )
        return json(403, { error: 'local' })
      if (!command && !stream) return json(404, { error: 'disabled' })
      if (req.method === 'GET') return json(200, { token, ...(stream && { stream: true }) })
      if (req.method !== 'POST') return json(405, { error: 'method' })
      if (req.headers.get('origin') !== `http://${host}` || req.headers.get('x-board-dictation') !== token)
        return json(403, { error: 'local' })

      const id = req.headers.get('x-board-dictation-id')
      if (!id || !/^[0-9a-f-]{36}$/.test(id)) return json(400, { error: 'id' })
      if (req.headers.get('x-board-dictation-cancel') === '1') {
        if (live?.id === id) live.abort.abort()
        if (running?.id === id) running.abort.abort()
        return json(200, {})
      }
      if (stream && req.headers.get('content-type') === 'audio/pcm') {
        const seq = req.headers.get('x-board-dictation-seq')
        const final = req.headers.get('x-board-dictation-final') === '1'
        if (!live && !running && seq === '0' && !final) {
          const decoder = streamDecoder(stream, id, () => {
            if (live === decoder) live = null
          })
          live = decoder
        }
        const current = live
        if (!current || current.id !== id || current.busy || seq !== String(current.next))
          return json(409, { error: 'busy' })
        current.busy = true
        const stop = () => current.abort.abort()
        req.signal.addEventListener('abort', stop, { once: true })
        try {
          req.signal.throwIfAborted()
          const bytes = final && !req.body ? Buffer.alloc(0) : await readAudio(req, current.abort.signal)
          if (!bytes || bytes.length > 65536) {
            stop()
            return json(413, { error: 'size' })
          }
          const text = await current.frame(bytes, final)
          if (final) stop()
          return final && !text ? json(422, { error: 'empty' }) : json(200, { text })
        } catch {
          stop()
          return json(503, { error: 'engine' })
        } finally {
          current.busy = false
          req.signal.removeEventListener('abort', stop)
        }
      }
      if (!command) return json(415, { error: 'format' })
      if (req.headers.get('content-type') !== 'audio/wav') return json(415, { error: 'format' })
      if (Number(req.headers.get('content-length')) > DICTATION_BYTES) return json(413, { error: 'size' })
      if (running || live) return json(409, { error: 'busy' })

      const abort = new AbortController()
      running = { id, abort }
      const deadline = AbortSignal.timeout(DICTATION_TIMEOUT_MS)
      const signal = AbortSignal.any([req.signal, deadline, abort.signal])
      let dir: string | undefined
      try {
        const bytes = await readAudio(req, signal)
        signal.throwIfAborted()
        if (!bytes) return json(413, { error: 'size' })
        if (!validWav(bytes)) return json(422, { error: 'format' })
        dir = await mkdtemp(join(tmpdir(), 'board-dictation-'))
        const file = join(dir, 'audio.wav')
        await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
        const text = await recognize(command, file, dir, signal)
        return text ? json(200, { text }) : json(422, { error: 'empty' })
      } catch {
        return deadline.aborted ? json(504, { error: 'timeout' }) : json(503, { error: 'engine' })
      } finally {
        try {
          if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
        } catch {
          // Do not leak the private path through the listener's error logger.
          process.stderr.write('Local dictation temporary file cleanup failed\n')
        } finally {
          running = null
        }
      }
    },
  }
}
