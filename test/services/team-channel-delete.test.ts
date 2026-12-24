// Channel delete and leave (#854) over the real hub (test/hub/harness.ts):
// - Creator deletes a channel: local channel, messages, reactions, drafts, switches and read mark
//   are purged; members receive one signed notice and move their copy to a read-only, recoverable
//   archive without erasing messages.
// - Member leaves a channel: local copy removed, active members receive a signed leave notice and
//   remove the leaver from membership; creator cannot leave.
// - Older boards ignore the notice (relayed by the hub, rejected as unknown body field).
// - A board too old to read the notice (no `reactions` in its caps) is not sent one (#856).
// - The creator's board remembers a channel it deleted: a late post does not start it again (#856).
// - A board remembers a channel it left, or whose archived copy it removed (#1422): a late post does
//   not start it again, whoever sent it; a post of a member whose board knew of the leaving does (this
//   board was added again), and so does its starter sharing the thread again. What comes on a connect
//   before the hub says who knew waits for that, and is taken in the order it came.
// - Peers cannot delete a channel they did not start (local refusal and inbound auth drop).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { addOwnerService, authenticateOwnerService, setAttachmentGrant } from '../../src/adapters/owner-services.ts'
import { stateDir, teamAuditFile } from '../../src/adapters/paths.ts'
import { readReads } from '../../src/adapters/team-reads.ts'
import {
  changeAgents,
  changePins,
  keepJoinedKey,
  readAgents,
  readChannelNotices,
  readDrafts,
  readInbox,
  readOutbox,
  readReactions,
  readThreads,
} from '../../src/adapters/team-store.ts'
import {
  type Envelope,
  generateKey,
  type KeyPair,
  type Message,
  openEnvelope,
  type WorkBody,
} from '../../src/core/team.ts'
import { createTeam, type InboundEvent, type TeamService, type WorkHooks } from '../../src/services/team-hub.ts'
import { createTeamNotify, type TeamNotify } from '../../src/services/team-notify.ts'
import { createTeamRouter, type NoticeSchedule, type RouterItem } from '../../src/services/team-router.ts'
import { ackOf, type Client, type Harness, msgOf, question, startHarness } from '../hub/harness.ts'
import { isolatedHome } from '../support/env.ts'
import { until } from '../support/team-service.ts'

let h: Harness
let svc: TeamService | null = null
beforeEach(async () => {
  h = await startHarness()
})
afterEach(() => {
  svc?.stop()
  svc = null
  h.stop()
})

const CAPS = ['threads', 'channels', 'replies', 'reactions']
const LANES = [{ id: 'acme', title: 'Acme', color: 'blue', paths: [] }]

async function nextMsg(c: Client): Promise<Message> {
  const f = await c.take('deliver', 4000)
  return msgOf((f as { env: Envelope }).env)
}

function readAudits(): Array<{ action: string; peer: string | null; [k: string]: unknown }> {
  return readFileSync(teamAuditFile(), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as { action: string; peer: string | null; [k: string]: unknown })
}

async function setupBoards(caraCaps: string[] = CAPS, work?: WorkHooks) {
  isolatedHome()
  const [A, B, C] = (await Promise.all([generateKey(), generateKey(), generateKey()])) as [KeyPair, KeyPair, KeyPair]
  const joined = await h.join(A, 'alice', undefined, CAPS)
  joined.close()
  await joined.closed
  await h.offline(A.pub)
  await keepJoinedKey(A)
  const b = await h.join(B, 'ben', undefined, CAPS)
  const c = await h.join(C, 'cara', undefined, caraCaps)
  const cfg = { team: { hub: h.url.replace(/\/v1$/, ''), name: 'alice' }, categories: LANES }
  let route: (e: InboundEvent) => void = () => {}
  let notify: TeamNotify | null = null
  const notices: string[] = []
  const items: RouterItem[] = [{ key: 'sess-acme', name: 'acme-work', category: 'acme' }]
  svc = createTeam({
    cfg,
    log: () => {},
    ...(work && { work }),
    onChange: () => {
      notify?.changed()
    },
    onInbound: e => {
      route(e)
      notify?.inbound(e)
    },
  })
  const team = svc
  notify = createTeamNotify({
    desktop: { show() {} },
    nameOf: p => team.nameOf(p),
  })
  const schedule: NoticeSchedule = {
    list: () => [],
    add: e => void notices.push(e.teamThread ?? e.key),
    update: () => false,
  }
  const router = createTeamRouter({ team, cfg: cfg as never, items: () => items, schedule })
  route = e => router.inbound(e)
  team.start()
  await until(() => team.view()?.state === 'online' && (team.view()?.roster.length ?? 0) === 2, 'alice online', 5000)
  // Initialize team-reads.json baseline before inbound messages arrive (as the board's payload does).
  notify.unread()
  await Bun.sleep(5)
  return { A, B, C, b, c, cfg, team, router, notify, notices }
}

