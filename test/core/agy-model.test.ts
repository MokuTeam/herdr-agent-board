// The model an agy conversation is on, as agy's status line says it (#1791, #1792).
import { describe, expect, test } from 'bun:test'
import { type AgyModel, agyQuotaOver, agyWakeModel, asAgyModel, digestAgyModel } from '../../src/core/agy-model.ts'

const SID = 'a0a00000-0000-4000-8000-000000000001'
const NEON = { id: 'gemini-pro-orchestrator-neon', display_name: 'Orchestrator (Neon)', quota_bucket: 'gemini-weekly' }
const SONNET = { id: 'claude-sonnet-5-5-medium', display_name: 'Claude Sonnet 5.5 (Medium)', quota_bucket: '3p-5h' }
const settings = { model: 'Orchestrator (Neon)' }

describe('digestAgyModel', () => {
  /** The records as the status line would leave them, one input after the other. */
  function run(...inputs: [model: unknown, settings?: unknown][]): (AgyModel | null)[] {
    let kept: AgyModel | null = null
    return inputs.map(([model, set = settings]) => {
      const got = digestAgyModel({ conversation_id: SID, model }, set, () => kept)
      if (got) kept = got.model
      return got?.model ?? null
    })
  }

  test('the quota follows the model, and stays as it was until agy names the bucket', () => {
    const { quota_bucket: _b, ...silent } = SONNET
    expect(run([NEON], [{ ...NEON, quota_bucket: 'gemini-5h' }], [silent], [SONNET], [NEON])).toEqual([
      { model: NEON.id, group: 'gemini' },
      { model: NEON.id, group: 'gemini' },
      { model: SONNET.id, group: 'gemini', own: true },
      { model: SONNET.id, group: '3p', own: true },
      { model: NEON.id, group: 'gemini' },
    ])
  })

  test('the default model is known by its label or its id, and no default says nothing', () => {
    expect(run([NEON, { model: NEON.id.toUpperCase() }])[0]?.own).toBeUndefined()
    expect(run([SONNET, { model: SONNET.display_name }])[0]?.own).toBeUndefined()
    expect(run([SONNET, {}])[0]?.own).toBeUndefined()
    expect(run([SONNET, null])[0]?.own).toBeUndefined()
    // Switch model made it the default too, then the owner put the default back.
    expect(run([SONNET, { model: SONNET.display_name }], [SONNET])[1]?.own).toBe(true)
  })

  test('nothing without a conversation or a plain model id', () => {
    for (const input of [null, {}, { conversation_id: '', model: NEON }, { conversation_id: SID }])
      expect(digestAgyModel(input, settings, () => null)).toBeNull()
    expect(run(['Gemini 3'], [{ display_name: 'x' }], [{ id: 'a b; rm' }])).toEqual([null, null, null])
  })
})

test('asAgyModel takes only what it knows', () => {
  expect(asAgyModel({ model: 'm-1', group: '3p', own: true, more: 1 })).toEqual({
    model: 'm-1',
    group: '3p',
    own: true,
  })
  expect(asAgyModel({ model: 'm-1', group: 5, own: 1 })).toEqual({ model: 'm-1' })
  for (const bad of [null, [], 'm', {}, { model: '--yolo' }, { model: 'a b' }]) expect(asAgyModel(bad)).toBeNull()
})

test('a quota stop is over with a newer answer or on a model of another quota', () => {
  const stop = { kind: 'limit', source: 'agy-quota', quota: 'gemini', at: 100, resetsAt: 9_999 } as const
  const { quota: _q, ...unnamed } = stop
  expect(agyQuotaOver(stop, undefined, null)).toBe(false)
  expect(agyQuotaOver(stop, 100, { model: 'm', group: 'gemini' })).toBe(false)
  expect(agyQuotaOver(stop, 99, { model: 'm' })).toBe(false)
  // A stop that does not say which quota it was of ends with an answer only.
  expect(agyQuotaOver(unnamed, 99, { model: 'm', group: '3p' })).toBe(false)
  expect(agyQuotaOver(stop, 101, null)).toBe(true)
  expect(agyQuotaOver(stop, 99, { model: 'm', group: '3p' })).toBe(true)
})

test('a wake names the model only when the default or the command line would bring another', () => {
  const own: AgyModel = { model: 'm-1', own: true }
  expect(agyWakeModel(own, ['agy'])).toBe('m-1')
  expect(agyWakeModel({ model: 'm-1' }, ['agy', '--mode', 'auto'])).toBeUndefined()
  expect(agyWakeModel({ model: 'm-1' }, ['agy', '--model', 'm-0'])).toBe('m-1')
  expect(agyWakeModel({ model: 'm-1' }, ['agy', '--model=m-0'])).toBe('m-1')
  expect(agyWakeModel(null, ['agy', '--model', 'm-0'])).toBeUndefined()
})
