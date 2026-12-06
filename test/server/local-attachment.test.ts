import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { sandbox } from '../support/sandbox.ts'
import { softAuthenticator } from '../support/soft-authenticator.ts'

test('owner service can read exactly one granted local attachment, with verified bytes and audit', async () => {
  const box = await sandbox()
  const cfg = { threads: true, language: 'en' }
  const start = async () => {
    const board = await serveBoard(box, cfg)
    boardConfig(box, board.url, cfg)
    return board
  }
  let board = await start()
  const root = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const uploads = join(root, 'uploads')
  mkdirSync(uploads, { recursive: true })
  const mp3 = Buffer.alloc(3806)
  mp3.set([0xff, 0xfb, 0x90, 0x00])
  const sha256 = createHash('sha256').update(mp3).digest('hex')
  const names = ['sample.mp3', 'neighbor.mp3', 'legacy.mp3'] as const
  const paths = names.map(name => join(uploads, name))
  const chunkSize = 188 * 1024
  const large = Buffer.alloc(chunkSize + 7)
  mp3.copy(large)
  for (const name of names) writeFileSync(join(uploads, name), name === 'neighbor.mp3' ? large : mp3)

  async function post(route: string, value: unknown) {
    const response = await fetch(board.url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(value),
    })
    expect(response.status).toBe(200)
    return response.json()
  }
  const makeThread = () => post('/api/threads', { op: 'new', lane: 'other', title: 'Synthetic fixture' })
  const { head } = await makeThread()
  const { head: neighbor } = await makeThread()
  const { entry } = await post(`/api/threads/${head.id}`, { op: 'post', text: 'Fixture', files: paths })
  const browser = await fetch(`${board.url}/api/threads/${head.id}`).then(r => r.json())
  const files = browser.entries.find((row: { id: string }) => row.id === entry.id).files
  expect(files).toHaveLength(3)
  expect(files[0]).toMatchObject({ name: 'sample.mp3', size: mp3.length })
  expect(files[2]).not.toHaveProperty('plaintextSha256')

  // The first two files use server-minted IDs. Simulate a pre-upgrade third file.
  expect(files[0].id).toBeString()
  expect(files[1].id).toBeString()
  const attachment: string = files[0].id
  const neighborId: string = files[1].id
  const db = new Database(join(root, 'board.db'))
  const row = db.query('SELECT files FROM thread_entries WHERE id = ?').get(entry.id) as { files: string }
  const original = JSON.parse(row.files)
  const update = (value: unknown) =>
    db.query('UPDATE thread_entries SET files = ? WHERE id = ?').run(JSON.stringify(value), entry.id)
  const legacyFile = { name: original[2].name, size: original[2].size, ref: original[2].ref }
  update([original[0], original[1], legacyFile])
  const legacyBrowser = await fetch(`${board.url}/api/threads/${head.id}`).then(r => r.json())
  const legacyView = legacyBrowser.entries.find((r: { id: string }) => r.id === entry.id).files[2]
  expect(legacyView).toMatchObject({ name: legacyFile.name, size: legacyFile.size })
  expect(legacyView).not.toHaveProperty('id')
  const token = (letter: string) => `bos_${letter.repeat(43)}`
  const identity = (letter: string, id: number) => ({
    key: `owner-service-00000000-0000-4000-8000-00000000000${id}`,
    name: `Fixture ${letter}`,
    hash: createHash('sha256').update(token(letter)).digest('base64url'),
  })
  const service = identity('a', 1)
  const other = identity('b', 2)
  const scope = { thread: head.id, entry: entry.id, attachment }
  const registry = join(root, 'owner-services.json')
  const writeGrants = (scopes: object[]) =>
    writeFileSync(registry, JSON.stringify([{ ...service, localAttachments: scopes }, other]))
  writeGrants([])
  const ownerRoute = '/api/owner-services'
  const ownerPost = (route: string, value: unknown, headers: Record<string, string> = {}) =>
    fetch(board.url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
      body: JSON.stringify(value),
    })
  const grant = { op: 'local-attachment-grant', key: service.key, ...scope }
  expect((await ownerPost(ownerRoute, grant)).status).toBe(403)
  const authenticator = await softAuthenticator(-7)
  const origin = `http://localhost:${new URL(board.url).port}`
  const answer = async (response: Response, chosen = scope, file = files[0].name) => {
    expect(response.status).toBe(428)
    const { id } = await response.json()
    const route = `/api/team/confirm/${id}`
    const prompt = await fetch(board.url + route).then(r => r.json())
    if (prompt.step !== 'create') {
      expect(prompt.action).toMatchObject({
        kind: 'owner-service-local-attachment-grant',
        name: service.name,
        title: head.title,
        file,
        ...chosen,
      })
    }
    const opts = { challenge: prompt.options.challenge, origin, rpId: 'localhost' }
    const credential = prompt.step === 'create' ? authenticator.register(opts) : authenticator.assert(opts)
    expect((await ownerPost(route, { ...credential, type: 'public-key' }, { origin })).status).toBe(200)
  }
  await answer(await ownerPost(ownerRoute, { op: 'passkey' }))
  await answer(await ownerPost(ownerRoute, grant))
  const headers = (letter: string) => ({ 'x-board-owner-service': token(letter) })
  const call = (overrides = {}, letter = 'a') =>
    tool(board.url, 'threads', { op: 'file', ...scope, offset: 1, ...overrides }, headers(letter))
  expect(
    await tool(board.url, 'team', { op: 'file', thread: head.id, line: entry.id, attachment, offset: 1 }, headers('a')),
  ).toEqual({ error: true, text: 'not found' })

  const first = await call()
  const wrongThread = await call({ thread: neighbor.id })
  const wrongEntry = await call({ entry: randomUUID() })
  const wrongAttachment = await call({ attachment: neighborId })
  const wrongService = await call({}, 'b')
  const owner = await tool(board.url, 'threads', { op: 'file', ...scope, offset: 1 })
  const invalidOffset = await call({ offset: mp3.length + 1 })
  const extra = await call({ path: '/unused' })
  // An exact fixture grant cannot upgrade a legacy attachment at lookup.
  const persisted = readFileSync(registry)
  const legacyId = randomUUID()
  writeGrants([scope, { ...scope, attachment: legacyId }])
  const legacy = await call({ attachment: legacyId })
  update([original[0], original[1], { ...legacyFile, id: legacyId }])
  const missingDigest = await call({ attachment: legacyId })
  writeFileSync(registry, persisted)
  const storedPath: string = files[0].path
  const replacement = Buffer.from(mp3)
  replacement[replacement.length - 1] = 1
  writeFileSync(storedPath, replacement)
  const replaced = await call()
  writeFileSync(storedPath, mp3)

  const audit = join(root, 'team-audit.jsonl')
  const backup = `${audit}.saved`
  const hadAudit = existsSync(audit)
  if (hadAudit) renameSync(audit, backup)
  mkdirSync(audit)
  const auditFailure = await call()
  rmdirSync(audit)
  if (hadAudit) renameSync(backup, audit)
  const entries = hadAudit
    ? readFileSync(audit, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    : []
  const reads = entries.filter(row => row.op === 'local-attachment-read').map(({ at, ...value }) => value)

  const siblingScope = { ...scope, attachment: neighborId }
  await answer(await ownerPost(ownerRoute, { ...grant, ...siblingScope }), siblingScope, files[1].name)
  board.proc.kill()
  await board.proc.exited
  board = await start()
  const afterRestart = await call()
  await post(ownerRoute, { ...grant, op: 'local-attachment-remove' })
  const revoked = await call()
  const siblingRetained = await call({ attachment: neighborId, offset: 0 })
  const tail = await call({ attachment: neighborId, offset: chunkSize })
  const eof = await call({ attachment: neighborId, offset: large.length })
  board.proc.kill()
  await board.proc.exited
  board = await start()
  const revokedAfterRestart = await call()
  db.close()

  const ok = (bytes: Buffer) => ({
    error: false,
    text: JSON.stringify({
      size: bytes.length,
      sha256,
      mime: 'audio/mpeg',
      offset: 1,
      bytes_b64: bytes.subarray(1).toString('base64'),
    }),
  })
  const absent = { error: true, text: 'not found' }
  const unavailable = { error: true, text: 'attachment unavailable' }
  expect({
    first,
    wrongThread,
    wrongEntry,
    wrongAttachment,
    wrongService,
    legacy,
    missingDigest,
    replaced,
    auditFailure,
    afterRestart,
    revoked,
    revokedAfterRestart,
    reads,
    owner,
    invalidOffset,
    extra,
  }).toEqual({
    first: ok(mp3),
    wrongThread: absent,
    wrongEntry: absent,
    wrongAttachment: absent,
    wrongService: absent,
    legacy: absent,
    missingDigest: unavailable,
    replaced: unavailable,
    auditFailure: { error: true, text: 'attachment audit unavailable' },
    afterRestart: ok(mp3),
    revoked: absent,
    revokedAfterRestart: absent,
    owner: absent,
    extra: absent,
    invalidOffset: { error: true, text: 'invalid offset' },
    reads: [
      {
        action: 'owner-service',
        peer: null,
        op: 'local-attachment-read',
        key: service.key,
        by: 'service Fixture a',
        ...scope,
        size: mp3.length,
        offset: 1,
      },
    ],
  })
  const largeDigest = createHash('sha256').update(large).digest('hex')
  for (const [result, offset] of [
    [siblingRetained, 0],
    [tail, chunkSize],
    [eof, large.length],
  ] as const) {
    expect(result.error).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256 * 1024)
    expect(JSON.parse(result.text)).toEqual({
      size: large.length,
      sha256: largeDigest,
      mime: 'audio/mpeg',
      offset,
      bytes_b64: large.subarray(offset, offset + chunkSize).toString('base64'),
    })
  }
}, 30000)
