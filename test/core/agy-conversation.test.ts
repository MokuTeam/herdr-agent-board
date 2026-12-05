// The gate in front of agy's storage and the conversation the board writes (#1108, #1116,
// core/agy-conversation.ts): agy's version, the schema fingerprint, the step types and fields the codec
// knows, and trajectory_metadata_blob.
import { describe, expect, test } from 'bun:test'
import {
  AGY_TABLES,
  type AgyFingerprint,
  agyGate,
  fingerprintProblems,
  MIN_AGY_MOVE_VERSION,
  trajectoryMetadataBlob,
  unknownLeft,
} from '../../src/core/agy-conversation.ts'
import { agyVersionAtLeast, agyVersionSupportsFork } from '../../src/core/agy-fork.ts'
import { decodeFields, messageOf, numberOf, stringOf } from '../../src/core/protobuf.ts'

const known = (): AgyFingerprint => ({
  userVersion: 1,
  tables: Object.fromEntries(Object.entries(AGY_TABLES).map(([t, c]) => [t, [...c]])),
  stepTypes: [14, 15, 17, 23, 101, 132],
})

describe('agyVersionAtLeast', () => {
  test('compares major, minor and patch in order; no version is never enough', () => {
    expect(agyVersionAtLeast([1, 5, 24], [1, 5, 24])).toBe(true)
    expect(agyVersionAtLeast([1, 5, 23], [1, 5, 24])).toBe(false)
    expect(agyVersionAtLeast([1, 6, 0], [1, 5, 24])).toBe(true)
    expect(agyVersionAtLeast([2, 0, 0], [1, 5, 24])).toBe(true)
    expect(agyVersionAtLeast([0, 9, 99], [1, 5, 24])).toBe(false)
    expect(agyVersionAtLeast(null, [0, 0, 0])).toBe(false)
    // The fork gate reads the same as before.
    expect(
      [
        [1, 5, 17],
        [1, 5, 18],
        [1, 4, 99],
        [1, 6, 0],
      ].map(v => agyVersionSupportsFork(v as [number, number, number])),
    ).toEqual([false, true, false, true])
  })
})

describe('agyGate', () => {
  test('agy 1.5.24 or newer with the known schema and step types passes', () => {
    expect(agyGate({ version: 'agy 1.5.24', fingerprint: known() })).toEqual({ ok: true, version: [1, 5, 24] })
    expect(
      agyGate({ version: '1.6.0\n', fingerprint: known(), left: { thinking: 3, 'system_message:hook_x': 1 } }).ok,
    ).toBe(true)
    expect(MIN_AGY_MOVE_VERSION).toEqual([1, 5, 24])
  })

  test('an older agy and a version that cannot be read are refused, naming what was found', () => {
    expect(agyGate({ version: 'agy 1.5.23', fingerprint: known() })).toEqual({
      ok: false,
      reasons: ['agy 1.5.23 is older than 1.5.24, the first version a session moves with'],
    })
    expect(agyGate({ version: 'command not found', fingerprint: known() })).toEqual({
      ok: false,
      reasons: ['agy\'s version could not be read ("command not found")'],
    })
    expect(agyGate({ version: null, fingerprint: known() }).ok).toBe(false)
  })

  test('an unknown fingerprint is refused, naming each difference', () => {
    const fp = known()
    fp.userVersion = 2
    fp.tables.steps = [...(fp.tables.steps as string[]), 'step_hash blob 0 null 0']
    delete fp.tables.battle_mode_infos
    fp.tables.step_blobs = ['idx integer 0 null 1']
    const gate = agyGate({ version: '1.5.24', fingerprint: fp })
    expect(gate.ok).toBe(false)
    expect(!gate.ok && gate.reasons).toEqual([
      'the conversation database has user_version 2, the board knows 1',
      `table steps has the columns (${[...(AGY_TABLES.steps as string[]), 'step_hash blob 0 null 0'].join(', ')}), the board knows (${(AGY_TABLES.steps as string[]).join(', ')})`,
      'the conversation database has no table battle_mode_infos',
      'the conversation database has a table the board does not know: step_blobs',
    ])
  })

  test('an unknown step type, a field the codec does not know and a step it cannot read are refused', () => {
    const fp = { ...known(), stepTypes: [14, 15, 999] }
    expect(fingerprintProblems(fp)).toEqual(['step type 999 is unknown (the board knows 14, 15, 17, 23, 101, 132)'])
    const left = { 'unknown_step:999': 2, 'unknown_field:15:20.99': 1, unreadable_step: 1, thinking: 4 }
    expect(unknownLeft(left)).toEqual([
      '2 step(s) of type 999, which the board does not know',
      '1 step(s) hold the field 15:20.99, which the board does not know',
      '1 step(s) could not be read',
    ])
    const gate = agyGate({ version: '1.5.24', fingerprint: fp, left })
    expect(!gate.ok && gate.reasons).toHaveLength(4)
  })
})

describe('trajectoryMetadataBlob', () => {
  test('the workspace, the time, its own id, the conversation and the project, in field order', () => {
    const uri = 'file:///home/u/my%20proj/%D0%9F%D1%80%D0%BE%D0%B5%D0%BA%D1%82'
    const bytes = trajectoryMetadataBlob({ cascade: 'c-1', workspaceUri: uri, createdAt: 1796400000250, id: 'm-1' })
    const f = decodeFields(bytes)
    expect(f.map(x => x.n)).toEqual([1, 2, 3, 6, 7, 18])
    const ws = messageOf(f, 1) ?? []
    expect([stringOf(ws, 1), ws.find(x => x.n === 3)?.value]).toEqual([uri, new Uint8Array()])
    const ts = messageOf(f, 2) ?? []
    expect([numberOf(ts, 1), numberOf(ts, 2)]).toEqual([1796400000, 250e6])
    expect([stringOf(f, 3), stringOf(f, 6), stringOf(f, 7), stringOf(f, 18)]).toEqual([
      'm-1',
      'c-1',
      uri,
      'default-cli-project',
    ])
    expect(trajectoryMetadataBlob({ cascade: 'c-1', workspaceUri: uri, createdAt: 1796400000250, id: 'm-1' })).toEqual(
      bytes,
    )
  })
})
