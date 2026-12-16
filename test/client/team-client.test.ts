// A hub member without a board (src/client): the copies it builds, what it reads, and two such
// members (a person and their agents) against the real hub, with a board-like member beside them.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  buildPost,
  buildReact,
  CLIENT_CAPS,
  createHubLink,
  GENERAL,
  type HubLink,
  joinHub,
  type KeyPair,
  type Message,
  newThread,
  type RosterPeer,
  readIncoming,
  sealForPost,
  TEAM,
} from '../../src/client/index.ts'
import { boxBytes, openEnvelope, sign } from '../../src/core/team.ts'
import { generateBoxKey, unwrapSecret } from '../../src/core/team-box.ts'
import { fileContext, openFile } from '../../src/core/team-file.ts'
import { type Client, type Harness, keys, msgOf, startHarness } from '../hub/harness.ts'

const TS = '2026-12-16T10:00:00.000Z'
const BOARD = ['threads', 'channels', 'replies', 'reactions']
const peer = (key: KeyPair, name: string, caps?: string[]): RosterPeer => ({
  peer: key.pub,
  name,
  online: true,
  last_seen: null,
  ...(caps && { caps }),
})

describe('buildPost', () => {
  test('a team post: one copy per member, the post id on each, the thread and the agent mark where the board reads them', async () => {
    const [me, ben, old] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const roster = [peer(me, 'Nicholas agents', CLIENT_CAPS), peer(ben, 'Ben', BOARD), peer(old, 'Old')]
    const built = await buildPost({
      key: me,
      roster,
      to: TEAM,
      text: ' build is green ',
      speaker: { by: 'agent', name: 'release-check' },
      ts: TS,
    })
    if (!built.ok) throw new Error(built.error)
    expect(built.thread).toBe(`team/${GENERAL}`)
    expect(built.copies.map(c => c.msg.to)).toEqual([ben.pub, old.pub])
    const [toBen, toOld] = built.copies.map(c => c.msg) as [Message, Message]
    expect(toBen.id).toBe(built.post)
    expect(toBen.body).toEqual({
      text: 'build is green',
      via: 'agent',
      agent: 'release-check',
      thread: { id: GENERAL, group: true },
      post: built.post,
    })
    // A board that reads no threads gets the words with the team in front, and the mark without the name.
    expect(toOld.body).toEqual({ text: '[team] build is green', via: 'agent' })
    expect(toOld.ttl_s).toBe(604_800)
    for (const c of built.copies) expect((await openEnvelope(c.env)).ok).toBe(true)
  })

  test("the person's post carries no mark; a pair's general carries no thread", async () => {
    const [me, ben] = (await keys(2)) as [KeyPair, KeyPair]
    const built = await buildPost({
      key: me,
      roster: [peer(ben, 'Ben', BOARD)],
      to: ben.pub,
      text: 'hi',
      speaker: { by: 'person' },
      ts: TS,
    })
    if (!built.ok) throw new Error(built.error)
    expect(built.thread).toBe(`${ben.pub}/${GENERAL}`)
    expect(built.copies[0]?.msg.body).toEqual({ text: 'hi' })
    expect(built.copies[0]?.msg.ttl_s).toBe(86_400)
  })

  test('a channel goes to its members only, as a channel to boards that read channels', async () => {
    const [me, ben, cleo, dan] = (await keys(4)) as [KeyPair, KeyPair, KeyPair, KeyPair]
    const ch = newThread(
      { title: 'Release', members: [ben.pub, cleo.pub] },
      me.pub,
      () => '11111111-1111-4111-8111-111111111111',
    )
    if (!ch) throw new Error('no channel')
    const roster = [peer(ben, 'Ben', BOARD), peer(cleo, 'Cleo', ['threads']), peer(dan, 'Dan', BOARD)]
    const built = await buildPost({
      key: me,
      roster,
      to: TEAM,
      thread: ch,
      text: 'go',
      speaker: { by: 'person' },
      ts: TS,
    })
    if (!built.ok) throw new Error(built.error)
    expect(built.copies.map(c => c.msg.to).sort()).toEqual([ben.pub, cleo.pub].sort())
    const byTo = new Map(built.copies.map(c => [c.msg.to, c.msg.body]))
    expect(byTo.get(ben.pub)?.thread).toEqual({ ...ch, group: true })
    // Cleo's board reads threads but not channels: the words with the title in front, no thread.
    expect(byTo.get(cleo.pub)).toEqual({ text: '[Release] go' })
  })

  test('refuses what a board refuses: empty or long text, a peer not on the roster, a reply that is no id', async () => {
    const [me, ben, stranger] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const base = { key: me, roster: [peer(ben, 'Ben', BOARD)], speaker: { by: 'person' as const }, ts: TS }
    expect(await buildPost({ ...base, to: ben.pub, text: '  ' })).toEqual({ ok: false, error: 'text' })
    expect(await buildPost({ ...base, to: ben.pub, text: 'x'.repeat(4001) })).toEqual({ ok: false, error: 'text' })
    expect(await buildPost({ ...base, to: stranger.pub, text: 'hi' })).toEqual({ ok: false, error: 'peer' })
    expect(await buildPost({ ...base, to: ben.pub, text: 'hi', replyTo: 'nope' })).toEqual({
      ok: false,
      error: 'reply',
    })
    expect(await buildPost({ ...base, to: TEAM, text: 'hi', roster: [] })).toEqual({ ok: false, error: 'nobody' })
  })

  test('a reaction goes only to boards that read reactions', async () => {
    const [me, ben, old] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const target = crypto.randomUUID()
    const r = await buildReact({
      key: me,
      roster: [peer(ben, 'Ben', BOARD), peer(old, 'Old', ['threads'])],
      to: TEAM,
      target,
      emoji: '👍',
      op: 'add',
      speaker: { by: 'person' },
      ts: TS,
    })
    if (!r.ok) throw new Error(r.error)
    expect(r.copies.map(c => c.msg.to)).toEqual([ben.pub])
    expect(r.copies[0]?.msg.body.react).toEqual({ to: target, emoji: '👍', op: 'add' })
  })
})