test('creator deletes a channel: purges local state and sends a signed notice over the hub', async () => {
  const { A, B, C, b, c, team, notify } = await setupBoards()
  const created = await team.post({ to: 'team', thread: { title: 'Deals', members: [B.pub, C.pub] } }, 'kickoff', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const key = created.thread
  const id = key.split('/')[1] as string
  const firstB = await nextMsg(b)
  const firstC = await nextMsg(c)
  expect(firstB.body.thread?.members).toEqual([A.pub, B.pub, C.pub].sort())
  expect(firstC.body.thread?.members).toEqual([A.pub, B.pub, C.pub].sort())

  // Populate inbox, reaction, draft, switches and read mark for this channel.
  const replyEnv = await question(B, A.pub, 'on it', {
    body: {
      text: 'on it',
      thread: { id, title: 'Deals', group: true, members: [A.pub, B.pub, C.pub].sort() },
    },
  })
  b.send({ t: 'send', env: replyEnv })
  await until(() => team.threadLines(key).length === 2, 'reply arrives', 4000)
  await team.react(key, created.id, '👍', 'add')
  expect(await nextMsg(b)).toMatchObject({ body: { react: { emoji: '👍', op: 'add' } } })
  expect(await nextMsg(c)).toMatchObject({ body: { react: { emoji: '👍', op: 'add' } } })
  expect(team.draft('team', 'held draft', { thread: { id }, reason: 'off' }).ok).toBe(true)
  changeAgents(s => {
    s.peers[key] = { on: true, lanes: ['acme'] }
  })
  notify.read(key)
  expect(readReads(Date.now()).threads[key]).toBeDefined()

  const service = addOwnerService('Channel attachment reader')
  if (!service.ok) throw new Error(service.error)
  expect(setAttachmentGrant(service.service.key, key, true)).toBe(true)
  expect(setAttachmentGrant(service.service.key, 'team/general', true)).toBe(true)
  const del = await team.deleteChannel(key)
  expect(authenticateOwnerService(service.token)?.attachmentThreads).toEqual(['team/general'])
  expect(del).toEqual({ ok: true, copies: 2, skipped: [] })
  expect(readThreads()[key]).toBeUndefined()
  expect(readInbox(B.pub).some(i => i.thread === key)).toBe(false)
  expect(readOutbox(B.pub).some(o => o.thread === key)).toBe(false)
  expect(readOutbox(C.pub).some(o => o.thread === key)).toBe(false)
  expect(readReactions().some(r => r.thread === key)).toBe(false)
  expect(readDrafts().some(d => d.thread?.id === id)).toBe(false)
  expect(readAgents().peers[key]).toBeUndefined()
  expect(readReads(Date.now()).threads[key]).toBeUndefined()
  expect(readAudits().some(a => a.action === 'channel_delete')).toBe(true)

  const delB = await nextMsg(b)
  const delC = await nextMsg(c)
  expect(delB.body).toEqual({ text: 'channel notice', channel: { id, op: 'delete' } })
  expect(delC.body).toEqual({ text: 'channel notice', channel: { id, op: 'delete' } })
})

test('member copy moves to read-only archive on creator delete notice, preserves messages, and can be restored or removed', async () => {
  const { A, B, C, b, c, team, router, notify } = await setupBoards()
  const id = crypto.randomUUID()
  const key = `team/${id}`
  const members = [A.pub, B.pub, C.pub].sort()
  const startEnv = await question(
    B,
    A.pub,
    'welcome to deals',
    { body: { text: 'welcome to deals', thread: { id, title: 'Deals', group: true, members } } },
    new Date().toISOString(),
  )
  b.send({ t: 'send', env: startEnv })
  await until(() => team.threadLines(key).length === 1, 'channel created from ben', 4000)
  expect(notify.unreadByThread()[key]).toBe(1)

  const service = addOwnerService('Channel attachment reader')
  if (!service.ok) throw new Error(service.error)
  expect(setAttachmentGrant(service.service.key, key, true)).toBe(true)
  // Ben deletes the channel over the hub.
  const delEnv = await question(B, A.pub, 'channel notice', {
    body: { text: 'channel notice', channel: { id, op: 'delete' } },
  })
  b.send({ t: 'send', env: delEnv })
  await until(() => !!readThreads()[key]?.archived, 'channel archived', 4000)

  expect(authenticateOwnerService(service.token)?.attachmentThreads).toEqual([])
  const rec = readThreads()[key]
  expect(rec?.archived).toMatchObject({ by: B.pub })
  expect(rec?.archived?.restored).toBeUndefined()
  expect(team.threadLines(key).map(l => l.text)).toEqual(['welcome to deals'])
  expect(notify.unreadByThread()[key]).toBeUndefined()
  expect(notify.unread()).toBe(0)
  expect(readAudits().some(a => a.action === 'channel_archived')).toBe(true)

  // Read-only: posting, reacting, drafting, agent posting, assigning all refused.
  expect(await team.post({ to: 'team', thread: { id } }, 'hello?', { by: 'ui' })).toEqual({
    ok: false,
    error: 'archived',
  })
  expect(await team.react(key, msgOf(startEnv).id, '👍', 'add')).toEqual({ ok: false, error: 'archived' })
  expect(team.draft('team', 'x', { thread: { id } })).toEqual({ ok: false, error: 'archived' })
  expect(await router.agentPost({ to: 'team', thread: { id }, text: 'x', session: { key: 'sess-acme' } })).toEqual({
    ok: false,
    error: 'archived',
  })
  expect(
    await router.agentReact({
      thread: key,
      message: msgOf(startEnv).id,
      emoji: '👍',
      op: 'add',
      session: { key: 'sess-acme' },
    }),
  ).toEqual({
    ok: false,
    error: 'archived',
  })
  expect(router.assign(key, { key: 'sess-acme' })).toEqual({ ok: false, error: 'archived' })

  // A late message from C to the archived channel is dropped.
  const lateEnv = await question(C, A.pub, 'late', {
    body: { text: 'late', thread: { id, title: 'Deals', group: true, members } },
  })
  c.send({ t: 'send', env: lateEnv })
  await until(() => readAudits().some(a => a.action === 'drop' && a.why === 'channel'), 'late message dropped', 4000)
  expect(team.threadLines(key)).toHaveLength(1)

  // Restore marks restored: true, still read-only.
  expect(team.restoreChannel(key)).toEqual({ ok: true })
  expect(readThreads()[key]?.archived?.restored).toBe(true)
  expect(await team.post({ to: 'team', thread: { id } }, 'still read-only?', { by: 'ui' })).toEqual({
    ok: false,
    error: 'archived',
  })

  // Removing the archived copy purges locally and sends no wire traffic.
  expect(await team.leaveChannel(key)).toEqual({ ok: true, copies: 0, skipped: [] })
  expect(readThreads()[key]).toBeUndefined()
  expect((await b.settle(120)).filter(f => f.t === 'deliver')).toEqual([])
})

test('member leaves a channel: local removal, creator membership updated, creator cannot leave', async () => {
  const { A, B, C, b, c, team } = await setupBoards()
  // Case 1: Ben starts a channel, Alice leaves it.
  const id1 = crypto.randomUUID()
  const key1 = `team/${id1}`
  const members1 = [A.pub, B.pub, C.pub].sort()
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'hi', {
      body: { text: 'hi', thread: { id: id1, title: 'Sub', group: true, members: members1 } },
    }),
  })
  await until(() => !!readThreads()[key1], 'peer channel arrived', 4000)

  const service = addOwnerService('Channel attachment reader')
  if (!service.ok) throw new Error(service.error)
  expect(setAttachmentGrant(service.service.key, key1, true)).toBe(true)
  const left = await team.leaveChannel(key1)
  expect(authenticateOwnerService(service.token)?.attachmentThreads).toEqual([])
  expect(left).toEqual({ ok: true, copies: 2, skipped: [] })
  expect(readThreads()[key1]).toBeUndefined()
  expect(readAudits().some(a => a.action === 'channel_leave')).toBe(true)
  expect((await nextMsg(b)).body).toEqual({ text: 'channel notice', channel: { id: id1, op: 'leave' } })
  expect((await nextMsg(c)).body).toEqual({ text: 'channel notice', channel: { id: id1, op: 'leave' } })

  // Case 2: Alice starts a 3-member channel, Ben leaves -> creator membership shrinks, next post skips Ben.
  const created = await team.post({ to: 'team', thread: { title: 'Core', members: [B.pub, C.pub] } }, 'start', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const key2 = created.thread
  const id2 = key2.split('/')[1] as string
  await nextMsg(b)
  await nextMsg(c)

  // Creator cannot leave their own channel.
  expect(await team.leaveChannel(key2)).toEqual({ ok: false, error: 'creator' })

  b.send({
    t: 'send',
    env: await question(B, A.pub, 'channel notice', {
      body: { text: 'channel notice', channel: { id: id2, op: 'leave' } },
    }),
  })
  await until(() => readThreads()[key2]?.members?.length === 2, 'membership shrank', 4000)
  expect(readThreads()[key2]?.members).toEqual([A.pub, C.pub].sort())
  expect(readAudits().some(a => a.action === 'channel_left')).toBe(true)

  const nextPost = await team.post({ to: 'team', thread: { id: id2 } }, 'after ben left', { by: 'ui' })
  expect(nextPost).toMatchObject({ ok: true, copies: 1 })
  expect((await nextMsg(c)).body.text).toBe('after ben left')
  expect((await b.settle(120)).filter(f => f.t === 'deliver')).toEqual([])

  // Ben cannot post to the channel after leaving.
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'sneak in', {
      body: {
        text: 'sneak in',
        thread: { id: id2, title: 'Core', group: true, members: [A.pub, B.pub, C.pub].sort() },
      },
    }),
  })
  await until(
    () => readAudits().some(a => a.action === 'drop' && a.why === 'channel'),
    'post after leave dropped',
    4000,
  )

  // Case 3: 2-member channel shrinks to [A.pub] when Ben leaves, and Alice can still delete it cleanly.
  const two = await team.post({ to: 'team', thread: { title: 'Pair', members: [B.pub] } }, 'hello', { by: 'ui' })
  if (!two.ok) throw new Error(two.error)
  const key3 = two.thread
  const id3 = key3.split('/')[1] as string
  await nextMsg(b)
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'channel notice', {
      body: { text: 'channel notice', channel: { id: id3, op: 'leave' } },
    }),
  })
  await until(() => readThreads()[key3]?.members?.length === 1, '2-member shrank to creator', 4000)
  expect(readThreads()[key3]?.members).toEqual([A.pub])
  expect(await team.deleteChannel(key3)).toEqual({ ok: true, copies: 0, skipped: [] })
  expect(readThreads()[key3]).toBeUndefined()
})

