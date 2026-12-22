// The blobs of NetSuite session sharing over the hub (#1343): a sealed session is put up for one
// peer and fetched once, in memory only, so nothing of it is written on either side (team-files.ts
// keeps its uploads on disk, which a session must not be). A lost frame or a lost socket ends the
// transfer as failed: a take is retried with a new id, never resumed.

import { b64u, unb64u } from '../core/team.ts'
import { BLOB_CHUNK, BLOB_WINDOW, type Frame } from '../core/team-wire.ts'

/** How long a transfer may stay silent. A take gives up at 120 s anyway. */
export const NS_BLOB_MS = 30_000
/** The most bytes of a session blob this board takes. */
export const NS_BLOB_MAX = 128 * 1024

export interface NsBlobsDeps {
  frame(f: Frame): void
  authed(): boolean
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

interface Up {
  bytes: Uint8Array
  done(ok: boolean): void
  timer: unknown
  sent: number
  have: number
}
interface Down {
  parts: Uint8Array[]
  have: number
  hash: string
  done(bytes: Uint8Array | null): void
  timer: unknown
}

const sha256 = async (b: Uint8Array): Promise<string> =>
  b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>)))

export function createNsBlobs(d: NsBlobsDeps) {
  const ups = new Map<string, Up>()
  const downs = new Map<string, Down>()

  const endUp = (id: string, ok: boolean): void => {
    const u = ups.get(id)
    if (!u) return
    ups.delete(id)
    d.clearTimeout(u.timer)
    u.done(ok)
  }
  const endDown = (id: string, bytes: Uint8Array | null): void => {
    const x = downs.get(id)
    if (!x) return
    downs.delete(id)
    d.clearTimeout(x.timer)
    x.done(bytes)
  }

  const pump = (id: string, u: Up): void => {
    while (u.sent < u.bytes.length && u.sent - u.have < BLOB_WINDOW * BLOB_CHUNK) {
      const data = u.bytes.subarray(u.sent, u.sent + BLOB_CHUNK)
      d.frame({ t: 'blob_put', id, at: u.sent, data: b64u(data) })
      u.sent += data.length
    }
  }

  /** The bytes so far, checked against the hash: the hub tells no size, the whole is the one that matches. */
  async function check(id: string, x: Down): Promise<void> {
    const whole = new Uint8Array(x.have)
    let at = 0
    for (const p of x.parts) {
      whole.set(p, at)
      at += p.length
    }
    if ((await sha256(whole)) !== x.hash || downs.get(id) !== x) return
    d.frame({ t: 'blob_done', id })
    endDown(id, whole)
  }

  return {
    /** Puts `bytes` up for one peer; the blob's id once the hub has all of it, or null. */
    put(id: string, bytes: Uint8Array, hash: string, to: string, ttlS: number): Promise<string | null> {
      return new Promise(resolve => {
        if (!d.authed() || !bytes.length || bytes.length > NS_BLOB_MAX) return resolve(null)
        const u: Up = { bytes, sent: 0, have: 0, timer: undefined, done: ok => resolve(ok ? id : null) }
        u.timer = d.setTimeout(() => endUp(id, false), NS_BLOB_MS)
        ups.set(id, u)
        d.frame({ t: 'blob_open', id, size: bytes.length, hash, to: [to], ttl_s: ttlS })
      })
    },

    /** Fetches a blob and checks it against `hash`; null when it does not come or does not match. */
    get(id: string, hash: string): Promise<Uint8Array | null> {
      return new Promise(resolve => {
        if (!d.authed() || downs.has(id)) return resolve(null)
        const x: Down = { parts: [], have: 0, hash, done: resolve, timer: undefined }
        x.timer = d.setTimeout(() => endDown(id, null), NS_BLOB_MS)
        downs.set(id, x)
        d.frame({ t: 'blob_get', id, at: 0 })
      })
    },

    /** A blob frame of a transfer of this kind; false for any other. */
    frame(f: Frame): boolean {
      if (f.t === 'blob_have') {
        const u = ups.get(f.id)
        if (!u) return false
        u.have = f.have
        u.sent = Math.max(u.sent, f.have)
        pump(f.id, u)
        return true
      }
      if (f.t === 'blob_ready') {
        if (!ups.has(f.id)) return false
        endUp(f.id, true)
        return true
      }
      if (f.t === 'blob_data') {
        const x = downs.get(f.id)
        if (!x) return false
        const bytes = unb64u(f.data)
        if (!bytes?.length || f.at !== x.have || x.have + bytes.length > NS_BLOB_MAX) {
          endDown(f.id, null)
          return true
        }
        x.parts.push(bytes)
        x.have += bytes.length
        // A short chunk is the last one; a full one may be too: the hash says.
        void check(f.id, x)
        if (x.have % (BLOB_WINDOW * BLOB_CHUNK) === 0) d.frame({ t: 'blob_get', id: f.id, at: x.have })
        return true
      }
      return false
    },

    /** An error of the hub naming a transfer of this kind. */
    error(id: string): boolean {
      if (ups.has(id)) endUp(id, false)
      else if (downs.has(id)) endDown(id, null)
      else return false
      return true
    },

    /** The socket went: every transfer fails. */
    reset(): void {
      for (const id of [...ups.keys()]) endUp(id, false)
      for (const id of [...downs.keys()]) endDown(id, null)
    },
  }
}
