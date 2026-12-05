import { expect, mock, onTestFinished, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { uploadsDir } from '../../src/adapters/paths.ts'
import type { InFile } from '../../src/adapters/team-store.ts'
import { createHttpMcp } from '../../src/entrypoints/mcp-http.ts'
import { readTeamAttachment } from '../../src/services/team-attachment-read.ts'
import { isolatedHome } from '../support/env.ts'

test('Team file uses an exact grant and visible incoming line, then verifies each fragment', async () => {
  const dir = isolatedHome()
  const open = spyOn(fs, 'open')
  onTestFinished(() => open.mockRestore())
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
  const lookup = mock((key: string, id: string) => (key === thread && id === line ? file : undefined))
  const log = mock((_message: string) => {})
  const run = mock(async () => ({ code: 0, out: ['unchanged'], err: [] }))
  const mcp = createHttpMcp({
    version: 'test',
    run,
    readAttachment: request => readTeamAttachment({ incomingAttachment: lookup }, request, log),
  })
  const identity = { key: 'owner-service-00000000-0000-4000-8000-000000000001', name: 'fixture' }
  const ownerService = { ...identity, attachmentThreads: [thread, other] }
  const args = { op: 'file', thread, line, attachment: line, offset: 0 }
  const call = async (input: Record<string, unknown> = args, service = ownerService) => {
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
  expect(lookup).not.toHaveBeenCalled()
  expect(await call({ ...args, thread: other })).toEqual(denied)
  expect(await call({ ...args, attachment: otherLine })).toEqual(denied)
  expect(await call({ ...args, line: otherLine, attachment: otherLine })).toEqual(denied)
  expect(await call({ ...args, line: 'invalid' })).toEqual(denied)
  for (const extra of [{ path }, { unknown: true }]) expect(await call({ ...args, ...extra })).toEqual(denied)
  for (const offset of [-1, 1.5, '0', NaN, 2 ** 53, undefined])
    expect(await call({ ...args, offset })).toEqual(failure('invalid offset'))
  expect(open).not.toHaveBeenCalled()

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
  file = { path, state: 'ready', size: bytes.length, plaintextSha256: sha256 }
  writeFileSync(path, bytes.subarray(0, -1))
  expect(await call()).toEqual(failure('hash'))
  writeFileSync(path, Buffer.concat([bytes, Buffer.alloc(1)]))
  expect(await call()).toEqual(failure('hash'))
  writeFileSync(path, bytes)
  open.mockClear()
  const outside = join(dir, 'outside.dat')
  writeFileSync(outside, bytes)
  file = { ...file, path: outside }
  expect(await call()).toEqual(denied)
  if (process.platform !== 'win32') {
    const link = join(uploadsDir(), 'linked.dat')
    symlinkSync(path, link)
    file = { ...file, path: link }
    expect(await call()).toEqual(denied)
  }
  expect(open).not.toHaveBeenCalled()
  file = { ...file, path }
  open.mockRejectedValueOnce(Object.assign(new Error(`EMFILE: open '${path}'`), { code: 'EMFILE' }))
  expect(await call()).toEqual(denied)
  expect(log.mock.calls).toEqual([['team: attachment read failed (EMFILE)']])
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

test('attachment backpressure bounds concurrent verification per service and board', async () => {
  isolatedHome()
  const thread = 'team/general'
  const line = 'fdba4f0e-d594-437d-b97f-1e18f5138165'
  const service = {
    key: 'owner-service-00000000-0000-4000-8000-000000000001',
    name: 'fixture',
    attachmentThreads: [thread],
  }
  const pending = Promise.withResolvers<'hash'>()
  const readAttachment = mock(() => pending.promise)
  const mcp = createHttpMcp({
    version: 'test',
    readAttachment,
    run: async () => {
      throw new Error('unexpected CLI')
    },
  })
  const request = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'team', arguments: { op: 'file', thread, line, attachment: line, offset: 0 } },
  })
  const call = (ownerService = service) => mcp.handle(request, { ownerService })
  const first = call()
  expect(await call()).toContain('attachment read busy')
  expect(await call({ ...service, attachmentThreads: [] })).toContain('not found')
  const otherService = (index: number) => ({
    ...service,
    key: `owner-service-00000000-0000-4000-8000-00000000000${index}`,
  })
  const others = [2, 3, 4].map(index => call(otherService(index)))
  expect(await call(otherService(5))).toContain('attachment read busy')
  expect(readAttachment).toHaveBeenCalledTimes(4)
  pending.resolve('hash')
  for (const result of await Promise.all([first, ...others])) expect(result).toContain('hash')
  expect(await call()).toContain('hash')
  expect(readAttachment).toHaveBeenCalledTimes(5)
})
