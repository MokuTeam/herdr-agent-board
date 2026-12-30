// Addressing a peer's agent (#832) on one board against a socket the test plays the hub with: the
// directory each peer gets (every session in a lane shared with them, Agents on, by its handle; none
// archived), the peers' directories kept and shown, the handle on the addressed copy, and the router
// handing an addressed message to that session, or to the listener with a note. And that a board
// where no peer has Agents on sends, writes and routes exactly as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { configFile } from '../../src/adapters/config-file.ts'
import { archiveDir, stateDir, teamAgentsFile, teamDirectoryFile } from '../../src/adapters/paths.ts'
import { markRead, teamReadsFile } from '../../src/adapters/team-reads.ts'
import {
  changeAgents,
  changeDirectoryState,
  changePins,
  readDirectoryState,
  readInbox,
  readThreads,
} from '../../src/adapters/team-store.ts'
import {
  ackBytes,
  type Envelope,
  generateKey,
  type KeyPair,
  type Message,
  OUR_CAPS,
  sign,
} from '../../src/core/team.ts'
import { addressTarget } from '../../src/core/team-directory.ts'
import { MAX_DIRECTORY } from '../../src/core/team-wire.ts'
import { backoffMs } from '../../src/core/tunnel.ts'
import { dispatch } from '../../src/server/http.ts'
import { teamRoutes } from '../../src/server/routes/team.ts'
import {
  createTeamRouter,
  type NoticeEntry,
  type NoticeSchedule,
  type RouterItem,
} from '../../src/services/team-router.ts'
import { msgOf, question } from '../hub/harness.ts'
import { type FakeWs, handshake, type Setup, setup, stopAll, until } from '../support/team-service.ts'

afterEach(stopAll)

function memSchedule(): NoticeSchedule & { entries: (NoticeEntry & { text: string })[] } {
  const entries: (NoticeEntry & { text: string })[] = []
  let n = 0
  return {
    entries,
    list: () => entries,
    add: e =>
      void entries.push({ id: `e${++n}`, key: e.key, text: e.text, teamThread: e.teamThread, teamCount: e.teamCount }),
    update: (id, text, count) => {
      const e = entries.find(x => x.id === id)
      if (!e) return false
      e.text = text
      e.teamCount = count
      return true
    },
  }
}

const LANES = [
  { id: 'personal', color: 'green', paths: [] },
  { id: 'acme', title: 'Acme Corp', color: 'blue', paths: [] },
  { id: 'globex', title: 'Globex', color: 'red', paths: [] },
]

interface World {
  s: Setup
  ws: FakeWs
  me: string
  P: KeyPair
  Q: KeyPair
  schedule: ReturnType<typeof memSchedule>
  items: RouterItem[]
  router: ReturnType<typeof createTeamRouter>
}

/** What a board that reads a directory says at least: `reactions` came the day before it (#840). */
const CAPS = ['threads', 'replies', 'reactions']

/** A board online with anna (P) and ben (Q), both reading threads. */
async function world(actionOnly?: string[]): Promise<World> {
  let route: (e: Parameters<ReturnType<typeof createTeamRouter>['inbound']>[0]) => void = () => {}
  const cfg = { threads: { actionOnly }, team: { hub: 'ws://127.0.0.1:7443', name: 'me' }, categories: LANES }
  const s = setup(cfg.team, { onInbound: e => route(e) })
  const [P, Q] = [await generateKey(), await generateKey()]
  s.svc.start()
  const roster = [
    { peer: P.pub, name: 'anna', caps: CAPS },
    { peer: Q.pub, name: 'ben', caps: CAPS },
  ]
  const { ws, me } = await handshake(s, roster)
  const schedule = memSchedule()
  const items: RouterItem[] = [
    { key: 'sess-acme', name: 'acme-work', category: 'acme' },
    { key: 'sess-globex', name: 'globex-work', category: 'globex' },
    { key: 'sess-listener', name: 'day', category: 'personal' },
  ]
  const router = createTeamRouter({
    team: s.svc,
    cfg: cfg as never,
    items: () => items,
    schedule,
    now: () => s.clock.now(),
  })
  route = e => router.inbound(e)
  return { s, ws, me, P, Q, schedule, items, router }
}

const sent = (ws: FakeWs): Message[] => ws.of('send').map(f => msgOf((f as { env: Envelope }).env))

async function deliver(w: World, from: KeyPair, body: Partial<Message['body']> & { text: string }, ts?: string) {
  const env = await question(
    from,
    w.me,
    body.text,
    { body: body as Message['body'] },
    ts ?? new Date(w.s.clock.now()).toISOString(),
  )
  const before = w.ws.of('ack').length
  w.ws.recv({ t: 'deliver', env })
  await until(() => w.ws.of('ack').length > before, 'an ack')
  return msgOf(env).id
}

/** Anna's agents on with these lanes shared (acme by default), and a listener: acme-work is hers to address. */
function shareWithAnna(w: World, lanes: string[] = ['acme']): void {
  changeAgents(x => {
    x.peers[w.P.pub] = { on: true, lanes }
    x.listener = { key: 'sess-listener', name: 'day' }
  })
}

/** A session put in the archive (or on its way there): its record in the archive folder. */
function archive(key: string, state = 'archived'): void {
  mkdirSync(archiveDir(), { recursive: true })
  writeFileSync(join(archiveDir(), `${key}.json`), JSON.stringify({ key, session: key, state, held: [] }))
}

/** The hub's word on a message of ours; `acked` with the signed ack of `by` when given (none: unsigned). */
async function word(w: World, id: string | undefined, state: string, by?: KeyPair): Promise<void> {
  const ts = new Date(w.s.clock.now()).toISOString()
  const ack =
    state === 'acked' && by && id
      ? { by: by.pub, ts, sig: await sign(by.pkcs8, ackBytes({ by: by.pub, id, to: w.me, ts })) }
      : undefined
  w.ws.recv({ t: 'state', id, state, at: w.s.clock.now(), ...(ack && { ack }) })
}

describe('no peer with Agents on: as before #832', () => {
  test('no directory goes out, no file is written, the switches file is as it was', async () => {
    const w = await world()
    changeAgents(x => {
      x.peers[w.P.pub] = { on: false, lanes: ['acme'] }
    })
    const before = readFileSync(teamAgentsFile(), 'utf8')
    expect(await w.router.syncDirectory()).toBe(0)
    expect(sent(w.ws)).toEqual([])
    expect(existsSync(teamDirectoryFile())).toBe(false)
    expect(readFileSync(teamAgentsFile(), 'utf8')).toBe(before)
    expect(w.router.exposed([w.P.pub, w.Q.pub])).toEqual([])
  })

  test("the hub's word on any other message, or an error naming one, writes no directory file", async () => {
    const w = await world()
    await w.s.svc.post({ to: w.P.pub }, 'hello', { by: 'ui' })
    const [m] = sent(w.ws)
    await word(w, m?.id, 'queued')
    await word(w, crypto.randomUUID(), 'expired')
    w.ws.recv({ t: 'error', code: 'bad_frame', id: m?.id, message: 'x' })
    await Bun.sleep(30)
    expect(existsSync(teamDirectoryFile())).toBe(false)
  })

  test('a text that starts like a mention goes as plain words to a peer that sent no directory', async () => {
    const w = await world()
    const r = await w.s.svc.post({ to: w.P.pub }, '@anna.rev hi', { by: 'ui' })
    expect(r.ok).toBe(true)
    expect(sent(w.ws)[0]?.body).toEqual({ text: '@anna.rev hi' })
  })
})

