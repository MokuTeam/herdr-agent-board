import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packSendBundle } from '../../src/adapters/send-files.ts'
import {
  agentViewsOf,
  appendSendFiles,
  canSendNowAgent,
  checkSendFilesMessage,
  formatAgentLines,
  isOtherAgent,
  labelOf,
  matching,
  messageEntry,
  offlineDevices,
  ownDeviceOf,
  parseSendArgs,
  planSend,
  queuedFallbackLine,
  resolveTarget,
  sendTooBig,
  targetsOf,
  typedNowLine,
} from '../../src/core/agent-send.ts'
import { promptOf, type ScheduleEntry } from '../../src/core/schedule-rules.ts'
import { readTar } from '../../src/core/tar.ts'

// Who a message through the board (#619) can go to, and what the receiver is told.
const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const C = 'cccccccc-3333-4333-8333-333333333333'

const card = (key: string, name: string, more: Record<string, unknown> = {}) => ({
  key,
  session: key.replace(/^@[^:]+:/, ''),
  name,
  pane: 'w1:p1',
  status: 'idle',
  ...more,
})

test('a card another session’s awake card replaced in its pane is no target; a sleeping one, a day, another device’s pane are', () => {
  const names = (items: unknown[]) => targetsOf(items).map(t => t.name)
  // The newer of two awake cards in one pane wins; one with a session id wins over one without.
  expect(names([card(A, 'old', { activity: 1 }), card(B, 'new', { activity: 2 })])).toEqual(['new'])
  expect(
    names([card('pane-w1:p1', 'bare', { session: null, activity: 9 }), card(B, 'claude', { activity: 1 })]),
  ).toEqual(['claude'])
  // Asleep: wake opens it in a new tab when its pane is taken.
  expect(names([card(A, 'asleep', { sleeping: true }), card(B, 'awake')])).toEqual(['asleep', 'awake'])
  // The same pane id on two devices is two panes.
  expect(
    names([
      card(`@server-1:${A}`, 'one', { device: 'server-1' }),
      card(`@server-2:${B}`, 'two', { device: 'server-2' }),
    ]),
  ).toEqual(['one', 'two'])
  // No pane: only MokuPilot's day takes a message (its inbox); no name, or no key: not listed at all.
  expect(
    names([card(A, 'paneless', { pane: null }), card(B, 'day', { pane: null, day: true }), card(C, ''), { name: 'x' }]),
  ).toEqual(['day'])
  // The automatic name answers too.
  expect(matching(targetsOf([card(A, 'Card', { autoName: 'auto-name' })]), 'AUTO-NAME').map(t => t.name)).toEqual([
    'Card',
  ])
})

test('a name, a name with its ref, the whole key or session id pick their cards', () => {
  const targets = targetsOf([
    card(`@server-2:${A}`, 'Worker', { device: 'server-2' }),
    card(`@server-1:${B}`, 'Worker', { device: 'server-1', pane: 'w2:p1' }),
  ])
  expect(matching(targets, 'worker').map(labelOf)).toEqual(['Worker [aaaaaaaa]', 'Worker [bbbbbbbb]'])
  expect(matching(targets, 'Worker [bbbbbbbb]').map(t => t.key)).toEqual([`@server-1:${B}`])
  // A ref shorter than 8 picks nothing out: the name alone counts.
  expect(matching(targets, 'Worker [bbbb]')).toHaveLength(2)
  expect(matching(targets, `@server-2:${A}`).map(t => t.device)).toEqual(['server-2'])
  expect(matching(targets, B.toUpperCase()).map(t => t.device)).toEqual(['server-1'])
  expect(matching(targets, '  ')).toEqual([])
})

test('what the receiver is told: the name and ref to answer with board send, and from which computer', () => {
  const [target] = targetsOf([card(`@server-2:${A}`, 'Master', { device: 'server-2' })])
  if (!target) throw new Error('no target')
  const plain = messageEntry(target, 'hello', { key: B, name: 'Laptop [x]' }, 1000)
  expect(plain).toMatchObject({ key: `@server-2:${A}`, replyTo: 'Laptop x [bbbbbbbb]', replyBy: 'board' })
  expect(promptOf({ ...plain, id: 'abcdef' } as ScheduleEntry, 1000)).toBe(
    '[board reminder from Laptop x; answer with board send "Laptop x [bbbbbbbb]" "<your answer>"] hello',
  )
  // No name: the whole key finds the sender again.
  const nameless = messageEntry(target, 'hi', { key: B, name: '', device: 'laptop' }, 1000)
  expect(nameless.replyTo).toBe(B)
  expect(promptOf({ ...nameless, id: 'abcdef' } as ScheduleEntry, 1000)).toBe(
    `[board reminder from bbbbbbbb; from laptop, answer with board send "${B}" "<your answer>"] hi`,
  )
})

