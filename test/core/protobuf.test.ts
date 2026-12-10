// The lossless protobuf wire reader and writer (#1116, core/protobuf.ts).
import { describe, expect, test } from 'bun:test'
import {
  bytesField,
  bytesOf,
  decodeFields,
  encodeFields,
  fieldsOf,
  messageField,
  messageOf,
  numberOf,
  stringField,
  stringOf,
  tryDecodeFields,
  varintField,
  WireError,
} from '../../src/core/protobuf.ts'

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex')
const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'))

describe('encode', () => {
  test('fields are written in order with their tags, as protobuf writes them', () => {
    // 150 as a varint in field 1, 'testing' in field 2: the examples of the protobuf encoding guide.
    expect(hex(encodeFields([varintField(1, 150)]))).toBe('089601')
    expect(hex(encodeFields([stringField(2, 'testing')]))).toBe('120774657374696e67')
    expect(hex(encodeFields([messageField(3, [varintField(1, 150)])]))).toBe('1a03089601')
    // A repeated field stays where it was written, after a later number too.
    const out = encodeFields([varintField(9, 1), stringField(2, 'a'), varintField(9, 2)])
    expect(hex(out)).toBe('4801' + '120161' + '4802')
  })

  test("varints of 64 bits, negatives as two's complement, field numbers up to 2^29 - 1", () => {
    expect(hex(encodeFields([varintField(1, -1)]))).toBe('08ffffffffffffffffff01')
    expect(decodeFields(encodeFields([varintField(1, 2n ** 64n - 1n)]))).toEqual([
      { n: 1, wire: 0, value: 2n ** 64n - 1n },
    ])
    const big = encodeFields([varintField(2 ** 29 - 1, 0)])
    expect(decodeFields(big)[0]?.n).toBe(2 ** 29 - 1)
  })
})

describe('decode', () => {
  test('every wire type comes back as it was, and encoding it again gives the same bytes', () => {
    const src = encodeFields([
      varintField(1, 300),
      { n: 2, wire: 1, value: bytes('0102030405060708') },
      stringField(3, 'Привет, 50% done'),
      { n: 4, wire: 5, value: bytes('0a0b0c0d') },
      bytesField(5, new Uint8Array()),
      messageField(158, [messageField(113, [stringField(1, 'x')])]),
    ])
    const fields = decodeFields(src)
    expect(fields.map(f => [f.n, f.wire])).toEqual([
      [1, 0],
      [2, 1],
      [3, 2],
      [4, 5],
      [5, 2],
      [158, 2],
    ])
    expect(hex(encodeFields(fields))).toBe(hex(src))
    expect(numberOf(fields, 1)).toBe(300)
    expect(stringOf(fields, 3)).toBe('Привет, 50% done')
    expect(stringOf(fields, 99)).toBe('')
    expect(bytesOf(fields, 5)).toEqual(new Uint8Array())
    expect(stringOf(messageOf(messageOf(fields, 158) ?? [], 113) ?? [], 1)).toBe('x')
    expect(fieldsOf(decodeFields(bytes('08010802')), 1).map(f => f.value)).toEqual([1n, 2n])
  })

  test('what is not a message in canonical encoding is refused, never read into something else', () => {
    const bad: Record<string, string> = {
      'a varint cut short': '0880',
      'a length past the end': '1205616263',
      'a fixed64 cut short': '0901020304',
      'a group (wire type 3)': '0b',
      'field number 0': '0001',
      'a varint with a redundant byte': '088000',
      'a tag with a redundant byte': '880001',
      'a varint over 64 bits': '08ffffffffffffffffff02',
    }
    for (const [what, h] of Object.entries(bad)) {
      expect(() => decodeFields(bytes(h)), what).toThrow(WireError)
      expect(tryDecodeFields(bytes(h)), what).toBeNull()
    }
    expect(() => messageOf(decodeFields(bytes('1202ffff')), 2)).toThrow(WireError)
  })

  test('random messages and their bytes round trip', () => {
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed % n
    }
    for (let i = 0; i < 200; i++) {
      const fields = Array.from({ length: rnd(8) }, () => {
        const n = 1 + rnd(200)
        const kind = rnd(4)
        if (kind === 0) return varintField(n, BigInt(rnd(2 ** 30)) * BigInt(rnd(2 ** 30)))
        if (kind === 1) return { n, wire: 1 as const, value: new Uint8Array(8).map(() => rnd(256)) }
        if (kind === 2) return { n, wire: 5 as const, value: new Uint8Array(4).map(() => rnd(256)) }
        return bytesField(
          n,
          new Uint8Array(rnd(300)).map(() => rnd(256)),
        )
      })
      const enc = encodeFields(fields)
      expect(decodeFields(enc)).toEqual(fields)
      expect(hex(encodeFields(decodeFields(enc)))).toBe(hex(enc))
    }
  })
})
