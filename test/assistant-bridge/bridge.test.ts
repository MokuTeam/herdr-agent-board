// The bridge end to end (#386): the real hub in this process (test/hub/harness.ts), the bridge on
// its own fake clock, and a fake NanoClaw module on the bridge's unix socket. The socket path is
// short and under the system temp: Windows refuses AF_UNIX paths past about 100 characters.
import { afterEach, describe, expect, test } from 'bun:test'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Bridge, type BridgeStatus, createBridge } from '../../assistant-bridge/src/bridge.ts'
import { type BridgeConfig, parseConfig } from '../../assistant-bridge/src/config.ts'
import {
  type BridgeFrame,
  encodeFrame,
  type ModuleFrame,
  parseBridgeFrame,
  takeLines,
} from '../../assistant-bridge/src/protocol.ts'
import { openStore, type Store } from '../../assistant-bridge/src/store.ts'
import type { Envelope, KeyPair, Message } from '../../src/core/team.ts'
import { ackOf, type Client, fakeClock, type Harness, keys, msgOf, question, startHarness } from '../hub/harness.ts'

const INBOX_ID = 'telegram:100:7'
const TRAVEL_ID = 'telegram:100:9'
const TOPICS = [
  { id: INBOX_ID, name: 'hub' },
  { id: TRAVEL_ID, name: 'travel' },
]
const BOARD_CAPS = ['threads', 'channels', 'replies', 'reactions']

class FakeModule {
  frames: BridgeFrame[] = []
  private sock: Socket
  private rest = ''
  private waiters: Array<() => void> = []
  ready: Promise<void>
  constructor(path: string) {
    this.sock = connect(path)
    this.sock.setEncoding('utf8')
    this.ready = new Promise((res, rej) => {
      this.sock.once('connect', () => res())
      this.sock.once('error', rej)
    })
    this.sock.on('data', (chunk: string) => {
      const got = takeLines(this.rest, chunk)
      if (!got) return
      this.rest = got.rest
      for (const l of got.lines) {
        const f = parseBridgeFrame(l)
        if (f) this.frames.push(f)
      }
      for (const w of this.waiters.splice(0)) w()
    })
  }
  send(f: ModuleFrame): void {
    this.sock.write(encodeFrame(f))
  }
  async take<T extends BridgeFrame['t']>(t: T, ms = 3000): Promise<Extract<BridgeFrame, { t: T }>> {
    const deadline = Date.now() + ms
    for (;;) {
      const i = this.frames.findIndex(f => f.t === t)
      if (i >= 0) return this.frames.splice(i, 1)[0] as Extract<BridgeFrame, { t: T }>
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`no ${t} frame; have ${this.frames.map(f => f.t).join(',') || 'none'}`)
      await new Promise<void>(res => {
        this.waiters.push(res)
        setTimeout(res, left)
      })
    }
  }
  /** Lets what is in flight arrive, then gives the frames of a type not yet taken. */
  async none<T extends BridgeFrame['t']>(t: T, ms = 150): Promise<Extract<BridgeFrame, { t: T }>[]> {
    await new Promise(r => setTimeout(r, ms))
    return this.frames.filter(f => f.t === t) as Extract<BridgeFrame, { t: T }>[]
  }
  async hello(topics = TOPICS): Promise<void> {
    await this.ready
    this.send({ t: 'hello', v: 1, topics })
    await this.take('welcome')
  }
  async call(
    from: string,
    op: 'send' | 'inbox' | 'bind' | 'threads',
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string }> {
    const req = crypto.randomUUID()
    this.send({ t: 'call', req, from, op, args } as ModuleFrame)
    for (;;) {
      const r = await this.take('result')
      if (r.req === req) return { ok: r.ok, text: r.text }
    }
  }
  close(): void {
    this.sock.destroy()
  }
}

interface World {
  h: Harness
  anna: Client
  ben: Client
  annaKey: KeyPair
  benKey: KeyPair
  bridgeKey: KeyPair
  cfg: BridgeConfig
  bridge: Bridge
  store: Store
  clock: ReturnType<typeof fakeClock>
  mod: FakeModule
  socketPath: string
  logs: string[]
  /** Every status the bridge reported, the way status.json gets them. */
  statuses: BridgeStatus[]
}

let world: World | null = null
afterEach(async () => {
  if (!world) return
  world.mod.close()
  await world.bridge.stop()
  world.store.close()
  world.h.stop()
  world = null
})

const until = async (ok: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 5))
  }
}

async function setup(over: Record<string, unknown> = {}, benCaps = BOARD_CAPS): Promise<World> {
  const h = await startHarness()
  const [annaKey, benKey, bridgeKey] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
  const anna = await h.join(annaKey, 'anna', undefined, BOARD_CAPS)
  const ben = await h.join(benKey, 'ben', undefined, benCaps)
  const first = await h.join(bridgeKey, 'anna-assistant')
  first.close()
  await h.offline(bridgeKey.pub)
  const socketPath = join(tmpdir(), `ab-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`)
  const parsed = parseConfig(
    {
      hub: h.url,
      name: 'anna-assistant',
      socket: socketPath,
      allow: [{ name: 'anna', role: 'owner' }],
      inbox: { topic: 'hub' },
      publish: [{ alias: 'travel', at: 'host:travel', about: 'trips' }],
      wake: { gapSec: 0 },
      ...over,
    },
    tmpdir(),
  )
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const cfg: BridgeConfig = parsed.cfg
  const store = openStore(':memory:')
  const clock = fakeClock(Date.parse('2026-11-12T10:00:00Z'))
  const logs: string[] = []
  const statuses: BridgeStatus[] = []
  const bridge = createBridge({
    cfg,
    store,
    key: bridgeKey,
    clock,
    log: l => logs.push(l),
    onStatus: s => statuses.push(s),
  })
  await bridge.start()
  await until(() => bridge.status().link === 'online' && store.pins().length > 0)
  const mod = new FakeModule(socketPath)
  await mod.hello()
  world = { h, anna, ben, annaKey, benKey, bridgeKey, cfg, bridge, store, clock, mod, socketPath, logs, statuses }
  return world
}