describe('readIncoming', () => {
  test('files a team post under team/<id>, with its wire id, the agent and the reply', async () => {
    const [me, ben] = (await keys(2)) as [KeyPair, KeyPair]
    const post = crypto.randomUUID()
    const reply = crypto.randomUUID()
    const msg: Message = {
      v: 1,
      id: crypto.randomUUID(),
      from: ben.pub,
      to: me.pub,
      kind: 'question',
      reply_to: null,
      ts: TS,
      ttl_s: 60,
      body: { text: 'done', via: 'agent', agent: 'ci', thread: { id: GENERAL, group: true }, post, replyTo: reply },
    }
    expect(readIncoming(msg, me.pub)).toMatchObject({
      kind: 'message',
      wire: post,
      thread: `team/${GENERAL}`,
      agent: { name: 'ci' },
      replyTo: reply,
      text: 'done',
    })
    // A pair's message with no thread files under that pair's general; no mark, no agent.
    const plain = { ...msg, body: { text: 'hi' } }
    expect(readIncoming(plain, me.pub)).toMatchObject({
      kind: 'message',
      thread: `${ben.pub}/${GENERAL}`,
      wire: msg.id,
    })
    expect(readIncoming(plain, me.pub)).not.toHaveProperty('agent')
  })

  test('drops a channel message that names members without this member or the sender', async () => {
    const [me, ben, cleo] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const msg: Message = {
      v: 1,
      id: crypto.randomUUID(),
      from: ben.pub,
      to: me.pub,
      kind: 'question',
      reply_to: null,
      ts: TS,
      ttl_s: 60,
      body: {
        text: 'x',
        thread: { id: crypto.randomUUID(), title: 'C', group: true, members: [ben.pub, cleo.pub].sort() },
      },
    }
    expect(readIncoming(msg, me.pub)).toBeNull()
  })
})

