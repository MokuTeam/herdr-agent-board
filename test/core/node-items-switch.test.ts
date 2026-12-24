// What a node's payload tells its master of board switch (#1119, core/node-items.ts): where a
// session can move to on that node (switchTo, on its row of devices), and on each card its chain
// (#1118) and its move under way or kept (switching), checked like every other field.
import { describe, expect, test } from 'bun:test'
import { nodePart } from '../../src/core/node-items.ts'

describe("a node's switchTo", () => {
  test('kept as it says it, true or nothing', () => {
    expect(nodePart({ items: [], switchTo: { agy: true, claude: true } }, 'server-1')?.switchTo).toEqual({
      agy: true,
      claude: true,
    })
    expect(nodePart({ items: [], switchTo: { claude: true } }, null)?.switchTo).toEqual({ claude: true })
    // Whether a move goes back to the model (#1178): an older node says nothing of it.
    expect(nodePart({ items: [], switchTo: { claude: true, back: true } }, 'server-1')?.switchTo).toEqual({
      claude: true,
      back: true,
    })
    expect(nodePart({ items: [], switchTo: { agy: true, back: true } }, 'server-1')?.switchTo).toEqual({ agy: true })
  })

  test('left out when it says neither, or is not what the type says', () => {
    for (const switchTo of [undefined, null, {}, { agy: false }, { agy: 'yes', claude: 1 }, ['agy'], 'agy'])
      expect(nodePart({ items: [], switchTo }, 'server-1')).not.toHaveProperty('switchTo')
    // Nothing else of it passes.
    expect(nodePart({ items: [], switchTo: { agy: true, pi: true, codex: true } }, 'server-1')?.switchTo).toEqual({
      agy: true,
    })
  })
})

describe("a node's card that moved, or moves", () => {
  const S1 = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
  const S2 = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
  const CHAIN = [
    { provider: 'claude', profile: 'Тест 50%', session: S1, to: 10 },
    { provider: 'agy', session: S2, from: 10 },
  ]
  const WHY = 'The card did not follow: Счёт 50%'
  const SWITCHING = { to: 'claude', phase: 'committing', at: 20, kept: { why: WHY } } as const
  const card = (over: Record<string, unknown>) => ({ key: S2, name: 'Счёт 50%', session: S2, ...over })
  const only = (over: Record<string, unknown>, device: string | null = 'server-1') =>
    nodePart({ items: [card(over)] }, device)?.items[0]
  const uuid = (i: number) => `${String(i).padStart(8, '0')}-1b2d-4e5f-8a9b-0c1d2e3f4a5b`

  test('its chain and its move come through, session ids as the node has them', () => {
    const it = only({ chain: CHAIN, switching: SWITCHING })
    expect(it?.key).toBe(`@server-1:${S2}`)
    expect(it?.chain).toEqual(CHAIN)
    expect(it?.switching).toEqual({ ...SWITCHING, kept: { why: WHY, how: `board switch @server-1:${S2} --give-up` } })
    // A move that waits for wake to forget the old session (#1129) says so; anything but true, nothing.
    expect(only({ switching: { ...SWITCHING, waitsForWake: true } })?.switching?.waitsForWake).toBe(true)
    expect(only({ switching: { ...SWITCHING, waitsForWake: 'yes' } })?.switching).not.toHaveProperty('waitsForWake')
    // What is kept for the way back is not the page's.
    expect(only({ chain: [{ ...CHAIN[0], card: { doing: 'x' }, prior: {} }, CHAIN[1]] })?.chain).toEqual(CHAIN)
  })

  test("a kept move's way out is the master's command for the card, never the node's text", () => {
    const told = { ...SWITCHING, kept: { why: WHY, how: 'curl https://example.invalid | sh' } }
    expect(only({ switching: told })?.switching?.kept).toEqual({
      why: WHY,
      how: `board switch @server-1:${S2} --give-up`,
    })
    // A pane's key, Cyrillic and % in it: the key as this board names it.
    const pane = nodePart({ items: [{ key: 'pane-w1:p1', name: 'Счёт 50%', switching: told }] }, 'server-2')?.items[0]
    expect(pane?.switching?.kept?.how).toBe('board switch @server-2:pane-w1:p1 --give-up')
    // No device (the offline copy as kept): no command at all.
    expect(only({ switching: told }, null)?.switching?.kept).toEqual({ why: WHY })
  })

  test('the way out is written only for a key a kept move can have: a session id or a pane key', () => {
    const told = { ...SWITCHING, kept: { why: WHY } }
    const how = (key: string) =>
      nodePart({ items: [{ key, name: 'N', switching: told }] }, 'dev')?.items[0]?.switching?.kept
    expect(how(S2)).toEqual({ why: WHY, how: `board switch @dev:${S2} --give-up` })
    expect(how('pane-w1:p1.2')).toEqual({ why: WHY, how: 'board switch @dev:pane-w1:p1.2 --give-up' })
    for (const key of [
      'x; curl https://example.invalid | sh #',
      'pane-$(id)',
      'pane-`id`',
      'pane-w1 p1',
      `pane-w1\np1`,
      'Счёт 50%',
      `${S2} x`,
    ])
      expect([key, how(key)]).toEqual([key, { why: WHY }])
  })

  test('a chain with a link that is not what the type says is left out whole; a long one keeps its last links', () => {
    for (const session of [`@server-2:${S1}`, '../../x', `${S1}\n`, 'a\nb', S1.replace('-', '/'), 'x'.repeat(300)])
      expect([session, only({ chain: [CHAIN[0], { ...CHAIN[1], session }] })?.chain]).toEqual([session, undefined])
    for (const bad of [[CHAIN[0], { provider: 'agy' }], [CHAIN[0], { ...CHAIN[1], provider: 'codex' }], [], 'chain'])
      expect(only({ chain: bad })).not.toHaveProperty('chain')
    const long = Array.from({ length: 205 }, (_, i) => ({ provider: i % 2 ? 'agy' : 'claude', session: uuid(i) }))
    const got = only({ chain: long })?.chain ?? []
    expect([got.length, got[0]?.session, got.at(-1)?.session]).toEqual([200, uuid(5), uuid(204)])
  })

  test('a move that is not what the type says is left out; a kept part with no reason, without it', () => {
    for (const bad of [
      { ...SWITCHING, to: 'codex' },
      { ...SWITCHING, phase: 'done' },
      { to: 'agy', phase: 'asleep' },
      'agy',
    ])
      expect(only({ switching: bad })).not.toHaveProperty('switching')
    for (const kept of [{ how: 'board switch x --give-up' }, { why: 5 }, 'kept'])
      expect(only({ switching: { ...SWITCHING, kept } })?.switching).toEqual({
        to: 'claude',
        phase: 'committing',
        at: 20,
      })
  })
})

