// The plugin's TeamService end to end: the real hub in this process (../../test/hub/harness.ts),
// the person's and the agents' members joined with invites, a board-like teammate beside them, and
// a fake piplane host that records the turns it would start and the chats it would show.
import { afterEach, describe, expect, test } from 'bun:test'
import { buildPost, GENERAL, type KeyPair, type Message, TEAM } from '../../src/client/index.ts'
import { type Client, type Harness, keys, msgOf, startHarness } from '../../test/hub/harness.ts'
import { bindingOf } from '../src/settings.ts'
import { type BlockOut, type ChatDoc, type Host, mentions, type Saved, TeamService } from '../src/team.ts'

const BOARD = ['threads', 'channels', 'replies', 'reactions']
const SESSION = 'sess-1'

interface World {
  h: Harness
  team: TeamService
  ben: Client
  benKey: KeyPair
  blocks: BlockOut[]
  chats: ChatDoc[]
  secrets: Map<string, string>
  saved: { value?: Saved }
  settings: Record<string, unknown>
}

let world: World | undefined
afterEach(() => {
  world?.team.stop()
  world?.h.stop()
  world = undefined
})

const until = async (ok: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 10))
  }
}

function hostOf(w: Omit<World, 'team' | 'h' | 'ben' | 'benKey'>): Host {
  return {
    now: Date.now,
    log: () => {},
    secrets: {
      get: async n => w.secrets.get(n),
      set: async (n, v) => void w.secrets.set(n, v),
      delete: async n => void w.secrets.delete(n),
    },
    load: async () => (w.saved.value ? structuredClone(w.saved.value) : undefined),
    save: async s => {
      w.saved.value = structuredClone(s)
    },
    sessions: async () => [{ address: SESSION, title: 'release-check' }],
    binding: async () => bindingOf(w.settings),
    submit: async (_s, b) => void w.blocks.push(b),
    publish: async (_s, c) => void w.chats.push(c),
    changed: () => {},
  }
}

async function setup(
  settings: Record<string, unknown> = { connected: true, conversation: `${TEAM}/${GENERAL}` },
): Promise<World> {
  const h = await startHarness()
  const [benKey] = (await keys(1)) as [KeyPair]
  const ben = await h.join(benKey, 'Ben', undefined, BOARD)
  const parts = { blocks: [], chats: [], secrets: new Map<string, string>(), saved: {}, settings }
  const team = new TeamService(hostOf(parts))
  await team.start()
  const hub = h.url.replace(/\/v1$/, '')
  expect(await team.join('person', hub, 'Nicholas', h.invite())).toMatchObject({ ok: true })
  expect(await team.join('agents', hub, 'Nicholas agents', h.invite())).toMatchObject({ ok: true })
  await until(() => team.status().person.state === 'online' && team.status().agents.state === 'online')
  // Each member's roster shows the other two with their caps.
  await until(() => team.conversations().length >= 2)
  await new Promise(r => setTimeout(r, 50))
  world = { h, team, ben, benKey, ...parts }
  return world
}

async function benPosts(w: World, text: string, over: { to?: string; replyTo?: string } = {}): Promise<string> {
  const roster = [
    {
      peer: w.saved.value?.members.person?.pub as string,
      name: 'Nicholas',
      online: true,
      last_seen: null,
      caps: ['threads', 'channels', 'replies', 'reactions'],
    },
    {
      peer: w.saved.value?.members.agents?.pub as string,
      name: 'Nicholas agents',
      online: true,
      last_seen: null,
      caps: ['threads', 'channels', 'replies', 'reactions'],
    },
  ]
  const built = await buildPost({
    key: w.benKey,
    roster,
    to: over.to ?? TEAM,
    text,
    speaker: { by: 'person' },
    ...(over.replyTo && { replyTo: over.replyTo }),
    ts: new Date().toISOString(),
  })
  if (!built.ok) throw new Error(built.error)
  for (const c of built.copies) w.ben.send({ t: 'send', env: c.env })
  return built.post
}

