import { expect, test } from 'bun:test'
import { DICTATION_PATH } from '../../src/core/dictation.ts'
import { dispatch } from '../../src/server/http.ts'
import { localDictation } from '../../src/server/routes/local-dictation.ts'
import { displayed, editFragment, mapSelection } from '../../web/src/components/sheet/live-fragment.ts'

test('partial replacements leave a manual prefix, suffix and selected draft intact on cancellation', () => {
  const text = 'A|Z'
  const span = { start: 1, end: 2, partial: 'тес' }
  expect(displayed(text, span)).toBe('AтесZ')
  const pre = editFragment(text, span, 'начала AтесZ', 7)
  const post = editFragment(pre.text, pre.span, 'начала AтесZ!', 13)
  expect(post.text).toBe('начала A|Z!')
  expect(displayed(post.text, { ...post.span, partial: 'тест' })).toBe('начала AтестZ!')
  const middle = editFragment(text, span, 'Aт!есZ', 3)
  expect(middle.text).toBe('A|!Z')
  expect(displayed(middle.text, { ...middle.span, partial: 'тест' })).toBe('Aтест!Z')
})

test('only the same local origin can send ordered PCM with the capability', async () => {
  const port = 22318
  const host = '127.0.0.1:22318'
  const origin = 'http://127.0.0.1:22318'
  const url = new URL(DICTATION_PATH, origin)
  const route = localDictation(null, port, ['/missing'])
  const headers = { host, 'x-board': '1', 'sec-fetch-site': 'same-origin' }
  const call = (req: Request, remote = false, peer = '127.0.0.1') =>
    dispatch([route], req, url, DICTATION_PATH, { port, token: '', stale: () => false, remote }, () => peer)
  const { token, stream } = await (await call(new Request(url, { headers }))).json()
  expect(stream).toBe(true)
  const base = {
    ...headers,
    origin,
    'x-board-dictation': token,
    'x-board-dictation-id': crypto.randomUUID(),
    'x-board-dictation-seq': '0',
    'content-type': 'audio/pcm',
  }
  const post = (extra: Record<string, string> = {}) =>
    new Request(url, { method: 'POST', headers: { ...base, ...extra }, body: new Uint8Array(4096) })
  expect((await call(post({ origin: 'http://localhost:22318' }))).status).toBe(403)
  expect((await call(post({ 'x-board-dictation': 'wrong' }))).status).toBe(403)
  expect((await call(post({ via: 'proxy' }))).status).toBe(403)
  expect((await call(post(), true)).status).toBe(403)
  expect((await call(post(), false, '192.0.2.1')).status).toBe(403)
  expect((await call(post({ 'x-board-dictation-seq': '1' }))).status).toBe(409)
})

test('live revisions preserve a backward range, inner caret and suffix', () => {
  const span = { start: 3, end: 4, partial: 'слово' }
  expect(mapSelection(span, 'слова ещё', 1, 6, 'backward')).toEqual([1, 6, 'backward'])
  expect(mapSelection(span, 'слова ещё', 5, 5, 'none')).toEqual([5, 5, 'none'])
  expect(mapSelection(span, 'слова ещё', 9, 12, 'forward')).toEqual([13, 16, 'forward'])
  expect(mapSelection(span, 'да', 6, 8, 'forward')).toEqual([5, 5, 'forward'])
})
