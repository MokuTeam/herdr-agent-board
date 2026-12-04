import { expect, mock, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { telegramSecretDir, withTelegramLedger } from '../../src/adapters/telegram-notifications.ts'
import type { Item } from '../../src/core/types.ts'
import { createTelegramNotifications, telegramBotTransport } from '../../src/services/telegram-notifications.ts'
import { isolatedHome } from '../support/env.ts'

const ask = {
  key: 'sid % 日本語',
  session: 'native-sid',
  agent: 'claude',
  attention: 'ask',
  status: 'idle',
  column: 'me',
  askSince: 12,
  name: 'PRIVATE name',
  question: 'PRIVATE question and OTP',
  cwd: 'PRIVATE path',
} as Item
const dialog = {
  ...ask,
  key: 'codex-sid',
  session: 'codex-sid',
  agent: 'codex',
  status: 'blocked',
  attention: 'decision',
  tool: { id: 'tool-1', name: 'input', pending: true, detail: 'PRIVATE dialog' },
} as Item
const cfg = { on: true, profile: 'first', chatId: 111, threadId: 7, boardUrl: 'https://board.example.test/' }
const token = `12345:${'X'.repeat(25)}`
const keys = () => withTelegramLedger(db => db.query('SELECT state, receipt FROM delivery ORDER BY rowid').all())
function putToken(profile: string, value: string): void {
  mkdirSync(telegramSecretDir(), { recursive: true, mode: 0o700 })
  writeFileSync(join(telegramSecretDir(), `${profile}.json`), JSON.stringify({ token: value }), { mode: 0o600 })
}

test('ask and native dialog deduplicate across Working and restart; a new occurrence sends once', async () => {
  isolatedHome()
  putToken(cfg.profile, token)
  const http = mock(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    return Response.json({
      ok: true,
      result: {
        chat: { id: body.chat_id, type: 'private' },
        message_thread_id: body.message_thread_id,
        message_id: 81,
      },
    })
  })
  const log = mock((_message: string) => {})
  const make = () => createTelegramNotifications({ transport: telegramBotTransport(http), log })
  const run = make()
  const scan = (item: Item) => run(cfg, [item], 'paired')
  await scan(ask)
  await scan({ ...ask, status: 'working', attention: '', column: 'work' })
  await make()(cfg, [ask], 'paired')
  await scan(dialog)
  await scan({ ...dialog, status: 'working', column: 'work' })
  await make()(cfg, [dialog], 'paired')
  await scan({ ...ask, askSince: 13 })
  await scan({ ...dialog, tool: null })
  expect(http).toHaveBeenCalledTimes(3)
  expect(keys()).toEqual(Array.from({ length: 3 }, () => ({ state: 'sent', receipt: '81' })))
  expect(log).not.toHaveBeenCalled()
  const requests = http.mock.calls.map(([url, init]) => ({ url, init, body: JSON.parse(String(init?.body)) }))
  expect(requests[0]?.url).toBe(`https://api.telegram.org/bot${token}/sendMessage`)
  expect(requests[0]?.init?.redirect).toBe('error')
  expect(requests[0]?.body).toMatchObject({
    chat_id: 111,
    message_thread_id: 7,
    link_preview_options: { is_disabled: true },
  })
  expect(requests[0]?.body.text).toContain('#session=%40paired%3Asid%20%25%20%E6%97%A5%E6%9C%AC%E8%AA%9E')
  expect(requests[1]?.body.text).toContain('terminal dialog')
  for (const { body } of requests) {
    expect(body.text).not.toContain('PRIVATE')
    expect(body.text).not.toContain(token)
  }
})

test('independent profiles use their own token and destination; opt-out never opens token or transport', async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const http = mock(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push({ url, body })
    return Response.json({
      ok: true,
      result: {
        chat: { id: body.chat_id, type: 'private' },
        message_thread_id: body.message_thread_id,
        message_id: 2,
      },
    })
  })
  const log = mock((_message: string) => {})
  const tokenOf = mock((_profile: string) => token)
  const disabled = createTelegramNotifications({
    tokenOf,
    transport: telegramBotTransport(http),
    log,
  })
  isolatedHome()
  await disabled(undefined, [ask])
  await disabled({ ...cfg, on: false }, [ask])
  await disabled({ ...cfg, boardUrl: 'https://board.example.test/?owner=SECRET' }, [ask])
  expect(tokenOf).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()

  putToken('first', token)
  const make = () => createTelegramNotifications({ transport: telegramBotTransport(http), log })
  await make()(cfg, [ask])
  isolatedHome()
  const other = `67890:${'Y'.repeat(25)}`
  putToken('second', other)
  const target = { on: true, profile: 'second', chatId: 222, boardUrl: 'https://other.example.test/' }
  await make()(target, [ask])
  expect(calls.map(x => [x.url, x.body.chat_id, x.body.message_thread_id])).toEqual([
    [`https://api.telegram.org/bot${token}/sendMessage`, 111, 7],
    [`https://api.telegram.org/bot${other}/sendMessage`, 222, undefined],
  ])
  expect(calls[1]?.body.text).toContain('https://other.example.test/#session=')
})

test('unverified or interrupted receipts stay unknown across restart and never resend', async () => {
  isolatedHome()
  const log = mock((_message: string) => {})
  const http = mock(async () => {
    expect(keys().at(-1)).toEqual({ state: 'unknown', receipt: null })
    if (http.mock.calls.length === 1) throw new Error(`connection lost after accept: ${token}`)
    return Response.json({
      ok: true,
      result: {
        chat: { id: http.mock.calls.length === 2 ? 111 : 222, type: 'private' },
        message_thread_id: http.mock.calls.length === 2 ? 8 : 7,
        message_id: 99,
      },
    })
  })
  const make = () =>
    createTelegramNotifications({
      tokenOf: () => token,
      transport: telegramBotTransport(http),
      log,
    })
  await make()(cfg, [ask])
  await make()(cfg, [ask])
  await make()(cfg, [{ ...ask, askSince: 13 }])
  await make()(cfg, [{ ...ask, askSince: 13 }])
  await make()(cfg, [{ ...ask, askSince: 14 }])
  await make()(cfg, [{ ...ask, askSince: 14 }])
  expect(http).toHaveBeenCalledTimes(3)
  expect(keys()).toEqual(Array.from({ length: 3 }, () => ({ state: 'unknown', receipt: null })))
  expect(JSON.stringify(log.mock.calls)).not.toContain(token)
})