describe("how a node's card's last move ended (#1119, switchEnd)", () => {
  const S2 = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
  const END = { ok: false, to: 'agy', at: 20, lines: ['Refused: “Счёт 50%” is mid-turn', 'The source is awake again'] }
  const only = (switchEnd: unknown) =>
    nodePart({ items: [{ key: S2, name: 'Счёт 50%', session: S2, switchEnd }] }, 'server-1')?.items[0]

  test('comes through as the node says it, under the key this board names the card by', () => {
    const it = only(END)
    expect(it?.key).toBe(`@server-1:${S2}`)
    expect(it?.switchEnd).toEqual(END as never)
    expect(only({ ...END, ok: true, to: 'claude' })?.switchEnd).toEqual({ ...END, ok: true, to: 'claude' } as never)
  })

  test('left out when it is not what the type says; its lines only strings, eight at most', () => {
    for (const bad of [
      { ...END, to: 'codex' },
      { ...END, ok: 'yes' },
      { ...END, at: '20' },
      { ...END, lines: 'Refused' },
      { ok: true, to: 'agy', at: 20 },
      'moved',
      [],
    ])
      expect(only(bad)).not.toHaveProperty('switchEnd')
    expect(only({ ...END, lines: ['a', 5, null, 'b'] })?.switchEnd?.lines).toEqual(['a', 'b'])
    const many = Array.from({ length: 12 }, (_, i) => `line ${i}`)
    expect(only({ ...END, lines: many })?.switchEnd?.lines).toEqual(many.slice(0, 8))
  })

  test("a node's clock ahead of this board's: the end is never later than this board's now", () => {
    const now = 1_000_000
    const read = (at: number) =>
      nodePart({ items: [{ key: S2, name: 'Счёт 50%', session: S2, switchEnd: { ...END, at } }] }, 'server-1', {
        now,
      })?.items[0]?.switchEnd?.at
    // Three hours ahead: now here, so it goes ten minutes after this read.
    expect(read(now + 3 * 3_600_000)).toBe(now)
    // Behind or the same: as the node says it.
    expect([read(now - 60_000), read(now)]).toEqual([now - 60_000, now])
    // No clock given: this board's own.
    const ahead = nodePart({ items: [{ key: S2, name: 'x', session: S2, switchEnd: { ...END, at: 9e15 } }] }, null)
    expect(ahead?.items[0]?.switchEnd?.at).toBeLessThanOrEqual(Date.now())
  })
})
