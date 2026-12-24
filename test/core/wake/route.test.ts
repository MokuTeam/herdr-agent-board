// Ported from herdr-wake/test/route.test.mjs: the Telegram router's choice of pane and its prompt.
import { describe, expect, test } from 'bun:test'
import { formatPrompt, localPane, resolve, resolveAll } from '../../../src/core/wake/route.ts'
import { asciiKey, tabKeys } from '../../../src/core/wake/topics.ts'

type Snapshot = Parameters<typeof resolve>[1]

// Two workspaces: "Billing" with tabs 1 and "hotfix", and a Cyrillic one.
const snap: Snapshot = {
  workspaces: [
    { workspace_id: 'w1', label: 'Billing' },
    { workspace_id: 'w2', label: 'Счета монитор (2)' },
  ],
  tabs: [
    { tab_id: 'w1:t2', workspace_id: 'w1', label: 'hotfix', number: 2 },
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1 },
    { tab_id: 'w2:t1', workspace_id: 'w2', label: '1', number: 1 },
  ],
  panes: [
    { pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', terminal_title_stripped: 'Billing-master' },
    { pane_id: 'w1:p2', tab_id: 'w1:t1' },
    { pane_id: 'w1:p3', tab_id: 'w1:t2' },
    { pane_id: 'w2:p1', tab_id: 'w2:t1' },
  ],
  agents: [{ pane_id: 'w1:p1', state_change_seq: 10 }],
}

test('routing keys follow the claude-tg launcher', () => {
  const keys = tabKeys(snap)
  expect(keys.get('topic:Billing')).toEqual(['w1:t1'])
  expect(keys.get('topic:Billing / hotfix')).toEqual(['w1:t2'])
  expect(keys.get('topic:  (2)')).toEqual(['w2:t1']) // non-ASCII stripped like claude-tg does, inner spaces stay
  expect(asciiKey('topic:Счета монитор')).toBe('topic:')
})

test('a running Claude in the tab wins', () => {
  expect(resolve({ key: 'topic:Billing' }, snap, {}, 'PC')).toStrictEqual({ pane: 'w1:p1', title: 'Billing-master' })
})

test('a stopped session is resumed in its pane', () => {
  const known = { 'w1:p3': { session: 'abc', title: 'Hotfix' } }
  expect(resolve({ key: 'topic:Billing / hotfix' }, snap, known, 'PC')).toStrictEqual({
    pane: 'w1:p3',
    session: 'abc',
    title: 'Hotfix',
  })
})

test('the server pane hint comes first, but only from this machine', () => {
  const known = { 'w2:p1': { session: 'xyz', title: 'Monitor' } }
  expect(resolve({ key: 'topic:other', pane: 'PC:w2:p1' }, snap, known, 'pc')?.pane).toBe('w2:p1')
  expect(resolve({ key: 'topic:other', pane: 'LAPTOP2:w2:p1' }, snap, known, 'pc')).toBeNull()
})

test('a key that is a working directory finds the pane in it', () => {
  const s: Snapshot = {
    ...snap,
    panes: [
      ...snap.panes,
      { pane_id: 'w2:p2', tab_id: 'w2:t1', cwd: 'C:\\Work\\Acme\\', agent: 'claude', terminal_title_stripped: 'acme' },
    ],
  }
  expect(resolve({ key: 'C:/Work/Acme' }, s, {}, 'PC')?.pane).toBe('w2:p2')
  expect(resolve({ key: '/home/me/proj' }, s, {}, 'PC')).toBeNull()
})

