import { expect, test } from 'bun:test'
import { fingerprintOf } from '../../src/core/secrets.ts'
import { askSecret, secretsOf, submitSecret } from '../../src/services/secrets.ts'
import { isolatedHome } from '../support/env.ts'

test('only an opted-in installation exposes a protected Telegram token sink for its own profile', async () => {
  isolatedHome()
  const cfg = {
    secrets: {},
    telegramNotifications: { on: true, profile: 'private-test', chatId: 1234, boardUrl: 'https://board.example.test/' },
  }
  expect(secretsOf({ ...cfg, telegramNotifications: undefined }).sinks.has('telegram-notifications')).toBe(false)
  const sink = secretsOf(cfg).sinks.get('telegram-notifications')
  expect(sink).toMatchObject({
    kind: 'file',
    name: 'private-test.json',
    template: { token: '{{token}}' },
  })
  if (!sink) throw new Error('test sink did not load')
  const ask = askSecret(
    cfg,
    { key: 'test-sid', name: 'Test' },
    {
      title: 'Telegram token',
      sink: sink.id,
      params: {},
      fields: [],
      expiresMs: 60_000,
    },
  )
  if (!ask.ok) throw new Error(ask.error)
  expect(ask.request.fields).toEqual([{ name: 'token', hidden: true }])
  const values = { token: `12345:${'X'.repeat(25)}` }
  const fingerprint = fingerprintOf(sink, ask.request.params, ask.request.fields)
  const changed = { ...cfg, telegramNotifications: { ...cfg.telegramNotifications, profile: 'second' } }
  expect((await submitSecret(changed, ask.request.id, { fingerprint, values })).status).toBe(409)
  const saved = await submitSecret(cfg, ask.request.id, { fingerprint, values })
  expect(saved).toMatchObject({ status: 200, body: { ok: true } })
  expect(JSON.stringify(saved)).not.toContain(values.token)
})
