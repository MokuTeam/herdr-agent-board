// The bridge's files on the hub (#389, design 6.3): sealed blobs up, sealed blobs down, one of each
// at a time. The seals, the frames and the hub's rules are the board's (#371); this is only the
// transfer, because the board's own (src/services/team-files.ts) saves into the board's uploads.
// What waits is in the store, so a restart or a lost socket starts from there: an upload goes on
// from where the hub stands, a download starts again.
// shortcut: a file is held whole in memory while it moves, stream it when 100 MiB is too small a cap.

import { readFileSync } from 'node:fs'
import { DEFAULT_TTL_S, type FileRef, type Frame, unb64u } from '../../src/core/team.ts'
import type { BoxKeyPair } from '../../src/core/team-box.ts'
import { NONCE_BYTES, TAG_BYTES, unwrapSecret } from '../../src/core/team-box.ts'
import { chunkOf, type FileMeta, fileContext, openFile, openMeta } from '../../src/core/team-file.ts'
import { BLOB_CHUNK, BLOB_WINDOW } from '../../src/core/team-wire.ts'
import type { Clock } from './hub-link.ts'

/** The most one incoming file may have, whatever the hub allows. */
export const MAX_IN_BYTES = 100 * 1024 * 1024
/** A transfer the hub says nothing about for this long is given up. */
export const STALL_MS = 60_000
const WINDOW = BLOB_CHUNK * BLOB_WINDOW

export interface Upload {
  blob: string
  /** The message that waits for it. */
  msg: string
  to: string
  hash: string
  /** The sealed bytes. */
  path: string
}

export interface Download {
  /** The message it came with. */
  id: string
  ref: FileRef
}

export type Fetched = { ok: true; meta: FileMeta; bytes: Uint8Array } | { ok: false; why: string; meta?: FileMeta }

export interface BlobsOptions {
  peer: string
  box: BoxKeyPair
  clock: Clock
  send: (f: Frame) => boolean
  /** What waits, oldest first. `onUp` and `onDown` must take their entry off before they return. */
  ups: () => Upload[]
  downs: () => Download[]
  onUp: (u: Upload, why: string | null) => void
  onDown: (id: string, got: Fetched) => void
}

export interface Blobs {
  /** The hub answered `welcome`; true when this hub carries files at all. */
  online(files: boolean): void
  offline(): void
  /** Something new waits. */
  kick(): void
  frame(f: Frame): void
  /** An `error` with an id: true when it was about a blob moving now. */
  refused(id: string, code: string): boolean
}

interface Moving {
  timer?: unknown
}
interface Up extends Moving {
  job: Upload
  bytes: Uint8Array
  opened: boolean
  sent: number
  have: number
}
interface Down extends Moving {
  job: Download
  secret: Uint8Array
  meta: FileMeta
  buf: Uint8Array
  have: number
  asked: number
}