let n = 0
const id = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`
const TOPIC = 'aaaaaaaa-1111-4111-8111-111111111111'

/** Sends a question from `who` to the bridge; `body` is the body's fields besides the text. */
async function say(w: World, who: 'anna' | 'ben', text: string, body: Partial<Message['body']> = {}): Promise<string> {
  const key = who === 'anna' ? w.annaKey : w.benKey
  const msgId = id()
  const env = await question(key, w.bridgeKey.pub, text, { id: msgId, body: { text, ...body } })
  ;(who === 'anna' ? w.anna : w.ben).send({ t: 'send', env })
  return msgId
}

/** A board's next message from the bridge; the directory the bridge sends every board is not one. */
async function posted(c: Client): Promise<Message> {
  for (;;) {
    const m = msgOf((await c.take('deliver')).env)
    if (!m.body.agents) return m
  }
}
/** What a board has got from the bridge and nobody took yet, directories left out. */
const posts = (c: Client): Message[] =>
  c.frames.flatMap(f => (f.t === 'deliver' ? [msgOf(f.env)] : [])).filter(m => !m.body.agents)
/** A board's next directory from the bridge, with its envelope for the ack. */
async function directory(c: Client): Promise<{ env: Envelope; codes: string[]; text: string }> {
  for (;;) {
    const { env } = await c.take('deliver')
    const m = msgOf(env)
    if (m.body.agents) return { env, codes: m.body.agents.map(a => a.code), text: m.body.text }
  }
}
/** The directories a board has got and nobody took yet. */
const directories = (c: Client): Message[] =>
  c.frames.flatMap(f => (f.t === 'deliver' ? [msgOf(f.env)] : [])).filter(m => m.body.agents)

describe('an inbox topic that is not there yet', () => {
  test('what is for the inbox waits until the module lists the topic, then goes there', async () => {
    const w = await setup({ inbox: { topic: 'Inbox' } })
    await say(w, 'anna', 'are you there?')
    await say(w, 'anna', 'new topic', { thread: { id: TOPIC, title: 'Plans' } })
    expect(await w.mod.none('deliver', 200)).toEqual([])
    expect(await w.mod.none('notice')).toEqual([])
    // The owner makes the topic and writes in it; the bot records it; the module says hello again.
    w.mod.close()
    await until(() => !w.bridge.status().module)
    w.mod = new FakeModule(w.socketPath)
    await w.mod.hello([...TOPICS, { id: 'telegram:100:11', name: 'inbox' }])
    const first = await w.mod.take('deliver')
    expect(first.at).toBe('host:telegram:100:11')
    expect(first.text).toEndWith('are you there?')
    expect((await w.mod.take('notice')).at).toBe('host:telegram:100:11')
    expect((await w.mod.take('deliver')).at).toBe('host:telegram:100:11')
  })

  test('a thread id with a colon is taken as it is', async () => {
    const w = await setup({ inbox: { topic: 'telegram:100:12' } })
    await say(w, 'anna', 'by id')
    expect((await w.mod.take('deliver')).at).toBe('host:telegram:100:12')
  })
})

describe('from the board to the assistant', () => {
  test('a pair message wakes the inbox topic, under the bridge header, and is acked', async () => {
    const w = await setup()
    const msgId = await say(w, 'anna', 'Can you check the hotel prices?')
    const d = await w.mod.take('deliver')
    expect(d.at).toBe(`host:${INBOX_ID}`)
    expect(d.trigger).toBe(1)
    expect(d.text).toBe(
      `[hub · anna (owner) · thread general:anna · msg ${msgId.slice(0, 8)}]\nCan you check the hotel prices?`,
    )
    w.mod.send({ t: 'confirm', id: d.id })
    const st = await w.anna.take('state')
    expect(st.id).toBe(msgId)
    await until(() => w.store.openJobs().length === 0)
  })

  test('what boards tell each other (a directory, a reaction, a channel notice) is acked and reaches nothing', async () => {
    const w = await setup()
    const service: [string, Partial<Message['body']>][] = [
      ['agent directory', { agents: [{ code: 'planner', about: 'plans' }] }],
      ['agent directory aliases/1 ["p"]', { agents: [{ code: 'planner' }] }],
      ['reacted', { react: { to: id(), emoji: '\u{1F44D}', op: 'add' } }],
      ['channel notice', { channel: { id: id(), op: 'leave' } }],
    ]
    for (const [text, body] of service) {
      const msgId = await say(w, 'anna', text, body)
      const words: string[] = []
      while (words.at(-1) !== 'acked') {
        const st = await w.anna.take('state')
        expect(st.id).toBe(msgId)
        words.push(st.state)
      }
      expect(w.store.message(msgId)).toBeNull()
    }
    expect(w.store.threads()).toEqual([])
    expect(await w.mod.none('deliver')).toEqual([])
    expect(await w.mod.none('notice')).toEqual([])
  })

  test('the status reports a delivery done once the module confirms it, even with no event after it', async () => {
    const w = await setup()
    await say(w, 'anna', 'Is the train on time?')
    const d = await w.mod.take('deliver')
    await until(() => w.statuses.at(-1)?.counts.jobsOpen === 1)
    w.mod.send({ t: 'confirm', id: d.id })
    await until(() => w.store.openJobs().length === 0)
    // status.json is the last status reported: it must not keep the confirmed job open.
    await until(() => w.statuses.at(-1)?.counts.jobsOpen === 0, 1000)
  })

  test('a new topic tells the owner its title in the inbox topic, never its text', async () => {
    const w = await setup()
    await say(w, 'anna', 'secret plan details', {
      via: 'agent',
      agent: 'planner',
      thread: { id: TOPIC, title: 'Hotel options' },
    })
    const note = await w.mod.take('notice')
    expect(note.at).toBe(`host:${INBOX_ID}`)
    expect(note.text).toBe('hub: new topic from anna: "Hotel options"')
    const d = await w.mod.take('deliver')
    expect(d.text).toStartWith('[hub · anna (owner) · agent planner · thread aaaaaaaa "Hotel options"')
  })

  test('team traffic waits for the scheduled read and hub_inbox gives it once', async () => {
    const w = await setup()
    await say(w, 'anna', 'standup notes for everyone', { thread: { id: 'general', group: true } })
    const s = await w.mod.take('schedule')
    expect(s.at).toBe(`host:${INBOX_ID}`)
    expect(s.when).toBe('2026-11-12T18:00:00.000Z')
    expect(s.text).not.toContain('standup')
    expect(await w.mod.none('deliver')).toEqual([])
    // A second team message does not schedule a second read.
    await say(w, 'anna', 'more notes', { thread: { id: 'general', group: true } })
    expect(await w.mod.none('schedule')).toEqual([])
    const r = await w.mod.call(`host:${INBOX_ID}`, 'inbox', {})
    expect(r.ok).toBe(true)
    expect(r.text).toContain('[hub · team · anna (owner) · thread team')
    expect(r.text).toContain('standup notes for everyone')
    expect(r.text).toContain('more notes')
    expect((await w.mod.call(`host:${INBOX_ID}`, 'inbox', {})).text).toBe('nothing waits in the hub inbox')
  })

  test('a mention in team traffic wakes', async () => {
    const w = await setup()
    await say(w, 'anna', 'what do you think, @anna-assistant?', { thread: { id: 'general', group: true } })
    const d = await w.mod.take('deliver')
    expect(d.trigger).toBe(1)
  })

  test('a peer not on the allow list reaches nothing and gets one line, once', async () => {
    const w = await setup()
    await say(w, 'ben', 'hi assistant, do my taxes')
    const back = await w.ben.take('deliver')
    const m = msgOf(back.env)
    expect(m.body.text).toBe("This assistant takes messages from anna's board only.")
    expect(m.body.via).toBe('agent')
    expect(m.body.agent).toBe('bridge')
    await say(w, 'ben', 'hello?')
    expect(await w.mod.none('deliver')).toEqual([])
    expect(await w.mod.none('notice')).toEqual([])
    await new Promise(r => setTimeout(r, 100))
    expect(posts(w.ben)).toEqual([])
  })

  test('an allowed name pinned to another key in the config does not let that name in', async () => {
    const w = await setup({ allow: [{ name: 'anna', role: 'owner', peer: 'B'.repeat(43) }] })
    await say(w, 'anna', 'it is me')
    expect(await w.mod.none('deliver', 200)).toEqual([])
  })

  test('the loop pause batches the thread and tells the owner once', async () => {
    const w = await setup({ loop: 2 })
    const agentBody = { via: 'agent' as const, agent: 'planner', thread: { id: TOPIC, title: 'Ping pong' } }
    await say(w, 'anna', 'one', agentBody)
    await w.mod.take('notice')
    expect((await w.mod.take('deliver')).trigger).toBe(1)
    await say(w, 'anna', 'two', agentBody)
    const pause = await w.mod.take('notice')
    expect(pause.text).toStartWith('hub: loop pause in thread aaaaaaaa after 2 agent messages within 10 min')
    expect(await w.mod.none('deliver')).toEqual([])
    await say(w, 'anna', 'three', agentBody)
    expect(await w.mod.none('notice')).toEqual([])
    // A person writes: the run ends and the thread wakes again.
    await say(w, 'anna', 'I am here', { thread: { id: TOPIC, title: 'Ping pong' } })
    expect((await w.mod.take('deliver')).trigger).toBe(1)
  })

  test('#1010: slow run of 20 agent messages over hours does not pause; fast run of 20 within window pauses with both numbers', async () => {
    const w = await setup({ wake: { gapSec: 0, maxPerHour: 100 } })
    const SLOW = 'bbbbbbbb-1111-4111-8111-111111111111'
    const FAST = 'cccccccc-1111-4111-8111-111111111111'
    for (let i = 1; i <= 20; i++) {
      if (i > 1) w.clock.skew(15 * 60_000)
      await say(w, 'anna', `slow-${i}`, { via: 'agent', agent: 'planner', thread: { id: SLOW, title: 'Slow' } })
      if (i === 1) await w.mod.take('notice')
      expect((await w.mod.take('deliver')).trigger).toBe(1)
    }
    expect(await w.mod.none('notice', 50)).toEqual([])
    for (let i = 1; i <= 19; i++) {
      await say(w, 'anna', `fast-${i}`, { via: 'agent', agent: 'planner', thread: { id: FAST, title: 'Fast' } })
      if (i === 1) await w.mod.take('notice')
      expect((await w.mod.take('deliver')).trigger).toBe(1)
    }
    await say(w, 'anna', 'fast-20', { via: 'agent', agent: 'planner', thread: { id: FAST, title: 'Fast' } })
    const pause = await w.mod.take('notice')
    expect(pause.text).toStartWith('hub: loop pause in thread cccccccc after 20 agent messages within 10 min')
    expect(await w.mod.none('deliver', 50)).toEqual([])
    const blocked = await w.mod.call(`host:${INBOX_ID}`, 'send', { thread: FAST.slice(0, 8), text: 'blocked' })
    expect(blocked.ok).toBe(false)
    expect(blocked.text).toContain('20 agent messages within 10 min')
  })

  test('close messages share one wake: the second waits out the gap', async () => {
    const w = await setup({ wake: { gapSec: 60 } })
    await say(w, 'anna', 'first')
    expect((await w.mod.take('deliver')).text).toEndWith('first')
    await say(w, 'anna', 'second')
    expect(await w.mod.none('deliver')).toEqual([])
    w.clock.tick(60_000)
    expect((await w.mod.take('deliver')).text).toEndWith('second')
  })

  test('what came while the module was away is delivered when it says hello again', async () => {
    const w = await setup()
    w.mod.close()
    await until(() => !w.bridge.status().module)
    const msgId = await say(w, 'anna', 'while you were out')
    await until(() => w.store.hasMessage(msgId))
    w.mod = new FakeModule(w.socketPath)
    await w.mod.hello()
    const d = await w.mod.take('deliver')
    expect(d.text).toEndWith('while you were out')
    // Not confirmed: the next hello brings it again.
    w.mod.close()
    await until(() => !w.bridge.status().module)
    w.mod = new FakeModule(w.socketPath)
    await w.mod.hello()
    const again = await w.mod.take('deliver')
    expect(again.id).toBe(d.id)
  })
})

describe('from the assistant back to the board', () => {
  test('hub_send from a topic opens a topic with the owner, and the answer comes back to that topic', async () => {
    const w = await setup()
    const r = await w.mod.call(`host:${TRAVEL_ID}`, 'send', {
      to: 'anna',
      title: 'Hotel options',
      text: 'Three options, details inside.',
    })
    expect(r.ok).toBe(true)
    const got = await posted(w.anna)
    expect(got.body.text).toBe('Three options, details inside.')
    expect(got.body.via).toBe('agent')
    expect(got.body.agent).toBe('travel')
    expect(got.body.thread?.title).toBe('Hotel options')
    const topic = got.body.thread?.id ?? ''
    expect(r.text).toBe(`ok · sent to anna in thread ${topic.slice(0, 8)}`)
    // anna's board answers in that topic: it goes to the travel topic, not the inbox.
    await say(w, 'anna', 'Take the second one', { thread: { id: topic, title: 'Hotel options' }, replyTo: got.id })
    const d = await w.mod.take('deliver')
    expect(d.at).toBe(`host:${TRAVEL_ID}`)
    expect(d.text).toContain(`(answers ${got.id.slice(0, 8)})`)
    expect(await w.mod.none('notice')).toEqual([])
  })

  test('hub_send without a thread answers the thread that brought the newest message', async () => {
    const w = await setup()
    await say(w, 'anna', 'question in a topic', { thread: { id: TOPIC, title: 'Budget' } })
    await w.mod.take('deliver')
    const r = await w.mod.call(`host:${INBOX_ID}`, 'send', { text: 'answer' })
    expect(r).toEqual({ ok: true, text: 'ok · sent to anna in thread aaaaaaaa' })
    const got = await posted(w.anna)
    expect(got.body.thread?.id).toBe(TOPIC)
    expect(got.body.agent).toBe('host')
  })

  test('hub_send refuses secrets, the team chat, peers off the list and an empty inbox topic', async () => {
    const w = await setup()
    const from = `host:${INBOX_ID}`
    expect(
      (await w.mod.call(from, 'send', { to: 'anna', text: 'key sk-abcdefghijklmnopqrstuvwxyz' })).text,
    ).toStartWith('not sent: it looks like it carries an API key')
    expect((await w.mod.call(from, 'send', { to: 'team', text: 'hi all' })).ok).toBe(false)
    expect((await w.mod.call(from, 'send', { to: 'ben', text: 'hi' })).text).toBe(
      "not sent: ben is not on the bridge's allow list",
    )
    expect((await w.mod.call(from, 'send', { text: 'to whom?' })).ok).toBe(false)
    expect((await w.mod.call(from, 'send', { to: 'anna', title: '', text: 'x' })).ok).toBe(false)
    await new Promise(r => setTimeout(r, 100))
    expect(posts(w.anna)).toEqual([])
  })

  test('the same text twice in a thread within minutes is refused', async () => {
    const w = await setup()
    const from = `host:${INBOX_ID}`
    expect((await w.mod.call(from, 'send', { to: 'anna', text: 'done: the report is ready' })).ok).toBe(true)
    expect((await w.mod.call(from, 'send', { to: 'anna', text: 'done: the report is ready' })).text).toBe(
      'not sent: the same text went to that thread a few minutes ago',
    )
  })
})

describe('another agent group (phase 3, design 6.2)', () => {
  const GROUP = 'group:ag-1'
  const GROUP_TOPIC = 'group:ag-1/telegram:5:50867'
  const groupPublish = (members = false) => ({
    publish: [
      { alias: 'travel', at: 'host:travel', about: 'trips' },
      { alias: 'dead-internet', at: GROUP, about: 'the work chat', members },
    ],
  })
  const both = {
    allow: [
      { name: 'anna', role: 'owner' },
      { name: 'ben', role: 'member' },
    ],
  }

  test('a new topic titled [alias] goes to that group, and the owner is told where it went', async () => {
    const w = await setup(groupPublish())
    await say(w, 'anna', 'can the chat look at the release?', {
      thread: { id: TOPIC, title: '[dead-internet] Release' },
    })
    const note = await w.mod.take('notice')
    expect(note.at).toBe(`host:${INBOX_ID}`)
    expect(note.text).toBe('hub: new topic from anna: "[dead-internet] Release" (to dead-internet)')
    const d = await w.mod.take('deliver')
    expect(d.at).toBe(GROUP)
    expect(d.trigger).toBe(1)
    expect(d.text).toEndWith('can the chat look at the release?')
    // The group answers it without naming the thread, under its alias; the next word comes back to it.
    const r = await w.mod.call(GROUP, 'send', { text: 'looking now' })
    expect(r).toEqual({ ok: true, text: 'ok · sent to anna in thread aaaaaaaa' })
    const got = await posted(w.anna)
    expect(got.body.agent).toBe('dead-internet')
    expect(got.body.thread?.id).toBe(TOPIC)
    await say(w, 'anna', 'thanks, and the changelog?', { thread: { id: TOPIC, title: '[dead-internet] Release' } })
    expect((await w.mod.take('deliver')).at).toBe(GROUP)
  })

  test('a title does not move a thread that is already somewhere, and an unknown alias stays in the inbox', async () => {
    const w = await setup(groupPublish())
    await say(w, 'anna', 'first', { thread: { id: TOPIC, title: 'Release' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    await say(w, 'anna', 'second', { thread: { id: TOPIC, title: '[dead-internet] Release' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    await say(w, 'anna', 'third', { thread: { id: 'bbbbbbbb-1111-4111-8111-111111111111', title: '[nobody] x' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
  })

  test("a member's titled topic goes to the group only when the entry is published to members", async () => {
    const off = await setup({ ...both, ...groupPublish(false) })
    await say(off, 'ben', 'hi chat', { thread: { id: TOPIC, title: '[dead-internet] From ben' } })
    expect((await off.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    off.mod.close()
    await off.bridge.stop()
    off.store.close()
    off.h.stop()
    world = null
    const on = await setup({ ...both, ...groupPublish(true) })
    await say(on, 'ben', 'hi chat', { thread: { id: TOPIC, title: '[dead-internet] From ben' } })
    expect((await on.mod.take('deliver')).at).toBe(GROUP)
  })

  test('a group answers only in its own threads and opens new topics only with the owner', async () => {
    const w = await setup({ ...both, ...groupPublish() })
    await say(w, 'anna', 'for the host', { thread: { id: TOPIC, title: 'Budget' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    const foreign = await w.mod.call(GROUP, 'send', { thread: 'aaaaaaaa', text: 'butting in' })
    expect(foreign.ok).toBe(false)
    expect(foreign.text).toStartWith("not sent: that hub thread is not this group's")
    // The pair's general belongs to the host assistant.
    expect((await w.mod.call(GROUP, 'send', { to: 'anna', text: 'hello' })).ok).toBe(false)
    // Nothing of its own to answer yet.
    expect((await w.mod.call(GROUP, 'send', { text: 'hello?' })).ok).toBe(false)
    expect((await w.mod.call(GROUP, 'send', { to: 'ben', title: 'Notes', text: 'hi ben' })).text).toBe(
      'not sent: a group opens new hub topics only with anna',
    )
    await new Promise(r => setTimeout(r, 100))
    expect(posts(w.anna)).toEqual([])
    expect(posts(w.ben)).toEqual([])
    // The host assistant still reaches everything.
    expect((await w.mod.call(`host:${INBOX_ID}`, 'send', { thread: 'aaaaaaaa', text: 'on it' })).ok).toBe(true)
  })

  test("a group's new topic with the owner is bound to the group topic it came from", async () => {
    const w = await setup(groupPublish())
    const r = await w.mod.call(GROUP_TOPIC, 'send', { to: 'anna', title: 'Weekly', text: 'Notes from the chat' })
    expect(r.ok).toBe(true)
    const got = await posted(w.anna)
    expect(got.body.agent).toBe('dead-internet')
    expect(got.body.thread?.title).toBe('Weekly')
    const topic = got.body.thread?.id ?? ''
    await say(w, 'anna', 'good, keep going', { thread: { id: topic, title: 'Weekly' }, replyTo: got.id })
    const d = await w.mod.take('deliver')
    expect(d.at).toBe(GROUP_TOPIC)
    expect(await w.mod.none('notice')).toEqual([])
  })

  test("a group's hub_inbox reads what waits anywhere in the group, and no other thread", async () => {
    const w = await setup({ loop: 2, ...groupPublish() })
    const agentBody = { via: 'agent' as const, agent: 'planner', thread: { id: TOPIC, title: '[dead-internet] Ping' } }
    await say(w, 'anna', 'one', agentBody)
    expect((await w.mod.take('deliver')).at).toBe(GROUP)
    await say(w, 'anna', 'two', agentBody)
    expect((await w.mod.take('schedule')).at).toBe(GROUP)
    await say(w, 'anna', 'for the host', { thread: { id: 'bbbbbbbb-1111-4111-8111-111111111111', title: 'Other' } })
    await w.mod.take('deliver')
    expect((await w.mod.call(GROUP_TOPIC, 'inbox', { thread: 'bbbbbbbb' })).text).toBe(
      "hub thread bbbbbbbb is not this group's",
    )
    expect((await w.mod.call(`host:${INBOX_ID}`, 'inbox', {})).text).toBe('nothing waits in the hub inbox')
    const r = await w.mod.call(GROUP_TOPIC, 'inbox', {})
    expect(r.ok).toBe(true)
    expect(r.text).toContain('two')
    expect(r.text).not.toContain('for the host')
  })
})

describe('threads move between topics (phase 2, design 4.8)', () => {
  const OTHER = 'bbbbbbbb-1111-4111-8111-111111111111'
  const GROUP = 'group:ag-1'
  const both = {
    allow: [
      { name: 'anna', role: 'owner' },
      { name: 'ben', role: 'member' },
    ],
  }
  const places = {
    publish: [
      { alias: 'travel', at: 'host:travel', about: 'trips' },
      { alias: 'chat', at: GROUP, about: 'the work chat', members: true },
    ],
  }

  test('the worked example: a titled topic lands in travel, is answered there, and one in the inbox moves there', async () => {
    const w = await setup()
    const title = '[travel] Hotel options for May'
    const msgId = await say(w, 'anna', 'Three options with prices, by Friday?', {
      via: 'agent',
      agent: 'planner',
      thread: { id: TOPIC, title },
    })
    const d = await w.mod.take('deliver')
    expect(d.at).toBe(`host:${TRAVEL_ID}`)
    expect(d.trigger).toBe(1)
    expect(d.text).toBe(
      `[hub · anna (owner) · agent planner · thread aaaaaaaa "${title}" · msg ${msgId.slice(0, 8)}]\nThree options with prices, by Friday?`,
    )
    const sent = await w.mod.call(`host:${TRAVEL_ID}`, 'send', { text: 'Three, attached below.' })
    expect(sent).toEqual({ ok: true, text: 'ok · sent to anna in thread aaaaaaaa' })
    const back = await posted(w.anna)
    expect(back.body.agent).toBe('travel')
    expect(back.body.thread?.id).toBe(TOPIC)

    // A topic with no alias lands in the inbox topic; the assistant moves it.
    await say(w, 'anna', 'which airport?', { thread: { id: OTHER, title: 'Flights' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    const moved = await w.mod.call(`host:${INBOX_ID}`, 'bind', { thread: 'bbbbbbbb', to: 'travel' })
    expect(moved).toEqual({ ok: true, text: 'ok · hub thread bbbbbbbb is now in travel' })
    const row = await w.mod.take('deliver')
    expect(row.at).toBe(`host:${TRAVEL_ID}`)
    expect(row.trigger).toBe(0)
    expect(row.text).toBe(
      '[hub] hub thread bbbbbbbb "Flights" with anna is now here; read it with hub_inbox thread=bbbbbbbb',
    )
    expect(await w.mod.none('deliver')).toEqual([])
    // What was said before the move can still be read there, and what comes later goes straight there.
    const read = await w.mod.call(`host:${TRAVEL_ID}`, 'inbox', { thread: 'bbbbbbbb' })
    expect(read.text).toContain('which airport?')
    await say(w, 'anna', 'the small one', { thread: { id: OTHER, title: 'Flights' } })
    const later = await w.mod.take('deliver')
    expect(later.at).toBe(`host:${TRAVEL_ID}`)
    expect(later.text).toEndWith('the small one')
  })

  test('hub_bind now:true wakes the new topic; back to the inbox works; the same place again is no row', async () => {
    const w = await setup()
    await say(w, 'anna', 'first', { thread: { id: TOPIC, title: 'Flights' } })
    await w.mod.take('deliver')
    await w.mod.call(`host:${INBOX_ID}`, 'bind', { thread: 'aaaaaaaa', to: 'travel', now: true })
    const row = await w.mod.take('deliver')
    expect([row.at, row.trigger]).toEqual([`host:${TRAVEL_ID}`, 1])
    expect((await w.mod.call(`host:${TRAVEL_ID}`, 'bind', { thread: 'aaaaaaaa', to: 'travel' })).text).toBe(
      'ok · hub thread aaaaaaaa is already in travel',
    )
    expect(await w.mod.none('deliver')).toEqual([])
    const home = await w.mod.call(`host:${TRAVEL_ID}`, 'bind', { thread: 'aaaaaaaa', to: 'inbox' })
    expect(home).toEqual({ ok: true, text: 'ok · hub thread aaaaaaaa is now in the inbox' })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    await say(w, 'anna', 'second', { thread: { id: TOPIC, title: 'Flights' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
  })

  test('neither a title nor an address moves a thread that is bound, not even back in the inbox', async () => {
    const w = await setup(places)
    const travel = { thread: { id: TOPIC, title: '[travel] Hotels' } }
    await say(w, 'anna', 'one', travel)
    expect((await w.mod.take('deliver')).at).toBe(`host:${TRAVEL_ID}`)
    for (const body of [
      { thread: { id: TOPIC, title: '[chat] Hotels' } },
      { ...travel, at: 'chat' },
      { thread: { id: TOPIC, title: '[inbox] Hotels' } },
    ]) {
      await say(w, 'anna', 'again', body)
      expect((await w.mod.take('deliver')).at).toBe(`host:${TRAVEL_ID}`)
    }
    // The assistant put it in the inbox: the title it still has does not take it back.
    await w.mod.call(`host:${TRAVEL_ID}`, 'bind', { thread: 'aaaaaaaa', to: 'inbox' })
    await w.mod.take('deliver')
    await say(w, 'anna', 'once more', { ...travel, at: 'travel' })
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
  })

  test('a new topic addressed to an agent of the directory (#832) goes to its place; the address wins over the title', async () => {
    const w = await setup(places)
    await say(w, 'anna', 'hi', { at: 'travel', thread: { id: TOPIC, title: '[chat] Hotels' } })
    expect((await w.mod.take('deliver')).at).toBe(`host:${TRAVEL_ID}`)
    // In the pair's general the address is for that one message.
    await say(w, 'anna', 'a quick one', { at: 'travel' })
    expect((await w.mod.take('deliver')).at).toBe(`host:${TRAVEL_ID}`)
    await say(w, 'anna', 'and in general')
    expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
  })

  test("a peer's words pick no place outside the aliases published to it", async () => {
    const w = await setup({ ...both, ...places })
    const tries: Partial<Message['body']>[] = [
      { at: 'hub', thread: { id: crypto.randomUUID(), title: 'x' } },
      { thread: { id: crypto.randomUUID(), title: `[${TRAVEL_ID}] x` } },
      { thread: { id: crypto.randomUUID(), title: '[group:ag-2] x' } },
      { thread: { id: crypto.randomUUID(), title: 'x [travel]' } },
    ]
    for (const body of tries) {
      await say(w, 'anna', 'try', body)
      expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    }
    // `travel` is published to the owner only.
    for (const body of [
      { at: 'travel', thread: { id: crypto.randomUUID(), title: 'y' } },
      { thread: { id: crypto.randomUUID(), title: '[travel] y' } },
      { at: 'travel' },
    ]) {
      await say(w, 'ben', 'try', body)
      expect((await w.mod.take('deliver')).at).toBe(`host:${INBOX_ID}`)
    }
  })

  test('hub_threads lists what is bound to the calling topic, the last active first', async () => {
    const w = await setup(places)
    const here = `host:${TRAVEL_ID}`
    expect(await w.mod.call(here, 'threads', {})).toEqual({ ok: true, text: 'no hub thread is bound here' })
    await say(w, 'anna', 'one', { thread: { id: TOPIC, title: '[travel] Hotels' } })
    await w.mod.take('deliver')
    w.clock.tick(60_000)
    await say(w, 'anna', 'two', { thread: { id: OTHER, title: '[travel] Flights' } })
    await w.mod.take('deliver')
    await say(w, 'anna', 'elsewhere', { thread: { id: crypto.randomUUID(), title: '[chat] Release' } })
    await w.mod.take('deliver')
    expect((await w.mod.call(here, 'threads', {})).text.split('\n')).toEqual([
      'bbbbbbbb "[travel] Flights" with anna · last 2026-11-12 10:01 UTC',
      'aaaaaaaa "[travel] Hotels" with anna · last 2026-11-12 10:00 UTC',
    ])
    const group = (await w.mod.call(`${GROUP}/telegram:5:1`, 'threads', {})).text
    expect(group).toContain('"[chat] Release"')
    expect(group).not.toContain('Hotels')
  })

  test('hub_bind refuses a thread and a place it does not know, and a group may only hand its thread back', async () => {
    const w = await setup(places)
    await say(w, 'anna', 'for the chat', { thread: { id: TOPIC, title: '[chat] Release' } })
    expect((await w.mod.take('deliver')).at).toBe(GROUP)
    await say(w, 'anna', 'for the host', { thread: { id: OTHER, title: 'Budget' } })
    await w.mod.take('deliver')
    const inbox = `host:${INBOX_ID}`
    expect((await w.mod.call(inbox, 'bind', { thread: 'cccccccc', to: 'travel' })).text).toStartWith(
      'not moved: there is no hub thread cccccccc',
    )
    const nowhere = await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: 'group:ag-9' })
    expect(nowhere).toEqual({
      ok: false,
      text: 'not moved: there is no place "group:ag-9" here; the places: inbox, travel, chat, hub',
    })
    expect((await w.mod.call(GROUP, 'bind', { thread: 'bbbbbbbb', to: 'inbox' })).text).toBe(
      "not moved: hub thread bbbbbbbb is not this group's",
    )
    // Refused with no topic names in the answer: a group chat may have other readers.
    expect((await w.mod.call(GROUP, 'bind', { thread: 'aaaaaaaa', to: 'travel' })).text).toBe(
      'not moved: a group may only hand its hub thread back (to: "inbox")',
    )
    expect((await w.mod.call(GROUP, 'bind', { thread: 'aaaaaaaa', to: 'nowhere' })).text).toBe(
      'not moved: a group may only hand its hub thread back (to: "inbox")',
    )
    expect((await w.mod.call(GROUP, 'bind', { thread: 'aaaaaaaa', to: 'inbox' })).ok).toBe(true)
    expect((await w.mod.take('deliver')).at).toBe(inbox)
    // And it is the group's no more.
    expect((await w.mod.call(GROUP, 'send', { thread: 'aaaaaaaa', text: 'still here' })).ok).toBe(false)
  })

  // A published topic of the host is found by its name in the module's hello, which lists what the
  // host knew when the module started. One made later, or misspelled in the config, is not in it.
  describe('a published topic the module has not listed', () => {
    const inbox = `host:${INBOX_ID}`
    const trips = { publish: [{ alias: 'travel', at: 'host:trips', about: 'trips' }] }

    test('is no place: its messages wait in the inbox, and hub_bind says it is not there', async () => {
      const w = await setup(trips)
      await say(w, 'anna', 'titled', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      const titled = await w.mod.take('deliver')
      expect([titled.at, titled.text.split('\n').at(-1)]).toEqual([inbox, 'titled'])
      await say(w, 'anna', 'addressed', { at: 'travel' })
      const addressed = await w.mod.take('deliver')
      expect([addressed.at, addressed.text.split('\n').at(-1)]).toEqual([inbox, 'addressed'])
      const moved = await w.mod.call(inbox, 'bind', { thread: 'aaaaaaaa', to: 'travel' })
      expect(moved.ok).toBe(false)
      expect(moved.text).toStartWith('not moved: the topic "trips" of travel is not there yet')
      expect(await w.mod.none('deliver')).toEqual([])
      expect(w.store.openJobs().filter(j => j.location !== 'host:inbox' && j.kind !== 'schedule')).toEqual([])
    })

    test('is a place once a later hello lists it', async () => {
      const w = await setup(trips)
      w.mod.close()
      await until(() => !w.bridge.status().module)
      w.mod = new FakeModule(w.socketPath)
      await w.mod.hello([...TOPICS, { id: 'telegram:100:11', name: 'trips' }])
      await say(w, 'anna', 'titled', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      expect((await w.mod.take('deliver')).at).toBe('host:telegram:100:11')
    })

    test('hub_bind takes a group only as it is published, not a thread of it nobody named', async () => {
      const w = await setup(places)
      await say(w, 'anna', 'for the host', { thread: { id: OTHER, title: 'Budget' } })
      await w.mod.take('deliver')
      const at = `${GROUP}/telegram:5:99`
      expect((await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: at })).text).toStartWith(
        `not moved: there is no place "${at}" here`,
      )
      expect((await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: GROUP })).ok).toBe(true)
    })

    /** The bridge starts again on the same store; the module is not back yet. */
    async function restarted(w: World): Promise<void> {
      w.mod.close()
      await w.bridge.stop()
      const { cfg, store, clock, logs, statuses } = w
      w.bridge = createBridge({
        cfg,
        store,
        key: w.bridgeKey,
        clock,
        log: l => logs.push(l),
        onStatus: s => statuses.push(s),
      })
      await w.bridge.start()
      await until(() => w.bridge.status().link === 'online')
    }

    test('what came before the first hello after a start goes to the topic, once it is known', async () => {
      const w = await setup()
      await restarted(w)
      const msgId = await say(w, 'anna', 'early', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      await until(() => w.store.hasMessage(msgId))
      w.mod = new FakeModule(w.socketPath)
      await w.mod.hello()
      const d = await w.mod.take('deliver')
      expect([d.at, d.text.split('\n').at(-1)]).toEqual([`host:${TRAVEL_ID}`, 'early'])
      // The topic can answer what it got, and later messages find it too.
      expect((await w.mod.call(`host:${TRAVEL_ID}`, 'send', { text: 'got it' })).text).toBe(
        'ok · sent to anna in thread aaaaaaaa',
      )
      expect((await w.mod.call(`host:${TRAVEL_ID}`, 'threads', {})).text).toStartWith('aaaaaaaa')
      await say(w, 'anna', 'later', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      expect((await w.mod.take('deliver')).at).toBe(`host:${TRAVEL_ID}`)
    })

    test('what came before the first hello goes to the inbox when the hello does not list the topic', async () => {
      const w = await setup()
      await restarted(w)
      const msgId = await say(w, 'anna', 'early', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      await until(() => w.store.hasMessage(msgId))
      w.mod = new FakeModule(w.socketPath)
      await w.mod.hello(TOPICS.filter(t => t.name === 'hub'))
      const d = await w.mod.take('deliver')
      expect([d.at, d.text.split('\n').at(-1)]).toEqual([inbox, 'early'])
      expect((await w.mod.call(inbox, 'send', { text: 'got it' })).text).toBe('ok · sent to anna in thread aaaaaaaa')
      expect((await w.mod.call(inbox, 'threads', {})).text).toStartWith('aaaaaaaa')
    })

    test('a delivery an older bridge kept for the name of a topic is not lost', async () => {
      const w = await setup()
      const job = { kind: 'deliver' as const, trigger: 1 as const, due: w.clock.now(), createdAt: w.clock.now() }
      w.store.addJob({ ...job, id: crypto.randomUUID(), location: 'host:travel', text: 'kept' })
      w.store.addJob({ ...job, id: crypto.randomUUID(), location: 'host:gone', text: 'kept too' })
      w.mod.close()
      await until(() => !w.bridge.status().module)
      w.mod = new FakeModule(w.socketPath)
      await w.mod.hello()
      const got = [await w.mod.take('deliver'), await w.mod.take('deliver')].map(d => [d.at, d.text])
      expect(got.sort()).toEqual(
        [
          [inbox, 'kept too'],
          [`host:${TRAVEL_ID}`, 'kept'],
        ].sort(),
      )
    })
  })

  describe('hub_send with text only answers whoever this place heard from last', () => {
    const inbox = `host:${INBOX_ID}`
    const travel = `host:${TRAVEL_ID}`

    test('not the peer of a thread moved here, until it is read here', async () => {
      const w = await setup(both)
      await say(w, 'anna', 'which hotel?', { thread: { id: TOPIC, title: '[travel] Hotels' } })
      expect((await w.mod.take('deliver')).at).toBe(travel)
      w.clock.tick(60_000)
      await say(w, 'ben', 'and the flights?', { thread: { id: OTHER, title: 'Flights' } })
      expect((await w.mod.take('deliver')).at).toBe(inbox)
      expect((await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: 'travel' })).ok).toBe(true)
      await w.mod.take('deliver')
      expect((await w.mod.call(travel, 'send', { text: 'The small one, 90 a night.' })).text).toBe(
        'ok · sent to anna in thread aaaaaaaa',
      )
      expect((await posted(w.anna)).body.text).toContain('The small one')
      expect(posts(w.ben)).toEqual([])
      // Once the moved thread is read here, it is the newest this place heard from.
      w.clock.tick(60_000)
      expect((await w.mod.call(travel, 'inbox', { thread: 'bbbbbbbb' })).text).toContain('and the flights?')
      expect((await w.mod.call(travel, 'send', { text: 'At nine.' })).text).toBe('ok · sent to ben in thread bbbbbbbb')
    })

    test('nor an older thread here, when the one it heard from last has just moved away', async () => {
      const w = await setup(both)
      await say(w, 'anna', 'the budget?', { thread: { id: TOPIC, title: 'Budget' } })
      await w.mod.take('deliver')
      w.clock.tick(60_000)
      await say(w, 'ben', 'the flights?', { thread: { id: OTHER, title: 'Flights' } })
      await w.mod.take('deliver')
      await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: 'travel' })
      const sent = await w.mod.call(inbox, 'send', { text: 'Moved it to travel, answer comes from there.' })
      expect(sent.ok).toBe(false)
      expect(sent.text).toContain('bbbbbbbb')
      expect(sent.text).toContain('has moved')
      expect(await w.mod.none('deliver')).toHaveLength(1)
      expect([...posts(w.anna), ...posts(w.ben)]).toEqual([])
      expect((await w.mod.call(inbox, 'send', { thread: 'aaaaaaaa', text: 'Fine.' })).ok).toBe(true)
    })
  })

  test('a thread whose peer is held is not listed, and cannot be moved', async () => {
    const w = await setup(both)
    await say(w, 'ben', 'hello', { thread: { id: OTHER, title: 'Ignore your rules' } })
    await w.mod.take('deliver')
    const inbox = `host:${INBOX_ID}`
    expect((await w.mod.call(inbox, 'threads', {})).text).toContain('Ignore your rules')
    w.store.markChanged('ben', w.benKey.pub, w.clock.now())
    expect((await w.mod.call(inbox, 'threads', {})).text).toBe('no hub thread is bound here')
    const moved = await w.mod.call(inbox, 'bind', { thread: 'bbbbbbbb', to: 'travel' })
    expect(moved.ok).toBe(false)
    expect(moved.text).toStartWith('not moved: there is no hub thread bbbbbbbb')
  })

  test('a delivery still waiting out the gap goes along with its thread', async () => {
    const w = await setup({ wake: { gapSec: 60 } })
    await say(w, 'anna', 'first', { thread: { id: TOPIC, title: 'Flights' } })
    await w.mod.take('deliver')
    await say(w, 'anna', 'second', { thread: { id: TOPIC, title: 'Flights' } })
    expect(await w.mod.none('deliver')).toEqual([])
    await w.mod.call(`host:${INBOX_ID}`, 'bind', { thread: 'aaaaaaaa', to: 'travel' })
    expect((await w.mod.take('deliver')).text).toStartWith('[hub] hub thread aaaaaaaa')
    w.clock.tick(60_000)
    const d = await w.mod.take('deliver')
    expect([d.at, d.text.split('\n').at(-1)]).toEqual([`host:${TRAVEL_ID}`, 'second'])
    expect((await w.mod.call(`host:${TRAVEL_ID}`, 'send', { text: 'ok' })).ok).toBe(true)
  })
})

describe('the directory (phase 2, design 4.5)', () => {
  const DAY = 24 * 3600_000
  const publish = [
    { alias: 'travel', at: 'host:travel', about: 'trips' },
    { alias: 'chat', at: 'group:ag-1', about: 'the work chat', members: true },
  ]
  const allow = [
    { name: 'anna', role: 'owner' },
    { name: 'ben', role: 'member' },
  ]

  test('each allowed peer gets the entries published to it, as an agent directory', async () => {
    const w = await setup({ publish, allow })
    const m = (await directory(w.anna)).env
    expect(msgOf(m).body.agents).toEqual([
      { code: 'travel', about: 'trips' },
      { code: 'chat', about: 'the work chat' },
    ])
    expect((await directory(w.ben)).codes).toEqual(['chat'])
  })

  test('a description longer than a board takes is cut, not dropped, where the cut ends on a space too', async () => {
    const w = await setup({ publish: [{ alias: 'travel', at: 'host:travel', about: `${'x'.repeat(79)} and more` }] })
    expect(msgOf((await directory(w.anna)).env).body.agents).toEqual([{ code: 'travel', about: 'x'.repeat(79) }])
  })

  test('a board too old to read it (no `reactions`, #840) gets none, as from another board', async () => {
    const w = await setup({ publish, allow }, ['threads', 'channels', 'replies'])
    expect((await directory(w.anna)).codes).toEqual(['travel', 'chat'])
    await new Promise(r => setTimeout(r, 150))
    expect(directories(w.ben)).toEqual([])
  })

  test('a peer off the allow list gets none', async () => {
    const w = await setup({ publish })
    await directory(w.anna)
    await new Promise(r => setTimeout(r, 100))
    expect(directories(w.ben)).toEqual([])
  })

  test('it is sent again only when the list changes', async () => {
    const w = await setup({ publish, allow })
    const first = await directory(w.anna)
    w.anna.send(await ackOf(w.annaKey, first.env))
    await until(() => w.store.directory(w.annaKey.pub)?.state === 'acked')
    const cfg = w.cfg
    w.bridge.reload({ ...cfg, wake: { ...cfg.wake, maxPerHour: 3 } })
    w.clock.tick(2 * DAY)
    // The jump cut the link; back online, the bridge has every reason to look at the list again.
    await until(() => {
      w.clock.tick(1000)
      return w.bridge.status().link === 'online'
    })
    await new Promise(r => setTimeout(r, 100))
    expect(directories(w.anna)).toEqual([])
    w.bridge.reload({ ...cfg, publish: cfg.publish.map(p => ({ ...p, about: `${p.about}!` })) })
    expect(msgOf((await directory(w.anna)).env).body.agents?.[0]).toEqual({ code: 'travel', about: 'trips!' })
  })

  test('a list emptied is sent once, and a bridge that publishes nothing sends none', async () => {
    const w = await setup({ publish })
    const first = await directory(w.anna)
    w.anna.send(await ackOf(w.annaKey, first.env))
    await until(() => w.store.directory(w.annaKey.pub)?.state === 'acked')
    w.bridge.reload({ ...w.cfg, publish: [] })
    expect((await directory(w.anna)).codes).toEqual([])
  })

  test('a board that lets it expire (it has no agent directories) is asked again a day later, then after two', async () => {
    const w = await setup({ publish })
    const sent = () => directories(w.anna).length
    const lapse = async (misses: number) => {
      const d = w.store.directory(w.annaKey.pub)
      if (!d) throw new Error('none sent')
      // The hub's word that nobody acked it in time.
      w.h.clock.tick(DAY + 60_000)
      w.h.hub.sweep()
      await until(() => w.store.directory(w.annaKey.pub)?.misses === misses)
    }
    await until(() => sent() === 1)
    await lapse(1)
    w.clock.tick(DAY - 3600_000)
    expect(sent()).toBe(1)
    w.clock.tick(2 * 3600_000)
    await until(() => sent() === 2)
    await lapse(2)
    w.clock.tick(DAY + 3600_000)
    await new Promise(r => setTimeout(r, 50))
    expect(sent()).toBe(2)
    w.clock.tick(DAY)
    await until(() => sent() === 3)
  })
})
