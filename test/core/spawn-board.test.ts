// spawn-agent asks the board (#505), the pure part: which starts the placer may take, the request, and
// what the board's payload says became of a start (core/launch/spawn-board.ts).
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import { parseArgs, type SpawnOptions } from '../../src/core/launch/spawn-args.ts'
import {
  callerOf,
  type Followed,
  ID_LOOKS,
  launchBody,
  outcomeOf,
  placeable,
  queuedLine,
} from '../../src/core/launch/spawn-board.ts'
import type { Item } from '../../src/core/types.ts'

const en = translator('en')
const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const opts = (...more: string[]) => parseArgs(['--name', 'Acme', '--cwd', '/w', ...more]) as SpawnOptions
const followed: Followed = { id: 'abcd1234', session: SID, name: 'Acme', device: null, seen: true }
const launch = (more: Record<string, unknown>) => ({
  id: 'abcd1234',
  state: 'starting',
  pane: null,
  error: '',
  ...more,
})

test('a new session is placeable; a resume, a fork, a pane, a session id, a profile folder and a Workdesk worker are not', () => {
  expect(placeable(opts())).toBe(true)
  expect(placeable(opts('--model', 'opus', '--agent', 'pi', '--label', 'x'))).toBe(true)
  for (const more of [
    ['--resume', SID],
    ['--fork', SID],
    ['--pane', 'wA:p1'],
    ['--session-id', SID],
    ['--config-dir', '/p'],
    ['--keep-env'],
    ['--workdesk-worker'],
  ])
    expect([more[0], placeable(opts(...more))]).toEqual([more[0], false])
})

test('--trust goes with a placed Claude or Antigravity start (#798, #898), with a Codex one only to a named device (#831); with pi the start stays here', () => {
  expect(placeable(opts('--trust'))).toBe(true)
  expect(placeable(opts('--trust', '--agent', 'claude'))).toBe(true)
  expect(placeable(opts('--trust', '--agent', 'agy'))).toBe(true)
  expect(placeable(opts('--trust', '--agent', 'pi'))).toBe(false)
  expect(placeable({ ...opts('--trust'), agent: 'codex' })).toBe(false)
  expect(placeable(opts('--trust', '--agent', 'codex', '--device', 'server-2'))).toBe(true)
  expect(placeable(opts('--agent', 'codex'))).toBe(true)
  const facts = { cwd: '/w', message: '', workspace: { id: 'w1' } }
  expect(launchBody(opts('--trust'), facts).trust).toBe(true)
  expect(launchBody(opts('--trust', '--agent', 'agy'), facts)).toMatchObject({ agent: 'agy', trust: true })
  // Without it the request is as before: no trust key at all.
  expect('trust' in launchBody(opts(), facts)).toBe(false)
})

test('a waiting launch names its agent here and on a node (#1309)', () => {
  for (const [agent, title] of Object.entries({ codex: 'Codex', claude: 'Claude', agy: 'Antigravity', pi: 'pi' })) {
    const waiting = launch({ state: 'waiting', pane: 'wA:p9', agent })
    expect(outcomeOf({ launches: [waiting] }, followed, en)).toMatchObject({
      error: expect.stringContaining(`${title} in wA:p9 waits`),
    })
    const node = { ...waiting, id: `@server-1:${SID}`, device: 'server-1' }
    expect(outcomeOf({ launches: [node] }, followed, en)).toMatchObject({
      error: expect.stringContaining(`${title} on server-1 waits`),
    })
  }
})

