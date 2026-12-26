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