describe('the directory this board sends: what the lanes shared reach', () => {
  test("every session in a lane shared with her, by its handle, to her only; the owner's panel shows it", async () => {
    const w = await world()
    shareWithAnna(w)
    expect(await w.router.syncDirectory()).toBe(1)
    const [d] = sent(w.ws)
    expect(d?.to).toBe(w.P.pub)
    expect(d?.ttl_s).toBe(86_400)
    expect(d?.body).toEqual({ text: 'agent directory', agents: [{ code: 'acme-work' }] })
    expect(readDirectoryState().handles).toEqual({ 'sess-acme': 'acme-work' })
    expect(w.router.exposed([w.P.pub, w.Q.pub])).toEqual([
      { code: 'acme-work', session: { key: 'sess-acme', name: 'acme-work' }, lane: 'acme', reaches: [w.P.pub] },
    ])
  })

  test('aliases travel only to peers who reach the session, in signed directory text with the original entry shape', async () => {
    const w = await world()
    shareWithAnna(w)
    changeDirectoryState(d => {
      Object.assign(d, { aliases: { 'sess-acme': 'Reports', 'sess-globex': 'Private' } })
    })
    expect(await w.router.syncDirectory()).toBe(1)
    const [d] = sent(w.ws)
    expect(d?.to).toBe(w.P.pub)
    expect(d?.body).toEqual({
      text: 'agent directory aliases/1 ["Reports"]',
      agents: [{ code: 'acme-work' }],
    })
    archive('sess-acme')
    await word(w, d?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'acked')
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(w.ws)[1]?.body).toEqual({ text: 'agent directory', agents: [] })
  })

  test('masters-only filters shared lanes, keeps old handles and leaves hand-offs available', async () => {
    const w = await world()
    const worker = { key: 'pane-test-2', name: 'Сборка 100%', category: 'acme', service: true as const }
    w.items.push(worker)
    writeCard('sess-acme', { teamMaster: true })
    writeCard('sess-globex', { teamMaster: true })
    shareWithAnna(w)
    changeDirectoryState(d => {
      d.aliases[worker.key] = 'build-worker'
    })
    await w.router.syncDirectory()
    const first = sent(w.ws)[0]
    expect(first?.body.text).toContain('build-worker')
    expect(first?.body.agents).toEqual([{ code: 'acme-work' }, { code: 'sborka-100' }])
    await word(w, first?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'initial directory acked')

    changeAgents(s => {
      s.mastersOnly = true
    })
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(w.ws)[1]?.body).toEqual({ text: 'agent directory', agents: [{ code: 'acme-work' }] })
    expect(w.router.exposed([w.P.pub, w.Q.pub]).map(x => x.code)).toEqual(['acme-work'])
    expect(readDirectoryState().handles[worker.key]).toBe('sborka-100')

    const thread = { id: crypto.randomUUID(), title: 'Direct message' }
    const key = `${w.P.pub}/${thread.id}`
    await deliver(w, w.P, { text: 'using a cached directory', thread, at: 'sborka-100' })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).toContain('@sborka-100, which reaches no agent here now')
    expect(readThreads()[key]?.handler).toBeNull()

    await deliver(w, w.P, { text: 'to the master', thread, at: 'acme-work' })
    expect(readThreads()[key]?.handler?.key).toBe('sess-acme')
    expect(w.router.assign(key, { key: worker.key })).toEqual({ ok: true })
    expect(readThreads()[key]?.handler?.key).toBe(worker.key)

    writeCard('sess-acme', { teamMaster: '' })
    expect(w.router.directoryFor(w.P.pub)).toEqual([])
    changeAgents(s => {
      delete s.mastersOnly
    })
    expect(w.router.directoryFor(w.P.pub)).toEqual([
      { code: 'acme-work' },
      { code: 'sborka-100', alias: 'build-worker' },
    ])
  })

  test('one at a time: the next change goes once her board acked the last; unchanged, nothing goes', async () => {
    const w = await world()
    shareWithAnna(w)
    expect(await w.router.syncDirectory()).toBe(1)
    const [d] = sent(w.ws)
    expect(await w.router.syncDirectory()).toBe(0)
    await word(w, d?.id, 'queued')
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'queued', 'queued')
    // globex shared too: a new list, held while the last is unread.
    shareWithAnna(w, ['acme', 'globex'])
    expect(await w.router.syncDirectory()).toBe(0)
    await word(w, d?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'acked')
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(w.ws)[1]?.body.agents).toEqual([{ code: 'acme-work' }, { code: 'globex-work' }])
    await word(w, sent(w.ws)[1]?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.mark.includes('globex') === true, 'settled')
    expect(await w.router.syncDirectory()).toBe(0)
    // The lane no longer shared: an empty list takes it back.
    changeAgents(x => {
      x.peers[w.P.pub] = { on: true, lanes: [] }
    })
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'acked again')
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(w.ws)[2]?.body).toEqual({ text: 'agent directory', agents: [] })
  })

  test('#840 a board too old to read a directory gets none, nor does an assistant; updated, it gets it', async () => {
    const w = await world()
    shareWithAnna(w)
    const says = (caps?: string[]) =>
      w.ws.recv({
        t: 'roster',
        peers: [{ peer: w.P.pub, name: 'anna', online: true, last_seen: null, ...(caps && { caps }) }],
      })
    // Before #778, with shared threads on; an assistant's bridge; a board from before caps (#216).
    for (const caps of [
      ['threads', 'channels', 'replies', 'files', 'work', 'work-at', 'work-reshare'],
      ['threads', 'replies', 'channels', 'assistant'],
      undefined,
    ]) {
      says(caps)
      await until(() => w.s.svc.view()?.roster.length === 1, 'the roster')
      expect(await w.router.syncDirectory()).toBe(0)
    }
    expect(sent(w.ws)).toEqual([])
    expect(readDirectoryState().sent[w.P.pub]).toBeUndefined()
    // Her board updated: its presence says what it reads now.
    w.ws.recv({ t: 'presence', peer: w.P.pub, online: true, at: w.s.clock.now(), caps: OUR_CAPS })
    await Bun.sleep(5)
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(w.ws)[0]?.body.agents).toEqual([{ code: 'acme-work' }])
  })

  test('a board that never acks: once expired it goes again after a day, then two; her own list resets that', async () => {
    const w = await world()
    shareWithAnna(w)
    await w.router.syncDirectory()
    await word(w, sent(w.ws)[0]?.id, 'expired')
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'expired', 'expired')
    expect(await w.router.syncDirectory()).toBe(0)
    w.s.clock.skew(86_400_000)
    expect(await w.router.syncDirectory()).toBe(1)
    await word(w, sent(w.ws)[1]?.id, 'expired')
    await until(() => readDirectoryState().sent[w.P.pub]?.misses === 2, 'two misses')
    w.s.clock.skew(86_400_000)
    expect(await w.router.syncDirectory()).toBe(0)
    // Her board sends a list of its own: it reads them, so ours goes now.
    await deliver(w, w.P, { text: 'agent directory', agents: [{ code: 'helper' }] })
    expect(await w.router.syncDirectory()).toBe(1)
  })

  test('an ack without her signature settles nothing; a stuck one counts as expired after its day at the hub', async () => {
    const w = await world()
    shareWithAnna(w)
    await w.router.syncDirectory()
    const [d] = sent(w.ws)
    await word(w, d?.id, 'acked')
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'queued', 'queued, not acked')
    await word(w, d?.id, 'acked', w.Q)
    await Bun.sleep(20)
    expect(readDirectoryState().sent[w.P.pub]?.state).toBe('queued')
    shareWithAnna(w, ['acme', 'globex'])
    expect(await w.router.syncDirectory()).toBe(0)
    // The final word never came: a day and a minute later it goes again.
    w.s.clock.skew(86_400_000 + 61_000)
    expect(await w.router.syncDirectory()).toBe(1)
  })

  test('a session in a lane shared with nobody now keeps its handle; another of that name gets -2', async () => {
    const w = await world()
    w.items.push({ key: 'sess-acme-2', name: 'acme-work', category: 'globex' })
    shareWithAnna(w)
    await w.router.syncDirectory()
    expect(readDirectoryState().handles).toEqual({ 'sess-acme': 'acme-work' })
    // acme no longer shared, globex shared: the other acme-work asks for the name.
    shareWithAnna(w, ['globex'])
    await w.router.syncDirectory()
    expect(readDirectoryState().handles).toEqual({
      'sess-acme': 'acme-work',
      'sess-acme-2': 'acme-work-2',
      'sess-globex': 'globex-work',
    })
  })

  test('at most 64 in one list, the first by handle', async () => {
    const w = await world()
    for (let i = 0; i < 70; i++)
      w.items.push({ key: `s${i}`, name: `agent ${String(i).padStart(2, '0')}`, category: 'acme' })
    shareWithAnna(w)
    expect(await w.router.syncDirectory()).toBe(1)
    const list = sent(w.ws)[0]?.body.agents ?? []
    expect(list).toHaveLength(64)
    expect(list[0]).toEqual({ code: 'acme-work' })
  })

  test('one the hub never answered goes again after a reconnect', async () => {
    const w = await world()
    shareWithAnna(w)
    expect(await w.router.syncDirectory()).toBe(1)
    w.ws.hangUp(1006)
    w.s.clock.tick(backoffMs(1, () => 0.5))
    await handshake(
      w.s,
      [
        { peer: w.P.pub, name: 'anna', caps: CAPS },
        { peer: w.Q.pub, name: 'ben', caps: CAPS },
      ],
      2,
    )
    const ws2 = w.s.sockets[1] as FakeWs
    expect(await w.router.syncDirectory()).toBe(1)
    expect(sent(ws2).filter(m => m.body.agents)).toHaveLength(1)
  })

  test('an empty board (its first look not done yet) shrinks no list', async () => {
    const w = await world()
    shareWithAnna(w)
    await w.router.syncDirectory()
    await word(w, sent(w.ws)[0]?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'acked')
    w.items.length = 0
    expect(await w.router.syncDirectory()).toBe(0)
    expect(sent(w.ws)).toHaveLength(1)
  })

  test('an archived session, or one being archived, is never listed', async () => {
    const w = await world()
    shareWithAnna(w)
    archive('sess-acme', 'closing')
    expect(w.router.directoryFor(w.P.pub)).toEqual([])
    expect(await w.router.syncDirectory()).toBe(0)
  })
})

