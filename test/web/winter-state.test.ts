// The winter the owner's devices share (#1414): what is built here shows at once, goes to the board
// as an op of its own, and comes back with what others did.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { applyWinter, emptyWinter, type Winter, type WinterOp } from '../../src/core/winter.ts'
import { changeWinter, peekWinter, readWinter, resetWinter } from '../../web/src/state/winter.ts'

const man = (id: string): WinterOp => ({ op: 'snowman', id, x: 0.4, r: [24, 18, 13], look: 'classic' })
const ids = (w: Winter) => w.snowmen.map(s => s.id)
const settle = () => new Promise(r => setTimeout(r, 5))

let board = emptyWinter()
let status = 200
let down = false
let posts = 0
const real = globalThis.fetch

beforeEach(() => {
  board = emptyWinter()
  status = 200
  down = false
  posts = 0
  resetWinter()
  globalThis.fetch = (async (_path: string, init?: RequestInit) => {
    if (init?.body) posts++
    if (down) throw new TypeError('no connection')
    if (status !== 200) return Response.json({ error: 'no' }, { status })
    if (init?.body) board = applyWinter(board, JSON.parse(String(init.body)) as WinterOp, Date.now())
    return Response.json({ ok: true, winter: board })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = real
  resetWinter()
})

test('a snowman shows at once and the answer brings the one built elsewhere', async () => {
  board = applyWinter(board, man('there'), 1)
  changeWinter(man('here'))
  expect(ids(peekWinter())).toEqual(['here'])
  await settle()
  expect(ids(peekWinter())).toEqual(['there', 'here'])
  expect(ids(board)).toEqual(['there', 'here'])
})

test('built while the board was away: it stays on the page and goes with the next read, once', async () => {
  down = true
  changeWinter(man('here'))
  await settle()
  expect(ids(peekWinter())).toEqual(['here'])
  down = false
  board = applyWinter(board, man('there'), 1)
  await readWinter()
  expect(ids(board)).toEqual(['there', 'here'])
  expect(ids(peekWinter())).toEqual(['there', 'here'])
  const sent = posts
  resetWinter()
  await readWinter()
  expect(posts).toBe(sent)
})

test('one taken apart before the board has heard of him is not built there after all', async () => {
  down = true
  changeWinter(man('here'))
  changeWinter(man('stays'))
  await settle()
  down = false
  changeWinter({ op: 'snowman-off', id: 'here' })
  await settle()
  await readWinter()
  expect(ids(board)).toEqual(['stays'])
  expect(ids(peekWinter())).toEqual(['stays'])
})

test('a node whose master is away sends it again, a device that may not change it does not', async () => {
  status = 502
  changeWinter(man('here'))
  await settle()
  status = 200
  await readWinter()
  expect(ids(board)).toEqual(['here'])

  resetWinter()
  status = 403
  changeWinter(man('guest'))
  await settle()
  expect(posts).toBe(3)
  status = 200
  await readWinter()
  expect(posts).toBe(3)
  expect(ids(board)).toEqual(['here'])
})

test('going back and forth reads once in two seconds, and what changes nothing is not sent', async () => {
  let reads = 0
  const inner = globalThis.fetch
  globalThis.fetch = ((path: string, init?: RequestInit) => {
    if (!init?.body) reads++
    return inner(path, init)
  }) as unknown as typeof fetch
  await readWinter()
  await readWinter()
  expect(reads).toBe(1)
  changeWinter({ op: 'snowman-off', id: 'nobody' })
  changeWinter({ op: 'thaw', t: 5 })
  await settle()
  expect(posts).toBe(0)
})
