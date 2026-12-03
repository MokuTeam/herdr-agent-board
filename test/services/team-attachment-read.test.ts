import { expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { uploadsDir } from '../../src/adapters/paths.ts'
import type { InFile } from '../../src/adapters/team-store.ts'
import { createHttpMcp } from '../../src/entrypoints/mcp-http.ts'
import { readTeamAttachment } from '../../src/services/team-attachment-read.ts'
import type { TeamService } from '../../src/services/team-hub.ts'
import { isolatedHome } from '../support/env.ts'

test('Team file uses an exact grant and visible incoming line, then verifies each fragment', async () => {
  isolatedHome()
  const thread = 'team/general'
  const other = 'team/3555dd23-c3fd-43cc-a2c6-11f600e88f26'
  const line = 'fdba4f0e-d594-437d-b97f-1e18f5138165'
  const otherLine = 'fdba4f0e-d594-437d-b97f-1e18f5138166'
  const bytes = Buffer.alloc(Math.floor(9.9 * 1024 * 1024), 31)
  bytes.write('ID3')
  const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  const sha256 = digest(bytes)
  const path = join(uploadsDir(), 'fixture.dat')
  mkdirSync(uploadsDir(), { recursive: true })
  writeFileSync(path, bytes)
  let file: InFile = { path, state: 'ready', size: bytes.length, plaintextSha256: sha256 }
  const visible = mock(() => [{ key: thread }] as ReturnType<TeamService['threads']>)
  const lookup = mock((key: string, id: string) => (key === thread && id === line ? file : undefined))
  const view = mock(() => ({}) as ReturnType<TeamService['view']>)
  const run = mock(async () => ({ code: 0, out: ['unchanged'], err: [] }))
  const mcp = createHttpMcp({
    version: 'test',
    run,
    readAttachment: request => readTeamAttachment({ threads: visible, incomingAttachment: lookup, view }, request),
  })
  const identity = { key: 'owner-service-00000000-0000-4000-8000-000000000001', name: 'fixture' }
  const ownerService = { ...identity, attachmentThreads: [thread, other] }
  const args = { op: 'file', thread, line, attachment: line, offset: 0 }
  const call = async (input = args, service = ownerService) => {
    const reply = await mcp.handle(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'team', arguments: input },
      }),
      { ownerService: service },
    )
    return JSON.parse(reply ?? '').result
  }
  const failure = (text: string) => ({ isError: true, content: [{ type: 'text', text }] })
  const denied = failure('not found')
  expect(await call(args, { ...identity, attachmentThreads: [] })).toEqual(denied)
  expect(await call({ ...args, thread: other }, { ...identity, attachmentThreads: [thread] })).toEqual(denied)
  expect(view).not.toHaveBeenCalled()
  expect(visible).not.toHaveBeenCalled()
  expect(lookup).not.toHaveBeenCalled()
  expect(await call({ ...args, thread: other })).toEqual(denied)
  expect(await call({ ...args, attachment: otherLine })).toEqual(denied)
  expect(lookup).not.toHaveBeenCalled()
  expect(await call({ ...args, line: otherLine, attachment: otherLine })).toEqual(denied)

  const pieces: Buffer[] = []
  for (let offset = 0; offset < bytes.length; ) {
    const response = await call({ ...args, offset })
    expect(response.isError).toBeUndefined()
    const json = response.content[0].text
    expect(Buffer.byteLength(json) + 1).toBeLessThan(256 * 1024 - 5120)
    const fragment = JSON.parse(json)
    expect(fragment).toMatchObject({ size: bytes.length, sha256, mime: 'audio/mpeg', offset })
    const part = Buffer.from(fragment.bytes_b64, 'base64')
    expect(part.length).toBe(Math.min(188 * 1024, bytes.length - offset))
    pieces.push(part)
    offset += part.length
  }
  expect(digest(Buffer.concat(pieces))).toBe(sha256)
  for (const offset of [bytes.length, bytes.length + 1]) {
    const eof = JSON.parse((await call({ ...args, offset })).content[0].text)
    expect(eof).toEqual({ size: bytes.length, sha256, mime: 'audio/mpeg', offset, bytes_b64: '' })
  }
  expect(run).not.toHaveBeenCalled()
  file = { path, state: 'ready', size: bytes.length }
  expect(await call()).toEqual(failure('verified digest unavailable'))
  file = { ...file, plaintextSha256: sha256, size: 10 * 1024 * 1024 + 1 }
  expect(await call()).toEqual(failure('file too large'))
  const fake = Buffer.from('not MP3 despite its name')
  writeFileSync(path, fake)
  file = { ...file, name: 'fake.mp3', size: fake.length, plaintextSha256: digest(fake) }
  expect(await call()).toEqual(failure('unsupported type'))
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01])
  writeFileSync(path, frame)
  file = { ...file, size: frame.length, plaintextSha256: digest(frame) }
  expect(JSON.parse((await call()).content[0].text).mime).toBe('audio/mpeg')
  frame[4] = 2
  writeFileSync(path, frame)
  expect(await call()).toEqual(failure('hash'))
  file = { state: 'failed', why: 'hash' }
  expect(await call()).toEqual(failure('hash'))

  for (const input of [
    { ...args, op: 'post', to: 'team', text: 'hello' },
    { ...args, op: 'reply', text: 'hello' },
  ]) {
    expect((await call(input, { ...identity, attachmentThreads: [] })).content[0].text).toBe('unchanged')
  }
  expect(run.mock.calls).toHaveLength(2)
})