describe("the peers' directories", () => {
  test('kept, newest only, never in the inbox; shown while their key is trusted', async () => {
    const w = await world()
    await deliver(
      w,
      w.P,
      { text: 'agent directory', agents: [{ code: 'helper', about: 'Answers' }] },
      '2026-11-26T10:00:00.000Z',
    )
    expect(w.s.svc.directories()).toEqual([
      { peer: w.P.pub, name: 'anna', agents: [{ code: 'helper', about: 'Answers' }], ts: '2026-11-26T10:00:00.000Z' },
    ])
    expect(w.s.svc.view()?.roster.find(p => p.peer === w.P.pub)).toMatchObject({ agents: true })
    expect(w.s.svc.view()?.roster.find(p => p.peer === w.Q.pub)).not.toHaveProperty('agents')
    await deliver(w, w.P, { text: 'agent directory', agents: [{ code: 'old' }] }, '2026-11-26T09:00:00.000Z')
    expect(w.s.svc.directories()[0]?.agents).toEqual([{ code: 'helper', about: 'Answers' }])
    expect(readInbox(w.P.pub)).toEqual([])
    changePins(p => {
      const pin = p[w.P.pub]
      if (pin) pin.status = 'changed'
    })
    expect(w.s.svc.directories()).toEqual([])
  })

  test('an empty directory marks a board that reads them (#842): directory, not agents; none sent: neither; a changed key: neither', async () => {
    const w = await world()
    const of = (peer: string) => w.s.svc.view()?.roster.find(p => p.peer === peer)
    expect(of(w.P.pub)).not.toHaveProperty('directory')
    await deliver(w, w.P, { text: 'agent directory', agents: [] }, '2026-11-26T10:00:00.000Z')
    expect(of(w.P.pub)).toMatchObject({ directory: true })
    expect(of(w.P.pub)).not.toHaveProperty('agents')
    expect(of(w.Q.pub)).not.toHaveProperty('directory')
    expect(w.s.svc.directories()).toEqual([])
    await deliver(w, w.P, { text: 'agent directory', agents: [{ code: 'helper' }] }, '2026-11-26T11:00:00.000Z')
    expect(of(w.P.pub)).toMatchObject({ directory: true, agents: true })
    changePins(p => {
      const pin = p[w.P.pub]
      if (pin) pin.status = 'changed'
    })
    expect(of(w.P.pub)).not.toHaveProperty('directory')
    expect(of(w.P.pub)).not.toHaveProperty('agents')
  })

  test('a post to her that starts with @Name.handle names the agent; a team post names it on her copy only (#875); one not listed is refused', async () => {
    const w = await world()
    await deliver(w, w.P, { text: 'agent directory', agents: [{ code: 'helper' }] })
    const r = await w.s.svc.post({ to: w.P.pub, thread: { title: '@helper: look' } }, '@anna.helper can you look', {
      by: 'ui',
    })
    expect(r.ok).toBe(true)
    expect(sent(w.ws)[0]?.body.at).toBe('helper')
    const t = await w.s.svc.post({ to: 'team', thread: { title: 'Weekly' } }, '@anna.helper in the team', { by: 'ui' })
    expect(t.ok).toBe(true)
    const copies = sent(w.ws).slice(1)
    expect(copies.map(c => [c.to, c.body.at, c.body.text])).toEqual([
      [w.P.pub, 'helper', '@anna.helper in the team'],
      [w.Q.pub, undefined, '@anna.helper in the team'],
    ])
    // A team post that names a code her board did not list is refused, as a pair's is.
    expect(await w.s.svc.post({ to: 'team' }, '@anna.nope all of you', { by: 'ui' })).toEqual({
      ok: false,
      error: 'agent',
    })
    expect(await w.s.svc.post({ to: w.P.pub }, '@anna.nope hi', { by: 'ui' })).toEqual({ ok: false, error: 'agent' })
    expect(await w.s.svc.post({ to: w.P.pub, at: { peer: w.P.pub, code: 'nope' } }, 'hi', { by: 'ui' })).toEqual({
      ok: false,
      error: 'agent',
    })
  })
})