test('peers cannot delete a channel they did not start; changed-key notices are dropped', async () => {
  const { A, B, C, b, c, team } = await setupBoards()
  // Alice creates a channel; Cara (non-creator) tries to send a delete notice.
  const created = await team.post({ to: 'team', thread: { title: 'Owned', members: [B.pub, C.pub] } }, 'hi', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const key = created.thread
  const id = key.split('/')[1] as string
  await nextMsg(b)
  await nextMsg(c)

  c.send({
    t: 'send',
    env: await question(C, A.pub, 'channel notice', {
      body: { text: 'channel notice', channel: { id, op: 'delete' } },
    }),
  })
  await until(
    () => readAudits().some(a => a.action === 'drop' && a.why === 'channel_auth'),
    'spoofed delete dropped',
    4000,
  )
  expect(readThreads()[key]?.archived).toBeUndefined()
  expect((await team.post({ to: 'team', thread: { id } }, 'still open', { by: 'ui' })).ok).toBe(true)
  await nextMsg(b)
  await nextMsg(c)

  // Ben starts another channel; Alice cannot call deleteChannel on it, and Cara cannot spoof delete on it either.
  const id2 = crypto.randomUUID()
  const key2 = `team/${id2}`
  const members2 = [A.pub, B.pub, C.pub].sort()
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'ben channel', {
      body: { text: 'ben channel', thread: { id: id2, title: 'Bens', group: true, members: members2 } },
    }),
  })
  await until(() => !!readThreads()[key2], 'ben channel present', 4000)
  expect(await team.deleteChannel(key2)).toEqual({ ok: false, error: 'not_creator' })
  c.send({
    t: 'send',
    env: await question(C, A.pub, 'channel notice', {
      body: { text: 'channel notice', channel: { id: id2, op: 'delete' } },
    }),
  })
  await until(
    () => readAudits().filter(a => a.action === 'drop' && a.why === 'channel_auth').length === 2,
    'second spoofed delete dropped',
    4000,
  )
  expect(readThreads()[key2]?.archived).toBeUndefined()

  // A delete notice from a peer whose key changed is dropped without archiving.
  changePins(pins => {
    const pin = pins[B.pub]
    if (pin) pin.status = 'changed'
  })
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'channel notice', {
      body: { text: 'channel notice', channel: { id: id2, op: 'delete' } },
    }),
  })
  await until(
    () => readAudits().some(a => a.action === 'drop' && a.why === 'channel_held'),
    'changed-key notice dropped',
    4000,
  )
  expect(readThreads()[key2]?.archived).toBeUndefined()
  expect(stateDir()).toBeTruthy()
})

