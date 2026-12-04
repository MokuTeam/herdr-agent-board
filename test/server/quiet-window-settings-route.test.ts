// POST /api/settings and the quiet window (#1096): Settings sets it in config.json's shape
// ({ start, end, timeZone }), refuses one the scheduler could not use and leaves config.json as it
// was, and takes it out with null or false. Other settings leave it as it is.
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../../src/adapters/config-file.ts'
import { configDir } from '../../src/adapters/paths.ts'
import { useLanguage } from '../../src/core/lang.ts'
import { quietWindowView } from '../../src/core/quiet-window.ts'
import { dispatch, type GuardState } from '../../src/server/http.ts'
import { settingsRoute } from '../../src/server/routes/settings.ts'
import { isolatedHome } from '../support/env.ts'

const state: GuardState = { port: 12422, token: 't', stale: () => false }
const post = async (body: unknown, remote = false) => {
  const r = new Request('http://127.0.0.1:12422/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify(body),
  })
  const res = await dispatch(
    [settingsRoute()],
    r,
    new URL(r.url),
    '/api/settings',
    { ...state, remote },
    () => '127.0.0.1',
  )
  return [res.status, await res.json()]
}
const file = () => join(configDir(), 'config.json')
const saved = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
const BERLIN = { start: '23:00', end: '08:00', timeZone: 'Europe/Berlin' }

test('Settings sets the quiet window as config.json has it, refuses a bad one, and clears it', async () => {
  isolatedHome()
  useLanguage('en')
  loadConfig()
  expect(saved().quietWindow).toBeUndefined()
  expect(quietWindowView(saved().quietWindow)).toMatchObject({ on: false, start: '23:00', end: '08:00' })

  expect(await post({ quietWindow: BERLIN })).toEqual([200, { ok: true }])
  expect(saved().quietWindow).toEqual(BERLIN)
  expect(quietWindowView(saved().quietWindow)).toMatchObject({ on: true, ...BERLIN })

  const refused = [
    409,
    {
      ok: false,
      error: 'Quiet window: start and end must be 24-hour HH:MM, and the time zone one this computer knows',
    },
  ]
  for (const bad of [
    { ...BERLIN, end: '8:00' },
    { ...BERLIN, start: '24:00' },
    { ...BERLIN, timeZone: 'Mars/Olympus' },
    '23-08',
    true,
  ])
    expect(await post({ quietWindow: bad })).toEqual(refused)
  expect(saved().quietWindow).toEqual(BERLIN)

  // From another device (the owner's phone) as from the computer: Settings is the owner's.
  expect(await post({ quietWindow: { ...BERLIN, start: '22:30' } }, true)).toEqual([200, { ok: true }])
  expect(saved().quietWindow).toEqual({ ...BERLIN, start: '22:30' })

  // Other settings leave it as it is.
  expect(await post({ foldWaiting: 'over' })).toEqual([200, { ok: true }])
  expect(saved().quietWindow).toEqual({ ...BERLIN, start: '22:30' })

  // Off: the key goes, config.json as a board that never had one.
  expect(await post({ quietWindow: null })).toEqual([200, { ok: true }])
  expect('quietWindow' in saved()).toBe(false)
  writeFileSync(file(), JSON.stringify({ ...saved(), quietWindow: BERLIN }))
  expect(await post({ quietWindow: false })).toEqual([200, { ok: true }])
  expect('quietWindow' in saved()).toBe(false)
})

test('a window without a zone is written without one: the scheduler takes this computer zone', async () => {
  isolatedHome()
  useLanguage('en')
  loadConfig()
  expect(await post({ quietWindow: { start: '22:00', end: '07:00' } })).toEqual([200, { ok: true }])
  expect(saved().quietWindow).toEqual({ start: '22:00', end: '07:00' })
})