test('a start stopped at a dialog says which one, here and on a node (#1407)', () => {
  const said = (l: Record<string, unknown>, item?: Record<string, unknown>) =>
    [undefined, 'server-1'].map(device => {
      const id = device ? `@server-1:${SID}` : 'abcd1234'
      const on = device && { device }
      const r = outcomeOf(
        {
          launches: [launch({ pane: 'wA:p9', agent: 'claude', ...l, id, ...on })],
          items: item
            ? [
                { key: 'other', pane: 'wA:p1' },
                { key: 'k', pane: 'wA:p9', ...item, ...on },
              ]
            : [],
        },
        followed,
        en,
      )
      return r.kind === 'failed' ? /waits for a dialog(.*?)\. Answer it on its card/.exec(r.error)?.[1] : r.kind
    })
  const both = (what: string) => [what, what]
  expect(said({ state: 'trust', trustTarget: { scope: 'repository', folder: '/w' } })).toEqual(
    both(': repository trust'),
  )
  // An older node sends no target: that state is the folder's dialog all the same.
  expect(said({ state: 'trust' })).toEqual(both(': folder trust'))
  const asks = { attention: 'decision', question: 'Claude Code Mode dialog' }
  expect(said({ state: 'waiting' }, asks)).toEqual(both(': Claude Code Mode dialog'))
  expect(said({ state: 'waiting', pane: null, key: 'k' }, asks)).toEqual(both(': Claude Code Mode dialog'))
  // Not known: no guess.
  expect(said({ state: 'waiting' })).toEqual(both(''))
  expect(said({ state: 'waiting' }, { attention: 'question', question: 'Which one?' })).toEqual(both(''))
})

test('--trust: a start at the trust dialog is on its way while its board answers, then the owner’s (#805)', () => {
  const trusted: Followed = { ...followed, trust: true }
  // Codex's folder question is answered the same way (#831).
  for (const [device, agent] of [[undefined], ['server-1'], [undefined, 'codex'], ['server-1', 'codex']]) {
    const at = (more: Record<string, unknown>) => ({
      items: [],
      launches: [launch({ ...more, ...(agent && { agent }), ...(device && { id: `@server-1:${SID}`, device }) })],
    })
    const pending = { kind: 'pending', device: device ?? null, seen: true }
    expect(outcomeOf(at({ state: 'trust', step: 'trust' }), trusted, en)).toEqual({ ...pending, looks: 1 } as never)
    // Answered: the board waits for Claude, however long the start may take.
    const answered = at({ state: 'trust', step: 'trusting' })
    expect(outcomeOf(answered, { ...trusted, looks: 400 }, en)).toMatchObject(pending)
    // Not answered after a while (the cursor not found, a node that knows no --trust): said as before.
    expect(outcomeOf(at({ state: 'trust', step: 'trust' }), { ...trusted, looks: 15 }, en).kind).toBe('failed')
    // Any other dialog, and a start without --trust, fail at once.
    expect(outcomeOf(at({ state: 'waiting', step: 'dialog' }), trusted, en).kind).toBe('failed')
    expect(outcomeOf(at({ state: 'trust', step: 'trust' }), followed, en).kind).toBe('failed')
    expect(outcomeOf(answered, followed, en).kind).toBe('failed')
  }
})

test('the caller is found by its session id (including headless day cards), else by its pane, never among a node’s items', () => {
  const items = [
    { key: '@server-1:x', session: 'x', pane: 'wA:p1', device: 'server-1' },
    { key: 'pane-wA:p1', session: null, pane: 'wA:p1' },
    { key: SID, session: SID, pane: 'wA:p2' },
    { key: 'day-1', session: 'day-1', pane: null, day: true, workspace: '' },
  ] as unknown as Item[]
  expect(callerOf(items, { CLAUDE_CODE_SESSION_ID: SID })?.key).toBe(SID)
  expect(callerOf(items, { CLAUDE_CODE_SESSION_ID: 'day-1', HERDR_PANE_ID: '' })?.key).toBe('day-1')
  expect(callerOf(items, { HERDR_PANE_ID: 'wA:p1' })?.key).toBe('pane-wA:p1')
  expect(callerOf(items, { CLAUDE_CODE_SESSION_ID: 'other', HERDR_PANE_ID: 'wA:p9' })).toBeUndefined()
})

test('the request is an agent’s: byHand false, and only what was given', () => {
  expect(launchBody(opts(), { cwd: '/w', message: '', workspace: { id: 'wA' } })).toEqual({
    name: 'Acme',
    cwd: '/w',
    message: '',
    workspace: { id: 'wA' },
    byHand: false,
  })
  expect(
    launchBody(opts('--agent', 'pi', '--model', 'p/m', '--label', ' Tab '), {
      cwd: '/w',
      message: 'Go',
      workspace: { id: 'wA' },
    }),
  ).toMatchObject({ agent: 'pi', model: 'p/m', label: 'Tab' })
})

