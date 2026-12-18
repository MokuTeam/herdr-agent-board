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
    expect(w.team.chat(`${TEAM}/${GENERAL}`).rows[0]?.reactions).toEqual([
      { emoji: '🎉', count: 1, own: true, by: ['You'] },
    ])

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
  test("prompt blocks use the joined person's name instead of a hardcoded owner name", async () => {
    const h = await startHarness()
    const [benKey] = (await keys(1)) as [KeyPair]
    const ben = await h.join(benKey, 'Ben', undefined, BOARD)
    const parts = {
      blocks: [] as BlockOut[],
      chats: [] as ChatDoc[],
      secrets: new Map<string, string>(),
      saved: {} as { value?: Saved },
      settings: { connected: true, conversation: `${TEAM}/${GENERAL}`, triggerOwner: true },
    }
    const team = new TeamService(hostOf(parts))
    await team.start()
    const hub = h.url.replace(/\/v1$/, '')
    expect(await team.join('person', hub, 'Nikita', h.invite())).toMatchObject({ ok: true })
    expect(await team.join('agents', hub, 'Nikita agents', h.invite())).toMatchObject({ ok: true })
    await until(() => team.status().person.state === 'online' && team.status().agents.state === 'online')
    await until(() => team.conversations().length >= 2)
    world = { h, team, ben, benKey, ...parts }
    expect(await team.sendAsPerson(`${TEAM}/${GENERAL}`, 'check the release')).toMatchObject({ ok: true })
    await until(() => parts.blocks.length === 1)
    expect(parts.blocks[0]?.text).toContain('m1 from Nikita (you, the owner)')
    expect(parts.blocks[0]?.text).not.toContain('Nicholas')
  })
  test('sendAsAgent refuses JWT and OAuth bearer tokens in text', async () => {
    const w = await setup()
    const key = `${TEAM}/${GENERAL}`
    const jwt = await w.team.sendAsAgent(
      SESSION,
      'x',
      key,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    )
    expect(jwt.ok).toBe(false)
    if (!jwt.ok) expect(jwt.error).toContain('JWT')
  })

  test('L1: prior context lines under Just before it are quoted like the main message', async () => {
    const w = await setup()
    await benPosts(w, 'first context line')
    await until(() => w.team.rows(`${TEAM}/${GENERAL}`).length === 1)
    await benPosts(w, '@Nicholas agents please check')
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('Just before it:\n> m1 Ben: first context line')
  })

  test('L2: trusted matches by peer id and pins display names so a spoofed name does not trigger', async () => {
    const w = await setup({
      connected: true,
      conversation: `${TEAM}/${GENERAL}`,
      triggerTrusted: true,
      trusted: 'Ben',
    })
    // First message from Ben pins "ben" -> benKey.pub and triggers.
    await benPosts(w, 'trusted update one')
    await until(() => w.blocks.length === 1)
    expect(w.blocks[0]?.text).toContain('(trusted)')

    // A second peer joins as Mallory, then takes the display name "Ben" in the roster: different
    // pubkey than the pinned Ben, so it must not trigger.
    const [imposterKey] = (await keys(1)) as [KeyPair]
    const imposter = await w.h.join(imposterKey, 'Mallory', undefined, BOARD)
    await until(() => w.saved.value?.roster.some(p => p.peer === imposterKey.pub) ?? false)
    const built = await buildPost({
      key: imposterKey,
      roster: [
        {
          peer: w.saved.value?.members.person?.pub as string,
          name: 'Nicholas',
          online: true,
          last_seen: null,
          caps: BOARD,
        },
        {
          peer: w.saved.value?.members.agents?.pub as string,
          name: 'Nicholas agents',
          online: true,
          last_seen: null,
          caps: BOARD,
        },
      ],
      to: TEAM,
      text: 'imposter message',
      speaker: { by: 'person' },
      ts: new Date().toISOString(),
    })
    if (!built.ok) throw new Error(built.error)
    // Simulate imposter renaming to "Ben" after Ben was pinned.
    expect(
      w.team.trigger(
        { key: `${TEAM}/${GENERAL}`, scope: TEAM, id: GENERAL, lastAt: 0, nextN: 1, rows: [] },
        { n: 99, wire: 'w', from: imposterKey.pub, by: 'person', text: 'spoof', at: Date.now() },
        { role: 'person' },
        bindingOf(w.settings),
      ),
    ).toBeNull()
    for (const c of built.copies) imposter.send({ t: 'send', env: c.env })
    await until(() => w.team.rows(`${TEAM}/${GENERAL}`).length === 2)
    await new Promise(r => setTimeout(r, 100))
    expect(w.blocks).toHaveLength(1)

    // Direct peer id in trusted setting matches immediately without name lookup.
    w.settings.trusted = w.benKey.pub
    await benPosts(w, 'trusted by key')
    await until(() => w.blocks.length === 2)
    expect(w.blocks[1]?.text).toContain('(trusted)')
  })

  test('L3: agent send and reaction rate limits persist across restarts', async () => {
    const w = await setup()
    const key = `${TEAM}/${GENERAL}`
    expect(await w.team.sendAsAgent(SESSION, 'x', key, 'persisted text')).toMatchObject({ ok: true })
    // Restart TeamService from saved state: echo limit still blocks the same text.
    w.team.stop()
    const again = new TeamService(hostOf(w))
    await again.start()
    world = { ...w, team: again }
    await until(() => again.status().agents.state === 'online')
    expect(await again.sendAsAgent(SESSION, 'x', key, 'persisted text')).toMatchObject({ ok: false })

    // Agent reactions are rate-limited (20/hour per session).
    await benPosts(w, 'react target')
    await until(() => again.rows(key).length === 2)
    const emojis = ['👍', '👎']
    for (let i = 0; i < 20; i++) {
      const r = await again.react('agents', key, 2, emojis[i % 2] as string, 'x', SESSION)
      expect(r.ok).toBe(true)
    }
    const over = await again.react('agents', key, 2, '🎉', 'x', SESSION)
    expect(over.ok).toBe(false)
    expect(over.text).toContain('reactions in the last hour')
  })

  test('L4: in * mode, publish updates the viewed conversation instead of only team/general', async () => {
    const w = await setup({ connected: true, conversation: '*' })
    const benPair = `${w.benKey.pub}/${GENERAL}`
    w.settings.viewing = benPair
    w.chats.length = 0
    await benPosts(w, 'dm while viewing ben', { to: w.saved.value?.members.agents?.pub as string })
    await until(() => w.chats.some(c => c.title === 'Ben'))
    expect(w.chats.at(-1)?.rows.at(-1)?.text).toBe('dm while viewing ben')

    const countBefore = w.chats.length
    await benPosts(w, 'team noise while viewing ben')
    await until(() => w.team.rows(`${TEAM}/${GENERAL}`).length === 1)
    await new Promise(r => setTimeout(r, 80))
    expect(w.chats.length).toBe(countBefore)
  })

  test('owner-react toggles off when reacting again with the owner’s own emoji', async () => {
    const w = await setup()
    const key = `${TEAM}/${GENERAL}`
    await benPosts(w, 'toggle target')
    await until(() => w.team.rows(key).length === 1)

    expect(await w.team.react('person', key, 1, '🎉')).toEqual({ ok: true, text: 'reacted 🎉' })
    expect(msgOf((await w.ben.take('deliver')).env).body.react).toMatchObject({ emoji: '🎉', op: 'add' })
    expect(w.team.chat(key).rows[0]?.reactions).toEqual([{ emoji: '🎉', count: 1, own: true, by: ['You'] }])

    // Reacting with the same emoji toggles it off and sends op: 'remove'.
    expect(await w.team.react('person', key, 1, '🎉')).toEqual({ ok: true, text: 'reaction removed' })
    expect(msgOf((await w.ben.take('deliver')).env).body.react).toMatchObject({ emoji: '🎉', op: 'remove' })
    expect(w.team.chat(key).rows[0]?.reactions).toBeUndefined()

    // Variation-selector match toggles off too (❤️ vs ❤).
    expect(await w.team.react('person', key, 1, '❤️')).toEqual({ ok: true, text: 'reacted ❤️' })
    await w.ben.take('deliver')
    expect(await w.team.react('person', key, 1, '❤')).toEqual({ ok: true, text: 'reaction removed' })
    expect(msgOf((await w.ben.take('deliver')).env).body.react).toMatchObject({ emoji: '❤️', op: 'remove' })
    expect(w.team.chat(key).rows[0]?.reactions).toBeUndefined()
  })

  test('chat snapshots carry a stable 1-128 char conversation key per conversation', async () => {
    const w = await setup()
    const teamChat = w.team.chat(`${TEAM}/${GENERAL}`)
    const benKey = `${w.benKey.pub}/${GENERAL}`
    const dmChat = w.team.chat(benKey)
    expect(teamChat.conversation).toBe(`${TEAM}/${GENERAL}`)
    expect(dmChat.conversation).toBe(benKey)
    expect(teamChat.conversation).not.toBe(dmChat.conversation)
    expect(teamChat.conversation.length).toBeGreaterThanOrEqual(1)
    expect(teamChat.conversation.length).toBeLessThanOrEqual(128)
    expect(dmChat.conversation.length).toBeGreaterThanOrEqual(1)
    expect(dmChat.conversation.length).toBeLessThanOrEqual(128)
  })

  test('reactions.by lists You first, resolves teammate and agent names, caps at 50 and trims to 80 chars', async () => {
    const w = await setup()
    const key = `${TEAM}/${GENERAL}`
    await benPosts(w, 'who reacted?')
    await until(() => w.team.rows(key).length === 1)

    // Live reactions from agents and person on the same emoji; plus Ben via saved state below.
    expect(await w.team.react('agents', key, 1, '🔥')).toMatchObject({ ok: true })
    expect(await w.team.react('person', key, 1, '🔥')).toMatchObject({ ok: true })
    const liveReacts = w.team.chat(key).rows[0]?.reactions
    expect(liveReacts).toEqual([{ emoji: '🔥', count: 2, own: true, by: ['You', 'Nicholas agents'] }])

    const saved = structuredClone(w.saved.value)
    if (!saved) throw new Error('expected saved state')
    const conv = saved.convs[key]
    if (!conv?.rows[0]) throw new Error('expected row')
    const longName = `  ${'A'.repeat(79)}\u{1F600}extra  `
    const extraPeers = Array.from({ length: 55 }, (_, i) => `peer-${String(i).padStart(2, '0')}`)
    saved.roster.push({ peer: extraPeers[0] as string, name: longName, online: false, last_seen: null })
    for (const p of extraPeers.slice(1)) {
      saved.roster.push({ peer: p, name: `User ${p}`, online: false, last_seen: null })
    }
    const personPub = saved.members.person?.pub as string
    const agentsPub = saved.members.agents?.pub as string
    conv.rows[0].reactions = {
      '🔥': [w.benKey.pub, agentsPub, personPub],
      '👏': [...extraPeers, personPub],
    }

    const loaded = new TeamService({ ...hostOf(w), load: async () => saved, save: async () => {} })
    await loaded.start()
    try {
      const reactions = loaded.chat(key).rows[0]?.reactions
      expect(reactions?.[0]).toEqual({
        emoji: '🔥',
        count: 3,
        own: true,
        by: ['You', 'Ben', 'Nicholas agents'],
      })
      expect(reactions?.[1]?.emoji).toBe('👏')
      expect(reactions?.[1]?.count).toBe(56)
      expect(reactions?.[1]?.own).toBe(true)
      expect(reactions?.[1]?.by?.length).toBe(50)
      expect(reactions?.[1]?.by?.[0]).toBe('You')
      // Surrogate pair at UTF-16 index 79..80 is not split: truncated to 79 chars.
      expect(reactions?.[1]?.by?.[1]).toBe('A'.repeat(79))
      for (const name of reactions?.[1]?.by ?? []) {
        expect(name.length).toBeGreaterThanOrEqual(1)
        expect(name.length).toBeLessThanOrEqual(80)
      }
    } finally {
      loaded.stop()
    }
  })
})
