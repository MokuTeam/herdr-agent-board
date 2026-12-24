// The master's per-device records (adapters/node-store.ts createDeviceStore, #499): the token a
// node gave it, whole or not at all, mode 0600 on POSIX, never in an error; ids that are not one
// leave no path outside the folder.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceStore } from '../../src/adapters/node-store.ts'

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789-_ABCDE'

test('a token stored and read back; a bad one refused without its value; none is null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-nodes-'))
  const store = createDeviceStore({ dir })
  expect(store.token('server-1')).toBeNull()
  store.setToken('server-1', TOKEN)
  expect(store.token('server-1')).toBe(TOKEN)
  const file = join(dir, 'server-1', 'token')
  expect(readFileSync(file, 'utf8')).toBe(`${TOKEN}\n`)
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  for (const bad of ['', 'short', `${TOKEN} ${TOKEN}`, 'ünïcödé'.repeat(8)]) {
    let said = ''
    try {
      store.setToken('server-1', bad)
    } catch (err) {
      said = (err as Error).message
    }
    expect(said).toContain('not a token')
    if (bad) expect(said).not.toContain(bad)
  }
  expect(store.token('server-1')).toBe(TOKEN)
  writeFileSync(file, 'garbage here\n')
  expect(store.token('server-1')).toBeNull()
})

test('since when a device is behind (#1454): kept over a restart, forgotten once it caught up, a broken file is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-nodes-'))
  const store = createDeviceStore({ dir })
  expect(store.behind('server-1')).toBeNull()
  store.setBehind('server-1', null)
  expect(existsSync(join(dir, 'server-1'))).toBe(false)
  store.setBehind('server-1', { since: 1000, told: false, seen: 2000 })
  expect(createDeviceStore({ dir }).behind('server-1')).toEqual({ since: 1000, told: false, seen: 2000 })
  writeFileSync(join(dir, 'server-1', 'behind.json'), '{"since":"long"}')
  expect(store.behind('server-1')).toBeNull()
  store.setBehind('server-1', null)
  expect(existsSync(join(dir, 'server-1', 'behind.json'))).toBe(false)
})

test('an update asked for that a call holds (#1024): kept over a restart, forgotten once it went, a broken file is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-nodes-'))
  const store = createDeviceStore({ dir })
  expect(store.asked('server-1')).toBeNull()
  store.setAsked('server-1', null)
  expect(existsSync(join(dir, 'server-1'))).toBe(false)
  for (const ask of [{}, { by: 'asked by the page, 203.0.113.7' }]) {
    store.setAsked('server-1', ask)
    expect(createDeviceStore({ dir }).asked('server-1')).toEqual(ask)
  }
  writeFileSync(join(dir, 'server-1', 'asked.json'), '{"by":1}')
  expect(store.asked('server-1')).toBeNull()
  store.setAsked('server-1', null)
  expect(existsSync(join(dir, 'server-1', 'asked.json'))).toBe(false)
})

test('only device ids make paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-nodes-'))
  const store = createDeviceStore({ dir })
  for (const id of ['..', '../x', 'Server', 'a/b', 'a\\b', ''])
    expect(() => store.setToken(id, TOKEN)).toThrow('not a device id')
  expect(store.token('..')).toBeNull()
  expect(existsSync(join(dir, '..', 'token'))).toBe(false)
  expect(store.keyPath('server-1')).toBe(join(dir, 'server-1', 'link-key'))
  expect(store.pidFile('server-1')).toBe(join(dir, 'server-1', 'ssh-pid.json'))
})
