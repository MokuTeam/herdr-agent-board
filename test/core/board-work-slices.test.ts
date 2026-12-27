// The other machines' starts and schedule entries on a node's page (#1574, core/board-slices.ts): the
// master names them for the asking node as its cards are named (#904), the node takes them only with a
// machine on each, so none goes back up to the master as the node's own. On main the slices carried
// neither. And an answer without them, or an older node's reading of one with them, is as it was.
import { expect, test } from 'bun:test'
import {
  boardSlicesOf,
  launchesForNode,
  nodeSlicesView,
  schedulesForNode,
  slicesOf,
  withNodeMasters,
  withNodeWork,
  withTeamMasters,
} from '../../src/core/board-slices.ts'
import { relayedChange, relayMatch } from '../../src/core/master-relay.ts'
import { nodePart } from '../../src/core/node-items.ts'
import { keyForNode, nodeKey } from '../../src/core/nodes.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import type { Item, LaunchView } from '../../src/core/types.ts'

const CLAUDE = '5d0c6a1e-1111-4222-8333-000000000001'
const PANE = 'pane-w1:p2'
const WINDOWS = 'C:\\Users\\Анна Мария 100%\\session 1.jsonl'

const start = (id: string, over: Partial<LaunchView> = {}): LaunchView => ({
  id,
  resume: null,
  fork: null,
  name: 'atlas',
  cwd: '/srv/work/atlas',
  category: 'atlas',
  workspace: 'atlas',
  workspaceId: null,
  state: 'starting',
  step: 'agent',
  error: '',
  kind: '',
  pane: null,
  key: null,
  startedAt: 5,
  doneAt: null,
  message: 'go',
  worktree: null,
  newWorkspace: false,
  parent: null,
  ...over,
})
const entry = (id: string, key: string, over: Partial<ScheduleEntry> = {}): ScheduleEntry => ({
  id,
  key,
  text: 'look at the queue',
  next: 10,
  ...over,
})
const view = { self: 'mac', ownTeam: false, ownDevices: false, online: true }

test("a session's key as a node's page has it: its own bare, the master's under its id, another's as it is", () => {
  for (const key of [CLAUDE, PANE, WINDOWS]) {
    expect(keyForNode(key, 'mac', 'desk')).toBe(`@desk:${key}`)
    expect(keyForNode(nodeKey('mac', key), 'mac', 'desk')).toBe(key)
    expect(keyForNode(nodeKey('win-laptop', key), 'mac', 'desk')).toBe(`@win-laptop:${key}`)
    // A master that knows no id of its own, or the node's by mistake: nothing to name it by.
    expect(keyForNode(key, 'mac', '')).toBeNull()
    expect(keyForNode(key, 'mac', 'mac')).toBeNull()
  }
})

test("the starts for a node's page: the master's by their own id, its devices as that page has them, the node's own left out", () => {
  const queued = start('ab12cd34', {
    state: 'queued',
    step: 'placing',
    parent: CLAUDE,
    place: {
      wait: { device: 'mac', kind: 'sessions', busy: 3, max: 3 },
      turned: [
        { device: 'local', error: 'full' },
        { device: 'win-laptop', error: 'repo' },
      ],
    },
  })
  const refused = start('ab12cd35', {
    state: 'failed',
    parent: nodeKey('mac', PANE),
    place: {
      refuse: { kind: 'pinned-away', pin: { device: 'mac' }, origin: 'local', home: { kind: 'name', name: 'local' } },
    },
  })
  const theirs = start(nodeKey('win-laptop', CLAUDE), { device: 'win-laptop', asked: 'ab12cd36' })
  const own = start(nodeKey('mac', CLAUDE), { device: 'mac' })
  const got = launchesForNode([queued, refused, own, theirs], 'mac', 'desk')
  expect(got).toEqual([
    {
      ...queued,
      device: 'desk',
      parent: `@desk:${CLAUDE}`,
      place: {
        wait: { device: 'local', kind: 'sessions', busy: 3, max: 3 },
        turned: [
          { device: 'desk', error: 'full' },
          { device: 'win-laptop', error: 'repo' },
        ],
      },
    },
    {
      ...refused,
      device: 'desk',
      parent: PANE,
      // Only the devices are renamed: a branch or a folder called "local" keeps its name.
      place: {
        refuse: {
          kind: 'pinned-away',
          pin: { device: 'local' },
          origin: 'desk',
          home: { kind: 'name', name: 'local' },
        },
      },
    },
    theirs,
  ])
  expect(launchesForNode([queued, theirs], 'mac', '')).toEqual([theirs])
  // The master's own list is left as it was.
  expect(queued.place?.wait?.device).toBe('mac')
})