test('queued= names the blocker, else the first device that turned it away, else none', () => {
  expect(
    queuedLine({ id: 'q1', place: { wait: { device: 'local', kind: 'memory', freeMb: 1, needMb: 2 } } }, 'A b'),
  ).toBe('queued=q1 name=A b waiting=local:memory')
  expect(queuedLine({ id: 'q1', place: { turned: [{ device: 'server-2', error: 'repo' }] } }, 'A')).toBe(
    'queued=q1 name=A waiting=server-2:repo',
  )
  expect(queuedLine({ id: 'q1', place: {} }, 'A')).toBe('queued=q1 name=A waiting=none')
})

test('what the payload says: still on its way, a node’s failure or dialog, a full queue, a start taken off the board', () => {
  const sent = { items: [], launches: [launch({ state: 'done', place: { device: 'server-1' } })] }
  expect(outcomeOf(sent, followed, en)).toEqual({ kind: 'pending', device: 'server-1', seen: true })
  const key = `@server-1:${SID}`
  const there = (state: string, error = '') => ({
    items: [{ key, session: SID, pane: 'p4', device: 'server-1' }],
    launches: [launch({ id: key, device: 'server-1', state, error })],
  })
  const f = { ...followed, device: 'server-1' }
  expect(outcomeOf(there('starting'), f, en).kind).toBe('pending')
  expect(outcomeOf(there('failed', 'no herdr'), f, en)).toEqual({ kind: 'failed', error: 'on server-1: no herdr' })
  expect(outcomeOf(there('trust'), f, en)).toMatchObject({ kind: 'failed' })
  expect(outcomeOf(there('done'), f, en)).toEqual({
    kind: 'printed',
    line: `pane=@server-1:p4 name=Acme agent=${key} device=server-1 session=${SID}`,
  })
  const full = { items: [], launches: [launch({ state: 'failed', place: { queueFull: true } })] }
  expect(outcomeOf(full, followed, en)).toEqual({
    kind: 'failed',
    error: '50 starts are waiting already: this one was not added',
  })
  const local = { items: [], launches: [launch({ state: 'waiting', pane: 'wA:p9' })] }
  expect(outcomeOf(local, followed, en)).toMatchObject({ kind: 'failed' })
  expect(outcomeOf({ items: [], launches: [] }, followed, en)).toEqual({
    kind: 'failed',
    error: 'the start was taken off the board',
  })
  expect(outcomeOf({ items: [], launches: [] }, { ...followed, seen: false }, en).kind).toBe('pending')
  // Gone from the launches, its session on this computer: it ran here.
  const ran = { items: [{ key: SID, session: SID, pane: 'wA:p9', agent: 'claude' }], launches: [] }
  expect(outcomeOf(ran, followed, en)).toEqual({ kind: 'here', pane: 'wA:p9', agent: 'claude' })
})

test('a node that turned the start away is forgotten: the placer ran it here, and the line is this computer’s', () => {
  const sent = { items: [], launches: [launch({ place: { device: 'server-1' } })] }
  const first = outcomeOf(sent, followed, en)
  expect(first).toEqual({ kind: 'pending', device: 'server-1', seen: true })
  const here = {
    items: [{ key: SID, session: SID, pane: 'wA:p9', agent: 'claude' }],
    launches: [launch({ state: 'done', pane: 'wA:p9', place: { turned: [{ device: 'server-1', error: 'full' }] } })],
  }
  expect(outcomeOf(here, { ...followed, device: 'server-1' }, en)).toEqual({
    kind: 'here',
    pane: 'wA:p9',
    agent: 'claude',
  })
})

test('a node that shows the start before any payload named it: found by the session, not taken off the board', () => {
  const key = `@server-1:${SID}`
  const shown = {
    items: [{ key, session: SID, pane: 'p4', device: 'server-1' }],
    launches: [launch({ id: key, device: 'server-1', state: 'done' })],
  }
  expect(outcomeOf(shown, followed, en)).toEqual({
    kind: 'printed',
    line: `pane=@server-1:p4 name=Acme agent=${key} device=server-1 session=${SID}`,
  })
})

