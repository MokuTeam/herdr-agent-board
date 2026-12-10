// A lossless protobuf wire reader and writer (#1116), for agy's conversation databases (agy-steps.ts).
// No schema: a message is its fields in the order they were written, each with its number, its wire
// type and its value (a varint as a bigint, every other wire type as its bytes). Only the canonical
// encoding is read (no varint with redundant bytes, no groups), so encoding what was decoded gives the
// same bytes back.

/** One field of a message: a varint (wire 0), 8 or 4 fixed bytes (wire 1, 5), or length-delimited bytes (wire 2). */
export type Field = { n: number; wire: 0; value: bigint } | { n: number; wire: 1 | 2 | 5; value: Uint8Array }

/** Bytes that are not a protobuf message in canonical encoding. */
export class WireError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WireError'
  }
}

const MAX_FIELD = 2 ** 29 - 1
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

/** A varint at `pos`: its value and the position after it. Throws on a varint cut short, longer than 64 bits or not canonical. */
function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new WireError('a varint runs past the end')
    const b = buf[pos++] as number
    if (i === 9 && b > 1) throw new WireError('a varint is longer than 64 bits')
    value |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) {
      if (b === 0 && i > 0) throw new WireError('a varint is not in its shortest form')
      return [value, pos]
    }
    shift += 7n
  }
  throw new WireError('a varint is longer than 64 bits')
}

/** The fields of `buf`, in order. Throws a WireError when it is not a message in canonical encoding. */
export function decodeFields(buf: Uint8Array): Field[] {
  const out: Field[] = []
  let pos = 0
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    pos = next
    const n = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (n < 1 || n > MAX_FIELD) throw new WireError(`field number ${n} is out of range`)
    if (wire === 0) {
      const [value, after] = readVarint(buf, pos)
      out.push({ n, wire, value })
      pos = after
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, pos)
      const end = after + Number(len)
      if (len > BigInt(buf.length) || end > buf.length) throw new WireError(`field ${n} runs past the end`)
      out.push({ n, wire, value: buf.subarray(after, end) })
      pos = end
    } else if (wire === 1 || wire === 5) {
      const end = pos + (wire === 1 ? 8 : 4)
      if (end > buf.length) throw new WireError(`field ${n} runs past the end`)
      out.push({ n, wire, value: buf.subarray(pos, end) })
      pos = end
    } else {
      throw new WireError(`field ${n} has wire type ${wire}`)
    }
  }
  return out
}

/** The fields of `buf`, or null when it is not a message in canonical encoding. */
export function tryDecodeFields(buf: Uint8Array): Field[] | null {
  try {
    return decodeFields(buf)
  } catch {
    return null
  }
}

const varintSize = (v: bigint): number => {
  let size = 1
  while (v >= 0x80n) {
    v >>= 7n
    size++
  }
  return size
}

function writeVarint(out: Uint8Array, pos: number, v: bigint): number {
  while (v >= 0x80n) {
    out[pos++] = Number(v & 0x7fn) | 0x80
    v >>= 7n
  }
  out[pos++] = Number(v)
  return pos
}

const tagOf = (f: Field): bigint => (BigInt(f.n) << 3n) | BigInt(f.wire)

/** The bytes of `fields`, in order: decodeFields of them gives the fields back. */
export function encodeFields(fields: readonly Field[]): Uint8Array {
  let size = 0
  for (const f of fields) {
    size += varintSize(tagOf(f))
    if (f.wire === 0) size += varintSize(f.value)
    else size += (f.wire === 2 ? varintSize(BigInt(f.value.length)) : 0) + f.value.length
  }
  const out = new Uint8Array(size)
  let pos = 0
  for (const f of fields) {
    pos = writeVarint(out, pos, tagOf(f))
    if (f.wire === 0) {
      pos = writeVarint(out, pos, f.value)
      continue
    }
    if (f.wire === 2) pos = writeVarint(out, pos, BigInt(f.value.length))
    out.set(f.value, pos)
    pos += f.value.length
  }
  return out
}

/** A varint field. Negative numbers are written as 64-bit two's complement, as protobuf writes an int64. */
export const varintField = (n: number, value: number | bigint): Field => ({
  n,
  wire: 0,
  value: BigInt.asUintN(64, BigInt(value)),
})
/** A length-delimited field holding `value` as it is. */
export const bytesField = (n: number, value: Uint8Array): Field => ({ n, wire: 2, value })
/** A string field (UTF-8). */
export const stringField = (n: number, value: string): Field => bytesField(n, textEncoder.encode(value))
/** A field holding a message. */
export const messageField = (n: number, fields: readonly Field[]): Field => bytesField(n, encodeFields(fields))

/** The first field numbered `n`. */
export const fieldOf = (fields: readonly Field[], n: number): Field | undefined => fields.find(f => f.n === n)
/** Every field numbered `n`, in order. */
export const fieldsOf = (fields: readonly Field[], n: number): Field[] => fields.filter(f => f.n === n)

/** The bytes of the first length-delimited field numbered `n`. */
export function bytesOf(fields: readonly Field[], n: number): Uint8Array | undefined {
  const f = fieldOf(fields, n)
  return f?.wire === 2 ? f.value : undefined
}

/** The first field numbered `n` as a string (UTF-8), '' when there is none. */
export function stringOf(fields: readonly Field[], n: number): string {
  const b = bytesOf(fields, n)
  return b ? textDecoder.decode(b) : ''
}

/** The first varint numbered `n` as a number, undefined when there is none. */
export function numberOf(fields: readonly Field[], n: number): number | undefined {
  const f = fieldOf(fields, n)
  return f?.wire === 0 ? Number(f.value) : undefined
}

/** The first field numbered `n` read as a message, undefined when there is none. Throws a WireError when it is not one. */
export function messageOf(fields: readonly Field[], n: number): Field[] | undefined {
  const b = bytesOf(fields, n)
  return b ? decodeFields(b) : undefined
}

/** UTF-8 text of a length-delimited field's bytes. */
export const textOf = (f: Field): string => (f.wire === 2 ? textDecoder.decode(f.value) : '')
