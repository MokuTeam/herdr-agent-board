// The sealing of NetSuite session sharing (#1343, design 3 and 6.3). A Team envelope is signed, not
// encrypted: the hub reads its body and keeps it until it is acked. So a `ns` message travels sealed
// to the taker's box, and the hub sees only who wrote to whom, when and how much. The session itself
// goes as a blob, sealed the same way and bound to the grant, the take and what `take_ok` says of it.

import { type NsMsg, readNs } from './ns-share.ts'
import { b64u, isHash, unb64u } from './team.ts'
import { type BoxKeyPair, concat, open, randomBytes, seal, unwrapSecret, wrapSecret } from './team-box.ts'
import { NS_WRAPPED_LEN, type NsSealed } from './team-wire.ts'

/** How long each message lives at the hub (6.3): short, because a late one must not act. */
export const NS_TTL_S: Record<NsMsg['t'], number> = {
  grant: 3600,
  take: 120,
  take_ok: 120,
  take_no: 120,
  revoke: 3600,
  return: 3600,
  dead: 3600,
}

export interface NsBox {
  peer: string
  box: string
}
export interface NsMe {
  peer: string
  box: BoxKeyPair
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
const msgContext = (from: string, to: string): string => `ns-msg\n${from}\n${to}`

/** Seals a message from `from` to one board's box. */
export async function sealNsMsg(msg: NsMsg, from: string, to: NsBox): Promise<NsSealed> {
  const context = msgContext(from, to.peer)
  const secret = randomBytes(32)
  const data = await seal(secret, enc(JSON.stringify(msg)), enc(context))
  const wrapped = await wrapSecret(secret, [to], context)
  return { eph: wrapped.eph, key: wrapped.keys[to.peer] as string, data: b64u(data) }
}

/**
 * The message inside, or null: sealed for another board or by another sender, changed on the way, or
 * no message of `ns` once opened. `from` is the envelope's signer, never a word of the message.
 */
export async function openNsMsg(sealed: NsSealed, from: string, me: NsMe): Promise<NsMsg | null> {
  const context = msgContext(from, me.peer)
  const secret = await unwrapSecret(sealed.key, sealed.eph, me, context)
  const bytes = unb64u(sealed.data)
  if (!secret || !bytes) return null
  const plain = await open(secret, bytes, enc(context))
  if (!plain) return null
  try {
    return readNs(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)))
  } catch {
    // Never the text of the error: JSON.parse quotes what it read (4.6).
    return null
  }
}

// ---- The blob with the session (design 3, variant C)

/** What a blob is bound to: everything `take_ok` and the grant say about it. */
export interface NsBlobAbout {
  /** The owner's peer id: the blob is good from that board only. */
  from: string
  grant_id: string
  take_id: string
  account: string
  user: string
  fp: string
  gen: number
  lease_s: number
}

export const nsBlobContext = (a: NsBlobAbout): string =>
  ['ns', a.from, a.grant_id, a.take_id, a.account, a.user, a.fp, String(a.gen), String(a.lease_s)].join('\n')

const sha256 = async (b: Uint8Array): Promise<string> =>
  b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>)))

const EPH_LEN = 32

/**
 * Seals the session for the taker's box: `eph (32) || wrapped key (60) || sealed bytes`, one blob,
 * so `take_ok` needs only its id and `hash`. The hash is of the whole blob.
 */
export async function sealNsBlob(
  plain: Uint8Array,
  to: NsBox,
  about: NsBlobAbout,
): Promise<{ blob: Uint8Array; hash: string }> {
  const context = nsBlobContext(about)
  const secret = randomBytes(32)
  const sealed = await seal(secret, plain, enc(context))
  const wrapped = await wrapSecret(secret, [to], context)
  const blob = concat(unb64u(wrapped.eph) as Uint8Array, unb64u(wrapped.keys[to.peer]) as Uint8Array, sealed)
  return { blob, hash: await sha256(blob) }
}

export type NsBlobOpened = { ok: true; plain: Uint8Array } | { ok: false; why: 'hash' | 'key' }

/**
 * Opens a fetched blob. The signed `hash` is checked before anything is decrypted: the wrap binds the
 * blob to the taker, not to the owner, so without it anyone could seal a session of their own for B.
 */
export async function openNsBlob(blob: Uint8Array, hash: string, me: NsMe, about: NsBlobAbout): Promise<NsBlobOpened> {
  if (!isHash(hash) || (await sha256(blob)) !== hash) return { ok: false, why: 'hash' }
  if (blob.length < EPH_LEN + NS_WRAPPED_LEN) return { ok: false, why: 'key' }
  const context = nsBlobContext(about)
  const eph = b64u(blob.subarray(0, EPH_LEN))
  const wrapped = b64u(blob.subarray(EPH_LEN, EPH_LEN + NS_WRAPPED_LEN))
  const secret = await unwrapSecret(wrapped, eph, me, context)
  if (!secret) return { ok: false, why: 'key' }
  const plain = await open(secret, blob.subarray(EPH_LEN + NS_WRAPPED_LEN), enc(context))
  return plain ? { ok: true, plain } : { ok: false, why: 'key' }
}