test("the schedule for a node's page: each entry by the id its cancel takes, those held for the node's sessions by their own keys", () => {
  const mine = entry('aaa111', CLAUDE, { from: { key: WINDOWS, name: 'Анна' } })
  const held = entry('aaa222', nodeKey('mac', PANE), {
    why: 'node-offline',
    movedFrom: { key: nodeKey('mac', CLAUDE), name: 'ben' },
  })
  const theirs = entry(nodeKey('win-laptop', 'bbb111'), nodeKey('win-laptop', WINDOWS), { device: 'win-laptop' })
  const own = entry(nodeKey('mac', 'ccc111'), nodeKey('mac', CLAUDE), { device: 'mac' })
  expect(schedulesForNode([mine, held, theirs, own], 'mac', 'desk')).toEqual([
    {
      ...mine,
      id: '@desk:aaa111',
      key: `@desk:${CLAUDE}`,
      from: { key: `@desk:${WINDOWS}`, name: 'Анна' },
      device: 'desk',
    },
    { ...held, id: '@desk:aaa222', key: PANE, movedFrom: { key: CLAUDE, name: 'ben' }, device: 'desk' },
    theirs,
  ])
  expect(schedulesForNode([mine, held, theirs, own], 'win-laptop', 'desk').map(e => [e.id, e.key])).toEqual([
    ['@desk:aaa111', `@desk:${CLAUDE}`],
    ['@desk:aaa222', `@mac:${PANE}`],
    ['@mac:ccc111', `@mac:${CLAUDE}`],
  ])
  expect(schedulesForNode([mine, theirs], 'mac', '')).toEqual([theirs])
})

test('they cross the link whole or not at all, beside the node’s own only on a node that is no master itself', () => {
  const work = { launches: [start('ab12cd34')], schedules: [entry('aaa111', CLAUDE)] }
  const slices = withNodeWork({}, work, 'mac', 'desk')
  const read = boardSlicesOf(JSON.parse(JSON.stringify({ ok: true, slices })))
  expect(read).toEqual(slices)
  expect(nodeSlicesView(slices, view)).toEqual(slices as never)
  expect(nodeSlicesView(slices, { ...view, ownDevices: true })).toEqual({})
  // An idle master says its schedule is empty, and the node's page gets no field for it; an older master's reads as it did.
  const idle = withNodeWork({}, { launches: [], schedules: [] }, 'mac', 'desk')
  expect(idle).toEqual({ schedules: [] })
  expect(boardSlicesOf({ ok: true, slices: idle })).toEqual({})
  expect(boardSlicesOf({ ok: true, slices: {} })).toEqual({})
  // An older node takes the fields it knows (slicesOf and its own): none of these.
  expect(slicesOf(slices as never)).toEqual({})
  // A row with no machine would go back up as the node's own.
  for (const bad of ['x', [start('ab12cd34')], [start('ab12cd34', { device: 'desk' }), null], [{ device: 'desk' }]]) {
    expect(boardSlicesOf({ ok: true, slices: { launches: bad, schedules: bad } })).toEqual({})
  }
})