export function createBlobs(o: BlobsOptions): Blobs {
  let live = false
  /** One more per socket: an await that ends on another socket than it began on is dropped. */
  let gen = 0
  let up: Up | null = null
  let down: Down | null = null
  let opening = false

  const rest = (m: Moving | null): void => {
    if (m?.timer !== undefined) o.clock.clearTimeout(m.timer)
  }
  const arm = (m: Moving, late: () => void): void => {
    rest(m)
    m.timer = o.clock.setTimeout(late, STALL_MS)
  }

  const endUp = (why: string | null): void => {
    const was = up
    if (!was) return
    rest(was)
    up = null
    o.onUp(was.job, why)
    nextUp()
  }
  const endDown = (got: Fetched): void => {
    const was = down
    if (!was) return
    rest(was)
    down = null
    o.onDown(was.job.id, got)
    void nextDown()
  }
  const lateUp = (): void => endUp('timeout')
  const lateDown = (): void => endDown({ ok: false, why: 'timeout', ...(down ? { meta: down.meta } : {}) })

  function nextUp(): void {
    while (live && !up) {
      const job = o.ups()[0]
      if (!job) return
      let bytes: Uint8Array
      try {
        bytes = readFileSync(job.path)
      } catch {
        o.onUp(job, 'disk')
        continue
      }
      up = { job, bytes, opened: false, sent: 0, have: 0 }
      arm(up, lateUp)
      o.send({ t: 'blob_open', id: job.blob, size: bytes.length, hash: job.hash, to: [job.to], ttl_s: DEFAULT_TTL_S })
    }
  }

  async function nextDown(): Promise<void> {
    while (live && !down && !opening) {
      const job = o.downs()[0]
      if (!job) return
      const mine = gen
      const { ref } = job
      opening = true
      const secret = await unwrapSecret(ref.key, ref.eph, { peer: o.peer, box: o.box }, fileContext(ref.blob))
      const meta = secret ? await openMeta(ref.meta, secret, ref.blob) : null
      opening = false
      if (mine !== gen) continue
      const why =
        !secret || !meta
          ? 'key'
          : ref.size !== meta.size + NONCE_BYTES + TAG_BYTES
            ? 'data'
            : meta.size > MAX_IN_BYTES
              ? 'big'
              : null
      if (why !== null || !secret || !meta) {
        o.onDown(job.id, { ok: false, why: why ?? 'key', ...(meta ? { meta } : {}) })
        continue
      }
      down = { job, secret, meta, buf: new Uint8Array(ref.size), have: 0, asked: 0 }
      arm(down, lateDown)
      o.send({ t: 'blob_get', id: ref.blob, at: 0 })
    }
  }

  const put = (u: Up): void => {
    while (u.sent < u.bytes.length && u.sent < u.have + WINDOW) {
      if (!o.send({ t: 'blob_put', id: u.job.blob, at: u.sent, data: chunkOf(u.bytes, u.sent, BLOB_CHUNK) })) return
      u.sent = Math.min(u.sent + BLOB_CHUNK, u.bytes.length)
    }
  }

  const take = async (d: Down, at: number, data: string): Promise<void> => {
    const part = unb64u(data)
    if (at !== d.have || !part || part.length === 0 || d.have + part.length > d.buf.length) return
    arm(d, lateDown)
    d.buf.set(part, d.have)
    d.have += part.length
    const { ref } = d.job
    if (d.have < d.buf.length) {
      if (d.have - d.asked >= WINDOW) {
        d.asked = d.have
        o.send({ t: 'blob_get', id: ref.blob, at: d.have })
      }
      return
    }
    rest(d)
    const got = await openFile(ref, d.buf, d.secret)
    if (down !== d) return
    // Fetched, whether it opened or not: the hub need not keep it for this bridge.
    o.send({ t: 'blob_done', id: ref.blob })
    endDown(got.ok ? got : { ok: false, why: got.why, meta: d.meta })
  }

  const drop = (): void => {
    gen++
    rest(up)
    rest(down)
    up = null
    down = null
  }
  const kick = (): void => {
    nextUp()
    void nextDown()
  }
  return {
    online: files => {
      drop()
      live = files
      kick()
    },
    offline: () => {
      drop()
      live = false
    },
    kick,
    frame: f => {
      if (f.t === 'blob_have' && up?.job.blob === f.id) {
        // The first answer says where the hub stands: past zero when a lost socket is taken up again.
        if (!up.opened || f.have > up.sent) up.sent = f.have
        up.opened = true
        up.have = f.have
        arm(up, lateUp)
        put(up)
      } else if (f.t === 'blob_ready' && up?.job.blob === f.id) endUp(null)
      else if (f.t === 'blob_data' && down?.job.ref.blob === f.id) void take(down, f.at, f.data)
    },
    refused: (id, code) => {
      if (up?.job.blob === id) endUp(code)
      else if (down?.job.ref.blob === id) endDown({ ok: false, why: code, meta: down.meta })
      else return false
      return true
    },
  }
}