describe('#158: a topic key that fits several workspaces', () => {
  const two: Snapshot = {
    workspaces: [
      { workspace_id: 'w1', label: 'Счета 2' },
      { workspace_id: 'w2', label: 'Расчёты 2' },
    ],
    tabs: [
      { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1 },
      { tab_id: 'w2:t1', workspace_id: 'w2', label: '1', number: 1 },
    ],
    panes: [
      { pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', terminal_title_stripped: 'Bills', cwd: '/work/a' },
      { pane_id: 'w2:p1', tab_id: 'w2:t1', agent: 'claude', terminal_title_stripped: 'Payroll', cwd: '/work/a' },
    ],
    agents: [
      { pane_id: 'w1:p1', state_change_seq: 10 },
      { pane_id: 'w2:p1', state_change_seq: 20 },
    ],
  }
  const key = 'topic: 2'
  const nobody = { target: null, shared: ['Счета 2', 'Расчёты 2'] }
  const without = (pane: string, agent?: string): Snapshot => ({
    ...two,
    panes: (two.panes as { pane_id: string; agent?: string }[]).map(({ agent: was, ...p }) => {
      const now = p.pane_id === pane ? agent : was
      return { ...p, ...(now && { agent: now }) }
    }),
  })
  const asleep = { session: 'abc', title: 'Bills' }

  test('running in both, or asleep in one: neither is picked, connected or not', () => {
    expect(resolveAll([{ key }], two, {}, 'PC')).toEqual(nobody)
    expect(resolveAll([{ key, live_panes: ['PC:w2:p1'] }], two, {}, 'PC')).toEqual(nobody)
    expect(resolveAll([{ key }], without('w1:p1'), { 'w1:p1': asleep }, 'PC')).toEqual(nobody)
  })

  test('a sleeper whose pane was closed counts, its workspace open or gone', () => {
    const freed = { pane: 'w1:p9', topic: key, workspace: 'w1', workspaceLabel: 'Счета 2' }
    const known = { abc: { ...asleep, freed } }
    expect(resolveAll([{ key }], without('w1:p1'), known, 'PC').shared).toEqual(['Расчёты 2', 'Счета 2'])
    const gone: Snapshot = {
      ...two,
      workspaces: two.workspaces.slice(1),
      tabs: two.tabs.slice(1),
      panes: two.panes.slice(1),
    }
    expect(resolveAll([{ key }], gone, known, 'PC').shared).toEqual(['Расчёты 2', 'Счета 2'])
  })

  test('two workspaces of one name share a key too', () => {
    const same: Snapshot = { ...two, workspaces: two.workspaces.map(w => ({ ...w, label: 'Billing' })) }
    expect(resolveAll([{ key: 'topic:Billing' }], same, {}, 'PC')).toEqual({
      target: null,
      shared: ['Billing', 'Billing'],
    })
  })

  test('a reply goes to the session it answers, running or asleep', () => {
    const reply = { key, pane: 'PC:w1:p1', live_panes: ['PC:w2:p1'] }
    expect(resolveAll([reply, reply], two, {}, 'PC')).toEqual({ target: { pane: 'w1:p1', title: 'Bills' }, shared: [] })
    expect(resolveAll([reply], without('w1:p1'), { 'w1:p1': asleep }, 'PC')).toEqual({
      target: { pane: 'w1:p1', session: 'abc', title: 'Bills' },
      shared: [],
    })
  })

  test('replies to two sessions handed out together, or to a pane with no session: nobody', () => {
    expect(
      resolveAll(
        [
          { key, pane: 'PC:w1:p1' },
          { key, pane: 'PC:w2:p1' },
        ],
        two,
        {},
        'PC',
      ),
    ).toEqual(nobody)
    expect(resolveAll([{ key, pane: 'PC:w1:p1' }, { key }], two, {}, 'PC')).toEqual(nobody)
    expect(resolveAll([{ key, pane: 'PC:w9:p9' }], two, {}, 'PC')).toEqual(nobody)
  })

  test('only sessions a message can go to count: a shell or a Codex in the other workspace does not', () => {
    const payroll = { target: { pane: 'w2:p1', title: 'Payroll' }, shared: [] }
    expect(resolveAll([{ key }], without('w1:p1'), {}, 'PC')).toEqual(payroll)
    expect(resolveAll([{ key }], without('w1:p1', 'codex'), { 'w1:p1': asleep }, 'PC')).toEqual(payroll)
  })

  test('a folder key is the folder in any workspace: the last active one, as before', () => {
    expect(resolveAll([{ key: '/work/a' }], two, {}, 'PC')).toEqual({
      target: { pane: 'w2:p1', title: 'Payroll' },
      shared: [],
    })
  })
})

test('nothing to deliver to', () => {
  expect(resolve({ key: 'topic:Billing / hotfix' }, snap, {}, 'PC')).toBeNull()
  expect(resolve({ key: 'unknown' }, snap, {}, 'PC')).toBeNull()
})

test('pane hints', () => {
  expect(localPane('w1:p2', 'PC')).toBe('w1:p2')
  expect(localPane('PC:w1:p2', 'pc')).toBe('w1:p2')
  expect(localPane('PC:', 'PC')).toBe('PC:') // "PC:" alone has one colon: treated as a bare id that matches no pane
  expect(localPane('OTHER:w1:p2', 'PC')).toBeNull()
  expect(localPane('', 'PC')).toBeNull()
})

test('prompt format', () => {
  const now = Date.parse('2026-10-13T20:00:00Z')
  const items = [
    { key: 'topic:Billing', meta: { message_id: '5' }, queued_at: '2026-10-13T19:59:30Z', text: 'hello' },
    {
      key: 'topic:Billing',
      meta: { message_id: '6', file_id: 'AgAC-1', file_kind: 'photo', in_reply_to: 'did you "check"?' },
      queued_at: '2026-10-13T19:50:00Z',
      text: '(photo attached)',
    },
  ]
  expect(formatPrompt(items, now)).toBe(
    '[telegram message_id=5]\nhello\n\n' +
      '[telegram message_id=6 file_id=AgAC-1 file_kind=photo in_reply_to="did you \\"check\\"?" queued_at=2026-10-13T19:50:00Z]\n(photo attached)',
  )
})

test('#204: a sleeper whose pane was closed is found by the topic it slept in, or by its old pane as a hint', () => {
  const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const asleep = { session: SID, title: 'Invoices', freed: { pane: 'w1:p7', topic: 'topic:Billing / invoices' } }
  const known = { [SID]: asleep }
  const target = { pane: SID, session: SID, title: 'Invoices' }
  expect(resolve({ key: 'topic:Billing / invoices' }, snap, known, 'PC')).toStrictEqual(target)
  expect(resolve({ key: 'topic:Other', pane: 'PC:w1:p7' }, snap, known, 'PC')).toStrictEqual(target)
  // Its old pane's id is another pane's now (herdr started over): that pane, not the sleeper.
  expect(
    resolve(
      { key: 'topic:Other', pane: 'PC:w1:p3' },
      snap,
      { [SID]: { ...asleep, freed: { ...asleep.freed, pane: 'w1:p3' } } },
      'PC',
    ),
  ).toBeNull()
  // A running Claude in the topic's tab still wins.
  expect(
    resolve(
      { key: 'topic:Billing' },
      snap,
      { [SID]: { ...asleep, freed: { ...asleep.freed, topic: 'topic:Billing' } } },
      'PC',
    ),
  ).toStrictEqual({ pane: 'w1:p1', title: 'Billing-master' })
  expect(resolve({ key: 'topic:Billing / elsewhere' }, snap, known, 'PC')).toBeNull()
})