test('#1677 a message goes into the running turn of Claude Code and Codex; the others get it once they are free', () => {
  const now = targetsOf([card(A, 'Worker', { agent: 'claude' }), card(B, 'Coder', { agent: 'codex', pane: 'w1:p2' })])
  const later = targetsOf([
    card(A, 'Worker', { agent: 'agy' }),
    card(B, 'Coder', { agent: 'pi', pane: 'w1:p2' }),
    card(C, 'Day', { agent: 'claude', day: true, pane: null }),
    card('pane-w1:p3', 'Unknown', { session: null, pane: 'w1:p3' }),
  ])
  expect([now.length, later.length]).toEqual([2, 4])
  const from = { key: 'pane-m', name: 'atlas', device: null }
  const plan = (targets: typeof now, to: string) => {
    const p = planSend({ targets, to, message: 'x', from, own: 'laptop', now: 1000 })
    if ('error' in p) throw new Error(p.error)
    return { idle: p.entry.idle, line: p.line }
  }
  for (const t of now) {
    const p = plan(now, t.key)
    expect(p.idle).toBeUndefined()
    expect(p.line).toContain('the board types it in right away, even while it works, waking it first if it sleeps')
    expect(queuedFallbackLine(t, 'laptop', 'dialog open')).toContain('the board types it in as soon as it can, waking')
  }
  for (const t of later) {
    const p = plan(later, t.key)
    expect(p.idle).toBe(true)
    expect(p.line).toContain('the board types it in once it is free, waking it first if it sleeps')
  }
})

test('the payload’s own computer and the devices that are not online', () => {
  const payload = {
    devices: [
      { id: 'server-2', link: { state: 'online' } },
      { id: 'server-1', link: { state: 'offline' } },
      { id: 'local', link: null, status: { id: 'laptop' } },
    ],
  }
  expect(ownDeviceOf(payload)).toBe('laptop')
  expect([...offlineDevices(payload)]).toEqual(['server-1'])
  expect(ownDeviceOf({})).toBe('')
  expect([...offlineDevices(null)]).toEqual([])
})

test('a ref after /clear gives way to a name only one card has; a key for a card with no hex id; a name stays one line', () => {
  const targets = targetsOf([
    card(A, 'Solo'),
    card('pane-w9:p1', 'Paned', { session: null, pane: 'w9:p1' }),
    card(C, 'Two\nlines\u0007', { pane: 'w3:p1' }),
  ])
  expect(matching(targets, 'Solo [deadbeef]').map(t => t.name)).toEqual(['Solo'])
  const paned = targets.find(t => t.name === 'Paned')
  if (!paned) throw new Error('no card')
  expect(labelOf(paned)).toBe('Paned (key pane-w9:p1)')
  expect(matching(targets, 'pane-w9:p1').map(t => t.name)).toEqual(['Paned'])
  expect(targets.map(t => t.name)).toContain('Two lines')
})

test('a reply finds a sender whose name has brackets or runs past 60 characters, as its replyTo signs it', () => {
  const long = `Long ${'x'.repeat(75)}`
  const targets = targetsOf([card(A, 'Fix [WIP] thing'), card(B, long, { pane: 'w2:p1' })])
  for (const t of targets) {
    const signed = messageEntry(t, 'hi', { key: t.key, name: t.name }, 0).replyTo
    expect(matching(targets, signed).map(x => x.key)).toEqual([t.key])
  }
  expect(matching(targets, 'fix [wip] thing').map(x => x.key)).toEqual([A])
  expect(matching(targets, long).map(x => x.key)).toEqual([B])
})

test('#628 other local agents and formatted agent lines (live first, self marked, offline node, sleep cap)', () => {
  const targets = targetsOf([
    card(A, 'Agent-board Master', { agent: 'claude', status: 'done', pane: 'w5:p2' }),
    card(B, 'Гемини dev 100%', { agent: 'agy', status: 'working', pane: 'w5:p7' }),
    card(`@server-1:${C}`, 'Remote Agy', {
      agent: 'agy',
      device: 'server-1',
      pane: null,
      sleeping: true,
      status: 'sleeping',
      activity: 50,
    }),
  ])
  expect(targets.filter(isOtherAgent).map(t => t.name)).toEqual(['Гемини dev 100%'])
  expect(
    formatAgentLines(targets, {
      selfKey: B,
      own: 'laptop',
      offline: new Set(['server-1']),
    }),
  ).toEqual([
    'Agent-board Master [aaaaaaaa]  ·  claude  ·  laptop  ·  done',
    'Гемини dev 100% [bbbbbbbb]  ·  agy  ·  laptop  ·  working  ·  (this session)',
    'Remote Agy [cccccccc]  ·  agy  ·  server-1  ·  asleep  ·  not reachable now: goes out once it is back',
  ])
  // On a node whose master does not answer a message is not kept (#1578): no word that it goes out.
  expect(formatAgentLines(targets, { own: 'laptop', offline: new Set(['server-1']), unkept: true }).at(-1)).toBe(
    'Remote Agy [cccccccc]  ·  agy  ·  server-1  ·  asleep  ·  not reachable now',
  )
  expect(
    formatAgentLines(targets, {
      selfKey: B,
      own: 'laptop',
      maxSleeping: 0,
    }).at(-1),
  ).toBe('... and 1 more asleep; board send / SendMessage reaches them too')
  expect(agentViewsOf(targets, { selfKey: B, offline: new Set(['server-1']) })).toMatchObject([
    { key: A, agent: 'claude', self: false, offline: false },
    { key: B, agent: 'agy', self: true, offline: false },
    { key: `@server-1:${C}`, agent: 'agy', device: 'server-1', sleeping: true, offline: true },
  ])
})

