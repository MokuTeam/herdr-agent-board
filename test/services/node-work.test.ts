// What a restart of a node's board would cut (#1398, services/node/work.ts): a message on its way is
// waited for, then given up on for this try; long work is said at once; once closed, nothing new runs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createWorkGate, workOf } from '../../src/services/node/work.ts'

const before = process.env.BOARD_NODE_DRAIN_MS
beforeAll(() => {
  process.env.BOARD_NODE_DRAIN_MS = '300'
})
afterAll(() => {
  if (before === undefined) delete process.env.BOARD_NODE_DRAIN_MS
  else process.env.BOARD_NODE_DRAIN_MS = before
})

const message = '/api/session/abc/message'

describe('the work a restart would cut', () => {
  test('which requests are work, and of what kind', () => {
    expect(workOf('POST', message)).toBe('delivery')
    expect(workOf('POST', '/api/session/abc/switch')).toBe('move')
    expect(workOf('POST', '/api/node/move/in/commit')).toBe('move')
    expect(workOf('POST', '/api/node/launch')).toBe('start')
    expect(workOf('POST', '/api/node/pilot-call/start')).toBe('call')
    // the update's own requests, reads, and a running call's turns are not
    expect(workOf('POST', '/api/node/update')).toBeNull()
    expect(workOf('POST', '/api/node/pilot-call/abc/stdin')).toBeNull()
    expect(workOf('GET', message)).toBeNull()
  })

  test('nothing under way: closed at once; then a message is refused before it runs, until opened', async () => {
    const hooks: string[] = []
    const gate = createWorkGate({ closed: () => hooks.push('closed'), opened: () => hooks.push('opened') })
    expect(gate.working()).toBeNull()
    expect(await gate.close()).toBeNull()
    let ran = 0
    const run = async () => {
      ran++
      return new Response('ok')
    }
    const refused = await gate.request('POST', message, run)
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ ok: false, busy: true, code: 'restarting' })
    expect(ran).toBe(0)
    gate.open()
    expect(await (await gate.request('POST', message, run)).text()).toBe('ok')
    expect(hooks).toEqual(['closed', 'opened'])
  })

  test('a message that does not end holds it, and is said until it ends', async () => {
    const gate = createWorkGate()
    let end = (): void => {}
    const hung = gate.request(
      'POST',
      message,
      () =>
        new Promise<Response>(resolve => {
          end = () => resolve(new Response('typed'))
        }),
    )
    expect(gate.working()).toBeNull()
    expect(await gate.close()).toBe('delivery')
    gate.open()
    expect(gate.working()).toBe('delivery')
    end()
    // never cut: it ends on its own
    expect(await (await hung).text()).toBe('typed')
    expect(gate.working()).toBeNull()
  })

  test('a call, a move and a start are said at once, not waited for', async () => {
    for (const kind of ['call', 'move', 'start'] as const) {
      const gate = createWorkGate()
      gate.source(kind, () => true)
      expect(gate.working()).toBe(kind)
      expect(await gate.close()).toBe(kind)
      gate.open()
    }
  })
})
