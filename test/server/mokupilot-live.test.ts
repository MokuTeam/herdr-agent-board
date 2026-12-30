import { expect, test } from 'bun:test'
import type { RouteContext } from '../../src/server/http.ts'
import { coreFile, liveRoute, liveStream } from '../../src/server/routes/mokupilot-live.ts'

test('local owner listener only, including when a node relays for its owner', async () => {
  const route = liveRoute(1234)
  expect(route.guard).toEqual(['board-header', 'origin', 'fs-token'])
  for (const ctx of [
    { remote: true },
    { relayFrom: 'a', masterScope: true },
    { peer: () => '' },
    { peer: () => '10.0.0.1' },
    { forward: true },
  ]) {
    const req = new Request('http://localhost/api/mokupilot/live', {
      headers: {
        host: 'localhost:1234',
        origin: 'http://localhost:1234',
        'sec-fetch-site': 'same-origin',
        ...(ctx.forward ? { 'x-forwarded-for': '127.0.0.1' } : {}),
      },
    })
    expect((await route.handle(req, { peer: () => '127.0.0.1', ...ctx } as unknown as RouteContext))?.status).toBe(403)
  }
})
test('per platform discovery', () => {
  expect(coreFile('linux', { XDG_STATE_HOME: '/state' }, '/home/a')?.replaceAll('\\', '/')).toBe(
    '/state/mokupilot-core/core.json',
  )
  expect(coreFile('darwin', {}, '/a')?.replaceAll('\\', '/')).toBe(
    '/a/Library/Application Support/MokuPilot Core/core.json',
  )
  expect(coreFile('win32', { LOCALAPPDATA: 'C:/A % Я' })?.replaceAll('\\', '/')).toBe(
    'C:/A % Я/MokuPilot Core/core.json',
  )
})

import { createHmac } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectCore } from '../../src/server/routes/mokupilot-live.ts'

test('fresh hello before each socket, no credential on hello or on proof failure', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pilot-test-'))
  try {
    const file = join(folder, 'core.json')
    const token = 'synthetic-token'
    await writeFile(file, JSON.stringify({ api: 1, port: 51234, token }))
    const seen = new Set<string>()
    let opened = 0
    class Socket {
      constructor(url: string, init: { headers: { Authorization: string } }) {
        expect(url).toBe('ws://127.0.0.1:51234/v1/events?instance=i&after=6')
        expect(init.headers.Authorization).toBe(`Bearer ${token}`)
        opened++
      }
    }
    const attempt = (valid: boolean) =>
      connectCore(
        file,
        '?instance=i&after=6',
        new AbortController().signal,
        (async (url: string, init: RequestInit) => {
          expect(url.startsWith('http://127.0.0.1:51234/v1/hello?nonce=')).toBe(true)
          expect(init.redirect).toBe('error')
          expect(JSON.stringify(init) + url).not.toContain(token)
          const nonce = new URL(url).searchParams.get('nonce') ?? ''
          seen.add(nonce)
          return Response.json({
            proof: createHmac('sha256', valid ? token : 'wrong')
              .update(nonce)
              .digest('hex'),
          })
        }) as unknown as typeof fetch,
        Socket as unknown as typeof WebSocket,
      )
    await expect(attempt(false)).rejects.toThrow('Proof')
    expect(opened).toBe(0)
    await attempt(true)
    await attempt(true)
    expect(opened).toBe(2)
    expect(seen.size).toBe(3)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('slow socket closes, resume uses applied cursor, deletion replaces a live view', async () => {
  const cursors: string[] = []
  const reopened = Promise.withResolvers<void>()
  let socket!: WebSocket
  const stream = liveStream('unused', new AbortController().signal, async (_file, cursor) => {
    cursors.push(cursor)
    if (cursor) reopened.resolve()
    socket = { close() {} } as unknown as WebSocket
    return socket
  })
  const reader = stream.getReader()
  async function read() {
    const { value } = await reader.read()
    return JSON.parse(new TextDecoder().decode(value))
  }
  const emit = (e: object) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(e) }))
  await Promise.resolve()
  const state = {
    type: 'state',
    instance: 'i',
    seq: 6,
    call: { id: 'c', phase: 'recording' },
    lines: [],
    token: 'never-forward',
  }
  emit(state)
  expect(JSON.stringify(await read())).not.toContain('never-forward')
  socket.onclose?.({} as CloseEvent)
  expect(await read()).toBeNull()
  await reopened.promise
  await Promise.resolve()
  expect(cursors).toEqual(['', '?instance=i&after=6'])
  emit({ type: 'resume', instance: 'i', after: 6 })
  expect((await read()).phase).toBe('recording')
  emit({ type: 'error', seq: 7, error: { code: 'disk', message: 'never-forward' } })
  expect(JSON.stringify(await read())).not.toContain('never-forward')
  emit({ ...state, seq: 8, call: null })
  expect((await read()).phase).toBeNull()
  await reader.cancel()
})
