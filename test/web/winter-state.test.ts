// The winter the owner's devices share (#1414): what is built here shows at once, goes to the board
// as an op of its own, and comes back with what others did.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { applyWinter, emptyWinter, type Winter, type WinterOp } from '../../src/core/winter.ts'
import { changeWinter, lastLetter, peekWinter, readWinter, resetWinter } from '../../web/src/state/winter.ts'

const man = (id: string): WinterOp => ({ op: 'snowman', id, x: 0.4, r: [24, 18, 13], look: 'classic' })
const ids = (w: Winter) => w.snowmen.map(s => s.id)
const settle = () => new Promise(r => setTimeout(r, 5))

let board = emptyWinter()
let status = 200
let down = false
let posts = 0
let letter: unknown
const real = globalThis.fetch

beforeEach(() => {
  board = emptyWinter()
  status = 200
  down = false
  posts = 0
  letter = undefined
  resetWinter()
  globalThis.fetch = (async (_path: string, init?: RequestInit) => {
    if (init?.body) posts++
    if (down) throw new TypeError('no connection')
    if (status !== 200) return Response.json({ error: 'no' }, { status })
    if (init?.body) board = applyWinter(board, JSON.parse(String(init.body)) as WinterOp, Date.now())
    return Response.json({ ok: true, winter: board, letter })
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

test('two places for one decoration arrive in the order they were given, also when the first is slow (#1415)', async () => {
  const inner = globalThis.fetch
  let under = 0
  let most = 0
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (!init?.body) return inner(path, init)
    most = Math.max(most, ++under)
    await new Promise(r => setTimeout(r, posts ? 1 : 15))
    const res = await inner(path, init)
    under--
    return res
  }) as unknown as typeof fetch
  const hang = (x: number): WinterOp => ({ op: 'tree-hang', id: 'duck', x, y: 0.5, from: 'desktop' })
  for (const x of [0.2, 0.4, 0.6]) changeWinter(hang(x))
  expect(peekWinter().tree?.hung).toMatchObject([{ id: 'duck', x: 0.6 }])
  await readWinter()
  expect([most, posts]).toEqual([1, 3])
  expect(board.tree?.hung).toMatchObject([{ id: 'duck', x: 0.6 }])
  expect(peekWinter().tree?.hung).toMatchObject([{ id: 'duck', x: 0.6 }])
})

test('one that hangs is given up after a while, and what waited behind it goes with the next read', async () => {
  const inner = globalThis.fetch
  const real = AbortSignal.timeout
  const given: number[] = []
  AbortSignal.timeout = ms => {
    given.push(ms)
    return real.call(AbortSignal, 20)
  }
  let hangs = true
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    hangs
      ? new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(init.signal?.reason)))
      : inner(path, init)) as unknown as typeof fetch
  try {
    changeWinter(man('slow'))
    changeWinter(man('behind'))
    await new Promise(r => setTimeout(r, 60))
    hangs = false
    await readWinter()
    expect(ids(board)).toEqual(['slow', 'behind'])
    // Each thing sent has its time, the read as well.
    expect(given.length).toBeGreaterThanOrEqual(4)
    expect(new Set(given)).toEqual(new Set([15_000]))
  } finally {
    AbortSignal.timeout = real
  }
})

test('hung and earned while the board was away: all of it goes with the next read, in order', async () => {
  down = true
  changeWinter({ op: 'tree-done', id: 'merge', won: ['both'] })
  changeWinter({ op: 'tree-hang', id: 'both', x: 0.5, y: 0.5, from: 'phone' })
  await settle()
  // After the first one without an answer the rest is not tried.
  expect(posts).toBeLessThanOrEqual(2)
  down = false
  await readWinter()
  expect(board.tree).toMatchObject({ won: [{ id: 'both' }], hung: [{ id: 'both', from: 'phone' }] })
})

test("last winter's letter comes with the winter; a board of the version before sends none (#1495)", async () => {
  await readWinter()
  expect(lastLetter.get()).toBe('')
  resetWinter()
  letter = 'The blue box'
  await readWinter()
  expect(lastLetter.get()).toBe('The blue box')
  resetWinter()
  letter = { no: 'text' }
  await readWinter()
  expect(lastLetter.get()).toBe('')
})

test('made on a page that has not heard of the one made elsewhere: the board keeps both, and the page has both (#1495)', async () => {
  board = applyWinter(board, { op: 'tree-made', id: 'flake', how: 'theirs' }, 1)
  changeWinter({ op: 'tree-made', id: 'flake', how: 'mine', over: '' })
  await settle()
  for (const w of [board, peekWinter()])
    expect(w.tree?.made.map(m => [m.id, m.how])).toEqual([
      ['flake', 'theirs'],
      ['flake-2', 'mine'],
    ])
})