test('#639 a session moved to a node keeps the way to answer, and to be answered, by the name and ref signed before the move', () => {
  // Before the move both ran on the laptop: Legacy-master (A) got a message from work-00 (B).
  const before = targetsOf([card(A, 'Legacy-master'), card(B, 'work-00', { pane: null, day: true })])
  const [legacy] = matching(before, 'Legacy-master')
  const [work00] = matching(before, 'work-00')
  if (!legacy || !work00) throw new Error('no target')
  const asked = messageEntry(legacy, 'how is it going', { key: B, name: 'work-00' }, 1000)
  expect(asked.replyTo).toBe('work-00 [bbbbbbbb]')
  const toLegacy = messageEntry(work00, 'x', { key: A, name: 'Legacy-master' }, 1000).replyTo

  // After `board move --device server-2` its card is the node's, under the prefixed key; the laptop's
  // card of it may linger, older, and is no target any more.
  const after = [
    card(A, 'Legacy-master', { status: 'done', activity: 100 }),
    card(`@server-2:${A}`, 'Legacy-master', { device: 'server-2', activity: 200 }),
    card(B, 'work-00', { pane: null, day: true }),
  ]
  const answer = planSend({
    targets: targetsOf(after),
    to: asked.replyTo,
    message: 'done',
    from: { key: `@server-2:${A}`, name: 'Legacy-master', device: 'server-2' },
    own: 'laptop',
    now: 2000,
  })
  if ('error' in answer) throw new Error(answer.error)
  expect(answer.entry).toMatchObject({ key: B, replyTo: 'Legacy-master [aaaaaaaa]', fromDevice: 'server-2' })
  // And whoever kept its reply address from before the move still finds it on the node.
  expect(matching(targetsOf(after), toLegacy).map(t => t.key)).toEqual([`@server-2:${A}`])
})

test('#639 one session on two devices: the card with the newer activity is its target, awake before asleep at a tie', () => {
  const keys = (items: unknown[]) => targetsOf(items).map(t => t.key)
  const laptop = (more: Record<string, unknown>) => card(A, 'Legacy-master', more)
  const node = (more: Record<string, unknown>) =>
    card(`@server-2:${A}`, 'Legacy-master', { device: 'server-2', ...more })
  expect(keys([laptop({ activity: 100 }), node({ activity: 200 })])).toEqual([`@server-2:${A}`])
  // Moved back: the laptop's is the newer.
  expect(keys([laptop({ activity: 300 }), node({ activity: 200, sleeping: true })])).toEqual([A])
  // Asleep on the node since, still newer than the laptop's stale awake card.
  expect(keys([laptop({ activity: 100 }), node({ activity: 200, sleeping: true })])).toEqual([`@server-2:${A}`])
  expect(keys([laptop({ activity: 200, sleeping: true }), node({ activity: 200 })])).toEqual([`@server-2:${A}`])
  // Two sessions of one name on two devices stay two.
  expect(
    keys([laptop({ activity: 100 }), card(`@server-2:${B}`, 'Legacy-master', { device: 'server-2' })]),
  ).toHaveLength(2)
  // So a reply by name and ref finds one.
  expect(
    matching(targetsOf([laptop({ activity: 100 }), node({ activity: 200 })]), 'Legacy-master [aaaaaaaa]'),
  ).toHaveLength(1)
})

test('#639 the moved card is weighed against targets only; one device’s cards and cards with no session are as before', () => {
  const keys = (items: unknown[]) => targetsOf(items).map(t => t.key)
  // Right after a move the node's card may have no pane yet: no target, so it does not push out the laptop's.
  expect(
    keys([
      card(A, 'L', { activity: 100 }),
      card(`@server-2:${A}`, 'L', { device: 'server-2', pane: null, activity: 200 }),
    ]),
  ).toEqual([A])
  // Two cards of one session on one device: the pane rule, as before.
  expect(keys([card(A, 'L', { activity: 100 }), card(`pane-w1:p1`, 'L', { session: null, activity: 200 })])).toEqual([
    A,
  ])
  // No session id: never weighed across devices.
  expect(
    keys([
      card('pane-w1:p1', 'L', { session: null }),
      card('@server-2:pane-w1:p1', 'L', { session: null, device: 'server-2' }),
    ]),
  ).toHaveLength(2)
  // One session, equal activity and state on two devices: both stay, listed with their computers.
  expect(
    keys([card(A, 'L', { activity: 5 }), card(`@server-2:${A}`, 'L', { device: 'server-2', activity: 5 })]),
  ).toHaveLength(2)
})