describe('the router and an addressed message', () => {
  const topic = (): { id: string; title: string } => ({ id: crypto.randomUUID(), title: '@acme-work: look' })

  /** Anna can reach acme-work: her lane shared and its handle given (the first sync gives it). */
  async function ready(w: World): Promise<void> {
    shareWithAnna(w)
    await w.router.syncDirectory()
  }

  test('#1775 an exact address still reaches a quiet handler once, subsequent chat does not', async () => {
    const w = await world(['sess-acme', 'sess-listener'])
    await ready(w)
    const thread = topic()
    await deliver(w, w.P, { text: '@me.acme-work task', via: 'agent', thread, at: 'acme-work' })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-acme'])
    w.schedule.entries.length = 0
    await deliver(w, w.P, { text: 'ordinary', thread })
    expect(w.schedule.entries).toEqual([])
  })

  test('a handle she reaches: the session handles the topic and hears of it by its handle; its answer goes back there', async () => {
    const w = await world()
    await ready(w)
    const t = topic()
    const id = await deliver(w, w.P, { text: '@me.acme-work look', via: 'agent', thread: t, at: 'acme-work' })
    const key = `${w.P.pub}/${t.id}`
    expect(readThreads()[key]?.handler).toEqual({ key: 'sess-acme', name: 'acme-work' })
    expect(w.schedule.entries).toHaveLength(1)
    expect(w.schedule.entries[0]).toMatchObject({ key: 'sess-acme', teamThread: key })
    expect(w.schedule.entries[0]?.text).toBe(
      `anna's agent wrote to you as @acme-work in thread ${t.id.slice(0, 8)} (message ${id.slice(0, 8)}). Read it: board team thread ${t.id.slice(0, 8)}; answer there with board team reply ${t.id.slice(0, 8)} --to ${id.slice(0, 8)} "...".`,
    )
    const r = await w.router.agentPost({
      to: w.P.pub,
      thread: { id: t.id },
      text: 'looked',
      session: { key: 'sess-acme' },
    })
    expect(r).toMatchObject({ ok: true, sent: true, thread: key })
    expect(sent(w.ws).at(-1)?.body.thread?.id).toBe(t.id)
  })

  test.each([
    ['a handle nobody has', 'nobody', (_w: World) => {}],
    ['one in a lane not shared with her', 'globex-work', (_w: World) => {}],
    ['one whose session left the board', 'acme-work', (w: World) => void w.items.splice(0, 1)],
    ['one being archived', 'acme-work', (_w: World) => archive('sess-acme', 'closing')],
    ['one archived', 'acme-work', (_w: World) => archive('sess-acme')],
  ])('%s: the listener hears, with a note; nobody handles it; the session hears nothing', async (_n, code, change) => {
    const w = await world()
    shareWithAnna(w, ['acme', 'globex'])
    await w.router.syncDirectory()
    shareWithAnna(w)
    change(w)
    const t = topic()
    await deliver(w, w.P, { text: 'look', thread: t, at: code })
    const key = `${w.P.pub}/${t.id}`
    expect(readThreads()[key]?.handler).toBeNull()
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).toContain(`to @${code}, which reaches no agent here now`)
  })

  test('a topic another session handles stays with it; the addressed session hears of the message', async () => {
    const w = await world()
    await ready(w)
    const t = topic()
    const key = `${w.P.pub}/${t.id}`
    await deliver(w, w.P, { text: 'first', thread: t })
    w.s.svc.setThread(key, { handler: { key: 'sess-globex', name: 'globex-work' } })
    await deliver(w, w.P, { text: '@me.acme-work you too', thread: t, at: 'acme-work' })
    expect(readThreads()[key]?.handler?.key).toBe('sess-globex')
    expect(w.schedule.entries.at(-1)?.key).toBe('sess-acme')
  })

  test("a mention in the team chat (#875): the session hears of that message where it was written; the chat stays everyone's, no topic opens", async () => {
    const w = await world()
    await ready(w)
    // The team's own switches are off: the mention is weighed by anna's.
    const post = crypto.randomUUID()
    const id = await deliver(w, w.P, {
      text: '@me.acme-work can you look',
      via: 'agent',
      thread: { id: 'general', group: true },
      post,
      at: 'acme-work',
    })
    const ref = id.slice(0, 8)
    expect(w.schedule.entries).toHaveLength(1)
    expect(w.schedule.entries[0]).toMatchObject({ key: 'sess-acme', teamThread: 'team/general' })
    expect(w.schedule.entries[0]?.text).toBe(
      `anna's agent wrote to you as @acme-work in the team chat (message ${ref}). Read it: board team thread team; answer there with board team reply team --to ${ref} "...".`,
    )
    expect(readThreads()['team/general']?.handler ?? null).toBeNull()
    expect(Object.keys(readThreads()).filter(k => k.startsWith(`${w.P.pub}/`))).toEqual([])

    // Its answer goes to everyone in the chat: ben shares no lane with this board, so it waits for the owner.
    expect(
      await w.router.agentPost({
        to: 'team',
        thread: { id: 'general' },
        replyTo: id,
        text: 'not for ben',
        session: { key: 'sess-acme' },
      }),
    ).toMatchObject({ ok: true, sent: false, reason: 'lane' })
    // With acme shared with ben too, the reply goes to the chat by anna's switches: everyone reads it there.
    changeAgents(x => {
      x.peers[w.Q.pub] = { on: true, lanes: ['acme'] }
    })
    const before = sent(w.ws).length
    const r = await w.router.agentPost({
      to: 'team',
      thread: { id: 'general' },
      replyTo: id,
      text: 'looked: fine',
      session: { key: 'sess-acme' },
    })
    expect(r).toMatchObject({ ok: true, sent: true, thread: 'team/general' })
    const copies = sent(w.ws).slice(before)
    expect(copies.map(c => c.to).sort()).toEqual([w.P.pub, w.Q.pub].sort())
    // The reply names her post, the same on every member's copy (#370).
    for (const c of copies)
      expect(c.body).toMatchObject({ text: 'looked: fine', thread: { id: 'general', group: true }, replyTo: post })
    // Anything else there still goes by the team's switches: held while they are off.
    expect(
      await w.router.agentPost({
        to: 'team',
        thread: { id: 'general' },
        text: 'and more',
        session: { key: 'sess-acme' },
      }),
    ).toMatchObject({ ok: true, sent: false, reason: 'off' })
    // A session the message did not name gets no pass from it.
    expect(
      await w.router.agentPost({
        to: 'team',
        thread: { id: 'general' },
        replyTo: id,
        text: 'me too',
        session: { key: 'sess-globex' },
      }),
    ).toMatchObject({ ok: true, sent: false, reason: 'off' })
  })

  test('a mention in a channel she is in: the session hears of it there; a second one counts on the same notice', async () => {
    const w = await world()
    await ready(w)
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub].sort() }
    const first = await deliver(w, w.P, {
      text: '@me.acme-work one',
      thread: ch,
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    const last = await deliver(w, w.P, {
      text: '@me.acme-work two',
      thread: ch,
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(first).not.toBe(last)
    expect(w.schedule.entries).toHaveLength(1)
    expect(w.schedule.entries[0]).toMatchObject({ key: 'sess-acme', teamThread: `team/${ch.id}`, teamCount: 2 })
    expect(w.schedule.entries[0]?.text).toContain(`(2 new messages, the latest to you: ${last.slice(0, 8)})`)
    expect(w.schedule.entries[0]?.text).toContain(`--to ${last.slice(0, 8)}`)
    expect(readThreads()[`team/${ch.id}`]?.handler ?? null).toBeNull()
  })

  test('a reply in a channel with her alone goes by her switches; once her Agents are off it waits for the owner', async () => {
    const w = await world()
    await ready(w)
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub].sort() }
    const id = await deliver(w, w.P, {
      text: '@me.acme-work look',
      thread: ch,
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    const reply = (text: string) =>
      w.router.agentPost({ to: 'team', thread: { id: ch.id }, replyTo: id, text, session: { key: 'sess-acme' } })
    expect(await reply('looked')).toMatchObject({ ok: true, sent: true, thread: `team/${ch.id}` })
    expect(sent(w.ws).at(-1)?.to).toBe(w.P.pub)
    changeAgents(x => {
      x.peers[w.P.pub] = { on: false, lanes: ['acme'] }
    })
    expect(await reply('looked again')).toMatchObject({ ok: true, sent: false, reason: 'off' })
  })

  test('a muted team chat: an addressed message there reaches no session either', async () => {
    const w = await world()
    await ready(w)
    changeAgents(x => {
      x.peers.team = { on: false, lanes: [], muted: true }
    })
    await deliver(w, w.P, {
      text: '@me.acme-work hi',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.schedule.entries).toEqual([])
  })

  test('the addressed notice keeps its words when a plain message follows in the same chat', async () => {
    const w = await world()
    await ready(w)
    changeAgents(x => {
      x.peers.team = { on: true, lanes: ['acme'] }
      x.listener = { key: 'sess-acme', name: 'acme-work' }
    })
    const id = await deliver(w, w.P, {
      text: '@me.acme-work look',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    await deliver(w, w.Q, { text: 'unrelated', thread: { id: 'general', group: true }, post: crypto.randomUUID() })
    expect(w.schedule.entries).toHaveLength(1)
    expect(w.schedule.entries[0]).toMatchObject({ key: 'sess-acme', teamThread: 'team/general', teamCount: 2 })
    expect(w.schedule.entries[0]?.text).toContain(`--to ${id.slice(0, 8)}`)
    expect(w.schedule.entries[0]?.text).toContain('wrote to you as @acme-work')
  })

  test("a mention in the team chat from someone whose Agents are off: routed by the team's switches, as any team message", async () => {
    const w = await world()
    await ready(w)
    changeAgents(x => {
      x.peers[w.P.pub] = { on: false, lanes: ['acme'] }
      x.peers.team = { on: true, lanes: [] }
    })
    await deliver(w, w.P, {
      text: '@me.acme-work hi',
      thread: { id: crypto.randomUUID(), title: 'T', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).not.toContain('acme-work')
  })

  test('a handle that reaches no agent, in the team chat: the listener hears with a note naming the message', async () => {
    const w = await world()
    await ready(w)
    const id = await deliver(w, w.P, {
      text: '@me.globex-work hi',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'globex-work',
    })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).toContain(
      `in the team chat (message ${id.slice(0, 8)}) to @globex-work, which reaches no agent here now`,
    )
  })

  test("in a pair's general thread the session hears of it, and the thread stays the listener's", async () => {
    const w = await world()
    await ready(w)
    await deliver(w, w.P, { text: '@me.acme-work quick one', via: 'agent', at: 'acme-work' })
    expect(readThreads()[`${w.P.pub}/general`]?.handler).toBeNull()
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-acme'])
  })

  test('an empty board proves nothing: the message goes to the listener as any other, with no "gone" note', async () => {
    const w = await world()
    await ready(w)
    w.items.length = 0
    await deliver(w, w.P, { text: 'look', thread: topic(), at: 'acme-work' })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).not.toContain('reaches no agent')
  })

  test('Agents off for the sender: nothing reaches a session, as for any message', async () => {
    const w = await world()
    await ready(w)
    changeAgents(x => {
      x.peers[w.P.pub] = { on: false, lanes: ['acme'] }
    })
    await deliver(w, w.P, { text: 'look', thread: topic(), at: 'acme-work' })
    expect(w.schedule.entries).toEqual([])
  })
})

test("only the owner's team or channel post schedules a notice for their pane", async () => {
  const w = await world()
  shareWithAnna(w)
  await w.router.syncDirectory()
  const routes = teamRoutes(w.s.svc, w.router)
  const post = (path: string, body: unknown) => {
    const url = new URL(path, 'http://127.0.0.1:8000')
    const req = new Request(url, { method: 'POST', headers: { 'x-board': '1' }, body: JSON.stringify(body) })
    return dispatch(routes, req, url, path, { port: 8000, token: '', stale: () => false })
  }
  const text = '@me.acme-work check this'
  const sentByOwner = await post('/api/team/send', {
    to: 'team',
    thread: { title: 'Review', members: [w.P.pub] },
    text,
  })
  expect(sentByOwner.status).toBe(200)
  const { thread, id } = (await sentByOwner.json()) as { thread: string; id: string }
  expect(w.schedule.entries).toEqual([expect.objectContaining({ key: 'sess-acme', teamThread: thread, teamCount: 1 })])
  expect(w.schedule.entries[0]?.text).toContain(`me wrote to you as @acme-work`)
  expect(w.schedule.entries[0]?.text).toContain(id.slice(0, 8))
  expect(sent(w.ws).at(-1)?.body).toMatchObject({ text: `[Review] ${text}` })
  expect(sent(w.ws).at(-1)?.body).not.toHaveProperty('at')

  const rebuilt = createTeamRouter({
    team: w.s.svc,
    cfg: { ...w.s.cfg, categories: LANES } as never,
    items: () => w.items,
    schedule: w.schedule,
  })
  expect(rebuilt.addressedUnread(null)[thread]).toEqual([{ key: 'sess-acme', message: id, own: true }])
  rebuilt.readOwnerAddresses(thread, { key: 'sess-acme' }, [id])
  expect(w.router.addressedUnread(null)[thread]).toBeUndefined()
  changeAgents(x => {
    x.peers.team = { on: true, lanes: ['globex', 'acme'] }
  })
  const agentPost = await post('/api/team/post', { to: 'team', text, session: { key: 'sess-globex' } })
  expect(await agentPost.json()).toMatchObject({ ok: true, sent: true })
  expect(sent(w.ws).at(-1)?.body).toMatchObject({ text, via: 'agent' })
  expect(w.schedule.entries).toHaveLength(1)
  expect(w.router.addressedUnread(null)).toEqual({})
  expect((await post('/api/team/send', { to: w.P.pub, text })).status).toBe(200)
  expect(w.schedule.entries).toHaveLength(1)
  expect((await post('/api/team/send', { to: 'team', text: '@me just text' })).status).toBe(200)
  archive('sess-acme')
  expect(await (await post('/api/team/send', { to: 'team', text })).json()).toEqual({ ok: false, error: 'agent' })
})

describe('addressedUnread (#880)', () => {
  async function ready(w: World): Promise<void> {
    shareWithAnna(w)
    await w.router.syncDirectory()
  }

  test('team chat and channels: returns latest unread addressed message per thread and session, even with team switches off', async () => {
    const w = await world()
    await ready(w)
    // team chat mention weighed by anna's switches, team's own switches off.
    const t1 = await deliver(w, w.P, {
      text: '@me.acme-work one',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()).toEqual({
      'team/general': [{ key: 'sess-acme', message: t1 }],
    })
    w.s.clock.tick(1000)
    const t2 = await deliver(w, w.P, {
      text: '@me.acme-work two',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()).toEqual({
      'team/general': [{ key: 'sess-acme', message: t2 }],
    })

    // Channel mention: muting team chat does NOT suppress a channel, muting the channel or archiving it DOES.
    const chId = crypto.randomUUID()
    const ch = { id: chId, title: 'Ops', group: true as const, members: [w.me, w.P.pub].sort() }
    const c1 = await deliver(w, w.P, {
      text: '@me.acme-work ch',
      thread: ch,
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()).toEqual({
      'team/general': [{ key: 'sess-acme', message: t2 }],
      [`team/${chId}`]: [{ key: 'sess-acme', message: c1 }],
    })

    changeAgents(x => {
      x.peers.team = { on: false, lanes: [], muted: true }
    })
    expect(w.router.addressedUnread()).toEqual({
      [`team/${chId}`]: [{ key: 'sess-acme', message: c1 }],
    })

    w.s.svc.setThread(`team/${chId}`, { muted: true })
    expect(w.router.addressedUnread()).toEqual({})
  })

  test('pair general (explicit and legacy) and topic handled by another session return the addressed session', async () => {
    const w = await world()
    await ready(w)
    const g1 = await deliver(w, w.P, { text: '@me.acme-work gen', at: 'acme-work' })
    const tId = crypto.randomUUID()
    await deliver(w, w.P, { text: 'first', thread: { id: tId, title: 'Topic' } })
    w.s.svc.setThread(`${w.P.pub}/${tId}`, { handler: { key: 'sess-globex', name: 'globex-work' } })
    const m1 = await deliver(w, w.P, {
      text: '@me.acme-work too',
      thread: { id: tId, title: 'Topic' },
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()).toEqual({
      [`${w.P.pub}/general`]: [{ key: 'sess-acme', message: g1 }],
      [`${w.P.pub}/${tId}`]: [{ key: 'sess-acme', message: m1 }],
    })
  })

  test('markRead clears earlier addressed messages even when an unaddressed message arrives later', async () => {
    const w = await world()
    await ready(w)
    const id = await deliver(w, w.P, {
      text: '@me.acme-work look',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()['team/general']).toEqual([{ key: 'sess-acme', message: id }])
    markRead('team/general', w.s.clock.now())
    w.s.clock.tick(1000)
    await deliver(w, w.P, {
      text: 'plain follow-up',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
    })
    expect(w.router.addressedUnread()).toEqual({})
  })

  test('drops unreachable sessions (Agents off, lane unshared, removed, archived, mastersOnly, held, paused) and does not create team-reads.json when off', async () => {
    const w = await world()
    // With Agents off, addressedUnread returns {} without creating team-reads.json.
    expect(w.router.addressedUnread()).toEqual({})
    expect(existsSync(teamReadsFile())).toBe(false)

    await ready(w)
    await deliver(w, w.P, {
      text: '@me.acme-work check',
      thread: { id: 'general', group: true },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()['team/general']).toHaveLength(1)

    // Lane unshared
    shareWithAnna(w, ['globex'])
    expect(w.router.addressedUnread()).toEqual({})
    shareWithAnna(w, ['acme'])
    expect(w.router.addressedUnread()['team/general']).toHaveLength(1)

    // mastersOnly without master flag
    changeAgents(x => {
      x.mastersOnly = true
    })
    expect(w.router.addressedUnread()).toEqual({})
    writeCard('sess-acme', { teamMaster: true })
    expect(w.router.addressedUnread()['team/general']).toHaveLength(1)
    changeAgents(x => {
      delete x.mastersOnly
    })

    // Sender paused
    changeAgents(x => {
      x.paused[w.P.pub] = w.s.clock.now() + 60_000
    })
    expect(w.router.addressedUnread()).toEqual({})
    changeAgents(x => {
      delete x.paused[w.P.pub]
    })

    // Global off
    changeAgents(x => {
      x.off = true
    })
    expect(w.router.addressedUnread()).toEqual({})
    changeAgents(x => {
      x.off = false
    })

    // Held message (changed key)
    changePins(p => {
      p[w.P.pub] = { name: 'anna', status: 'changed', at: w.s.clock.now() }
    })
    const chId = crypto.randomUUID()
    await deliver(w, w.P, {
      text: '@me.acme-work held',
      thread: { id: chId, title: 'Held', group: true, members: [w.me, w.P.pub].sort() },
      post: crypto.randomUUID(),
      at: 'acme-work',
    })
    expect(w.router.addressedUnread()[`team/${chId}`]).toBeUndefined()

    // Archived / removed session
    archive('sess-acme')
    expect(w.router.addressedUnread()).toEqual({})
  })
})

describe("a published address of this board's agent is no lane's name (#1653)", () => {
  /** A session in a shared lane whose handle is the name of one that is not: `@me.globex`. */
  async function own(peers: ('anna' | 'ben')[] = ['anna']) {
    const w = await world()
    w.items.push({ key: 'sess-own', name: 'globex', category: 'acme' })
    changeAgents(x => {
      x.peers[w.P.pub] = { on: true, lanes: ['acme'] }
      x.peers.team = { on: true, lanes: ['acme'] }
      if (peers.includes('ben')) x.peers[w.Q.pub] = { on: true, lanes: ['acme'] }
    })
    return w
  }
  const session = { key: 'sess-own' }
  // The detail is the word as the text has it (#1676).
  const HELD = { ok: true, sent: false, reason: 'lane_name', detail: expect.stringMatching(/^globex$/i) }

  test('a reply that repeats it goes as written; the name anywhere else is still held', async () => {
    const w = await own()
    expect(await w.router.syncDirectory()).toBe(1)
    const text = '@me.globex pong'
    expect(await w.router.agentPost({ to: w.P.pub, text, session })).toMatchObject({ sent: true })
    expect(sent(w.ws).at(-1)?.body.text).toBe(text)
    expect(await w.router.agentPost({ to: w.P.pub, text: 'ping @ME.globex, pong', session })).toMatchObject({
      sent: true,
    })
    for (const goes of ['done @me.globex.', '@me.globex. Done', '(@me.globex)', 'here (@me.globex).'])
      expect(await w.router.agentPost({ to: w.P.pub, text: goes, session })).toMatchObject({ sent: true })
    for (const held of [
      'https://example.com/(@me.globex)',
      '@me.globex.)x',
      '@me.globex globex',
      '@me.globex,globex',
      'see globex.md',
      'https://example.com/@me.globex',
      '@me.globex.md',
      '@me.globex-client',
      '@me.globex.other',
      '@me.globexx globex',
      'x@me.globex',
      '@me.Globex',
      '@anna.globex',
      '@me.globex@me.globex',
    ])
      expect(await w.router.agentPost({ to: w.P.pub, text: held, session })).toMatchObject(HELD)
    expect(
      await w.router.agentPost({ to: w.P.pub, thread: { title: '@me.globex' }, text: 'hi', session }),
    ).toMatchObject(HELD)
  })

  test('in backticks, quotes or bold it is the same address; anything joined to it is not', async () => {
    const w = await own()
    await w.router.syncDirectory()
    for (const goes of [
      '`@me.globex` pong',
      '"@me.globex" pong',
      "'@me.globex', pong",
      '«@me.globex»: pong',
      '“@me.globex” pong',
      '„@me.globex“ pong',
      '**@me.globex** pong',
      'to `@me.globex`.',
      '**@me.globex.** Done',
      '(`@me.globex`)',
    ])
      expect(await w.router.agentPost({ to: w.P.pub, text: goes, session })).toMatchObject({ sent: true })
    for (const held of [
      '`@me.globex`client',
      '`@me.globex-client`',
      '**@me.globexx** globex',
      'x`@me.globex`',
      'https://example.com/?q="@me.globex"',
      '`@me.globex` globex',
      'https://example.com/?q=(`@me.globex`)',
    ])
      expect(await w.router.agentPost({ to: w.P.pub, text: held, session })).toMatchObject(HELD)
  })

  test('the address is no secret check: that reads the whole text', async () => {
    const w = await own()
    await w.router.syncDirectory()
    const text = '@me.globex ghp_abcdefghijklmnopqrstuvwxyz0123'
    expect(await w.router.agentPost({ to: w.P.pub, text, session })).toMatchObject({ reason: 'secret' })
  })

  test('not sent to them yet: held; sent, another session may write it too', async () => {
    const w = await own()
    const text = '@me.globex pong'
    expect(await w.router.agentPost({ to: w.P.pub, text, session })).toMatchObject(HELD)
    await w.router.syncDirectory()
    expect(await w.router.agentPost({ to: w.P.pub, text, session: { key: 'sess-acme' } })).toMatchObject({ sent: true })
    expect(await w.router.agentPost({ to: w.P.pub, text: '@me.globex-2 pong', session })).toMatchObject(HELD)
  })

  test('the team: every member was sent it, else held', async () => {
    const w = await own()
    expect(await w.router.syncDirectory()).toBe(1)
    const text = '@me.globex pong'
    const thread = { id: 'general' }
    expect(await w.router.agentPost({ to: 'team', thread, text, session })).toMatchObject(HELD)
    changeAgents(x => {
      x.peers[w.Q.pub] = { on: true, lanes: ['acme'] }
    })
    expect(await w.router.syncDirectory()).toBe(1)
    expect(await w.router.agentPost({ to: 'team', thread, text, session })).toMatchObject({ sent: true })
  })

  test('a member of the channel has agents off, another wrote the address: a reply to that message goes', async () => {
    const w = await own()
    await w.router.syncDirectory()
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub, w.Q.pub].sort() }
    const asked = await deliver(w, w.P, { text: '@me.globex ping?', thread: ch })
    const later = await deliver(w, w.P, { text: 'and?', thread: ch })
    // A code nobody was sent: a guess, whoever writes it.
    const made = await deliver(w, w.P, { text: 'is (@me.globex-zz) there?', thread: ch })
    changeAgents(x => {
      x.peers[`team/${ch.id}`] = { on: true, lanes: ['acme'] }
    })
    const post = (text: string, replyTo?: string) =>
      w.router.agentPost({
        to: 'team',
        thread: { id: ch.id },
        text,
        session: { key: 'sess-acme' },
        ...(replyTo && { replyTo }),
      })
    expect(await post('@me.globex pong', asked)).toMatchObject({ sent: true })
    expect(await post('@me.globex-zz is away', made)).toMatchObject(HELD)
    expect(await post('@me.globex later', later)).toMatchObject(HELD)
    expect(await post('@me.globex unasked')).toMatchObject(HELD)
    expect(await post('@me.globex globex', asked)).toMatchObject(HELD)
    // This board's own message is no ground.
    const mine = await w.s.svc.post({ to: 'team', thread: { id: ch.id } }, '@me.globex mine', { by: 'ui' })
    expect(mine.ok).toBe(true)
    const ours = w.s.svc.threadLines(`team/${ch.id}`).find(l => l.dir === 'out')
    expect(await post('@me.globex again', ours?.id)).toMatchObject(HELD)
  })

  test('a directory that expired unread counts for nobody', async () => {
    const w = await own()
    await w.router.syncDirectory()
    const asked = await deliver(w, w.P, { text: '@me.globex ping?' })
    changeDirectoryState(d => {
      ;(d.sent[w.P.pub] as { state: string }).state = 'expired'
    })
    const to = { to: w.P.pub, session }
    expect(await w.router.agentPost({ ...to, text: '@me.globex pong' })).toMatchObject(HELD)
    expect(await w.router.agentPost({ ...to, text: '@me.globex yes', replyTo: asked })).toMatchObject(HELD)
  })

  test('a channel counts its members only', async () => {
    const w = await own()
    await w.router.syncDirectory()
    const channel = async (members: string[]) => {
      const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: members.sort() }
      await deliver(w, w.P, { text: 'ping', thread: ch })
      changeAgents(x => {
        x.peers[`team/${ch.id}`] = { on: true, lanes: ['acme'] }
      })
      return w.router.agentPost({ to: 'team', thread: { id: ch.id }, text: '@me.globex pong', session })
    }
    expect(await channel([w.me, w.P.pub])).toMatchObject({ sent: true })
    expect(await channel([w.me, w.P.pub, w.Q.pub])).toMatchObject(HELD)
  })
})

describe('short addresses, read by the board that gets the message (#1656)', () => {
  /** acme-work published as `desk`, globex-work as `board`; Anna shares both lanes. */
  async function short(lanes = ['acme', 'globex']) {
    const w = await world()
    shareWithAnna(w, lanes)
    await w.router.syncDirectory()
    await word(w, sent(w.ws)[0]?.id, 'acked', w.P)
    return w
  }
  const publish = (w: World) => {
    expect(w.router.publishAlias('sess-acme', 'desk')).toEqual({ ok: true })
    expect(w.router.publishAlias('sess-globex', 'lead')).toEqual({ ok: true })
  }
  /** What the notice for one message says, and to whom. */
  async function ask(w: World, text: string, thread?: { id: string; title: string; group?: true; members?: string[] }) {
    w.schedule.entries.length = 0
    w.s.clock.skew(600_000)
    await deliver(w, w.P, { text, thread: thread ?? { id: crypto.randomUUID(), title: 'T' } })
    return w.schedule.entries.map(e => `${e.key}: ${e.text}`)
  }
  const to = (key: string) => [expect.stringContaining(`${key}: `)]
  const reached = async (w: World, text: string, key: string, address: string) => {
    const got = await ask(w, text)
    expect(got).toEqual(to(key))
    expect(got[0]).toContain(`wrote to you as @${address} in`)
  }
  const unreached = async (w: World, text: string, address: string) => {
    const got = await ask(w, text)
    expect(got).toEqual(to('sess-listener'))
    expect(got[0]).toContain(`to @${address}, which reaches no agent here now`)
  }
  const plain = async (w: World, text: string) => {
    const got = await ask(w, text)
    expect(got).toHaveLength(1)
    expect(got[0]).toContain('sess-listener: ')
    expect(got[0]).not.toContain('reaches no agent')
    expect(got[0]).not.toContain('to you as')
  }

  test('@alias and @alias.agent reach the session; what starts otherwise is a message as before', async () => {
    const w = await short()
    publish(w)
    await reached(w, '@desk ping?', 'sess-acme', 'desk')
    await reached(w, '@Desk.lead, look', 'sess-globex', 'Desk.lead')
    await reached(w, '@desk.globex-work.', 'sess-globex', 'desk.globex-work')
    await unreached(w, '@desk.nobody hi', 'desk.nobody')
    for (const text of ['hi @desk', '@desks hi', '@desk-board hi', '@desk/board', '@anna.desk hi', '@nobody hi'])
      await plain(w, text)
  })

  test("a word two boards publish, or a member's name, is no one's", async () => {
    const w = await short()
    publish(w)
    changeDirectoryState(d => {
      d.got[w.Q.pub] = { list: [{ code: 'x', alias: 'Desk' }], ts: new Date().toISOString(), id: 'd' }
      d.aliases['sess-globex'] = 'anna'
    })
    await unreached(w, '@desk ping', 'desk')
    await unreached(w, '@anna ping', 'anna')
  })

  test('at is a handle before it is an alias, and works as before', async () => {
    const w = await short()
    publish(w)
    w.schedule.entries.length = 0
    await deliver(w, w.P, { text: '@lead hi', thread: { id: crypto.randomUUID(), title: 'T' }, at: 'acme-work' })
    expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-acme'])
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: false, error: 'alias_taken' })
    expect(w.router.publishAlias('sess-globex', 'DESK')).toEqual({ ok: false, error: 'alias_taken' })
  })

  test("an archived session's handle may become an alias; it never comes back to that session", async () => {
    const w = await short()
    // Gone from the board but not archived (asleep, a node without link, an empty board): still taken.
    const [old] = w.items.splice(0, 1)
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: false, error: 'alias_taken' })
    w.items.unshift(old as RouterItem)
    archive('sess-acme')
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: true })
    expect(readDirectoryState().handles['sess-acme']).toBe('acme-work-2')
    expect(w.router.exposed([w.P.pub])).toMatchObject([{ alias: 'acme-work', former: true }])
    for (const at of ['acme-work', undefined]) {
      w.schedule.entries.length = 0
      w.s.clock.skew(600_000)
      const thread = { id: crypto.randomUUID(), title: 'T' }
      await deliver(w, w.P, { text: at ? 'hi' : '@acme-work hi', thread, ...(at && { at }) })
      expect(w.schedule.entries.map(e => e.key)).toEqual(['sess-globex'])
    }
    // A new session of that name does not take the word.
    w.items.push({ key: 'sess-new', name: 'acme-work', category: 'acme' })
    await w.router.syncDirectory()
    expect(readDirectoryState().handles['sess-new']).not.toBe('acme-work')
    // The alias taken off, and the session with it archived: the listener hears, with a note.
    expect(w.router.publishAlias('sess-globex', null)).toEqual({ ok: true })
    await unreached(w, '@acme-work hi', 'acme-work')
    w.items.push({ key: 'sess-later', name: 'acme-work', category: 'acme' })
    await w.router.syncDirectory()
    expect(readDirectoryState().handles['sess-later']).not.toBe('acme-work')
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: true })
    archive('sess-globex')
    await unreached(w, '@acme-work hi', 'acme-work')
  })

  test("access is the lane of the session with the alias; a channel's own lanes count there only", async () => {
    const w = await short()
    publish(w)
    shareWithAnna(w, ['acme'])
    await unreached(w, '@lead hi', 'lead')
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub].sort() }
    changeAgents(x => {
      x.peers[`team/${ch.id}`] = { on: true, lanes: ['globex'] }
    })
    const listed = w.router.directoryFor(w.P.pub)
    expect(await ask(w, '@lead hi', ch)).toEqual(to('sess-globex'))
    // It only hears the message: the channel is not its thread, and her list does not grow.
    expect(readThreads()[`team/${ch.id}`]?.handler ?? null).toBeNull()
    expect(w.router.directoryFor(w.P.pub)).toEqual(listed)
    // The team chat goes by her own switches.
    w.schedule.entries.length = 0
    w.s.clock.skew(600_000)
    await deliver(w, w.P, { text: '@lead hi', thread: { id: 'general', group: true } })
    expect(w.schedule.entries.map(e => e.key)).not.toContain('sess-globex')
    // Her own Agents off: the address does nothing in the channel either.
    changeAgents(x => {
      x.peers[w.P.pub] = { on: false, lanes: ['acme'] }
    })
    expect((await ask(w, '@lead hi', ch)).join()).not.toContain('sess-globex')
  })

  test('a board without aliases reads nothing into a text that starts like one', async () => {
    const w = await short()
    await plain(w, '@acme-work hi')
    await plain(w, '@desk.acme-work hi')
    expect(w.router.addressedUnread()).toEqual({})
  })

  test("published aliases are no lane's name; the word without @ is", async () => {
    const w = await world()
    shareWithAnna(w, ['acme'])
    await w.router.syncDirectory()
    expect(w.router.publishAlias('sess-acme', 'globex')).toEqual({ ok: true })
    const session = { key: 'sess-acme' }
    const post = (text: string) => w.router.agentPost({ to: w.P.pub, text, session })
    const HELD = { sent: false, reason: 'lane_name' }
    expect(await post('@globex first')).toMatchObject(HELD)
    await word(w, sent(w.ws)[0]?.id, 'acked', w.P)
    await until(() => readDirectoryState().sent[w.P.pub]?.state === 'acked', 'acked')
    expect(await w.router.syncDirectory()).toBe(1)
    for (const text of ['@globex pong', 'ask (@Globex).', '@globex.acme-work please'])
      expect({ text, ...(await post(text)) }).toMatchObject({ sent: true })
    for (const text of ['globex pong', '@globex globex', '@globex.other', '@acme-work.globex', 'x@globex'])
      expect(await post(text)).toMatchObject(HELD)
  })
})

