// The relay table's T4b groups and their helpers (#786, core/master-relay.ts, core/board-slices.ts):
// Team, Devices, starts, body-gated moves; how a node names its own sessions in a bulk body and how
// the master reads its own; the devices as a node's page shows them.
import { expect, test } from 'bun:test'
import { devicesForNode, nodeSlicesView, nodesAnswerForNode, slicesOf } from '../../src/core/board-slices.ts'
import {
  agentsAnswerForNode,
  masterAgentsBody,
  masterBulkBody,
  masterCardBody,
  masterNodesBody,
  masterScheduleBody,
  masterThreadBody,
  nodeBulkBody,
  RELAY_MOVE_HEAD_MS,
  relayBodyMax,
  relayBodyWants,
  relayDevicesPath,
  relayMatch,
  relayOwnerTeam,
  relayTablePath,
  relayThreadsPath,
  relayTokened,
  threadsAnswerForNode,
} from '../../src/core/master-relay.ts'
import type { BoardDevice } from '../../src/core/payload.ts'
import { MAX_UPLOAD } from '../../src/core/upload-name.ts'

const never = () => false

test('Team, Devices and its forms, starts and their follow-ups are in the table; Move master role and focus are not', () => {
  for (const [m, p] of [
    ['GET', '/api/team'],
    ['GET', '/api/spend'],
    ['POST', '/api/team/send'],
    ['POST', '/api/team/draft/abc/send'],
    ['GET', '/api/team/unread'],
    ['POST', '/api/team/focus'],
    ['GET', '/api/nodes'],
    ['POST', '/api/nodes'],
    ['GET', '/api/nodes/setup'],
    ['POST', '/api/nodes/relay/setup'],
    ['POST', '/api/nodes/computer/setup'],
    ['GET', '/api/launch/options'],
    ['POST', '/api/launch'],
    ['POST', '/api/launch/l-1/dismiss'],
    ['POST', '/api/move'],
    ['POST', '/api/sleep'],
    ['POST', '/api/archive'],
    ['POST', '/api/schedule'],
  ] as const)
    expect([m, p, relayTablePath(m, p)]).toEqual([m, p, true])
  for (const [m, p] of [
    ['POST', '/api/nodes/handover'],
    ['GET', '/api/nodes/telegram'],
    ['POST', '/api/launch/l-1/focus'],
    ['POST', '/api/launcher'],
    ['GET', '/api/teams'],
  ] as const)
    expect([m, p, relayTablePath(m, p)]).toEqual([m, p, false])
  expect(relayMatch('POST', '/api/move', never)).toMatchObject({
    kind: 'table',
    entry: { when: 'device', headMs: RELAY_MOVE_HEAD_MS },
  })
  expect(RELAY_MOVE_HEAD_MS).toBe(30 * 60_000)
  for (const [m, p] of [
    ['GET', '/api/threads'],
    ['POST', '/api/sleep'],
    ['POST', '/api/archive'],
    ['POST', '/api/launch'],
  ] as const) {
    const matched = relayMatch(m, p, never)
    expect(matched?.kind === 'table' && matched.entry.headMs).toBeUndefined()
  }
  expect(relayMatch('POST', '/api/sleep', never)).toMatchObject({ kind: 'table', entry: { when: 'foreign' } })
})