test('#642 a marked source card is dropped deterministically regardless of clocks; mutual/non-matching marks fall back', () => {
  const keys = (items: unknown[], own = '') => targetsOf(items, own).map(t => t.key)
  const laptop = (more: Record<string, unknown>) => card(A, 'Legacy-master', more)
  const node = (more: Record<string, unknown>, dev = 'server-2') =>
    card(`@${dev}:${A}`, 'Legacy-master', { device: dev, ...more })
  // Issue shape: laptop card stayed awake with a skewed-ahead clock; the movedTo mark decides.
  expect(keys([laptop({ status: 'done', activity: 9_999, movedTo: 'server-2' }), node({ activity: 1 })])).toEqual([
    `@${'server-2'}:${A}`,
  ])
  // Move back: node card marked movedTo 'laptop' yields to local card when own = 'laptop'.
  expect(keys([laptop({ activity: 1 }), node({ activity: 9_999, movedTo: 'laptop' })], 'laptop')).toEqual([A])
  // Non-matching mark: node on server-1 marked movedTo 'server-2' does not yield to laptop by mark.
  expect(keys([laptop({ activity: 1 }), node({ activity: 9_999, movedTo: 'server-2' }, 'server-1')], 'laptop')).toEqual(
    [`@${'server-1'}:${A}`],
  )
  // Mutual marks: neither mark decides, falls back to #641 activity weigh instead of dropping both.
  expect(
    keys([laptop({ activity: 1, movedTo: 'server-2' }), node({ activity: 200, movedTo: 'laptop' })], 'laptop'),
  ).toEqual([`@${'server-2'}:${A}`])
  // Marked card whose target device has no valid target (absent or pane-less): stays targetable.
  expect(keys([laptop({ activity: 9_999, movedTo: 'server-2' })])).toEqual([A])
  expect(keys([laptop({ activity: 9_999, movedTo: 'server-2' }), node({ pane: null, activity: 1 })])).toEqual([A])
  // Chain move (laptop -> server-2 -> server-3) with skewed-ahead laptop clock: keeps only server-3.
  expect(
    keys(
      [
        laptop({ activity: 9_999, movedTo: 'server-2' }),
        node({ activity: 50, movedTo: 'server-3' }, 'server-2'),
        node({ activity: 10 }, 'server-3'),
      ],
      'laptop',
    ),
  ).toEqual([`@server-3:${A}`])
  // Unmarked cards (older boards): #641 activity weigh stays unchanged.
  expect(keys([laptop({ activity: 100 }), node({ activity: 200 })], 'laptop')).toEqual([`@${'server-2'}:${A}`])
  // Locally resumed source card (activity > movedAt): stale movedTo is ignored so activity decides again.
  expect(keys([laptop({ activity: 2000, movedTo: 'server-2', movedAt: 1000 }), node({ activity: 500 })])).toEqual([A])
  // Legacy movedTo "board" matches master hostname id unless a remote device is named "board".
  expect(
    keys([laptop({ activity: 1 }), node({ activity: 9_999, movedTo: 'board', movedAt: 10_000 })], 'anna-laptop'),
  ).toEqual([A])
})

test('#676 targetsOf, agentViewsOf, and formatAgentLines propagate bgTasks and respect explicit now', () => {
  const t0 = 1_700_000_000_000
  const freshBg = { count: 1, since: t0, detail: 'Build bundle', stuckMin: 30 }
  const disabledBg = { count: 1, since: t0, detail: 'Long dev server', stuckMin: 0 }
  const targets = targetsOf([
    card(A, 'Anna', { agent: 'agy', status: 'working', bgTasks: freshBg }),
    card(B, 'Ben', { agent: 'agy', status: 'working', bgTasks: disabledBg }),
    card(C, 'Cleo', { agent: 'claude', status: 'done', bgTasks: { count: 0, since: null, detail: '', stuckMin: 30 } }),
  ])

  expect(targets.map(t => t.bgTasks)).toEqual([freshBg, disabledBg, undefined])
  expect(agentViewsOf(targets)).toMatchObject([
    { key: A, bgTasks: freshBg },
    { key: B, bgTasks: disabledBg },
    { key: C },
  ])
  expect('bgTasks' in (agentViewsOf(targets)[2] as object)).toBe(false)

  // Before threshold: neither Anna nor Ben is flagged.
  expect(formatAgentLines(targets, { now: t0 + 10 * 60_000 })).toEqual([
    'Anna [aaaaaaaa]  ·  agy  ·  working',
    'Ben [bbbbbbbb]  ·  agy  ·  working',
    'Cleo [cccccccc]  ·  claude  ·  done',
  ])

  // Past 30 min: only Anna (stuckMin: 30) is flagged; Ben (stuckMin: 0) is not.
  expect(formatAgentLines(targets, { now: t0 + 45 * 60_000 })).toEqual([
    'Anna [aaaaaaaa]  ·  agy  ·  working  ·  background task may be stuck',
    'Ben [bbbbbbbb]  ·  agy  ·  working',
    'Cleo [cccccccc]  ·  claude  ·  done',
  ])

  // When now is omitted, explicit stuck: true is still respected without reading wall-clock time.
  const preFlagged = targetsOf([
    card(A, 'Anna', { agent: 'agy', status: 'working', bgTasks: { ...freshBg, stuck: true } }),
  ])
  expect(formatAgentLines(preFlagged)).toEqual(['Anna [aaaaaaaa]  ·  agy  ·  working  ·  background task may be stuck'])
})