describe('two headless members against the real hub', () => {
  let h: Harness | undefined
  const links: HubLink[] = []
  afterEach(() => {
    for (const l of links.splice(0)) l.stop()
    h?.stop()
    h = undefined
  })

  async function member(hub: string, key: KeyPair, name: string, inbox: Message[], roster: RosterPeer[]) {
    const joined = await joinHub(
      { hub, invite: (h as Harness).invite(), name, key, keyWasSaved: false },
      {
        tryMs: 3000,
        tries: 1,
        probe: async () => ({ ok: true, steps: [] }) as never,
        say: () => {},
        pause: async () => {},
      },
    )
    expect(joined.ok).toBe(true)
    let online!: () => void
    const up = new Promise<void>(r => {
      online = r
    })
    const link = createHubLink({
      hub,
      key,
      caps: CLIENT_CAPS,
      client: 'test-client/1',
      log: () => {},
      onWelcome: () => online(),
      onRoster: peers => roster.splice(0, roster.length, ...peers),
      onPresence: f => {
        // A presence carries the member's caps as its newest hello said them: a join's short
        // connection says none, the member's own link says them after it.
        const p = roster.find(x => x.peer === f.peer)
        if (p) Object.assign(p, { online: f.online }, f.caps && { caps: f.caps })
        else
          roster.push({ peer: f.peer, name: '?', online: f.online, last_seen: null, ...(f.caps && { caps: f.caps }) })
      },
      onMessage: async msg => {
        inbox.push(msg)
      },
      onState: () => {},
      onRefused: () => {},
      unsettled: () => [],
    })
    links.push(link)
    link.start()
    await up
    return link
  }

  test("the person's words carry no mark, the agents' words do, and a board's answer reaches the person", async () => {
    h = await startHarness()
    const hub = h.url.replace(/\/v1$/, '')
    const [nick, agents, benKey] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const ben: Client = await h.join(benKey, 'Ben', undefined, BOARD)
    const nickIn: Message[] = []
    const agentsIn: Message[] = []
    const nickRoster: RosterPeer[] = []
    const agentsRoster: RosterPeer[] = []
    const nickLink = await member(hub, nick, 'Nicholas', nickIn, nickRoster)
    const agentsLink = await member(hub, agents, 'Nicholas agents', agentsIn, agentsRoster)
    // Wait until each roster shows the others.
    for (let i = 0; i < 100 && (nickRoster.length < 3 || agentsRoster.length < 3); i++)
      await new Promise(r => setTimeout(r, 10))

    const mine = await buildPost({
      key: nick,
      roster: nickRoster,
      to: TEAM,
      text: 'who takes the import?',
      speaker: { by: 'person' },
      ts: TS,
    })
    if (!mine.ok) throw new Error(mine.error)
    for (const c of mine.copies) expect(nickLink.send(c.env)).toBe(true)
    const theirs = await buildPost({
      key: agents,
      roster: agentsRoster,
      to: TEAM,
      text: 'I can draft it',
      speaker: { by: 'agent', name: 'importer' },
      replyTo: mine.post,
      ts: TS,
    })
    if (!theirs.ok) throw new Error(theirs.error)
    for (const c of theirs.copies) expect(agentsLink.send(c.env)).toBe(true)

    const first = msgOf((await ben.take('deliver')).env)
    const second = msgOf((await ben.take('deliver')).env)
    const [fromNick, fromAgents] = first.from === nick.pub ? [first, second] : [second, first]
    expect(fromNick.body).toEqual({
      text: 'who takes the import?',
      thread: { id: GENERAL, group: true },
      post: mine.post,
    })
    expect(fromAgents.from).toBe(agents.pub)
    expect(fromAgents.body).toMatchObject({ via: 'agent', agent: 'importer', replyTo: mine.post })

    // The agents' member got the person's team post too, filed under the team's general.
    for (let i = 0; i < 100 && !agentsIn.length; i++) await new Promise(r => setTimeout(r, 10))
    expect(readIncoming(agentsIn[0] as Message, agents.pub)).toMatchObject({
      kind: 'message',
      thread: `team/${GENERAL}`,
    })

    // Ben's board answers the person in their pair; the link acks it once it is kept.
    const answer = await buildPost({
      key: benKey,
      roster: [peer(nick, 'Nicholas', CLIENT_CAPS)],
      to: nick.pub,
      text: 'thanks',
      speaker: { by: 'person' },
      ts: TS,
    })
    if (!answer.ok) throw new Error(answer.error)
    ben.send({ t: 'send', env: answer.copies[0]?.env })
    for (let i = 0; i < 100 && !nickIn.some(m => m.from === benKey.pub); i++) await new Promise(r => setTimeout(r, 10))
    const got = nickIn.find(m => m.from === benKey.pub) as Message
    expect(readIncoming(got, nick.pub)).toMatchObject({
      kind: 'message',
      text: 'thanks',
      thread: `${benKey.pub}/${GENERAL}`,
    })
    // The hub says queued, delivered, then acked with the person's member's signed ack.
    let state = await ben.take('state')
    while (state.state !== 'acked') state = await ben.take('state')
    expect(state.id).toBe(got.id)
    expect(state.ack?.by).toBe(nick.pub)
  })
})