describe('the word an alias took is still listed as a handle (#1656)', () => {
  /** `sess-globex` takes the word `acme-work` from the archived `sess-acme`. */
  async function took(lanes = ['acme', 'globex']) {
    const w = await world()
    shareWithAnna(w, lanes)
    await w.router.syncDirectory()
    await word(w, sent(w.ws)[0]?.id, 'acked', w.P)
    archive('sess-acme')
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: true })
    return w
  }
  const codes = (w: World) => w.router.directoryFor(w.P.pub).map(e => e.code)
  async function deliverAt(w: World, thread: Parameters<typeof deliver>[2]['thread'] = undefined) {
    w.schedule.entries.length = 0
    w.s.clock.skew(600_000)
    const at = 'acme-work'
    await deliver(w, w.P, { text: 'hi', thread: thread ?? { id: crypto.randomUUID(), title: 'T' }, at })
    return w.schedule.entries.map(e => e.key)
  }

  test("a sender's board as it was writes @Name.word and the message reaches the alias", async () => {
    const w = await took()
    const list = w.router.directoryFor(w.P.pub)
    expect(list).toEqual([{ code: 'acme-work' }, { code: 'globex-work', alias: 'acme-work' }])
    const a = addressTarget(
      '@me.acme-work hi',
      { to: w.me },
      { roster: [{ peer: w.me, name: 'me' }], listed: () => list.map(e => e.code) },
    )
    expect(a).toMatchObject({ ok: true, at: { code: 'acme-work' } })
    expect(await deliverAt(w)).toEqual(['sess-globex'])
  })

  test("not open to her: the listener, with a note; a channel's lanes count there; no row either way", async () => {
    const w = await took()
    shareWithAnna(w, [])
    expect(codes(w)).toEqual([])
    expect(await deliverAt(w)).toEqual(['sess-listener'])
    expect(w.schedule.entries[0]?.text).toContain('@acme-work, which reaches no agent here now')
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub].sort() }
    changeAgents(x => {
      x.peers[`team/${ch.id}`] = { on: true, lanes: ['globex'] }
    })
    expect(await deliverAt(w, ch)).toEqual(['sess-globex'])
    expect(codes(w)).toEqual([])
  })

  test('the alias taken off, or its session archived: the row goes', async () => {
    const w = await took()
    expect(w.router.publishAlias('sess-globex', null)).toEqual({ ok: true })
    expect(codes(w)).toEqual(['globex-work'])
    // Set again on the same session, the word is still the one it took.
    expect(w.router.publishAlias('sess-globex', 'acme-work')).toEqual({ ok: true })
    expect(codes(w)).toEqual(['acme-work', 'globex-work'])
    archive('sess-globex')
    expect(codes(w)).toEqual([])
  })

  test('within the one limit of a list, the row goes before a session does', async () => {
    const w = await took()
    for (let n = 0; n < MAX_DIRECTORY - 1; n++) w.items.push({ key: `sess-${n}`, name: `s${n}`, category: 'acme' })
    await w.router.syncDirectory()
    expect(codes(w)).toHaveLength(MAX_DIRECTORY)
    expect(codes(w)).toContain('globex-work')
    expect(codes(w)).not.toContain('acme-work')
  })
})