test("what a node's page shows of the others stays out of the part its master takes from it", () => {
  const launches = launchesForNode([start('ab12cd34')], 'mac', 'desk')
  const schedules = schedulesForNode([entry('aaa111', nodeKey('mac', CLAUDE))], 'mac', 'desk')
  const own = { launch: start(CLAUDE, { asked: 'ab12cd35' }), entry: entry('ccc111', CLAUDE) }
  const part = nodePart(
    JSON.parse(
      JSON.stringify({ items: [], launches: [own.launch, ...launches], schedules: [own.entry, ...schedules] }),
    ),
    'mac',
  )
  // The master's id of the node's own start comes back with it: a page that asked for it drops its own card.
  expect(part?.launches.map(l => [l.id, l.asked])).toEqual([[nodeKey('mac', CLAUDE), 'ab12cd35']])
  expect(part?.schedules.map(e => e.id)).toEqual(['@mac:ccc111'])
})

test("the buttons of another machine's start go up the relay; any other launch path of it, or one of this board's own nodes, does not", () => {
  const id = encodeURIComponent(nodeKey('win-laptop', CLAUDE))
  const none = (): boolean => false
  for (const what of ['dismiss', 'trust', 'close'])
    expect(relayMatch('POST', `/api/launch/${id}/${what}`, none)).toEqual({ kind: 'keyed', device: 'win-laptop' })
  expect(relayMatch('POST', `/api/launch/${id}/focus`, none)).toBeNull()
  expect(relayMatch('GET', `/api/launch/${id}/dismiss`, none)).toBeNull()
  expect(relayMatch('POST', `/api/launch/${id}/dismiss`, d => d === 'win-laptop')).toBeNull()
  // The master's own go by their id, as before.
  expect(relayMatch('POST', '/api/launch/ab12cd34/dismiss', none)).toMatchObject({ kind: 'table' })
  // A write that changes what the page shows asks the master for its parts again at once.
  for (const path of [
    '/api/decisions',
    '/api/schedule',
    '/api/team/agents',
    '/api/launch',
    `/api/launch/${id}/dismiss`,
    '/api/todos',
    '/api/secret/0123456789ab',
    // A thread write (#1680), so a node's page shows it at once.
    '/api/threads',
    '/api/threads/atlas-1',
  ])
    expect(relayedChange(path)).toBe(true)
  for (const path of ['/api/threads-settings', '/api/launches', '/api/session/x/message'])
    expect(relayedChange(path)).toBe(false)
})

test("a node's own cards show the marks its master has of them in Team (#1579), and only theirs", () => {
  const card = (key: string, over: Partial<Item> = {}): Item => ({ key, name: 'atlas', ...over }) as Item
  const marked = { teamMaster: true } as const
  const onMaster = [
    card(CLAUDE, marked),
    card(nodeKey('mac', PANE), marked),
    card(nodeKey('mac', WINDOWS)),
    card(nodeKey('win-laptop', CLAUDE), marked),
  ]
  const answer = { ok: true, slices: withNodeMasters({}, onMaster, 'mac') }
  const { teamMasters } = nodeSlicesView(boardSlicesOf(answer) ?? {}, view)
  expect(teamMasters).toEqual([PANE])
  // Its own mark of a project's master is not Team's: the card shows Team's, as on the master's page.
  const own = [
    card(PANE),
    card(WINDOWS, { ...marked, projectMaster: true }),
    card('@tab:k1', { ...marked, device: 'tab' }),
  ]
  expect(withTeamMasters(own, teamMasters ?? [])).toEqual([
    card(PANE, marked),
    card(WINDOWS, { projectMaster: true }),
    card('@tab:k1', { ...marked, device: 'tab' }),
  ])
  // None marked is an answer too: the last mark comes off.
  expect(boardSlicesOf({ ok: true, slices: withNodeMasters({}, [], 'mac') })).toEqual({ teamMasters: [] })
  // A node with a Team of its own keeps its own marks. An older master, or one with Team off, says nothing.
  expect(nodeSlicesView({ teamMasters: [PANE] }, { ...view, ownTeam: true })).toEqual({})
  for (const odd of [undefined, null, 'k1', [1], { 0: 'k1' }])
    expect(boardSlicesOf({ ok: true, slices: { teamMasters: odd } })).toEqual({})
})