describe('files', () => {
  test('a file is sealed for the boards that take files, and the others read that one was sent', async () => {
    const [me, ben, old] = (await keys(3)) as [KeyPair, KeyPair, KeyPair]
    const benBox = await generateBoxKey()
    const claim = { key: benBox.pub, sig: await sign(ben.pkcs8, boxBytes({ box: benBox.pub, peer: ben.pub })) }
    const roster = [{ ...peer(ben, 'Ben', [...BOARD, 'files']), box: claim }, peer(old, 'Old', BOARD)]
    const bytes = new TextEncoder().encode('%PDF-1.7 the estimate')
    const sealed = await sealForPost(bytes, 'LOE.pdf', roster, 25 * 1024 * 1024)
    if (!sealed.ok) throw new Error(sealed.error)
    expect(sealed.file.takers).toEqual([ben.pub])
    const built = await buildPost({
      key: me,
      roster,
      to: TEAM,
      text: '',
      speaker: { by: 'agent', name: 'estimate' },
      file: sealed.file,
      ts: TS,
    })
    if (!built.ok) throw new Error(built.error)
    const toBen = built.copies.find(c => c.msg.to === ben.pub)?.msg as Message
    const toOld = built.copies.find(c => c.msg.to === old.pub)?.msg as Message
    expect(toBen.body.text).toBe('')
    expect(toOld.body.text).toBe('a file was sent; update the board to receive it')
    // Ben's board opens it with its box key.
    const ref = toBen.body.file
    if (!ref) throw new Error('no file')
    const secret = await unwrapSecret(ref.key, ref.eph, { peer: ben.pub, box: benBox }, fileContext(ref.blob))
    if (!secret) throw new Error('no secret')
    const opened = await openFile(ref, sealed.file.blob.bytes, secret)
    expect(opened.ok && new TextDecoder().decode(opened.bytes)).toBe('%PDF-1.7 the estimate')
    expect(opened.ok && opened.meta.name).toBe('LOE.pdf')
    // Nobody who takes files, or a forged box: nothing is sealed.
    const forged = [
      {
        ...peer(ben, 'Ben', [...BOARD, 'files']),
        box: { key: benBox.pub, sig: claim.sig.replace(/^./, c => (c === 'A' ? 'B' : 'A')) },
      },
    ]
    expect(await sealForPost(bytes, 'LOE.pdf', forged, 25 * 1024 * 1024)).toEqual({ ok: false, error: 'files_nobody' })
    expect(await sealForPost(bytes, 'LOE.pdf', roster, 10)).toEqual({ ok: false, error: 'file_big' })
  })
})
