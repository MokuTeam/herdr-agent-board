import { describe, expect, test } from 'bun:test'
import {
  agyForkArgs,
  agyVersionSupportsFork,
  decodeParentReferenceCascadeId,
  encodeParentReference,
  MIN_AGY_FORK_VERSION,
  parseAgyVersion,
  sqlStringLiteral,
} from '../../src/core/agy-fork.ts'

const SRC_TRAJ = '11111111-2222-3333-4444-555555555555'
const SRC_CASCADE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

describe('core/agy-fork', () => {
  test('parseAgyVersion and agyVersionSupportsFork enforce >= 1.5.18', () => {
    expect(MIN_AGY_FORK_VERSION).toEqual([1, 5, 18])
    expect(parseAgyVersion('1.5.19')).toEqual([1, 5, 19])
    expect(parseAgyVersion('agy 1.5.18\n')).toEqual([1, 5, 18])
    expect(parseAgyVersion('1.5.17')).toEqual([1, 5, 17])
    expect(parseAgyVersion('not a version')).toBeNull()

    expect(agyVersionSupportsFork([1, 5, 18])).toBe(true)
    expect(agyVersionSupportsFork([1, 5, 19])).toBe(true)
    expect(agyVersionSupportsFork([1, 6, 0])).toBe(true)
    expect(agyVersionSupportsFork([2, 0, 0])).toBe(true)
    expect(agyVersionSupportsFork([1, 5, 17])).toBe(false)
    expect(agyVersionSupportsFork([1, 4, 99])).toBe(false)
    expect(agyVersionSupportsFork(null)).toBe(false)
  })

  test('encodeParentReference and decodeParentReferenceCascadeId match agy /fork wire format', () => {
    const encoded = encodeParentReference({
      sourceTrajectoryId: SRC_TRAJ,
      sourceCascadeId: SRC_CASCADE,
      stepCount: 2,
    })
    const expectedHex = [
      '0a',
      '24',
      Buffer.from(SRC_TRAJ, 'utf8').toString('hex'),
      '10',
      '01',
      '18',
      '04',
      '20',
      '0f',
      '28',
      '02',
      '32',
      '24',
      Buffer.from(SRC_CASCADE, 'utf8').toString('hex'),
    ].join('')
    expect(encoded.toString('hex')).toBe(expectedHex)
    expect(decodeParentReferenceCascadeId(encoded)).toBe(SRC_CASCADE)

    // Large stepCount (> 127, multi-byte varint) still decodes field 6 accurately.
    const big = encodeParentReference({
      sourceTrajectoryId: SRC_TRAJ,
      sourceCascadeId: SRC_CASCADE,
      stepCount: 300,
    })
    expect(decodeParentReferenceCascadeId(big)).toBe(SRC_CASCADE)

    // Non-UUID cascade_id or truncated wire buffer yields null.
    const invalidId = encodeParentReference({
      sourceTrajectoryId: SRC_TRAJ,
      sourceCascadeId: 'not-a-uuid',
      stepCount: 1,
    })
    expect(decodeParentReferenceCascadeId(invalidId)).toBeNull()
    expect(decodeParentReferenceCascadeId(encoded.subarray(0, 10))).toBeNull()
    expect(decodeParentReferenceCascadeId(Buffer.from([0xff, 0xff]))).toBeNull()
  })

  test('agyForkArgs and sqlStringLiteral build safe CLI arguments and SQL literals', () => {
    expect(agyForkArgs(['agy'], SRC_CASCADE)).toEqual(['agy', '--conversation', SRC_CASCADE])
    expect(agyForkArgs(['/opt/bin/agy', '--mode', 'auto'], SRC_CASCADE, 'gemini-4-neon-high')).toEqual([
      '/opt/bin/agy',
      '--mode',
      'auto',
      '--model',
      'gemini-4-neon-high',
      '--conversation',
      SRC_CASCADE,
    ])
    expect(sqlStringLiteral("/tmp/a'b/c.db")).toBe("'/tmp/a''b/c.db'")
  })
})