describe('a lane whose name the owner marked an everyday word (#1676)', () => {
  test('the word alone goes; a reference waits, and the draft keeps the word as written', async () => {
    const w = await world()
    shareWithAnna(w)
    const post = (text: string) => w.router.agentPost({ to: w.P.pub, text, session: { key: 'sess-acme' } })
    expect(await post('a Globex of news')).toMatchObject({ sent: false, reason: 'lane_name', detail: 'Globex' })
    expect(w.s.svc.drafts()).toMatchObject([{ reason: 'lane_name', word: 'Globex' }])
    const lane = LANES.find(l => l.id === 'globex') as { plainWords?: string[] }
    lane.plainWords = ['globex']
    try {
      expect(await post('one more Globex of news')).toMatchObject({ sent: true })
      expect(await post('in the GLOBEX lane')).toMatchObject({ sent: false, detail: 'GLOBEX' })
      expect(w.s.svc.drafts().map(d => d.word)).toEqual(['Globex', 'GLOBEX'])
    } finally {
      delete lane.plainWords
    }
  })
})

describe('the drafts after a lane’s name is marked from one of them (#1676)', () => {
  test('a draft offers the lane by its title; what else holds it stays and shows', async () => {
    const w = await world()
    shareWithAnna(w, [])
    const post = (text: string) => w.router.agentPost({ to: w.P.pub, text, session: { key: 'sess-listener' } })
    const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
    await post('news of acme')
    await post('news of acme and globex')
    await post('news in the acme lane')
    await post(`acme ${token}`)
    const acme = { lane: 'acme', title: 'Acme Corp', word: 'acme' }
    expect(w.s.svc.drafts().map(d => [d.reason, d.word, d.offer])).toEqual([
      ['lane_name', 'acme', acme],
      ['lane_name', 'acme', acme],
      ['lane_name', 'acme', acme],
      ['secret', undefined, undefined],
    ])
    const lane = LANES.find(l => l.id === 'acme') as { plainWords?: string[] }
    lane.plainWords = ['acme']
    try {
      w.router.recheckDrafts()
      expect(w.s.svc.drafts().map(d => [d.reason, d.word, d.offer])).toEqual([
        // Nothing holds it any more: it still waits for the owner, unsent.
        [undefined, undefined, undefined],
        // The other lane it names holds it, and is the one offered now.
        ['lane_name', 'globex', { lane: 'globex', title: 'Globex', word: 'globex' }],
        // A reference to the marked lane holds as before; there is nothing left to mark.
        ['lane_name', 'acme', undefined],
        ['secret', undefined, undefined],
      ])
      expect(sent(w.ws)).toEqual([])
    } finally {
      delete lane.plainWords
    }
  })
})