test('older boards ignore the channel notice: hub relays it, and a message with an unknown body field is dropped', async () => {
  const { A, B, b, team } = await setupBoards()
  const created = await team.post({ to: 'team', thread: { title: 'OldPeer', members: [B.pub] } }, 'hi', { by: 'ui' })
  if (!created.ok) throw new Error(created.error)
  const key = created.thread
  const id = key.split('/')[1] as string
  await nextMsg(b)

  await team.deleteChannel(key)
  const delivered = await b.take('deliver', 4000)
  // Hub relayed the signed envelope in relay mode; a board without 'channel' support rejects unknown body fields.
  expect((await openEnvelope(delivered.env, A.pub, 'relay')).ok).toBe(true)
  expect((await openEnvelope(delivered.env, A.pub, 'board')).ok).toBe(true)
  // Simulate an older board's body-field whitelist by checking a message with an unknown field on current board too:
  const unknown = await question(B, A.pub, 'channel notice', {
    body: { text: 'channel notice', futureNotice: { id, op: 'delete' } } as never,
  })
  b.send({ t: 'send', env: unknown })
  await until(() => readAudits().some(a => a.action === 'drop' && a.why === 'bad_frame'), 'unknown field dropped', 4000)
  expect(readInbox(B.pub)).toEqual([])
})

