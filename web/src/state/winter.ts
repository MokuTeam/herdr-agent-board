// What was built in the board's winter (#1414, core/winter.ts), shared by the owner's devices. A
// change shows at once here and goes to the board as an op of its own; the answer is the winter as
// the board has it, with what other devices did meanwhile. Read when the page opens and when
// somebody comes back to it, so nothing polls. A device that may not ask (not the owner's) or a
// board that does not know the path keeps what it builds to itself.
import { useEffect } from 'react'
import type { Weather } from '../../../src/core/seasons.ts'
import { applyWinter, emptyWinter, type Winter, type WinterOp, winterFrom } from '../../../src/core/winter.ts'
import { postJson } from '../api/client.ts'
import { Store, useStore } from './store.ts'

const PATH = '/api/winter'
/** Coming back to the page asks again, but not each time it is clicked. */
const AGAIN_MS = 2_000
/** One that hangs must not keep the ones behind it waiting. */
const ANSWER_MS = 15_000

const winter = new Store<Winter>(emptyWinter())
/** The board has told this page its winter and that it knows the tree in it; one of the version before does not. */
const tree = new Store(false)
/** What was written last winter for this one (#1495), when the board knows of one. */
export const lastLetter = new Store('')
let unsent: WinterOp[] = []
let sending = Promise.resolve()
let readAt = Number.NEGATIVE_INFINITY
let asked = 0

/** The board's word, with what it has not heard from here yet on top. */
function take(reply: unknown): void {
  const said = reply as { winter?: unknown; tree?: unknown; letter?: unknown } | null
  const got = winterFrom(said?.winter)
  tree.set(said?.tree === true)
  lastLetter.set(typeof said?.letter === 'string' ? said.letter : '')
  winter.set(unsent.reduce((w, op) => applyWinter(w, op, Date.now()), got))
}

/** Whether the board has answered, with yes or no. */
async function send(op: WinterOp): Promise<boolean> {
  const mine = ++asked
  try {
    const res = await postJson(PATH, op, { signal: AbortSignal.timeout(ANSWER_MS) })
    // Refused is an answer too, asking again would be refused again; a board that is down or a node
    // whose master is away is none.
    if (res.status < 500) unsent = unsent.filter(o => o !== op)
    if (res.ok && mine === asked) take(await res.json())
    return res.status < 500
  } catch {
    // No connection, or nothing came back: it goes with the next op or the next read.
    return false
  }
}

/**
 * What the board has not heard yet, one op after the other: of two places for the same thing the
 * later one must arrive last. After one that got no answer the rest waits too.
 */
function flush(): Promise<void> {
  sending = sending.then(async () => {
    for (const op of [...unsent]) if (!(await send(op))) return
  })
  return sending
}

export function changeWinter(op: WinterOp): void {
  const next = applyWinter(winter.get(), op, Date.now())
  if (next === winter.get()) return
  winter.set(next)
  // One taken away before the board has heard of him must not be built there after all.
  if (op.op === 'snowman-off') unsent = unsent.filter(o => o.op !== 'snowman' || o.id !== op.id)
  unsent.push(op)
  void flush()
}

export async function readWinter(): Promise<void> {
  const now = performance.now()
  if (now - readAt < AGAIN_MS) return
  readAt = now
  await flush()
  const mine = ++asked
  try {
    const res = await fetch(PATH, { cache: 'no-store', signal: AbortSignal.timeout(ANSWER_MS) })
    if (res.ok && mine === asked) take(await res.json())
  } catch {
    // The page shows what it has.
  }
}

/** The winter as this page has it now. */
export const peekWinter = (): Winter => winter.get()

/** Whether the board keeps a tree for this page. */
export const useTreeKnown = (): boolean => useStore(tree)

export const watchWinter = winter.subscribe

/** For the tests: as on a page just opened. */
export function resetWinter(): void {
  unsent = []
  sending = Promise.resolve()
  tree.set(false)
  lastLetter.set('')
  readAt = Number.NEGATIVE_INFINITY
  winter.set(emptyWinter())
}

/** The winter, kept up to date while `on`. */
export function useWinter(on: boolean): Winter {
  useEffect(() => {
    if (!on) return
    const back = () => {
      if (!document.hidden) void readWinter()
    }
    back()
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    return () => {
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('focus', back)
    }
  }, [on])
  return useStore(winter)
}

/**
 * What the live weather does to those who stand outside: each report is one op, and the board
 * reckons the time between them (core/winter.ts). Nobody there, nothing sent.
 */
export function useThaw(weather: Weather | undefined): void {
  const standing = useStore(winter).snowmen.some(s => s.melt < 1)
  useEffect(() => {
    if (weather && standing) changeWinter({ op: 'thaw', t: weather.temperature })
  }, [weather, standing])
}