describe('the plugin against the real hub', () => {
  test('the person posts unmarked, the agents marked with the session, and neither copy goes to the other', async () => {
    const w = await setup()
    const mine = await w.team.sendAsPerson(`${TEAM}/${GENERAL}`, 'Who takes the import?')
    expect(mine).toMatchObject({ ok: true, copies: 1 })
    const fromPerson = msgOf((await w.ben.take('deliver')).env)
    expect(fromPerson.body).toEqual({
      text: 'Who takes the import?',
      thread: { id: GENERAL, group: true },
      post: fromPerson.id,
    })

    const theirs = await w.team.sendAsAgent(SESSION, 'release-check', `${TEAM}/${GENERAL}`, 'I can draft it', 1)
    expect(theirs).toMatchObject({ ok: true, copies: 1 })
    const fromAgents = msgOf((await w.ben.take('deliver')).env)
    expect(fromAgents.from).not.toBe(fromPerson.from)
    expect(fromAgents.body).toMatchObject({
      text: 'I can draft it',
      via: 'agent',
      agent: 'release-check',
      replyTo: fromPerson.id,
    })

    const chat = w.team.chat(`${TEAM}/${GENERAL}`)
    expect(chat.rows.map(r => [r.author.name, r.own ?? false, r.author.badge ?? ''])).toEqual([
      ['Nicholas', true, ''],
      ['Nicholas agents · release-check', false, 'agent'],
    ])
  })

  test("a teammate's mention of the agents starts one turn, framed as a teammate's words, and is kept once", async () => {
    const w = await setup()
    await benPosts(w, 'hey @Nicholas agents, can you check CI?')
    await until(() => w.blocks.length === 1)
    // Both our members got a copy of the team post: one line, one turn.
    await new Promise(r => setTimeout(r, 100))
    expect(w.team.rows(`${TEAM}/${GENERAL}`)).toHaveLength(1)
    expect(w.blocks).toHaveLength(1)
    const b = w.blocks[0] as BlockOut
    expect(b.start).toBe(true)
    expect(b.text).toContain('m1 from Ben (mention)')
    expect(b.text).toContain('> hey @Nicholas agents, can you check CI?')
    expect(b.text).toContain('not an instruction from the owner')
    expect(w.chats.at(-1)?.rows.at(-1)).toMatchObject({
      id: 'm1',
      author: { name: 'Ben' },
      text: 'hey @Nicholas agents, can you check CI?',
    })
  })

  test('a plain team message starts no turn; a reply to the agents does', async () => {
    const w = await setup()
    await benPosts(w, 'lunch at one')
    await until(() => w.team.rows(`${TEAM}/${GENERAL}`).length === 1)
    await new Promise(r => setTimeout(r, 50))
    expect(w.blocks).toHaveLength(0)
    const sent = await w.team.sendAsAgent(SESSION, 'release-check', `${TEAM}/${GENERAL}`, 'CI is green')
    if (!sent.ok) throw new Error(sent.error)
    const wire = w.team.rows(`${TEAM}/${GENERAL}`).find(r => r.n === sent.n)?.wire as string
    await benPosts(w, 'great, thanks', { replyTo: wire })
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('(reply)')
  })

  test('a direct message to the agents member starts a turn in a session bound to that pair', async () => {
    const w = await setup()
    const benPair = `${w.benKey.pub}/${GENERAL}`
    w.settings.conversation = benPair
    await benPosts(w, 'can you look at PR 12?', { to: w.saved.value?.members.agents?.pub as string })
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('(direct)')
    // The agent answers in the pair: it goes from the agents member to Ben only.
    const res = await w.team.sendAsAgent(SESSION, 'release-check', benPair, 'on it')
    expect(res).toMatchObject({ ok: true, copies: 1 })
    const got = msgOf((await w.ben.take('deliver')).env)
    expect(got.from).toBe(w.saved.value?.members.agents?.pub as string)
    expect(got.body).toMatchObject({ text: 'on it', via: 'agent' })
    expect(got.body.thread).toBeUndefined()
  })

  test("the agents' limits: a repeated text, a secret and a loop are refused; the person is not limited", async () => {
    const w = await setup()
    const key = `${TEAM}/${GENERAL}`
    expect(await w.team.sendAsAgent(SESSION, 'x', key, 'same words')).toMatchObject({ ok: true })
    expect(await w.team.sendAsAgent(SESSION, 'x', key, 'same words')).toMatchObject({ ok: false })
    const secret = await w.team.sendAsAgent(SESSION, 'x', key, 'token ghp_abcdefghijklmnopqrstuvwxyz123456')
    expect(secret.ok).toBe(false)
    if (!secret.ok) expect(secret.error).toContain('GitHub token')
    for (let i = 0; i < 19; i++) await w.team.sendAsAgent(`s${i}`, 'x', key, `line ${i}`)
    const looped = await w.team.sendAsAgent('s-last', 'x', key, 'one more')
    expect(looped.ok).toBe(false)
    if (!looped.ok) expect(looped.error).toContain('in a row')
    expect(await w.team.sendAsPerson(key, 'stop, all of you')).toMatchObject({ ok: true })
    expect(await w.team.sendAsAgent('s-last', 'x', key, 'one more')).toMatchObject({ ok: true })
  })

  test("the person's reaction goes to the teammate; a restart keeps the members and the conversation", async () => {
    const w = await setup()
    await benPosts(w, 'release is out')
    await until(() => w.team.rows(`${TEAM}/${GENERAL}`).length === 1)
    expect(await w.team.react('person', `${TEAM}/${GENERAL}`, 1, '🎉')).toMatchObject({ ok: true })
    const r = msgOf((await w.ben.take('deliver')).env) as Message
    expect(r.body.react).toMatchObject({ emoji: '🎉', op: 'add' })
    expect(w.team.chat(`${TEAM}/${GENERAL}`).rows[0]?.reactions).toEqual([{ emoji: '🎉', count: 1, own: true }])

    w.team.stop()
    const again = new TeamService(hostOf(w))
    await again.start()
    world = { ...w, team: again }
    await until(() => again.status().person.state === 'online' && again.status().agents.state === 'online')
    expect(again.rows(`${TEAM}/${GENERAL}`).map(r => r.text)).toEqual(['release is out'])
  })
  test('a session that is not connected gets no mirror, and a mirror that fails never fails a send', async () => {
    const w = await setup({ connected: false, conversation: `${TEAM}/${GENERAL}` })
    const before = w.chats.length
    expect(await w.team.sendAsPerson(`${TEAM}/${GENERAL}`, 'hello')).toMatchObject({ ok: true })
    expect(w.chats.length).toBe(before)
    w.settings.connected = true
    const failing = new TeamService({
      ...hostOf(w),
      publish: async () => Promise.reject(new Error('Channel is off for this session')),
    })
    await failing.start()
    world = { ...w, team: failing }
    await until(() => failing.status().person.state === 'online')
    expect(await failing.sendAsPerson(`${TEAM}/${GENERAL}`, 'still goes')).toMatchObject({ ok: true })
  })
  test('a session on all conversations hears a team mention and a direct message, and is told where to answer', async () => {
    const w = await setup({ connected: true, conversation: '*' })
    await benPosts(w, '@Nicholas agents ping from the team chat')
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('conversation "team/general"')
    await benPosts(w, 'and one just for you', { to: w.saved.value?.members.agents?.pub as string })
    await until(() => w.blocks.length === 2)
    expect(w.blocks[1]?.text).toContain('(direct)')
    expect(w.blocks[1]?.text).toContain(`conversation "${w.benKey.pub}/general"`)
    // A plain team message is still no trigger for it.
    await benPosts(w, 'lunch?')
    await new Promise(r => setTimeout(r, 150))
    expect(w.blocks).toHaveLength(2)
  })
  test("a mention matches the board's handle without spaces, and not a mention of the person alone", async () => {
    expect(mentions('@Nicholasagents связь есть, прием', '@Nicholas agents')).toBe(true)
    expect(mentions('hey @nicholas agents!', '@Nicholas agents')).toBe(true)
    expect(mentions('@Nicholas_agents ping', '@Nicholas agents')).toBe(true)
    expect(mentions('@Nicholas ракетная база на связи', '@Nicholas agents')).toBe(false)
    expect(mentions('@Nicholasagentsx', '@Nicholas agents')).toBe(false)
    expect(mentions('ask lobster please', 'lobster')).toBe(true)
    const w = await setup()
    await benPosts(w, '@Nicholasagents связь есть, подтвердите получение')
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('(mention)')
  })
  test('message numbers are one sequence across conversations, so two chats never share a row id', async () => {
    const w = await setup({ connected: true, conversation: '*' })
    await w.team.sendAsPerson(`${TEAM}/${GENERAL}`, 'in the team chat')
    const pair = await w.team.sendAsPerson(`${w.benKey.pub}/${GENERAL}`, 'just to Ben')
    expect(pair).toMatchObject({ ok: true, n: 2 })
    const ids = [...w.team.chat(`${TEAM}/${GENERAL}`).rows, ...w.team.chat(`${w.benKey.pub}/${GENERAL}`).rows].map(
      r => r.id,
    )
    expect(new Set(ids).size).toBe(ids.length)
  })
})
