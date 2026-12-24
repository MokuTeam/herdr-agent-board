import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { type KeptDelivery, messageGate } from '../../src/core/message-gate.ts'

test('duplicate clicks and completed replays send once; other sessions remain independent', async () => {
  const gate = messageGate()
  let release: () => void = () => {}
  let calls = 0
  const action = async () => {
    calls++
    await new Promise<void>(r => {
      release = r
    })
    return { ok: true }
  }
  const first = gate('a', 'id-1', ['a', 'text'], action)
  const duplicate = gate('a', 'id-1', ['a', 'text'], action)
  assert.equal((await gate('a', 'id-2', ['a', 'new'], action)).ok, false)
  assert.equal((await gate('b', 'id-1', ['b', 'text'], async () => ({ ok: true }))).ok, true)
  await Promise.resolve()
  release()
  await Promise.all([first, duplicate])
  assert.equal(calls, 1)
  assert.equal((await gate('a', 'id-1', ['a', 'text'], action)).ok, true)
  assert.equal(calls, 1)
  assert.equal((await gate('a', 'id-1', ['a', 'changed'], action)).ok, false)
})

test('interrupted preflight releases the guard', async () => {
  const gate = messageGate()
  await assert.rejects(
    gate('a', 'id', [], async () => {
      throw new Error('offline')
    }),
    /offline/,
  )
  assert.equal((await gate('a', 'new', [], async () => ({ ok: true }))).ok, true)
})

test('a request id must be a short token', async () => {
  const gate = messageGate()
  for (const id of [undefined, 7, '', 'has space', 'x'.repeat(81)]) {
    assert.equal((await gate('a', id, [], async () => ({ ok: true }))).ok, false)
  }
})

test('same request cannot submit again when its delivery is uncertain', async () => {
  const gate = messageGate()
  const unknown = { ok: false, deliveryUnknown: true } as const
  assert.deepEqual(await gate('a', 'id', [], () => unknown), unknown)
  assert.deepEqual(
    await gate('a', 'id', [], () => {
      throw new Error('duplicate dispatch')
    }),
    unknown,
  )
})

test('a delivered request is not sent again by the board that came back (#1398)', async () => {
  let rows: KeptDelivery[] = []
  const kept = {
    load: () => rows,
    save: (next: KeptDelivery[]) => {
      rows = next
    },
  }
  assert.equal((await messageGate(kept)('a', 'id-1', ['a', 'text'], () => ({ ok: true }))).ok, true)
  assert.ok(!JSON.stringify(rows).includes('text'), 'the message itself is not kept')
  const again = messageGate(kept)
  const refuse = () => {
    throw new Error('typed twice')
  }
  assert.deepEqual(await again('a', 'id-1', ['a', 'text'], refuse), { ok: true })
  assert.equal((await again('a', 'id-1', ['a', 'changed'], refuse)).ok, false)
})
