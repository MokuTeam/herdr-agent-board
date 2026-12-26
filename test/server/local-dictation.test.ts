import { expect, test } from 'bun:test'
import { DICTATION_BYTES, DICTATION_PATH } from '../../src/core/dictation.ts'
import { relayMatch } from '../../src/core/master-relay.ts'
import { doorRoute } from '../../src/core/node-door.ts'
import { dispatch } from '../../src/server/http.ts'
import { dictationCommand, localDictation } from '../../src/server/routes/local-dictation.ts'
import { remoteRefusal } from '../../src/server/streams.ts'

test('dictation is refused even to an authenticated remote owner-admin and is never relayed', () => {
  for (const method of ['GET', 'POST'] as const) {
    expect(
      remoteRefusal(DICTATION_PATH, DICTATION_PATH, { desk: true, teamOwner: true, owner: true, ownerAdmin: true })
        ?.status,
    ).toBe(403)
    expect(remoteRefusal('/api/local%2Ddictation', DICTATION_PATH)?.status).toBe(403)
    expect(doorRoute(method, DICTATION_PATH, DICTATION_PATH)).toBeNull()
    expect(relayMatch(method, DICTATION_PATH, () => false)).toBeNull()
  }
})

test('only a configured Mac enables local dictation', () => {
  const cmd = ['/opt/local/python', '/opt/local/adapter.py', 'cache directory']
  expect(dictationCommand(cmd, 'darwin')).toEqual(cmd)
  expect(dictationCommand(cmd, 'linux')).toBeNull()
  expect(dictationCommand(cmd, 'win32')).toBeNull()
  expect(dictationCommand(undefined, 'darwin')).toBeNull()
  expect(dictationCommand(['python'], 'darwin')).toBeNull()
  expect(dictationCommand([cmd[0], { argv: 'invalid' }], 'darwin')).toBeNull()
})

test('loopback dictation refuses untrusted, oversized and malformed audio before starting an engine', async () => {
  const port = 22101
  const host = `127.0.0.1:${port}`
  const origin = `http://${host}`
  const url = new URL(DICTATION_PATH, origin)
  const route = localDictation(['/not-an-engine'], port)
  const guards = { port, token: '', stale: () => false }
  const headers = { host, 'x-board': '1', 'sec-fetch-site': 'same-origin' }
  const call = (req: Request, remote = false, peer = '127.0.0.1') =>
    dispatch([route], req, url, DICTATION_PATH, { ...guards, remote }, () => peer)

  const disabled = await dispatch(
    [localDictation(null, port)],
    new Request(url, { headers }),
    url,
    DICTATION_PATH,
    guards,
    () => '127.0.0.1',
  )
  expect(disabled.status).toBe(404)
  const capability = await call(new Request(url, { headers }))
  expect(capability.status).toBe(200)
  expect(capability.headers.has('access-control-allow-origin')).toBe(false)
  const { token } = await capability.json()
  const send = {
    ...headers,
    origin,
    'content-type': 'audio/wav',
    'x-board-dictation': token,
    'x-board-dictation-id': crypto.randomUUID(),
  }
  for (const [extra, remote, peer] of [
    [{ origin: `http://localhost:${port}` }, false, '127.0.0.1'],
    [{ origin: '' }, false, '127.0.0.1'],
    [{ 'x-board': '' }, false, '127.0.0.1'],
    [{ 'x-board-dictation': '' }, false, '127.0.0.1'],
    [{ 'x-forwarded-host': 'remote.invalid' }, false, '127.0.0.1'],
    [{ host: 'remote.invalid' }, false, '127.0.0.1'],
    [{}, true, '127.0.0.1'],
    [{}, false, '192.0.2.1'],
  ] as const) {
    const req = new Request(url, { method: 'POST', headers: { ...send, ...extra } })
    Object.defineProperty(req, 'body', {
      get() {
        throw new Error('Forbidden request read the body')
      },
    })
    expect((await call(req, remote, peer)).status).toBe(403)
  }
  const upload = (body: Uint8Array<ArrayBuffer>, extra: Record<string, string> = {}) =>
    call(new Request(url, { method: 'POST', headers: { ...send, ...extra }, body }))
  expect((await upload(new Uint8Array(DICTATION_BYTES + 2))).status).toBe(413)
  expect((await upload(new Uint8Array(4), { 'content-length': String(DICTATION_BYTES + 2) })).status).toBe(413)
  expect((await upload(new Uint8Array(50))).status).toBe(422)
  expect((await upload(new Uint8Array(50), { 'content-type': 'application/json' })).status).toBe(415)
})