test('#693 resolveTarget matches node sessions by name, ref, @device:id, session id, local pane, and refuses ambiguity like board send', () => {
  const targets = targetsOf([
    card(A, 'anna', { pane: 'w1:p1' }),
    card(`@server-1:${B}`, 'anna', { device: 'server-1', pane: 'w1:p1' }),
    card(C, 'ben 100% тест', { pane: 'w2:p1' }),
    card('pane-w3:p1', 'cleo', { session: null, pane: 'w3:p1' }),
  ])
  expect(resolveTarget(targets, 'ben 100% тест', 'laptop')).toMatchObject({ target: { key: C, name: 'ben 100% тест' } })
  expect(resolveTarget(targets, 'w3:p1', 'laptop')).toMatchObject({ target: { key: 'pane-w3:p1', name: 'cleo' } })
  expect(resolveTarget(targets, 'pane-w3:p1', 'laptop')).toMatchObject({ target: { key: 'pane-w3:p1', name: 'cleo' } })
  expect(resolveTarget(targets, `@server-1:${B}`, 'laptop')).toMatchObject({
    target: { key: `@server-1:${B}`, name: 'anna' },
  })
  expect(resolveTarget(targets, B, 'laptop')).toMatchObject({ target: { key: `@server-1:${B}`, name: 'anna' } })
  expect(resolveTarget(targets, 'anna [bbbbbbbb]', 'laptop')).toMatchObject({
    target: { key: `@server-1:${B}`, name: 'anna' },
  })
  const clash = resolveTarget(targets, 'anna', 'laptop')
  expect(clash).toEqual({
    ambiguous: true,
    error:
      `"anna" fits more than one session (anna [aaaaaaaa] on laptop, anna [bbbbbbbb] on node server-1): ` +
      'give its name with its ref, or its key',
  })
  expect(resolveTarget(targets, 'nobody', 'laptop')).toBeNull()
})

test('#693 targetsOf includePaneless keeps paneless non-sleeping cards while default targetsOf drops them', () => {
  const items = [
    card(A, 'anna', { pane: '' }),
    card(B, 'ben', { pane: 'w1:p1' }),
    card(C, 'cleo', { pane: '', sleeping: true }),
  ]
  expect(targetsOf(items).map(t => t.key)).toEqual([B, C])
  expect(targetsOf(items, 'laptop', { includePaneless: true }).map(t => t.key)).toEqual([A, B, C])
  expect(resolveTarget(targetsOf(items, 'laptop', { includePaneless: true }), 'anna', 'laptop')).toMatchObject({
    target: { key: A, name: 'anna' },
  })
})

test('#800 a node’s session is named with its device on every device, its own too; the board’s own only elsewhere', () => {
  const targets = targetsOf([
    card(A, 'Here', { pane: 'w1:p1' }),
    card(`@server-2:${B}`, 'There', { device: 'server-2', pane: 'w2:p1' }),
  ])
  const deviceSaid = (to: string, device: string | null) => {
    const from = { key: device ? `@${device}:${C}` : C, name: 'Sender', device }
    const plan = planSend({ targets, to, message: 'x', from, own: 'laptop', now: 1000 })
    if ('error' in plan) throw new Error(plan.error)
    return plan.entry.fromDevice
  }
  expect(deviceSaid('There', 'server-2')).toBe('server-2')
  expect(deviceSaid('Here', 'server-2')).toBe('server-2')
  expect(deviceSaid('There', null)).toBe('laptop')
  expect(deviceSaid('Here', null)).toBeUndefined()
})

test('#912 planSend strips own device prefix (@<own>:<key>) for master-side sessions shown on node pages', () => {
  const targets = targetsOf([
    card(A, 'Master Worker', { pane: 'w1:p1' }),
    card(`@server-2:${B}`, 'Other Node', { device: 'server-2', pane: 'w2:p1' }),
  ])
  const plan = planSend({
    targets,
    to: `@laptop:${A}`,
    message: 'ping master',
    from: { key: `@server-1:${C}`, name: 'Laptop Node', device: 'server-1' },
    own: 'laptop',
    now: 1000,
  })
  if ('error' in plan) throw new Error(plan.error)
  expect(plan.entry).toMatchObject({ key: A, text: 'ping master', fromDevice: 'server-1' })

  // A foreign prefix is never stripped; standalone (own: '') leaves @<id>: as-is.
  const wrongPrefix = planSend({
    targets,
    to: `@other:${A}`,
    message: 'ping',
    from: { key: `@server-1:${C}`, name: 'Laptop Node', device: 'server-1' },
    own: 'laptop',
    now: 1000,
  })
  expect(wrongPrefix).toEqual({ error: `no session "@other:${A}" on the board` })

  const standalone = planSend({
    targets,
    to: `@laptop:${A}`,
    message: 'ping',
    from: { key: B, name: 'Local', device: null },
    own: '',
    now: 1000,
  })
  expect(standalone).toEqual({ error: `no session "@laptop:${A}" on the board` })
})

