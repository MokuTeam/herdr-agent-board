import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { DICTATION_BYTES, DICTATION_TIMEOUT_MS } from '../../core/dictation.ts'

// A length-prefixed PCM16 frame in, one JSON line out. A zero length flushes the decoder.
export function streamDecoder(command: string[], id: string, release: () => void) {
  const child = spawn('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default) (deny network*)', ...command], {
    cwd: tmpdir(),
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: tmpdir(), PYTHONDONTWRITEBYTECODE: '1' },
  })
  let buffer = Buffer.alloc(0)
  let pending: { resolve: (text: string) => void; reject: () => void } | undefined
  let size = 0
  let next = 0
  const abort = new AbortController()
  const deadline = setTimeout(() => abort.abort(), DICTATION_TIMEOUT_MS)
  let idle = setTimeout(() => abort.abort(), 12000)
  const stop = () => abort.abort()
  abort.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(deadline)
      clearTimeout(idle)
      pending?.reject()
      pending = undefined
      child.stdin.destroy()
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          /* Already exited. */
        }
      }
      release()
    },
    { once: true },
  )
  child.once('error', stop)
  child.once('close', stop)
  child.stdin.once('error', stop)
  child.stdout.once('error', stop)
  child.stdout.on('data', (data: Buffer) => {
    if (!pending || buffer.length + data.length > 32768) return stop()
    buffer = Buffer.concat([buffer, data])
    const end = buffer.indexOf(10)
    if (end < 0) return
    try {
      const result = JSON.parse(buffer.toString('utf8', 0, end))
      if (end !== buffer.length - 1 || typeof result.text !== 'string') return stop()
      buffer = Buffer.alloc(0)
      pending.resolve(result.text.trim())
      pending = undefined
    } catch {
      stop()
    }
  })
  return {
    id,
    abort,
    busy: false,
    get next() {
      return next
    },
    async frame(bytes: Buffer, final: boolean) {
      abort.signal.throwIfAborted()
      size += bytes.length
      if (pending || size > DICTATION_BYTES - 44 || bytes.length % 2 || final !== (bytes.length === 0))
        throw new Error('format')
      next++
      clearTimeout(idle)
      idle = setTimeout(stop, 12000)
      const length = Buffer.alloc(4)
      length.writeUInt32LE(bytes.length)
      return new Promise<string>((resolve, reject) => {
        pending = { resolve, reject: () => reject(new Error('engine')) }
        child.stdin.write(Buffer.concat([length, bytes]))
      })
    },
  }
}
