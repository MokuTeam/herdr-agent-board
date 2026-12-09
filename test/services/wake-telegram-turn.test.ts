// A Telegram delivery to a sleeper takes its turn of the start gate before its pane's lock (#1207,
// services/wake/telegram.ts deliverTarget), in the order a wake on request takes them: a delivery
// that held the pane while it waited could hold up the wake that has the turn. Refused there, it
// says so and wakes nothing; without a gate, nothing changes.
import { expect, test } from 'bun:test'
import type { StartTake } from '../../src/adapters/start-gate.ts'
import type { WakeHerdr } from '../../src/adapters/wake-herdr.ts'
import type { RouteItem, RouteTarget } from '../../src/core/wake/route.ts'
import { type WakeOutcome, withPane } from '../../src/services/wake/pane-ops.ts'
import { deliverTarget, QUEUED } from '../../src/services/wake/telegram.ts'

const ITEMS: RouteItem[] = [{ key: 'chat:1', topic: 'Billing', text: 'hi', id: 1 }]
const SLEEPER: RouteTarget = { pane: 'w1:p1', title: 'Billing', session: 'f3c1d2e4-0000-4000-8000-000000000001' }
/** No herdr call is made on these paths: one would throw. */
const herdr = new Proxy(
  {},
  {
    get: (_t, name) => () => {
      throw new Error(`herdr.${String(name)} called`)
    },
  },
) as unknown as WakeHerdr
const LINE: WakeOutcome = { ok: false, why: 'line', error: 'gone' }

test('refused at the gate: the sleeper is not woken, the router is told it waits for its turn', async () => {
  const log: string[] = []
  let woken = 0
  const r = await deliverTarget(SLEEPER, ITEMS, {
    herdr,
    timing: {},
    log: text => log.push(text),
    wakePane: async () => {
      woken++
      return LINE
    },
    turn: async () => ({ ok: false, error: 'waiting for memory: 812 MB free; gave up after 40 s' }),
  })
  expect(r).toEqual(QUEUED)
  expect(woken).toBe(0)
  expect(log).toEqual(['did not wake the session in w1:p1: waiting for memory: 812 MB free; gave up after 40 s'])
})

test('the turn is taken before the pane is locked, and let go once the delivery is over', async () => {
  const steps: string[] = []
  let grant: (t: StartTake) => void = () => {}
  const r = deliverTarget(SLEEPER, ITEMS, {
    herdr,
    timing: {},
    log: () => {},
    wakePane: async () => {
      steps.push('wake')
      return LINE
    },
    turn: () => {
      steps.push('turn')
      return new Promise(resolve => {
        grant = resolve
      })
    },
  })
  await Bun.sleep(10)
  // While it waits for its turn, the pane is free: another operation on it goes at once.
  expect(await withPane(SLEEPER.pane, async () => 'free')).toBe('free')
  expect(steps).toEqual(['turn'])
  grant({ ok: true, release: () => void steps.push('release') })
  expect((await r) as unknown).toMatchObject({ skip: true })
  expect(steps).toEqual(['turn', 'wake', 'release'])
})

test('a running session, or no gate: no turn is asked for, as before', async () => {
  let asked = 0
  const turn = async () => {
    asked++
    return null
  }
  const live = deliverTarget({ pane: 'w1:p2', title: 'Live' }, ITEMS, {
    herdr,
    timing: {},
    log: () => {},
    wakePane: async () => LINE,
    turn,
  })
  await expect(live).rejects.toThrow('herdr.')
  expect(asked).toBe(0)
  const noGate = await deliverTarget(SLEEPER, ITEMS, { herdr, timing: {}, log: () => {}, wakePane: async () => LINE })
  expect(noGate as unknown).toMatchObject({ skip: true })
})