test('#930 resolveTarget strips own device prefix and matches bare non-UUID remote keys when unique', () => {
  const targets = targetsOf([
    card(A, 'master-s', { pane: 'w1:p1' }),
    card('pane-w1:p2', 'local-pane', { session: null, pane: 'w1:p2' }),
    card('@laptop:pane-w2:p9', 'node-pane', { device: 'laptop', session: null, pane: 'w2:p9' }),
    card('@server-2:pane-w3:p9', 'other-node', { device: 'server-2', session: null, pane: 'w3:p9' }),
    card('@server-3:pane-w3:p9', 'third-node', { device: 'server-3', session: null, pane: 'w3:p9' }),
  ])
  // Strips master's own prefix (@<own>:<key>).
  expect(resolveTarget(targets, `@master-1:${A}`, 'master-1')).toMatchObject({ target: { key: A } })
  expect(resolveTarget(targets, '@master-1:w1:p2', 'master-1')).toMatchObject({ target: { key: 'pane-w1:p2' } })
  // Unique bare non-UUID remote key resolves to @<device>:<key>.
  expect(resolveTarget(targets, 'pane-w2:p9', 'master-1')).toMatchObject({ target: { key: '@laptop:pane-w2:p9' } })
  // Ambiguous bare non-UUID remote key across multiple nodes reports ambiguity.
  const clash = resolveTarget(targets, 'pane-w3:p9', 'master-1')
  expect(clash).toEqual({
    ambiguous: true,
    error:
      '"pane-w3:p9" fits more than one session (other-node (key @server-2:pane-w3:p9) on node server-2, ' +
      'third-node (key @server-3:pane-w3:p9) on node server-3): give its name with its ref, or its key',
  })
})

test('#997 resolveTarget matches 8+ hex refs, remote panes, @device:<ref|pane>, and propagates pane/session in agentViewsOf', () => {
  const targets = targetsOf([
    card(A, 'master-s', { pane: 'w1:p1' }),
    card(`@laptop:${B}`, 'node-s', { device: 'laptop', pane: 'wZ:p1' }),
    card('@server-2:pane-w2:p5', 'pane-only', { device: 'server-2', session: C, pane: 'w2:p5' }),
    card(`@server-3:${B.replace('bbbbbbbb', 'bbbbbbbc')}`, 'other-b', { device: 'server-3', pane: 'wZ:p1' }),
  ])
  // Bare 8-hex ref matches local or remote.
  expect(resolveTarget(targets, A.slice(0, 8), 'master-1')).toMatchObject({ target: { key: A } })
  expect(resolveTarget(targets, B.slice(0, 8), 'master-1')).toMatchObject({ target: { key: `@laptop:${B}` } })
  // Remote pane matches when unique; local pane wins when shared, and shared remote panes report ambiguity.
  expect(resolveTarget(targets, 'w2:p5', 'master-1')).toMatchObject({ target: { key: '@server-2:pane-w2:p5' } })
  expect(resolveTarget(targets, 'wZ:p1', 'master-1')).toMatchObject({ ambiguous: true })
  // @device:<ref> and @device:<pane> disambiguate.
  expect(resolveTarget(targets, `@laptop:${B.slice(0, 8)}`, 'master-1')).toMatchObject({
    target: { key: `@laptop:${B}` },
  })
  expect(resolveTarget(targets, '@laptop:wZ:p1', 'master-1')).toMatchObject({ target: { key: `@laptop:${B}` } })
  // @<own>:<short-ref> only checks local sessions and does not leak to remote.
  expect(resolveTarget(targets, `@master-1:${B.slice(0, 8)}`, 'master-1')).toBeNull()
  // Bare 8-hex prefix of pane-keyed remote session matches via its session id.
  expect(resolveTarget(targets, C.slice(0, 8), 'master-1')).toMatchObject({ target: { key: '@server-2:pane-w2:p5' } })

  const views = agentViewsOf(targets)
  expect(views.find(v => v.key === `@laptop:${B}`)).toMatchObject({ pane: 'wZ:p1', session: B })
  expect(views.find(v => v.key === '@server-2:pane-w2:p5')).toMatchObject({ pane: 'w2:p5', session: C })
})

test('#1342 a message to a Codex with no session id yet says which Codex it is for, or is refused with the reason', () => {
  const send = (more: Record<string, unknown>, key = 'pane-w1:p2') =>
    planSend({
      targets: targetsOf([card(key, 'Fresh', { pane: 'w1:p2', session: null, agent: 'codex', ...more })]),
      to: 'Fresh',
      message: 'ping',
      from: { key: B, name: 'Local', device: null },
      own: '',
      now: 1000,
    })
  expect(send({ codexRun: '11,12@term_1' })).toMatchObject({ entry: { key: 'pane-w1:p2', codexRun: '11,12@term_1' } })
  expect(send({ codexRun: '11@term_1', device: 'server-1' }, '@server-1:pane-w1:p2')).toMatchObject({
    entry: { key: '@server-1:pane-w1:p2', codexRun: '11@term_1' },
  })
  expect(send({})).toEqual({ error: expect.stringMatching(/^Fresh: This Codex has had no prompt yet/) })
  // Every other card goes as it went: a Codex with a session, another agent without one.
  for (const more of [{ session: A }, { agent: 'claude' }, { agent: 'pi' }, { agent: undefined }]) {
    const planned = send(more)
    expect(planned).toHaveProperty('entry')
    expect('entry' in planned && planned.entry).not.toHaveProperty('codexRun')
  }
})