test('offline delete and leave queue notices from channel members and flush on connect', async () => {
  const { A, B, C, b, c, cfg, team } = await setupBoards()
  // Alice creates a 3-member channel (key1).
  const created = await team.post({ to: 'team', thread: { title: 'OfflineDel', members: [B.pub, C.pub] } }, 'hi', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const key1 = created.thread
  const id1 = key1.split('/')[1] as string
  await nextMsg(b)
  await nextMsg(c)

  // Ben starts a 2-member channel (key2) for Alice to leave offline.
  const id2 = crypto.randomUUID()
  const key2 = `team/${id2}`
  b.send({
    t: 'send',
    env: await question(B, A.pub, 'hi from ben', {
      body: {
        text: 'hi from ben',
        thread: { id: id2, title: 'OfflineLeave', group: true, members: [A.pub, B.pub].sort() },
      },
    }),
  })
  await until(() => !!readThreads()[key2], 'peer channel persisted', 4000)

  // Cara's key changed before going offline; deleteChannel must still skip her by pinned name.
  changePins(pins => {
    const pin = pins[C.pub]
    if (pin) pin.status = 'changed'
  })

  // Disconnect and recreate TeamService without calling start() so the in-memory roster is empty.
  team.stop()
  await h.offline(A.pub)
  svc = createTeam({ cfg, log: () => {}, onChange: () => {}, onInbound: () => {} })
  const offlineTeam = svc
  expect(offlineTeam.view()?.roster).toEqual([])

  expect(await offlineTeam.deleteChannel(key1)).toEqual({ ok: true, copies: 1, skipped: ['cara'] })
  expect(readThreads()[key1]).toBeUndefined()
  expect(readChannelNotices().some(n => n.to === B.pub && n.state === 'queued')).toBe(true)
  expect(readChannelNotices().some(n => n.to === C.pub)).toBe(false)

  expect(await offlineTeam.leaveChannel(key2)).toEqual({ ok: true, copies: 1, skipped: [] })
  expect(readThreads()[key2]).toBeUndefined()
  expect(readChannelNotices().filter(n => n.state === 'queued')).toHaveLength(2)

  // Connecting flushes the queued notices over the hub to Ben; Cara receives nothing.
  offlineTeam.start()
  await until(() => offlineTeam.view()?.state === 'online', 'reconnected online', 5000)
  const deliveredToBen = [await nextMsg(b), await nextMsg(b)]
  expect(deliveredToBen.map(m => m.body)).toEqual(
    expect.arrayContaining([
      { text: 'channel notice', channel: { id: id1, op: 'delete' } },
      { text: 'channel notice', channel: { id: id2, op: 'leave' } },
    ]),
  )
  expect((await c.settle(120)).filter(f => f.t === 'deliver')).toEqual([])
})

test('#856 a late post from a member who missed the notice does not start the deleted channel again', async () => {
  const { A, B, C, b, c, team, notify } = await setupBoards()
  const created = await team.post({ to: 'team', thread: { title: 'Deals', members: [B.pub, C.pub] } }, 'kickoff', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const key = created.thread
  const id = key.split('/')[1] as string
  await nextMsg(b)
  await nextMsg(c)
  expect((await team.deleteChannel(key)).ok).toBe(true)
  await nextMsg(b)

  const members = [A.pub, B.pub, C.pub].sort()
  const late = await question(C, A.pub, 'late', {
    body: { text: 'late', thread: { id, title: 'Deals', group: true, members } },
  })
  c.send({ t: 'send', env: late })
  await until(() => readAudits().some(a => a.action === 'drop' && a.id === msgOf(late).id), 'late post dropped', 4000)
  expect(readThreads()[key]).toBeUndefined()
  expect(readInbox(C.pub)).toEqual([])
  expect(notify.unread()).toBe(0)
  // Acked all the same, so the hub does not bring it again.
  for (let state = ''; state !== 'acked'; ) state = (await c.take('state', 4000)).state

  // Another channel of Cara's is as before.
  const other = crypto.randomUUID()
  c.send({
    t: 'send',
    env: await question(C, A.pub, 'new one', {
      body: { text: 'new one', thread: { id: other, title: 'Deals 2', group: true, members } },
    }),
  })
  await until(() => readThreads()[`team/${other}`]?.by === C.pub, "cara's own channel", 4000)
})

test('#856 a member whose board is too old for the notice is not sent one, and is named', async () => {
  // A board from before #778: it reads channels, and drops a body with `channel` unacked.
  const { B, C, b, c, team } = await setupBoards(['threads', 'channels', 'replies'])
  const created = await team.post({ to: 'team', thread: { title: 'Mixed', members: [B.pub, C.pub] } }, 'hi', {
    by: 'ui',
  })
  if (!created.ok) throw new Error(created.error)
  const id = created.thread.split('/')[1] as string
  await nextMsg(b)
  await nextMsg(c)
  expect(await team.deleteChannel(created.thread)).toEqual({ ok: true, copies: 1, skipped: ['cara'] })
  expect((await nextMsg(b)).body).toEqual({ text: 'channel notice', channel: { id, op: 'delete' } })
  expect((await c.settle(150)).filter(f => f.t === 'deliver')).toEqual([])
  expect(readChannelNotices().map(n => n.to)).toEqual([B.pub])
})

/** A time `ms` from now, as a message says it. */
const at = (ms: number): string => new Date(Date.now() + ms).toISOString()

/** Waits until the hub tells the sender that this board took the message. */
async function acked(c: Client, env: Envelope): Promise<void> {
  for (let done = false; !done; ) {
    const s = await c.take('state', 4000)
    done = s.id === msgOf(env).id && s.state === 'acked'
  }
}

/** A channel of alice, ben and cara that `from` started, as it is on alice's board; `say` posts in it. */
async function theirChannel(w: Awaited<ReturnType<typeof setupBoards>>, from: KeyPair, c: Client) {
  const id = crypto.randomUUID()
  const key = `team/${id}`
  const members = [w.A.pub, w.B.pub, w.C.pub].sort()
  const say = async (by: KeyPair, client: Client, text: string, ts: string, work?: WorkBody): Promise<Envelope> => {
    const thread = { id, title: 'Deals', group: true as const, members }
    const env = await question(by, w.A.pub, text, { body: { text, thread, ...(work && { work }) } }, ts)
    client.send({ t: 'send', env })
    return env
  }
  await acked(c, await say(from, c, 'kickoff', at(0)))
  expect(readThreads()[key]?.by).toBe(from.pub)
  return { id, key, say }
}

test('#1422 a late post does not bring a left channel back, its starter adding this board again does', async () => {
  const w = await setupBoards()
  const { B, C, b, c, team, notify } = w
  const { key, say } = await theirChannel(w, B, b)
  expect(await team.leaveChannel(key)).toEqual({ ok: true, copies: 2, skipped: [] })
  const notice = (await b.take('deliver', 4000)).env

  // Cara missed the notice.
  await acked(c, await say(C, c, 'late', at(0)))
  expect(readThreads()[key]).toBeUndefined()

  // So did Ben, who started it: the hub has said that his board did not take it yet.
  await acked(b, await say(B, b, 'late too', at(100)))
  expect(readThreads()[key]).toBeUndefined()
  b.send(await ackOf(B, notice, at(60_000)))
  // Written before that too, sent after it.
  await acked(b, await say(B, b, 'from the queue', at(30_000)))
  expect(readThreads()[key]).toBeUndefined()
  expect([readInbox(B.pub), readInbox(C.pub)]).toEqual([[], []])
  expect(notify.unread()).toBe(0)

  // Written after it: Ben added Alice again, and Cara is a member as before.
  await acked(b, await say(B, b, 'welcome back', at(61_000)))
  await acked(c, await say(C, c, 'hi again', at(62_000)))
  expect(readThreads()[key]?.by).toBe(B.pub)
  expect(team.threadLines(key).map(l => l.text)).toEqual(['welcome back', 'hi again'])

  // Left once more, it is remembered once more.
  expect((await team.leaveChannel(key)).ok).toBe(true)
  await acked(c, await say(C, c, 'late again', at(63_000)))
  expect(readThreads()[key]).toBeUndefined()
})

/**
 * Alice's board goes off; `back` starts it again and gives it and the ids of the posts it took, in order. While it is
 * off the hub keeps what comes for it, and brings that before it says who has taken its leave notices.
 */
async function goOff(w: Awaited<ReturnType<typeof setupBoards>>) {
  w.team.stop()
  await h.offline(w.A.pub)
  const taken: string[] = []
  const make = () => {
    svc = createTeam({ cfg: w.cfg, log: () => {}, onChange: () => {}, onInbound: e => void taken.push(e.id) })
    return svc
  }
  return {
    taken,
    make,
    back() {
      const s = make()
      s.start()
      return s
    },
  }
}

/** Sends alice a channel notice, as the board of `by` does. */
async function tell(w: { A: KeyPair }, by: KeyPair, client: Client, id: string, op: 'delete' | 'leave') {
  const env = await question(by, w.A.pub, 'channel notice', { body: { text: 'channel notice', channel: { id, op } } })
  client.send({ t: 'send', env })
  return env
}

test('#1422 added again while this board was off: the post and the replies to it come in, in order', async () => {
  const w = await setupBoards()
  const { B, C, b, c, team } = w
  const { key, say } = await theirChannel(w, B, b)
  expect((await team.leaveChannel(key)).ok).toBe(true)
  const [toBen, toCara] = [(await b.take('deliver', 4000)).env, (await c.take('deliver', 4000)).env]
  const off = await goOff(w)
  const late = await say(B, b, 'late', at(0))
  const lateToo = await say(C, c, 'late too', at(30_000))
  await b.settle(50)
  b.send(await ackOf(B, toBen, at(60_000)))
  c.send(await ackOf(C, toCara, at(60_000)))
  const posts: Envelope[] = []
  // Each once the hub has the one before it: they come from two boards.
  for (const [by, client, text] of [
    [B, b, 'welcome back'],
    [C, c, 'a reply'],
    [B, b, 'an answer'],
    [C, c, 'and another'],
  ] as const) {
    posts.push(await say(by, client, text, at(61_000 + posts.length)))
    await client.settle(50)
  }
  const again = off.back()
  await acked(b, late)
  await acked(c, lateToo)
  await acked(c, posts[3] as Envelope)
  expect(again.threadLines(key).map(l => l.text)).toEqual(['welcome back', 'a reply', 'an answer', 'and another'])
  expect(off.taken).toEqual(posts.map(e => msgOf(e).id))
  // Whose post brought it back is who may delete it.
  expect(readThreads()[key]?.by).toBe(B.pub)
})

test('#1422 added again and then deleted while this board was off: the channel is archived with its posts', async () => {
  const w = await setupBoards()
  const { B, b, team } = w
  const { id, key, say } = await theirChannel(w, B, b)
  expect((await team.leaveChannel(key)).ok).toBe(true)
  const notice = (await b.take('deliver', 4000)).env
  const off = await goOff(w)
  await say(B, b, 'late', at(0))
  b.send(await ackOf(B, notice, at(60_000)))
  await say(B, b, 'welcome back', at(61_000))
  await say(B, b, 'closing it', at(62_000))
  const del = await tell(w, B, b, id, 'delete')
  await b.settle(100)
  const again = off.back()
  await acked(b, del)
  expect(readThreads()[key]?.archived).toMatchObject({ by: B.pub })
  expect(again.threadLines(key).map(l => l.text)).toEqual(['welcome back', 'closing it'])
})

test('#1422 a left channel comes back with its real starter, also where a late member had started it here', async () => {
  const w = await setupBoards()
  const { B, C, b, c, team } = w
  // Ben started it; on this board a late copy of Cara's did, as before #1422.
  const { key, say } = await theirChannel(w, C, c)
  for (const at0 of [60_000, 120_000]) {
    expect((await team.leaveChannel(key)).ok).toBe(true)
    b.send(await ackOf(B, (await b.take('deliver', 4000)).env, at(at0)))
    await acked(b, await say(B, b, 'written before', at(at0 - 1000)))
    expect(readThreads()[key]).toBeUndefined()
    await acked(b, await say(B, b, 'welcome back', at(at0 + 1000)))
    expect(readThreads()[key]?.by).toBe(B.pub)
  }
})

test('#1422 a member who never comes online does not hold the channel for the others', async () => {
  const w = await setupBoards()
  const { B, C, b, c } = w
  const { key, say } = await theirChannel(w, B, b)
  const off = await goOff(w)
  // Cara's post waits at the hub; she is gone before the notice comes, which this board sends only on its connect.
  const old = await say(C, c, 'before she went', at(0))
  await c.settle(50)
  c.close()
  await h.offline(C.pub)
  expect(await off.make().leaveChannel(key)).toEqual({ ok: true, copies: 2, skipped: [] })
  const again = off.back()
  b.send(await ackOf(B, (await b.take('deliver', 4000)).env, at(60_000)))
  await acked(b, await say(B, b, 'welcome back', at(61_000)))
  expect(again.threadLines(key).map(l => l.text)).toEqual(['welcome back'])
  expect(readAudits().some(a => a.action === 'drop' && a.id === msgOf(old).id)).toBe(true)
  expect(readChannelNotices().find(n => n.to === C.pub)?.state).toBe('queued')
})

test('#1422 a removed archive does not come back with a late post', async () => {
  const w = await setupBoards()
  const { A, B, C, b, c, team } = w
  const { id, key, say } = await theirChannel(w, B, b)
  const del = await question(B, A.pub, 'channel notice', {
    body: { text: 'channel notice', channel: { id, op: 'delete' } },
  })
  b.send({ t: 'send', env: del })
  await until(() => !!readThreads()[key]?.archived, 'channel archived', 4000)
  expect(await team.leaveChannel(key)).toEqual({ ok: true, copies: 0, skipped: [] })
  await acked(c, await say(C, c, 'late', at(0)))
  await acked(b, await say(B, b, 'written before the removal', at(-60_000)))
  expect(readThreads()[key]).toBeUndefined()
  // Its starter can start it again under the same id.
  await acked(b, await say(B, b, 'open again', at(1000)))
  expect(team.threadLines(key).map(l => l.text)).toEqual(['open again'])
})

test('#1422 a starter whose board is too old for the notice is judged by when it wrote', async () => {
  const w = await setupBoards(['threads', 'channels', 'replies'])
  const { B, C, b, c, team } = w
  const { key, say } = await theirChannel(w, C, c)
  expect(await team.leaveChannel(key)).toEqual({ ok: true, copies: 1, skipped: ['cara'] })
  await acked(b, await say(B, b, 'late', at(0)))
  await acked(c, await say(C, c, 'written before', at(-60_000)))
  expect(readThreads()[key]).toBeUndefined()
  // It never hears that this board left, as before: leaving named it as not told.
  await acked(c, await say(C, c, 'written after', at(1000)))
  expect(readThreads()[key]?.by).toBe(C.pub)
})

test('#1422 a thread shared again by who started the channel gets in, a late entry of it does not', async () => {
  const work: WorkBody = {
    n: 1,
    type: 'note',
    head: { key: 'acme-7', title: 'Map the columns', status: 'doing', summary: '', rev: 1 },
  }
  const w = await setupBoards(CAPS, { on: () => true, mayTake: () => true })
  const { B, C, b, c, team } = w
  const { key, say } = await theirChannel(w, B, b)
  expect((await team.leaveChannel(key)).ok).toBe(true)
  await b.take('deliver', 4000)
  await say(B, b, 'an entry', at(0), work)
  await acked(c, await say(C, c, 'shared by another', at(0), { ...work, share: true }))
  expect(readThreads()[key]).toBeUndefined()
  await acked(b, await say(B, b, 'shared again', at(0), { ...work, share: true }))
  expect(team.threadLines(key).map(l => l.text)).toEqual(['shared again'])
})
