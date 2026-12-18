// The plugin against a real MokuBoard: the board's own team service (src/services/team-hub.ts) as
// the teammate Ben, in an isolated home, and the plugin's two members, all on the real hub in this
// process. What Ben's board makes of each message (its ThreadLine: who, via, agent, replyTo) is
// what a teammate sees.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryBlobs } from '../../hub/src/blobs.ts'
import { ensureKey } from '../../src/adapters/team-store.ts'
import { GENERAL, joinHub, type KeyPair, TEAM } from '../../src/client/index.ts'
import { type TeamService as BoardTeam, createTeam, type WsLike } from '../../src/services/team-hub.ts'
import { type Harness, keys, startHarness } from '../../test/hub/harness.ts'
import { isolatedHome } from '../../test/support/env.ts'
import { createDiskMediaStore } from '../src/media.ts'
import { bindingOf } from '../src/settings.ts'
import { type BlockOut, type Saved, TeamService } from '../src/team.ts'

const SESSION = 'sess-1'
const until = async (ok: () => boolean, what: string, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

const stop: (() => void)[] = []
afterEach(() => {
  for (const s of stop.splice(0).reverse()) s()
})

async function world(settings: Record<string, unknown>) {
  const h: Harness = await startHarness({
    blobs: memoryBlobs(),
    maxFileBytes: 4 * 1024 * 1024,
    quotaBytes: 8 * 1024 * 1024,
  })
  stop.push(() => h.stop())
  const hub = h.url.replace(/\/v1$/, '')

  // Ben's board: its key joined with an invite, then the board's own service, as `board team join` leaves it.
  isolatedHome()
  const [benKey] = (await keys(1)) as [KeyPair]
  const joined = await joinHub(
    { hub, invite: h.invite(), name: 'Ben', key: benKey, keyWasSaved: false },
    { tryMs: 3000, tries: 1, probe: async () => ({}) as never, say: () => {}, pause: async () => {} },
  )
  expect(joined.ok).toBe(true)
  await ensureKey(benKey)
  const board: BoardTeam = createTeam({
    cfg: { team: { hub, name: 'Ben' } },
    log: () => {},
    onChange: () => {},
    socket: url => new WebSocket(url) as unknown as WsLike,
  })
  stop.push(() => board.stop())
  board.start()

  // The plugin on this machine: the person and the agents.
  const mediaDir = mkdtempSync(join(tmpdir(), 'mb-interop-media-'))
  stop.push(() => rmSync(mediaDir, { recursive: true, force: true }))
  const media = createDiskMediaStore(mediaDir)
  const blocks: BlockOut[] = []
  const secrets = new Map<string, string>()
  const saved: { value?: Saved } = {}
  const team = new TeamService({
    now: Date.now,
    log: () => {},
    secrets: {
      get: async n => secrets.get(n),
      set: async (n, v) => void secrets.set(n, v),
      delete: async n => void secrets.delete(n),
    },
    load: async () => saved.value,
    save: async s => {
      saved.value = structuredClone(s)
    },
    sessions: async () => [{ address: SESSION, title: 'release-check' }],
    binding: async () => bindingOf(settings),
    submit: async (_s, b) => void blocks.push(b),
    publish: async () => {},
    changed: () => {},
    media,
  })
  await team.start()
  stop.push(() => team.stop())
  expect(await team.join('person', hub, 'Nicholas', h.invite())).toMatchObject({ ok: true })
  expect(await team.join('agents', hub, 'Nicholas agents', h.invite())).toMatchObject({ ok: true })
  await until(() => board.view()?.state === 'online', 'Ben online')
  await until(() => team.status().person.state === 'online' && team.status().agents.state === 'online', 'plugin online')
  // Every side's roster shows the other two members, with their caps.
  await until(() => (board.view()?.roster ?? []).filter(p => p.threads).length === 2, "Ben's roster")
  await until(() => team.conversations().some(c => c.label === 'Ben'), "the plugin's roster")
  const person = saved.value?.members.person?.pub as string
  const agents = saved.value?.members.agents?.pub as string
  return { h, board, team, blocks, person, agents, benKey, mediaDir, saved, secrets, hub }
}

describe('the plugin and a real MokuBoard', () => {
  test("Ben's board shows the person's words as Nicholas's own and the agents' as a marked agent of another user", async () => {
    const w = await world({ connected: true, conversation: `${TEAM}/${GENERAL}` })
    expect(await w.team.sendAsPerson(`${TEAM}/${GENERAL}`, 'Who takes the import?')).toMatchObject({ ok: true })
    await until(() => w.board.threadLines(`${TEAM}/${GENERAL}`).length === 1, 'first line')
    const first = w.board.threadLines(`${TEAM}/${GENERAL}`)[0]
    expect(first).toMatchObject({ dir: 'in', from: w.person, who: 'Nicholas', text: 'Who takes the import?' })
    expect(first?.via).toBeUndefined()
    expect(first?.held ?? false).toBe(false)

    expect(await w.team.sendAsAgent(SESSION, 'release-check', `${TEAM}/${GENERAL}`, 'I can draft it', 1)).toMatchObject(
      { ok: true },
    )
    await until(() => w.board.threadLines(`${TEAM}/${GENERAL}`).length === 2, 'second line')
    const second = w.board.threadLines(`${TEAM}/${GENERAL}`)[1]
    expect(second).toMatchObject({
      dir: 'in',
      from: w.agents,
      who: 'Nicholas agents',
      via: 'agent',
      agent: 'release-check',
      text: 'I can draft it',
      replyTo: first?.id,
    })
  })

  test("Ben's mention from his board's panel starts the agents' turn; the agent's answer lands in his thread", async () => {
    const w = await world({ connected: true, conversation: `${TEAM}/${GENERAL}` })
    const posted = await w.board.post({ to: TEAM }, 'hey @Nicholas agents, is CI green?', { by: 'ui' })
    expect(posted.ok).toBe(true)
    await until(() => w.blocks.length === 1, 'a turn')
    await new Promise(r => setTimeout(r, 100))
    // Ben's post reached both our members: one line, one turn.
    expect(w.blocks).toHaveLength(1)
    expect(w.blocks[0]?.text).toContain('m1 from Ben (mention)')
    expect(w.team.rows(`${TEAM}/${GENERAL}`)).toHaveLength(1)

    expect(
      await w.team.sendAsAgent(SESSION, 'release-check', `${TEAM}/${GENERAL}`, 'Yes, green since 10:02', 1),
    ).toMatchObject({ ok: true })
    await until(() => w.board.threadLines(`${TEAM}/${GENERAL}`).length === 2, 'the answer')
    const lines = w.board.threadLines(`${TEAM}/${GENERAL}`)
    expect(lines[1]).toMatchObject({ dir: 'in', who: 'Nicholas agents', via: 'agent', replyTo: lines[0]?.id })
    // Ben's own post: every copy acked by our members' signed acks.
    await until(
      () => (w.board.threadLines(`${TEAM}/${GENERAL}`)[0]?.receipts ?? []).every(r => r.state === 'acked'),
      'receipts',
    )
  })

  test("a direct message from Ben's board to the agents' member, the agent's answer, and Ben's reaction", async () => {
    const pair = { connected: true, conversation: '' }
    const w = await world(pair)
    pair.conversation = `${w.benKey.pub}/${GENERAL}`
    const sent = await w.board.send(w.agents, 'can you look at PR 12?')
    expect(sent.ok).toBe(true)
    await until(() => w.blocks.length === 1, 'a turn')
    expect(w.blocks[0]?.text).toContain('(direct)')

    const answer = await w.team.sendAsAgent(SESSION, 'release-check', pair.conversation, 'Looking now', 1)
    expect(answer).toMatchObject({ ok: true, copies: 1 })
    const benPair = `${w.agents}/${GENERAL}`
    await until(() => w.board.threadLines(benPair).length === 2, "the answer in Ben's pair with the agents")
    const line = w.board.threadLines(benPair)[1]
    expect(line).toMatchObject({ dir: 'in', who: 'Nicholas agents', via: 'agent', agent: 'release-check' })

    const reacted = await w.board.react(benPair, line?.id as string, '👍', 'add')
    expect(reacted.ok).toBe(true)
    await until(() => Object.keys(w.team.rows(pair.conversation)[1]?.reactions ?? {}).length === 1, 'the reaction')
    expect(w.team.chat(pair.conversation).rows[1]?.reactions).toEqual([{ emoji: '👍', count: 1, by: ['Ben'] }])
  })

  test("a topic Ben starts reaches the plugin with its title, and the person's answer lands in it", async () => {
    const w = await world({ connected: false, conversation: `${TEAM}/${GENERAL}` })
    const posted = await w.board.post({ to: TEAM, thread: { title: 'Release 0.5' } }, 'Who checks the notes?', {
      by: 'ui',
    })
    if (!posted.ok) throw new Error(posted.error)
    await until(() => w.team.conversations().some(c => c.label === 'Team topic · Release 0.5'), 'the topic')
    expect(await w.team.sendAsPerson(posted.thread, 'I will')).toMatchObject({ ok: true })
    await until(() => w.board.threadLines(posted.thread).length === 2, "the answer in Ben's topic")
    expect(w.board.threadLines(posted.thread)[1]).toMatchObject({ dir: 'in', who: 'Nicholas', text: 'I will' })
  })
  test("the agents send a .pdf and a .docx to Ben's board in a direct conversation; his board opens both", async () => {
    const pair = { connected: true, conversation: '' }
    const w = await world(pair)
    pair.conversation = `${w.benKey.pub}/${GENERAL}`
    // Ben's board says it takes files only once its box key is on the roster.
    await until(() => w.team.conversations().length > 0 && w.board.view()?.state === 'online', 'online')
    const pdf = new Uint8Array(131_040).map((_, i) => (i * 7) % 251)
    const docx = new TextEncoder().encode('PK\u0003\u0004 a docx, more or less')
    const one = await w.team.sendAsAgent(
      SESSION,
      'estimate',
      pair.conversation,
      'Оценка по ProForce, два файла',
      undefined,
      { name: 'LOE.pdf', bytes: pdf },
    )
    expect(one).toMatchObject({ ok: true, copies: 1 })
    const two = await w.team.sendAsAgent(SESSION, 'estimate', pair.conversation, '', undefined, {
      name: 'LOE.docx',
      bytes: docx,
    })
    expect(two).toMatchObject({ ok: true, copies: 1 })
    const benPair = `${w.agents}/${GENERAL}`
    await until(
      () => w.board.threadLines(benPair).filter(l => l.file?.state === 'ready').length === 2,
      'both files ready on Ben',
      8000,
    )
    const lines = w.board.threadLines(benPair)
    expect(lines.map(l => [l.who, l.via, l.text, l.file?.name])).toEqual([
      ['Nicholas agents', 'agent', 'Оценка по ProForce, два файла', 'LOE.pdf'],
      ['Nicholas agents', 'agent', '', 'LOE.docx'],
    ])
    const got = w.board.incomingAttachment(benPair, lines[0]?.id as string)
    expect(new Uint8Array(readFileSync(got?.path as string))).toEqual(pdf)
    expect(w.team.chat(pair.conversation).rows.map(r => r.text)).toEqual([
      'Оценка по ProForce, два файла\n📎 LOE.pdf (128 KB)',
      '📎 LOE.docx (1 KB)',
    ])
  })

  test('outgoing GIF and incoming PNG render as inline UiChatMedia and serve via getMedia; incoming PDF keeps text fallback', async () => {
    const w = await world({ connected: true, conversation: `${TEAM}/${GENERAL}` })
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
    ])
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ])
    const pdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')

    // Outgoing GIF from the agent renders as UiChatMedia (kind: image, mimeType: image/gif).
    const sentGif = await w.team.sendAsAgent(SESSION, 'wave', `${TEAM}/${GENERAL}`, 'Привет!', undefined, {
      name: 'hello.gif',
      bytes: gif,
    })
    expect(sentGif).toMatchObject({ ok: true, copies: 1 })
    const outRow = w.team.chat(`${TEAM}/${GENERAL}`).rows[0]
    expect(outRow?.text).toBe('Привет!')
    expect(outRow?.media).toHaveLength(1)
    expect(outRow?.media?.[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/gif',
      name: 'hello.gif',
      size: gif.length,
    })
    const outMedia = await w.team.getMedia(outRow?.media?.[0]?.id as string)
    expect(outMedia?.mimeType).toBe('image/gif')
    expect(new Uint8Array(readFileSync(outMedia?.path as string))).toEqual(gif)

    // Incoming PNG from Ben's real board is downloaded and decrypted with the plugin's box key.
    await until(() => (w.board.view()?.roster ?? []).filter(p => p.files).length === 2, "Ben sees plugin's box keys")
    const benPng = await w.board.post(
      { to: TEAM },
      'Chart attached',
      { by: 'ui' },
      { path: 'chart.png', name: 'chart.png', bytes: png },
    )
    expect(benPng.ok).toBe(true)
    await until(
      () => w.team.chat(`${TEAM}/${GENERAL}`).rows.some(r => r.media?.[0]?.name === 'chart.png' && !!r.media[0].id),
      'incoming PNG downloaded and cached',
      8000,
    )
    const inPngRows = w.team.chat(`${TEAM}/${GENERAL}`).rows.filter(r => r.media?.[0]?.name === 'chart.png')
    expect(inPngRows).toHaveLength(1)
    const inPngRow = inPngRows[0]
    expect(inPngRow?.text).toBe('Chart attached')
    expect(inPngRow?.media?.[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      name: 'chart.png',
      size: png.length,
    })
    const inMedia = await w.team.getMedia(inPngRow?.media?.[0]?.id as string)
    expect(inMedia?.mimeType).toBe('image/png')
    expect(new Uint8Array(readFileSync(inMedia?.path as string))).toEqual(png)

    // Incoming PDF from Ben's real board keeps the text fallback and has no inline media entry.
    const benPdf = await w.board.post(
      { to: TEAM },
      'See spec',
      { by: 'ui' },
      { path: 'spec.pdf', name: 'spec.pdf', bytes: pdf },
    )
    expect(benPdf.ok).toBe(true)
    await until(
      () => w.team.chat(`${TEAM}/${GENERAL}`).rows.some(r => r.text.includes('spec.pdf')),
      'incoming PDF text fallback',
      8000,
    )
    const inPdfRow = w.team.chat(`${TEAM}/${GENERAL}`).rows.find(r => r.text.includes('spec.pdf'))
    expect(inPdfRow?.media).toBeUndefined()
    expect(inPdfRow?.text).toContain('📎 spec.pdf')
  })

  test('history media downloads on demand when shown while hub holds the blob, and falls back to text when gone', async () => {
    const w = await world({ connected: true, conversation: `${TEAM}/${GENERAL}` })
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ])
    await until(() => (w.board.view()?.roster ?? []).filter(p => p.files).length === 2, "Ben sees plugin's box keys")
    // Ben posts a PNG to team chat (two recipients: person and agents). Only one of our members
    // calls blob_done on first download, so the hub still holds the blob for the other recipient!
    const benPng = await w.board.post(
      { to: TEAM },
      'History chart',
      { by: 'ui' },
      { path: 'hist.png', name: 'hist.png', bytes: png },
    )
    expect(benPng.ok).toBe(true)
    await until(
      () => w.team.chat(`${TEAM}/${GENERAL}`).rows.some(r => r.media?.[0]?.name === 'hist.png' && !!r.media[0].id),
      'initial PNG downloaded',
      8000,
    )

    // Simulate cache eviction (wipe mediaDir) while hub still holds the blob: calling chat() must
    // detect the missing cached file and re-download it on demand using the saved inRef.
    const origId = w.team.rows(`${TEAM}/${GENERAL}`).find(r => r.file?.name === 'hist.png')?.file?.media?.id as string
    rmSync(w.mediaDir, { recursive: true, force: true })
    expect(existsSync(join(w.mediaDir, origId))).toBe(false)
    w.team.chat(`${TEAM}/${GENERAL}`)
    await until(() => existsSync(join(w.mediaDir, origId)), 're-downloaded on demand', 8000)
    const recovered = await w.team.getMedia(origId)
    expect(recovered?.mimeType).toBe('image/png')
    expect(new Uint8Array(readFileSync(recovered?.path as string))).toEqual(png)

    // Now simulate a row whose blob is permanently gone on the hub (no_blob): chat() falls back
    // cleanly to plain text and clears inRef instead of looping.
    const row = w.team.rows(`${TEAM}/${GENERAL}`).find(r => r.file?.name === 'hist.png')
    if (row?.file?.inRef) {
      row.file.inRef.ref.blob = '00000000-0000-4000-8000-000000000000'
      delete row.file.media
    }
    w.team.chat(`${TEAM}/${GENERAL}`)
    await until(
      () => {
        const r = w.team.rows(`${TEAM}/${GENERAL}`).find(x => x.file?.name === 'hist.png')
        return r !== undefined && r.file?.inRef === undefined && r.file?.media === undefined
      },
      'permanent no_blob cleared inRef and fell back to text',
      5000,
    )
    const fallbackRow = w.team.chat(`${TEAM}/${GENERAL}`).rows.find(r => r.text.includes('hist.png'))
    expect(fallbackRow?.media).toBeUndefined()
    expect(fallbackRow?.text).toContain('📎 hist.png')
  })
})
