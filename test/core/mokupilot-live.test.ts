import { expect, test } from 'bun:test'
import { liveCall } from '../../src/core/mokupilot-live.ts'

test('state replaces even at the same sequence on an open socket', () => {
  const view = liveCall()
  const state = { type: 'state', instance: 'k3', seq: 1, call: { id: 'c', phase: 'recording' }, lines: [] }
  view.apply(state)
  view.apply({ type: 'partial', seq: 2, call: 'c', source: 'mic', stable: 'old', open: 'text' })
  expect(view.snapshot().partials.mic).toBeDefined()
  view.apply({ ...state, seq: 2, call: null })
  expect(view.snapshot()).toMatchObject({ phase: null, lines: [], partials: {} })
})

test('source loss, error, replay cursor, revision tombstones and restart', () => {
  const v = liveCall()
  const state = { type: 'state', seq: 0, instance: 'i', call: { id: 'c', phase: 'recording' }, lines: [] }
  v.apply(state)
  let seq = 0
  const send = (data: object) => v.apply({ seq: ++seq, ...data })
  for (const source of ['mic', 'system']) send({ type: 'partial', source, stable: source, open: '', call: 'c' })
  send({ type: 'input', source: 'mic', health: 'no_right' })
  expect(v.snapshot().partials).toEqual({ system: 'system' })
  send({ type: 'input', source: 'system', health: 'device_gone' })
  expect(v.snapshot().partials).toEqual({})
  send({ type: 'error', error: { code: 'disk' } })
  expect(v.snapshot().fault).toBe(true)
  const line = { id: '1', source: 'system', start: 1, text: 'one', rev: 1 }
  send({ type: 'line', call: 'c', line })
  expect(() => v.apply({ seq: 7, type: 'line', call: 'c', line: null })).toThrow()
  expect(v.cursor()).toBe('?instance=i&after=6')
  v.apply({ type: 'resume', instance: 'i', after: 6 })
  send({ type: 'line', call: 'c', line: { ...line, rev: 2, voice: 'v' } })
  expect(v.snapshot().lines.map(l => l.voice)).toEqual(['v'])
  send({ type: 'line', call: 'c', line: { ...line, rev: 3, removed: true } })
  send({ type: 'line', call: 'c', line })
  expect(v.snapshot().lines).toEqual([])
  v.apply({ ...state, instance: 'next', call: { id: 'c', phase: 'interrupted' } })
  expect(v.snapshot().phase).toBe('interrupted')
  expect(v.cursor()).toBe('?instance=next&after=0')
})

for (const gap of ['partial omitted from replay', 'another reader’s block filtered live']) {
  test(`seq gap: ${gap}`, () => {
    const view = liveCall()
    const line = { id: 'a', rev: 1, source: 'system', start: 1, text: 'one' }
    view.apply({ type: 'state', instance: 'i', seq: 7, call: { id: 'c', phase: 'recording' }, lines: [line] })
    view.apply({ type: 'partial', seq: 8, call: 'c', source: 'mic', stable: 'keep', open: '' })
    if (gap.startsWith('partial')) view.apply({ type: 'resume', instance: 'i', after: 8 })
    view.apply({ type: 'line', seq: 10, call: 'c', line: { ...line, id: 'b', start: 2, text: 'two' } })
    for (const seq of [10, 9]) view.apply({ type: 'call', seq, call: null })
    expect(view.snapshot().lines.map(l => l.text)).toEqual(['one', 'two'])
    expect(view.snapshot().partials).toEqual({ mic: 'keep' })
    expect(view.cursor()).toBe('?instance=i&after=10')
    view.apply({ type: 'resume', instance: 'i', after: 10 })
  })
}

const state = { type: 'state', seq: 0, instance: 'i', call: { id: 'c', phase: 'recording' }, lines: [] }

for (const phase of ['recording', 'interrupted', 'ending']) {
  test(`paused flag on ${phase} in state and call`, () => {
    const v = liveCall()
    const call = { id: 'c', phase, paused: true }
    const expected = phase === 'recording' ? 'paused' : phase
    v.apply({ ...state, call })
    expect(v.snapshot().phase).toBe(expected)
    v.apply(state)
    v.apply({ type: 'call', seq: 1, call })
    expect(v.snapshot().phase).toBe(expected)
  })
}

test('voices alone leaves transcription available', () => {
  const v = liveCall()
  v.apply(state)
  v.apply({ type: 'error', seq: 1, error: { code: 'voices' } })
  expect(v.snapshot().fault).toBe(false)
})

