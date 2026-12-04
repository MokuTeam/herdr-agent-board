import { expect, test } from 'bun:test'
import { matching, planSend, targetsOf } from '../../src/core/agent-send.ts'

// Two cards named alike; one followed its session from OLD to NEW (#1118), its item carrying the chain.
const OLD = '0f8fad5b-d9cb-469f-a165-70867728950e'
const NEW = '7c1e2a40-93b5-4f0e-8d2a-1b2c3d4e5f60'
const TWIN = '11111111-2222-3333-4444-555555555555'
const items = [
  {
    key: NEW,
    session: NEW,
    name: 'Anna',
    pane: 'w1:p1',
    agent: 'agy',
    chain: [
      { provider: 'claude', session: OLD, to: 5 },
      { provider: 'agy', session: NEW, from: 5 },
    ],
  },
  { key: TWIN, session: TWIN, name: 'Anna', pane: 'w1:p2', agent: 'claude' },
  { key: 'pane-w1:p3', session: null, name: 'Ben', pane: 'w1:p3', agent: 'pi' },
]

test('targetsOf keeps the ids a card had before, only for a card with a chain', () => {
  const t = targetsOf(items)
  expect(t.map(x => [x.key, x.earlier])).toEqual([
    [NEW, [OLD]],
    [TWIN, undefined],
    ['pane-w1:p3', undefined],
  ])
})

test('a name with the ref of a session the card had before finds the card it is now', () => {
  const t = targetsOf(items)
  expect(matching(t, `Anna [${OLD.slice(0, 8)}]`).map(x => x.key)).toEqual([NEW])
  expect(matching(t, OLD).map(x => x.key)).toEqual([NEW])
  const sent = planSend({
    targets: t,
    to: `Anna [${OLD.slice(0, 8)}]`,
    message: 'hi',
    from: { key: 'me', name: 'Me', device: null },
    own: '',
    now: 1,
  })
  expect('target' in sent ? sent.target.key : sent.error).toBe(NEW)
})

test('what matched before matches as before; a ref nothing had stays unmatched', () => {
  const t = targetsOf(items)
  expect(matching(t, `Anna [${TWIN.slice(0, 8)}]`).map(x => x.key)).toEqual([TWIN])
  expect(matching(t, 'Anna').map(x => x.key)).toEqual([NEW, TWIN])
  expect(matching(t, 'Ben [deadbeef]').map(x => x.key)).toEqual(['pane-w1:p3'])
  expect(matching(t, 'Anna [deadbeef]')).toEqual([])
  expect(matching(t, 'nobody')).toEqual([])
})