test('#1035 parseSendArgs, appendSendFiles, and sendTooBig handle repeatable --file and -- separator', () => {
  expect(parseSendArgs(['anna', 'hello', '--file', '/a.txt', '--file', '/b'])).toEqual({
    to: 'anna',
    message: 'hello',
    files: ['/a.txt', '/b'],
  })
  expect(parseSendArgs(['--file', '/a.txt', '--', 'anna [1a2b3c4d]', '--leading-dash'])).toEqual({
    to: 'anna [1a2b3c4d]',
    message: '--leading-dash',
    files: ['/a.txt'],
  })
  expect(parseSendArgs(['anna', 'hi', '--file'])).toEqual({ error: '--file needs a path' })
  expect(parseSendArgs(['anna'])).toEqual({ error: 'usage: board send <name|key> "<text>" [--file <path>]...' })
  expect(appendSendFiles('hello', [])).toBe('hello')
  expect(appendSendFiles('hello', ['/x'])).toBe('hello\n\nFile:\n/x')
  expect(appendSendFiles('hello', ['/x', '/y'])).toBe('hello\n\nFiles:\n/x\n/y')
  expect(sendTooBig(31 << 20)).toContain('30 MB at most per send')
})

test('#1035 packSendBundle handles unreadable/missing files, maxEntries, symlinks, and duplicate names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-send-'))
  try {
    expect(packSendBundle([join(dir, 'missing.txt')])).toEqual({ error: `${join(dir, 'missing.txt')}: no such file` })
    const d1 = join(dir, 'd1')
    const d2 = join(dir, 'd2')
    mkdirSync(d1)
    mkdirSync(d2)
    writeFileSync(join(d1, 'a.txt'), 'one')
    writeFileSync(join(d2, 'a.txt'), 'two')
    expect('bytes' in packSendBundle([join(d1, 'a.txt'), join(d2, 'a.txt')])).toBe(true)
    expect(packSendBundle([d1, join(d2, 'a.txt')], { maxEntries: 2 })).toEqual({ error: 'more than 2 entries' })
    symlinkSync(join(d1, 'a.txt'), join(d1, 'link.txt'))
    expect(packSendBundle([d1])).toEqual({ error: `${join(d1, 'link.txt')}: symlinks inside a directory are not sent` })

    // Two identical 120-char names and two 130-char names sharing a 120-char suffix pack distinctly without looping.
    const long120 = `${'a'.repeat(116)}.txt`
    const long130A = `x123456789_${'b'.repeat(115)}.txt`
    const long130B = `y987654321_${'b'.repeat(115)}.txt`
    const d3 = join(dir, 'd3')
    const d4 = join(dir, 'd4')
    mkdirSync(d3)
    mkdirSync(d4)
    writeFileSync(join(d3, long120), 'first-120')
    writeFileSync(join(d4, long120), 'second-120')
    writeFileSync(join(d3, long130A), 'first-130')
    writeFileSync(join(d4, long130B), 'second-130')
    const packedLong = packSendBundle([join(d3, long120), join(d4, long120), join(d3, long130A), join(d4, long130B)])
    if ('error' in packedLong) throw new Error(packedLong.error)
    const parsedLong = readTar(packedLong.bytes)
    if ('error' in parsedLong) throw new Error(parsedLong.error)
    expect(parsedLong.entries.map(e => e.path)).toHaveLength(4)
    expect(new Set(parsedLong.entries.map(e => e.path)).size).toBe(4)

    // appendSendFiles collapses many paths into the slot folder when full list exceeds MAX_TEXT.
    const many = Array.from(
      { length: 25 },
      (_, i) => `/uploads/2026-12-02/slot-1/file-${String(i).padStart(2, '0')}-${'x'.repeat(60)}.txt`,
    )
    const collapsed = appendSendFiles('see attached', many, '/uploads/2026-12-02/slot-1')
    expect(collapsed).toBe('see attached\n\nFiles (25 in folder):\n/uploads/2026-12-02/slot-1')
    expect(collapsed.length).toBeLessThanOrEqual(2000)
    expect(checkSendFilesMessage('hello')).toBeNull()
    expect(checkSendFilesMessage('x'.repeat(1950))).toContain('leaves no room for attached file paths')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1126 parseSendArgs --now, canSendNowAgent, and urgent reply lines', () => {
  expect(parseSendArgs(['--now', 'anna', 'urgent ping'])).toEqual({
    to: 'anna',
    message: 'urgent ping',
    files: [],
    now: true,
  })
  expect(parseSendArgs(['anna', 'urgent', '--now', '--file', '/a.txt'])).toEqual({
    to: 'anna',
    message: 'urgent',
    files: ['/a.txt'],
    now: true,
  })
  expect(parseSendArgs(['--', 'anna', '--now'])).toEqual({
    to: 'anna',
    message: '--now',
    files: [],
  })
  expect(parseSendArgs(['anna', 'normal'])).toEqual({
    to: 'anna',
    message: 'normal',
    files: [],
  })

  expect(canSendNowAgent('claude')).toBe(true)
  expect(canSendNowAgent('agy')).toBe(false)
  expect(canSendNowAgent('codex')).toBe(false)
  expect(canSendNowAgent('pi')).toBe(false)
  expect(canSendNowAgent(null)).toBe(false)
  expect(canSendNowAgent(undefined)).toBe(false)

  const [target] = targetsOf([card(A, 'Worker')])
  if (!target) throw new Error('no target')
  expect(typedNowLine(target, 'laptop')).toBe(
    'ok · typed in now for Worker [aaaaaaaa] on laptop; the answer comes back as a board reminder',
  )
  expect(queuedFallbackLine(target, 'laptop', 'dialog open')).toBe(
    'ok · queued for Worker [aaaaaaaa] on laptop (queued: dialog open): the board types it in once it is free, waking it first if it sleeps; the answer comes back as a board reminder',
  )
})