test('only an accepted line for this call clears disk, preserving other errors', () => {
  const v = liveCall()
  v.apply(state)
  let seq = 0
  const error = (code: string) => v.apply({ type: 'error', seq: ++seq, error: { code } })
  const line = { id: '1', rev: 1, source: 'mic', start: 0, text: 'one' }
  const send = (call: string, rev: number) => v.apply({ type: 'line', seq: ++seq, call, line: { ...line, rev } })
  send('c', 1)
  error('disk')
  error('voices')
  send('other', 2)
  send('c', 1)
  expect(() => v.apply({ type: 'line', seq: ++seq, call: 'c', line: null })).toThrow()
  expect(v.snapshot().fault).toBe(true)
  send('c', 2)
  expect(v.snapshot().fault).toBe(false)
  error('unknown')
  error('disk')
  error('voices')
  send('c', 3)
  expect(v.snapshot().fault).toBe(true)
})

test('ordinary silence keeps its ten second delay after device recovery', () => {
  const v = liveCall()
  v.apply(state)
  const input = (seq: number, health: string) => v.apply({ type: 'input', seq, source: 'mic', health })
  input(1, 'device_gone')
  const before = Date.now()
  input(2, 'unproven')
  const deadline = v.snapshot().quiet.mic
  expect(deadline).toBeGreaterThanOrEqual(before + 10000)
  expect(deadline).toBeLessThanOrEqual(Date.now() + 10000)
  input(3, 'silent')
  expect(v.snapshot().quiet.mic).toBe(deadline)
  input(4, 'ok')
  expect(v.snapshot().quiet).toEqual({})
})

const sampleLine = {
  id: 'l',
  rev: 1,
  source: 'mic',
  start: 0,
  end: 1,
  text: 'one',
  textFrom: 'oracle',
  language: null,
  voice: null,
}
const gap = { source: 'mic', start: 0, end: 1, reason: 'eclipse' }
const snapshot = {
  ...state,
  seq: 7,
  at: '2026-12-26T10:00:00Z',
  version: '9',
  features: ['calls', 'telepathy', 'window'],
  call: { ...state.call, paused: false, startedAt: 'x', mic: true, system: true },
  lines: [sampleLine],
  inputs: { mic: { health: 'upside_down' }, system: { health: 'ok' } },
  model: { phase: 'ready' },
  voices: [{ id: 'v', name: 'Ann', nameFrom: 'calendar' }],
  gaps: [gap],
}

test('open lists preserve lines and unknown events advance resume without interpreting their fields', () => {
  const v = liveCall()
  v.apply(snapshot)
  const before = v.snapshot()
  expect(before).toMatchObject({ phase: 'recording', quiet: {}, lines: [{ text: 'one' }] })
  v.apply({ type: 'weather', seq: 8, at: 'x', source: 'radio', phase: 'lost', call: 'c' })
  expect(v.cursor()).toBe('?instance=i&after=8')
  v.apply({ type: 'resume', instance: 'i', after: 8 })
  v.apply({ type: 'gap', seq: 9, call: 'c', ...gap })
  v.apply({ type: 'input', seq: 10, source: 'mic', health: 'upside_down' })
  expect(v.snapshot()).toEqual(before)
  v.apply({ type: 'error', seq: 11, error: { code: 'tired', text: 'Later' } })
  expect(v.snapshot()).toEqual({ ...before, fault: true })
})

const badLine = { ...sampleLine, source: 'radio' }
const badCall = { ...snapshot.call, phase: 'lost' }
const block = {
  type: 'block',
  call: 'c',
  reader: 'r',
  requestId: 'q',
  block: 1,
  last: true,
  lines: [],
  corrections: [],
}
for (const [name, event] of Object.entries({
  stateCall: { ...snapshot, call: badCall },
  stateModel: { ...snapshot, model: { phase: 'asleep' } },
  stateGap: { ...snapshot, gaps: [{ ...gap, source: 'radio' }] },
  inactiveLine: { ...snapshot, call: null, lines: [badLine] },
  call: { type: 'call', call: badCall },
  model: { type: 'model', phase: 'asleep' },
  input: { type: 'input', source: 'radio', health: 'ok' },
  gap: { type: 'gap', call: 'c', ...gap, source: 'radio' },
  partial: { type: 'partial', call: 'other', source: 'radio', stable: '', open: '' },
  duplicateLine: { type: 'line', call: 'c', line: badLine },
  removedLine: { type: 'line', call: 'c', line: { ...badLine, rev: 2, removed: true } },
  blockLine: { ...block, lines: [badLine] },
  correction: { ...block, corrections: [badLine] },
})) {
  test(`reject unknown closed values before changing view or cursor: ${name}`, () => {
    const v = liveCall()
    v.apply(snapshot)
    const before = v.snapshot()
    expect(() => v.apply({ ...event, seq: 8, at: 'x' })).toThrow('Invalid core event')
    expect(v.cursor()).toBe('?instance=i&after=7')
    expect(v.snapshot()).toEqual(before)
  })
}