test('pi on a node: its card under its file, or its launch done there before the card comes', () => {
  const file = `/home/u/.pi/sessions/2026-11-21_${SID}.jsonl`
  const f = { ...followed, device: 'server-1' }
  const card = {
    items: [{ key: `@server-1:${file}`, session: `@server-1:${file}`, pane: 'p5', device: 'server-1', agent: 'pi' }],
    launches: [],
  }
  expect(outcomeOf(card, f, en)).toMatchObject({ kind: 'printed', line: expect.stringContaining('pane=@server-1:p5 ') })
  const done = {
    items: [],
    launches: [launch({ id: `@server-1:${SID}`, device: 'server-1', state: 'done', pane: 'p5' })],
  }
  expect(outcomeOf(done, f, en)).toMatchObject({ kind: 'printed', line: expect.stringContaining('pane=@server-1:p5 ') })
})

test('outcomeOf uses renamed device titles in refusals and failure lines while keeping device ids in machine lines (#601)', () => {
  const key = `@server-1:${SID}`
  const devices = [
    { id: 'local', title: 'Work Laptop' },
    { id: 'server-1', title: 'Atlas Box' },
  ]
  const refused = {
    items: [],
    launches: [
      launch({
        state: 'failed',
        place: {
          refuse: { kind: 'pinned-away', pin: { device: 'server-1' }, origin: 'local', home: { kind: 'changes' } },
        },
      }),
    ],
    devices,
  }
  expect(outcomeOf(refused, followed, en)).toEqual({
    kind: 'failed',
    error: 'It runs only on Work Laptop (the folder has changes that are not committed), and “Where” says Atlas Box',
  })
  const nodeFailed = {
    items: [{ key, session: SID, pane: 'p4', device: 'server-1' }],
    launches: [launch({ id: key, device: 'server-1', state: 'failed', error: 'no herdr' })],
    devices,
  }
  expect(outcomeOf(nodeFailed, { ...followed, device: 'server-1' }, en)).toEqual({
    kind: 'failed',
    error: 'on Atlas Box: no herdr',
  })
  const done = {
    items: [{ key, session: SID, pane: 'p4', device: 'server-1' }],
    launches: [launch({ id: key, device: 'server-1', state: 'done' })],
    devices,
  }
  expect(outcomeOf(done, { ...followed, device: 'server-1' }, en)).toEqual({
    kind: 'printed',
    line: `pane=@server-1:p4 name=Acme agent=${key} device=server-1 session=${SID}`,
  })
})

test('outcomeOf with agent agy: names Antigravity on trust dialog and uses real conversation UUID when done (#898)', () => {
  const REAL_AGY_ID = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
  const key = `@laptop:${SID}`
  const devices = [{ id: 'laptop', title: 'Laptop' }]
  const ownTrust = {
    items: [],
    launches: [launch({ state: 'trust', pane: 'wA:p3', agent: 'agy' })],
  }
  expect(outcomeOf(ownTrust, followed, en)).toEqual({
    kind: 'failed',
    error:
      'Antigravity in wA:p3 waits for a dialog: folder trust. Answer it on its card on the board, which finishes the start.',
  })
  const nodeTrust = {
    items: [],
    launches: [launch({ id: key, device: 'laptop', state: 'trust', agent: 'agy' })],
    devices,
  }
  expect(outcomeOf(nodeTrust, { ...followed, device: 'laptop' }, en)).toEqual({
    kind: 'failed',
    error:
      'Antigravity on Laptop waits for a dialog: folder trust. Answer it on its card on the board, which finishes the start.',
  })
  const nodeDone = {
    items: [],
    launches: [
      launch({ id: key, device: 'laptop', state: 'done', agent: 'agy', pane: 'p7', key: `@laptop:${REAL_AGY_ID}` }),
    ],
    devices,
  }
  expect(outcomeOf(nodeDone, { ...followed, device: 'laptop' }, en)).toEqual({
    kind: 'printed',
    line: `pane=@laptop:p7 name=Acme agent=@laptop:${REAL_AGY_ID} device=laptop session=${REAL_AGY_ID}`,
  })
})