test('refuses legacy no-tab master rows before planning a local or paired message', () => {
  const sid = '585ccda4-510b-40db-9a7f-c3b300237aec'
  for (const device of [null, 'server-1']) {
    const key = device ? `@${device}:${sid}` : sid
    const targets = targetsOf([
      {
        key,
        session: sid,
        device,
        name: 'pilot',
        pane: null,
        status: 'sleeping',
        sleeping: true,
        projectMasterOffline: true,
      },
    ])
    expect(targets).toMatchObject([{ key, status: 'no-pane', sleeping: false }])
    expect(
      planSend({
        targets,
        to: key,
        message: 'Example message',
        from: { key: 'sender', name: 'Sender', device: null },
        own: 'laptop',
        now: 0,
      }),
    ).toMatchObject({ error: expect.stringContaining('cannot be woken') })
  }
})

test('bare names prefer available namesakes while explicit refs keep their exact destination', () => {
  const absent = { key: A, session: A, name: 'pilot', status: 'no-pane', projectMasterOffline: true }
  const sleeper = { key: B, session: B, name: 'pilot', status: 'sleeping', sleeping: true }
  const live = { key: C, session: C, name: 'pilot', status: 'idle', pane: 'p3' }
  const send = (targets: ReturnType<typeof targetsOf>, to: string) =>
    planSend({
      targets,
      to,
      message: 'hi',
      from: { key: 'sender', name: 'Sender', device: null },
      own: 'laptop',
      now: 0,
    })
  for (const available of [sleeper, live]) {
    const targets = targetsOf([absent, available])
    expect(resolveTarget(targets, 'pilot')).toMatchObject({ target: { key: available.key } })
    expect(send(targets, 'pilot')).toMatchObject({ entry: { key: available.key } })
    for (const explicit of [A, `pilot [${A.slice(0, 8)}]`, `@laptop:${A}`]) {
      expect(send(targets, explicit)).toMatchObject({ error: expect.stringContaining('cannot be woken') })
    }
  }
  expect(send(targetsOf([absent, sleeper, live]), 'pilot')).toMatchObject({
    error: expect.stringContaining('fits more than one session'),
  })
  expect(send(targetsOf([absent]), 'pilot')).toMatchObject({ error: expect.stringContaining('cannot be woken') })
  expect(send(targetsOf([{ ...absent, name: 'renamed' }, sleeper]), `pilot [${A.slice(0, 8)}]`)).toMatchObject({
    error: expect.stringContaining('cannot be woken'),
  })

  const remoteKey = `@server-1:${A}`
  const paired = targetsOf([{ ...absent, key: remoteKey, device: 'server-1' }, sleeper])
  expect(send(paired, 'pilot')).toMatchObject({ entry: { key: B } })
  expect(send(paired, remoteKey)).toMatchObject({ error: expect.stringContaining('cannot be woken') })
  expect(send(paired, `@server-1:${A.slice(0, 8)}`)).toMatchObject({ error: expect.stringContaining('no session') })
})

test('send does not resolve a panel or a bare short SID, while other commands still can', () => {
  const local = { key: A, session: A, name: 'Demo', pane: 'w1:p1', status: 'idle' }
  const paired = { ...local, key: `@server-1:${A}`, device: 'server-1' }
  for (const [card, fallback] of [
    [local, ['w1:p1', A.slice(0, 8)]],
    [paired, ['w1:p1', A.slice(0, 8), '@server-1:w1:p1', `@server-1:${A.slice(0, 8)}`]],
  ] as const) {
    const targets = targetsOf([card])
    const send = (to: string) =>
      planSend({
        targets,
        to,
        message: 'hi',
        from: { key: 'sender', name: 'Sender', device: null },
        own: 'laptop',
        now: 0,
      })
    for (const word of fallback) {
      expect(resolveTarget(targets, word, 'laptop')).toMatchObject({ target: { key: card.key } })
      expect(send(word)).toMatchObject({ error: expect.stringContaining('no session') })
    }
    for (const word of ['Demo', card.key, A, `Demo [${A.slice(0, 8)}]`])
      expect(send(word)).toMatchObject({ entry: { key: card.key } })
  }
})
