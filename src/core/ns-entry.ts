// What B's board gives its MokuTab (#1343, design 6.2 and MokuTab's recipient format): the code the
// person compares and the session sealed to the one-time key of the popup. ECDH P-256, HKDF-SHA256
// and AES-256-GCM, as the extension does with WebCrypto.

import { b64u, unb64u } from './team.ts'

const enc = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>
const CODE_LABEL = 'ns-share-code-v1'
const INFO = 'ns-share-v1'

/** A popup's public key as posted: an uncompressed P-256 point, 65 bytes starting with 4; or null. */
export function nsPubOf(v: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof v !== 'string') return null
  const raw = unb64u(v)
  return raw?.length === 65 && raw[0] === 4 ? (raw as Uint8Array<ArrayBuffer>) : null
}

/**
 * The 8 digits the popup and the board each compute from the key they have, shown `NNNN NNNN` and
 * compared by eye. It goes in no answer of any HTTP route or tool, and no log. It guards against
 * someone who holds only the bridge token, not against a board taken over: 8 digits can be searched.
 */
export async function nsCode(takeId: string, pub: Uint8Array): Promise<string> {
  const bytes = new Uint8Array([...enc(`${CODE_LABEL}\n${takeId}\n`), ...pub])
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let n = 0n
  for (const x of h.subarray(0, 8)) n = (n << 8n) | BigInt(x)
  const digits = String(n % 100_000_000n).padStart(8, '0')
  return `${digits.slice(0, 4)} ${digits.slice(4)}`
}

export interface NsCipher {
  v: 1
  epk: string
  iv: string
  ct: string
}

const aad = (takeId: string): Uint8Array<ArrayBuffer> => enc(`${INFO}\n${takeId}`)

async function keyFor(shared: ArrayBuffer, takeId: string, use: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc(takeId), info: enc(INFO) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    [use],
  )
}

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const

/** The session sealed to the popup's key, one ephemeral key per entry; throws on a point off the curve. */
export async function nsSealEntry(takeId: string, pub: Uint8Array<ArrayBuffer>, plain: Uint8Array): Promise<NsCipher> {
  const theirs = await crypto.subtle.importKey('raw', pub, P256, false, [])
  const mine = (await crypto.subtle.generateKey(P256, false, ['deriveBits'])) as CryptoKeyPair
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(takeId) },
    await keyFor(shared, takeId, 'encrypt'),
    plain as Uint8Array<ArrayBuffer>,
  )
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey))
  return { v: 1, epk: b64u(epk), iv: b64u(iv), ct: b64u(new Uint8Array(ct)) }
}

/** The other end, as the extension opens it; for the tests of the format. */
export async function nsOpenEntry(takeId: string, priv: CryptoKey, c: NsCipher): Promise<Uint8Array> {
  const epk = await crypto.subtle.importKey('raw', unb64u(c.epk) as Uint8Array<ArrayBuffer>, P256, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, priv, 256)
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64u(c.iv) as Uint8Array<ArrayBuffer>, additionalData: aad(takeId) },
    await keyFor(shared, takeId, 'decrypt'),
    unb64u(c.ct) as Uint8Array<ArrayBuffer>,
  )
  return new Uint8Array(plain)
}