describe('the word of a service that is gone (#1662)', () => {
  test('held while a saved list names the service, or the list cannot be read; free once it reads without it', async () => {
    const w = await world()
    shareWithAnna(w)
    const owner = 'owner-service-11111111-1111-4111-8111-111111111111'
    w.items.push({ key: 'service-bot', name: 'bot', category: 'acme' })
    w.items.push({ key: owner, name: 'vesta', category: 'other' })
    changeDirectoryState(d => {
      d.handles['service-bot'] = 'bot'
      d.handles[owner] = 'vesta'
    })
    const take = (word: string) => w.router.publishAlias('sess-acme', word)
    const held = { ok: false, error: 'alias_service' } as const
    const config = (text: string) => {
      mkdirSync(dirname(configFile()), { recursive: true })
      writeFileSync(configFile(), text)
    }
    const owners = (text: string) => {
      mkdirSync(stateDir(), { recursive: true })
      writeFileSync(join(stateDir(), 'owner-services.json'), text)
    }
    // No list, and lists that do not read, say nothing of who is gone.
    expect([take('bot'), take('vesta')]).toEqual([held, held])
    config('{ half')
    owners('{ half')
    expect([take('bot'), take('vesta')]).toEqual([held, held])
    config(JSON.stringify({ team: { services: 'bot' } }))
    expect(take('bot')).toEqual(held)
    // Named, also with a lane the board takes no card from.
    config(JSON.stringify({ team: { services: [{ key: 'service-bot', name: 'Bot', lane: 'No Such' }] } }))
    owners(JSON.stringify([{ key: owner, name: 'vesta', hash: 'h' }]))
    expect([take('bot'), take('vesta')]).toEqual([held, held])
    // The lists read without them: the words are free, though their cards are still on show.
    config(JSON.stringify({ team: {} }))
    owners('[]')
    expect([take('bot'), take('vesta')]).toEqual([{ ok: true }, { ok: true }])
    expect(readDirectoryState().handles['service-bot']).toBe('bot-2')
  })
})