test("a body-gated path goes up only for a move to another device or another machine's session", () => {
  expect(relayBodyWants('device', '/api/move', { targets: ['a'], device: 'atlas' }, 'ben')).toBe(true)
  expect(relayBodyWants('device', '/api/move', { targets: ['a'], device: 'local' }, 'ben')).toBe(false)
  // Another machine's session moved here: the master moves it.
  expect(relayBodyWants('device', '/api/move', { targets: ['@cleo:k1'], device: 'local' }, 'ben')).toBe(true)
  expect(relayBodyWants('device', '/api/move', { targets: ['@ben:k1'], device: 'local' }, 'ben')).toBe(false)
  expect(relayBodyWants('device', '/api/move', { targets: ['a'], profile: 'work' }, 'ben')).toBe(false)
  expect(relayBodyWants('device', '/api/move', { targets: ['@ben:k1'], profile: 'work' }, 'ben')).toBe(false)
  expect(relayBodyWants('device', '/api/move', { targets: ['@cleo:k1'], profile: 'work' }, 'ben')).toBe(true)
  expect(relayBodyWants('device', '/api/move', { targets: ['a', '@cleo:k1'], profile: 'work' }, 'ben')).toBe(true)
  expect(relayBodyWants('foreign', '/api/sleep', { targets: ['@cleo:k1'] }, 'ben')).toBe(true)
  expect(relayBodyWants('foreign', '/api/sleep', { targets: ['@ben:k1', 'p1'] }, 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/archive', { op: 'archive', keys: ['@cleo:k1'] }, 'ben')).toBe(true)
  expect(relayBodyWants('foreign', '/api/archive', { op: 'archive', targets: ['@cleo:k1'] }, 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/sleep', null, 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/sleep', ['@cleo:k1'], 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/schedule', { op: 'cancel', id: '@cleo:e1' }, 'ben')).toBe(true)
  expect(relayBodyWants('foreign', '/api/schedule', { op: 'cancel', id: '@ben:e1' }, 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/schedule', { op: 'cancel', id: 'e1' }, 'ben')).toBe(false)
  expect(relayBodyWants('foreign', '/api/schedule', { op: 'cancel-all', key: '@cleo:k1' }, 'ben')).toBe(true)
  expect(relayBodyWants('foreign', '/api/schedule', { op: 'cancel-all', key: '@ben:k1' }, 'ben')).toBe(false)
})

test("a card's tasks and files (#1573) go up only for another machine's session, and name the master's own bare", () => {
  for (const path of ['/api/todos', '/api/fs/stat', '/api/fs/preview', '/api/fs/html', '/api/fs/open']) {
    expect(relayMatch('POST', path, never)).toMatchObject({ kind: 'table', entry: { group: 'card', when: 'foreign' } })
    expect([path, relayBodyWants('foreign', path, { key: '@cleo:C:\\a b\\ю%.jsonl' }, 'ben')]).toEqual([path, true])
    for (const body of [{ key: '@ben:k1' }, { key: 'k1' }, { path: '/a' }, { key: 5 }, { targets: ['@cleo:k1'] }, null])
      expect([path, body, relayBodyWants('foreign', path, body, 'ben')]).toEqual([path, body, false])
  }
  // The board-wide setting of Settings, whatever else is beside it.
  expect(relayBodyWants('foreign', '/api/todos', { op: 'settings', mode: 'mine', key: '@cleo:k1' }, 'ben')).toBe(false)

  expect(masterCardBody({ key: '@atlas:k 1%', op: 'add' }, 'atlas')).toEqual({ key: 'k 1%', op: 'add' })
  expect(masterCardBody({ key: '@ben:k1', path: '~/a' }, 'atlas')).toEqual({ key: '@ben:k1', path: '~/a' })
  expect(masterCardBody({ path: '~/a' }, 'atlas')).toEqual({ path: '~/a' })
  expect(masterCardBody(null, 'atlas')).toBeNull()

  // The upload keeps its own limit; the rest have the relay's.
  expect(relayBodyMax('POST', '/api/upload')).toBe(MAX_UPLOAD)
  expect(relayBodyMax('POST', '/api/fs/preview')).toBeLessThan(MAX_UPLOAD)
  // The bytes by a path take the board's file token, never the ticket's frame nor an upload.
  for (const [path, takes] of [
    ['/api/fs/raw', true],
    ['/api/fs/download', true],
    ['/api/fs/html', false],
    ['/uploads/2026-01-01/a.png', false],
  ] as const)
    expect([path, relayTokened('GET', path)]).toEqual([path, takes])
})

test('a node names its own sessions by prefixed key and its own device by id; the master strips its own', () => {
  const own = (t: string) => ({ 'my session ☃ 100%': 'k-own', 'pane-3': 'pane-3' })[t] ?? null
  const sent = nodeBulkBody(
    '/api/move',
    { targets: ['my session ☃ 100%', '@cleo:k2', 'unknown', 'pane-3', 7], device: 'local', dryRun: true },
    'ben',
    own,
  )
  expect(sent).toEqual({
    targets: ['@ben:k-own', '@cleo:k2', 'unknown', '@ben:pane-3', 7],
    device: 'ben',
    dryRun: true,
  })
  expect(nodeBulkBody('/api/archive', { op: 'archive', keys: ['pane-3'] }, 'ben', own)).toEqual({
    op: 'archive',
    keys: ['@ben:pane-3'],
  })
  // The master: its own prefix goes, a move to its own id is a move to local; others stay.
  expect(masterBulkBody('/api/move', { targets: ['@atlas:k1', '@ben:k2', 'name'], device: 'atlas' }, 'atlas')).toEqual({
    targets: ['k1', '@ben:k2', 'name'],
    device: 'local',
  })
  expect(masterBulkBody('/api/sleep', { targets: ['@ben:k2'] }, 'atlas')).toEqual({ targets: ['@ben:k2'] })
  expect(masterBulkBody('/api/sleep', 'odd', 'atlas')).toBe('odd')
  expect(masterBulkBody('/api/threads', { targets: ['@atlas:k1'] }, 'atlas')).toEqual({ targets: ['@atlas:k1'] })
  expect(masterScheduleBody({ op: 'cancel', id: '@atlas:e1' }, 'atlas')).toEqual({ op: 'cancel', id: 'e1' })
  expect(masterScheduleBody({ op: 'cancel', id: '@ben:e1' }, 'atlas')).toEqual({ op: 'cancel', id: '@ben:e1' })
  expect(masterScheduleBody({ op: 'cancel-all', key: '@atlas:k1' }, 'atlas')).toEqual({ op: 'cancel-all', key: 'k1' })
  expect(masterScheduleBody({ op: 'cancel-all', key: '@ben:k1' }, 'atlas')).toEqual({
    op: 'cancel-all',
    key: '@ben:k1',
  })
})

test("threads between a node's page and the master (#1569): each names the sessions its own way", () => {
  expect(relayThreadsPath('/api/threads')).toBe(true)
  expect(relayThreadsPath('/api/threads/atlas-12')).toBe(true)
  for (const p of ['/api/threads/events', '/api/threads-settings', '/api/threads/atlas-12/x', '/api/time'])
    expect(relayThreadsPath(p)).toBe(false)

  const service = 'owner-service-0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
  // [on ben's page, on the master atlas]
  const names = [
    ['k1', '@ben:k1'],
    ['pane-w1:p2', '@ben:pane-w1:p2'],
    ['@atlas:C:\\Users\\Анна Мария 100%', 'C:\\Users\\Анна Мария 100%'],
    ['@cleo:k2', '@cleo:k2'],
    [service, service],
  ] as const
  for (const [page, master] of names) {
    expect(masterThreadBody({ op: 'new', title: 'k1', to: { key: page, name: 'N' } }, 'ben', 'atlas')).toEqual({
      op: 'new',
      title: 'k1',
      to: { key: master, name: 'N' },
    })
    expect(masterThreadBody({ op: 'set', assignee: { key: page } }, 'ben', 'atlas')).toEqual({
      op: 'set',
      assignee: { key: master },
    })
    const party = (key: string) => ({ kind: 'session', key, name: 'N' })
    const view = (key: string) => ({
      ok: true,
      rev: 3,
      // A thread's own key is no session's.
      head: { key: 'atlas-1', assignee: party(key), createdBy: { kind: 'owner' } },
      entries: [{ id: 'e1', by: party(key), text: '@atlas:k1', set: { assignee: party(key) } }],
      case: { sessions: [{ key, name: 'N', holds: true }] },
    })
    expect(threadsAnswerForNode(view(master), 'ben', 'atlas')).toEqual(view(page))
  }
  // Cleared, not a session, or not a body at all: as it came.
  for (const body of [{ op: 'set', assignee: null }, { op: 'post', text: 'x' }, { to: 'k1' }, null, 'odd'])
    expect(masterThreadBody(body, 'ben', 'atlas')).toEqual(body)
  expect(threadsAnswerForNode({ ok: false, error: 'x' }, 'ben', 'atlas')).toEqual({ ok: false, error: 'x' })
  // A master that knows no id of its own leaves its sessions' keys bare.
  expect(threadsAnswerForNode({ by: { kind: 'session', key: 'k9' } }, 'ben', '')).toEqual({
    by: { kind: 'session', key: 'k9' },
  })
})

test("Team's agent switches between a node's page and the master (#1579): each names the sessions its own way", () => {
  const service = 'owner-service-0f3c2a1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
  // [on ben's page, on the master atlas]
  for (const [page, master] of [
    ['k1', '@ben:k1'],
    ['pane-w1:p2', '@ben:pane-w1:p2'],
    ['@atlas:C:\\Users\\Анна Мария 100%', 'C:\\Users\\Анна Мария 100%'],
    ['@atlas:service-report', 'service-report'],
    ['@cleo:k2', '@cleo:k2'],
    [service, service],
  ] as const) {
    const bodies = (key: string) => [
      { master: { key, on: true } },
      { publishAlias: { key, name: 'Desk' } },
      { listener: { key, name: 'N' } },
    ]
    expect(bodies(page).map(b => masterAgentsBody(b, 'ben', 'atlas'))).toEqual(bodies(master))
    const view = (key: string) => ({
      off: false,
      listener: { key, name: 'N' },
      // A peer's id, a lane's and a service's own key are no card's.
      peers: { k1: { on: true, lanes: ['k1'] } },
      services: [{ key: 'service-report', name: 'Report', lane: 'k1' }],
      exposed: [{ code: 'desk', session: { key, name: 'N' }, lane: 'k1', reaches: ['k1'] }],
    })
    expect(agentsAnswerForNode(view(master), 'ben', 'atlas')).toEqual(view(page))
  }
  // No session in it, or not a body at all: as it came.
  for (const body of [{ off: true }, { listener: null }, { peer: 'k1', on: true }, { master: 'k1' }, null, 'odd'])
    expect(masterAgentsBody(body, 'ben', 'atlas')).toEqual(body)
  for (const answer of [{ ok: false, error: 'session' }, { listener: null, peers: {} }, null, 'odd'])
    expect(agentsAnswerForNode(answer, 'ben', 'atlas')).toEqual(answer)
  // A master that knows no id of its own leaves its sessions' keys bare.
  expect(agentsAnswerForNode({ listener: { key: 'k9' } }, 'ben', '')).toEqual({ listener: { key: 'k9' } })
})

test("Team for a relayed owner: all of it but the passkey's window and its list's changes; Devices' paths", () => {
  expect(relayOwnerTeam('GET', '/api/team')).toBe(true)
  expect(relayOwnerTeam('POST', '/api/team/trust')).toBe(true)
  expect(relayOwnerTeam('POST', '/api/team/agents')).toBe(true)
  expect(relayOwnerTeam('GET', '/api/team/confirm')).toBe(true)
  expect(relayOwnerTeam('GET', '/api/team/passkeys')).toBe(true)
  expect(relayOwnerTeam('POST', '/api/team/passkeys')).toBe(false)
  expect(relayOwnerTeam('GET', '/api/team/confirm/abc')).toBe(false)
  expect(relayOwnerTeam('POST', '/api/team/confirm/abc')).toBe(false)
  expect(relayOwnerTeam('GET', '/api/threads')).toBe(false)
  expect(relayDevicesPath('/api/nodes')).toBe(true)
  expect(relayDevicesPath('/api/nodes/computer/setup')).toBe(true)
  expect(relayDevicesPath('/api/nodes/handover')).toBe(false)
})

const dev = (id: string, more: Partial<BoardDevice> = {}): BoardDevice => ({
  id,
  title: id,
  kind: id === 'local' ? null : 'ssh',
  link: id === 'local' ? null : { state: 'online', since: 1, heardAt: 2 },
  status: null,
  sameCommit: null,
  payloadAt: null,
  paused: false,
  drain: false,
  maxSessions: null,
  minFreeMemMb: null,
  maxLoad: null,
  ...more,
})

test("a node's page: this computer is the row with no link, the master named by its id", () => {
  const devices = [
    dev('local', { selfId: 'atlas', title: 'Atlas desk' }),
    dev('ben', { held: 2, updateWaits: { turns: 1, names: ['docs'], starts: 0 } }),
    dev('cleo'),
  ]
  const mine = devicesForNode(devices, 'ben', true)
  expect(mine?.map(d => d.id)).toEqual(['atlas', 'local', 'cleo'])
  expect(mine?.[0]).toMatchObject({ title: 'Atlas desk', kind: 'ssh', link: { state: 'online' } })
  expect(mine?.[0]?.selfId).toBeUndefined()
  expect(mine?.[1]).toMatchObject({ id: 'local', kind: null, link: null, selfId: 'ben' })
  expect(mine?.[1]?.held).toBeUndefined()
  expect(mine?.[1]?.updateWaits).toBeUndefined()
  expect(mine?.[2]).toBe(devices[2] as BoardDevice)
  expect(devicesForNode(devices, 'ben', false)?.[0]?.link?.state).toBe('offline')
  // The master does not list this node, or names no id of its own: none.
  expect(devicesForNode(devices, 'dana', true)).toBeNull()
  expect(devicesForNode([dev('local'), dev('ben')], 'ben', true)).toBeNull()
})

test("a node's page while its master is away: no other machine is online, each as last heard (#1578)", () => {
  const link = (state: string, more = {}) => ({ link: { state, since: 1000, heardAt: 60_000, ...more } })
  const devices = [
    dev('local', { selfId: 'atlas' }),
    dev('ben', link('online') as Partial<BoardDevice>),
    dev('cleo', link('online') as Partial<BoardDevice>),
    dev('dana', link('connecting', { heardAt: null }) as Partial<BoardDevice>),
    dev('Эва 100%', link('refused', { reason: 'token' }) as Partial<BoardDevice>),
  ]
  const away = devicesForNode(devices, 'ben', false)
  // How long: from when it was last heard, not from when it had come online.
  expect(away?.map(d => d.link)).toEqual([
    { state: 'offline', since: 60_000, heardAt: 60_000 },
    null,
    { state: 'offline', since: 60_000, heardAt: 60_000 },
    { state: 'offline', since: 1000, heardAt: null },
    { state: 'refused', since: 1000, heardAt: 60_000, reason: 'token' },
  ] as unknown as BoardDevice['link'][])
  // The master there: each as it says.
  expect(devicesForNode(devices, 'ben', true)?.slice(2)).toEqual(devices.slice(2))
})

test("the master's row in a node's payload: heard when it last gave its list, its stream up or not (#1613)", () => {
  const slices = slicesOf({ devices: [dev('local', { selfId: 'atlas' }), dev('ben')] } as never)
  const rowOf = (online: boolean, heardAt: number | null) =>
    nodeSlicesView(slices, { self: 'ben', ownTeam: false, ownDevices: false, online, heardAt }).devices?.[0]?.link
  expect(rowOf(true, 60_123)).toEqual({ state: 'online', since: 60_123, heardAt: 60_123 })
  expect(rowOf(false, 60_123)).toEqual({ state: 'offline', since: 60_123, heardAt: 60_123 })
  expect(rowOf(true, null)?.heardAt).toBeGreaterThan(Date.now() - 5000)
})

test("the slices in a node's payload: Team's numbers unless it runs its own, devices unless it is a master too", () => {
  const slices = slicesOf({
    teamRev: 4,
    teamUnread: 2,
    teamWaiting: 1,
    devices: [dev('local', { selfId: 'atlas' }), dev('ben')],
  } as never)
  // What waits for the passkey stays on the master's screen.
  expect('teamWaiting' in slices).toBe(false)
  const plain = nodeSlicesView(slices, { self: 'ben', ownTeam: false, ownDevices: false, online: true })
  expect(plain).toMatchObject({ teamRev: 4, teamUnread: 2, relayedDevices: { master: 'atlas' } })
  expect(plain.devices?.map(d => d.id)).toEqual(['atlas', 'local'])
  const own = nodeSlicesView(slices, { self: 'ben', ownTeam: true, ownDevices: true, online: true })
  expect(own).toEqual({})
  // A master that gave none of them: nothing added.
  expect(nodeSlicesView({}, { self: 'ben', ownTeam: false, ownDevices: false, online: true })).toEqual({})
})

test('the machine marker (#789): a node’s page draws its master’s beside its devices, never its own', () => {
  const marker = { style: 'stripe', position: 'top', size: 'small' } as const
  const slices = slicesOf({ devices: [dev('local', { selfId: 'atlas' }), dev('ben')], deviceMarker: marker } as never)
  expect(slices.deviceMarker).toEqual(marker)
  expect(nodeSlicesView(slices, { self: 'ben', ownTeam: false, ownDevices: false, online: true }).deviceMarker).toEqual(
    marker,
  )
  // A node that is a master itself keeps its own devices and its own marker.
  expect(nodeSlicesView(slices, { self: 'ben', ownTeam: false, ownDevices: true, online: true })).toEqual({})
  // A master that does not list this node: no devices, no marker.
  expect(
    'deviceMarker' in nodeSlicesView(slices, { self: 'cleo', ownTeam: true, ownDevices: false, online: true }),
  ).toBe(false)
  // None given, or one that is not a marker: none taken.
  expect('deviceMarker' in slicesOf({ devices: [dev('local', { selfId: 'atlas' })] } as never)).toBe(false)
  expect('deviceMarker' in slicesOf({ deviceMarker: { style: 'ribbon' } } as never)).toBe(false)
  // The marker op goes to the master as it is: it names no device.
  expect(masterNodesBody({ op: 'marker', marker }, 'ben', 'atlas')).toEqual({ op: 'marker', marker })
})

test("Devices from a node's page: its ids read the master's way, the answer in the node's terms", () => {
  // The node (ben) names itself local and the master (atlas) by its id.
  expect(masterNodesBody({ op: 'set', id: 'local', title: 'Ben desk' }, 'ben', 'atlas')).toEqual({
    op: 'set',
    id: 'ben',
    title: 'Ben desk',
  })
  expect(masterNodesBody({ op: 'set', id: 'atlas', color: 'green' }, 'ben', 'atlas')).toEqual({
    op: 'set',
    id: 'local',
    color: 'green',
  })
  expect(masterNodesBody({ op: 'set', id: 'cleo', paused: true }, 'ben', 'atlas')).toEqual({
    op: 'set',
    id: 'cleo',
    paused: true,
  })
  expect(masterNodesBody({ op: 'order', ids: ['cleo', 'local', 'atlas'] }, 'ben', 'atlas')).toEqual({
    op: 'order',
    ids: ['cleo', 'ben', 'local'],
  })
  expect(masterNodesBody({ op: 'whenFull', whenFull: 'local' }, 'ben', 'atlas')).toEqual({
    op: 'whenFull',
    whenFull: 'local',
  })
  expect(masterNodesBody(null, 'ben', 'atlas')).toBeNull()

  const answer = nodesAnswerForNode(
    {
      devices: [dev('local', { selfId: 'atlas' }), dev('ben'), dev('cleo')],
      settings: {
        whenFull: 'local',
        defaults: { local: { maxSessions: 9 }, ben: { maxSessions: 3 } },
        hosts: { ben: { host: 'h', sshPort: 22 } },
        noToken: ['cleo', 'ben'],
        next: 'ben',
      },
    },
    'ben',
    'atlas',
  ) as { master: string; devices: BoardDevice[]; settings: unknown }
  expect(answer.master).toBe('atlas')
  expect(answer.devices.map((d: BoardDevice) => d.id)).toEqual(['atlas', 'local', 'cleo'])
  expect(answer.settings).toEqual({
    whenFull: 'local',
    defaults: { atlas: { maxSessions: 9 }, local: { maxSessions: 3 } },
    hosts: { local: { host: 'h', sshPort: 22 } },
    noToken: ['cleo', 'local'],
    next: 'local',
  })
  expect('ownUpdate' in answer).toBe(false)
  // How the master's update of this node stands (#1400): beside the rows, not in its own.
  const update = { state: 'failed', commit: 'c'.repeat(40), error: 'install', at: 5 } as const
  const updating = nodesAnswerForNode(
    { devices: [dev('local', { selfId: 'atlas' }), dev('ben', { update }), dev('cleo')] },
    'ben',
    'atlas',
  ) as { devices: BoardDevice[]; ownUpdate: unknown }
  expect(updating.ownUpdate).toEqual(update)
  expect(updating.devices.some(d => 'update' in d)).toBe(false)
  expect(nodesAnswerForNode({ ok: true }, 'ben', 'atlas')).toEqual({ ok: true, master: 'atlas' })
  expect(nodesAnswerForNode('odd', 'ben', 'atlas')).toBe('odd')
})