describe('an agent that makes its own id, called done by its node before it shows that id (#1560, #1567)', () => {
  const OWN = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
  const done = (agent: string | undefined, more: Record<string, unknown> = {}) =>
    launch({ id: `@laptop:${SID}`, device: 'laptop', state: 'done', agent, pane: 'p7', message: 'Go', ...more })
  const inPane = (agent: string, more: Record<string, unknown> = {}) => ({
    key: `@laptop:${OWN}`,
    session: `@laptop:${OWN}`,
    pane: 'p7',
    device: 'laptop',
    agent,
    ...more,
  })
  /** What the payloads say one after another, as the start is followed. */
  const follow = (...payloads: { items?: unknown[]; launches?: unknown[] }[]) => {
    let f: Followed = { ...followed, device: 'laptop' }
    let last: ReturnType<typeof outcomeOf> | undefined
    for (const p of payloads) {
      last = outcomeOf(p, f, en)
      if (last.kind !== 'pending') break
      f = { ...f, ...(last.nameless && { nameless: last.nameless }) }
    }
    return last
  }
  const line = `pane=@laptop:p7 name=Acme agent=@laptop:${OWN} device=laptop session=${OWN}`
  const named = { kind: 'printed', line } as const
  const nameless = { kind: 'printed', line: 'pane=@laptop:p7 name=Acme device=laptop' } as const

  for (const agent of ['agy', 'codex']) {
    test(`${agent}, waited for: it comes with the launch, or with its item once the launch is off the list`, () => {
      // With no id its card goes by its pane.
      for (const key of [undefined, null, '@laptop:pane-p7']) {
        const first = { launches: [done(agent, { key })] }
        expect(follow(first)).toMatchObject({ kind: 'pending', nameless: { agent, pane: 'p7', looks: 1 } })
        expect(follow(first, { launches: [done(agent, { key: `@laptop:${OWN}` })] })).toEqual(named)
        expect(follow(first, { items: [], launches: [] }, { items: [inPane(agent)], launches: [] })).toEqual(named)
      }
    })

    test(`${agent}, none in time: the line without an id, never the one the board gave the start`, () => {
      const waits = Array.from({ length: ID_LOOKS - 1 }, () => ({ launches: [done(agent)] }))
      expect(follow(...waits)?.kind).toBe('pending')
      expect(follow(...waits, { launches: [done(agent)] })).toEqual(nameless)
      expect(follow(...waits, { launches: [] })).toEqual(nameless)
    })

    test(`${agent}: the id of a sleeper that had the pane, another agent there and another device are not it`, () => {
      const others = [
        { items: [inPane(agent, { unnamed: true })], launches: [done(agent, { key: `@laptop:${OWN}` })] },
        { items: [inPane(agent, { sleeping: true })], launches: [done(agent)] },
        { items: [inPane('claude')], launches: [done(agent)] },
        { items: [inPane(agent, { device: 'server-1' })], launches: [done(agent)] },
      ]
      for (const p of others) expect(follow(p)?.kind).toBe('pending')
    })
  }

  test('a Codex with no first message has no id before its first prompt: not waited for, but printed when it shows', () => {
    for (const message of ['', ' ']) {
      expect(follow({ launches: [done('codex', { message })] })).toEqual(nameless)
      expect(follow({ launches: [done('codex', { message, key: `@laptop:${OWN}` })] })).toEqual(named)
    }
    expect(follow({ launches: [done('agy', { message: '' })] })?.kind).toBe('pending')
  })

  test('Claude and pi are printed at once by the id the board gave them', () => {
    for (const agent of [undefined, 'claude', 'pi'])
      expect(follow({ launches: [done(agent)] })).toEqual({
        kind: 'printed',
        line: `pane=@laptop:p7 name=Acme agent=@laptop:${SID} device=laptop session=${SID}`,
      })
  })
})