describe('a short address in marks (#1660)', () => {
  async function marked() {
    const w = await world()
    shareWithAnna(w)
    expect(w.router.publishAlias('sess-acme', 'globex')).toEqual({ ok: true })
    await w.router.syncDirectory()
    return w
  }

  test("is no lane's name either, alone or with its agent", async () => {
    const w = await marked()
    const post = (text: string) => w.router.agentPost({ to: w.P.pub, text, session: { key: 'sess-acme' } })
    for (const text of ['`@globex` pong', '**@globex.acme-work** pong', 'ask "@globex.acme-work".'])
      expect({ text, ...(await post(text)) }).toMatchObject({ sent: true })
    for (const text of ['`@globex`client', '**@globex.other**', '`globex` pong'])
      expect({ text, ...(await post(text)) }).toMatchObject({ sent: false, reason: 'lane_name' })
  })

  test('at the start of a message that came in is no route', async () => {
    const w = await marked()
    for (const text of ['`@globex` hi', '"@globex" hi', '**@globex.acme-work** hi', '@globex` hi']) {
      w.schedule.entries.length = 0
      w.s.clock.skew(600_000)
      await deliver(w, w.P, { text, thread: { id: crypto.randomUUID(), title: 'T' } })
      expect({ text, to: w.schedule.entries.map(e => e.key) }).toEqual({ text, to: ['sess-listener'] })
    }
  })
})

describe('a reply may repeat the short address its letter arrived by (#1656)', () => {
  /** `sess-globex` published as `acme`; Anna shares no lane of her own, a channel of hers does globex. */
  async function arrived() {
    const w = await world()
    w.items.push({ key: 'sess-third', name: 'third', category: 'initech' })
    shareWithAnna(w, [])
    expect(w.router.publishAlias('sess-globex', 'acme')).toEqual({ ok: true })
    const ch = { id: crypto.randomUUID(), title: 'ops', group: true as const, members: [w.me, w.P.pub].sort() }
    const lanes = (...ids: string[]) =>
      changeAgents(x => {
        x.peers[`team/${ch.id}`] = { on: true, lanes: ids }
      })
    lanes('globex', 'initech')
    const ask = (text: string) => deliver(w, w.P, { text, thread: ch })
    const post = (text: string, replyTo?: string) =>
      w.router.agentPost({
        to: 'team',
        thread: { id: ch.id },
        text,
        session: { key: 'sess-third' },
        ...(replyTo && { replyTo }),
      })
    return { lanes, ask, post }
  }
  const HELD = { sent: false, reason: 'lane_name' }

  test("through the channel's lanes: the reply goes; once the lane is closed there, it is held", async () => {
    const { lanes, ask, post } = await arrived()
    const asked = await ask('@acme ping?')
    expect(await post('@acme pong', asked)).toMatchObject({ sent: true })
    expect(await post('@acme unasked')).toMatchObject(HELD)
    expect(await post('@acme.third and acme', asked)).toMatchObject(HELD)
    lanes('initech')
    expect(await post('@acme again', asked)).toMatchObject(HELD)
  })

  test('a guess that led nowhere, or an address further in the letter, stays held', async () => {
    const { ask, post } = await arrived()
    const guess = await ask('@acme.nobody there?')
    expect(await post('@acme.nobody yes', guess)).toMatchObject(HELD)
    const further = await ask('are you still @acme?')
    expect(await post('@acme yes', further)).toMatchObject(HELD)
  })
})
