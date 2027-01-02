import { expect, test } from 'bun:test'
import type { BoardDevice } from '../../src/core/payload.ts'
import { sessionHref, sessionTarget } from '../../web/src/models/session-links.ts'
import { item, payload } from './support/board.tsx'

const pane = 'pane-w1:p2'
const key = `@example-node:${pane}`
const remote = item({ key, device: 'example-node', terminal: 'term1' })
const local = item({ key: pane, terminal: 'term1' })
const device = { id: 'example-node', kind: 'direct', link: { state: 'online' } } as BoardDevice
const master = payload({ items: [remote, local], devices: [device], panePins: { [key]: 'first', [pane]: 'second' } })
const other = payload({ items: [local], panePins: { [pane]: 'other' } })
const here = 'http://127.0.0.1:32101'
const there = 'http://127.0.0.1:32102'
test('two boards, identical panes and terminals, exact encoded key only', () => {
  const link = sessionHref(remote, master, here)
  expect(link).toBe(`${here}/#session=%40example-node%3Apane-w1%3Ap2&pin=first`)
  const hash = new URL(link ?? '').hash
  expect(sessionTarget(hash, master)).toBe(key)
  expect(sessionTarget(hash, other)).toBeNull()
  expect(sessionTarget(hash, { ...master, items: [local] })).toBeNull()
  expect(sessionTarget(hash, { ...master, panePins: { [key]: 'replacement' } })).toBeNull()
  expect(sessionTarget(hash, { ...master, devices: [{ ...device, link: null }] })).toBeNull()
  const second = new URL(sessionHref(local, other, there) ?? '')
  expect(second.origin).toBe(there)
  expect(sessionTarget(second.hash, master)).toBeNull()
  expect(sessionTarget(second.hash, other)).toBe(pane)
  expect(sessionTarget('#session=%40example-node%3Apane-w1%3Ap2', other)).toBeNull()
})
test('public master or explicit local node, without credentials or private paths', () => {
  const stable = item({ key: 'abc-123', name: 'Имя %', cwd: 'C:\\private folder' })
  const data = payload({ items: [stable], shareOrigin: 'https://board.example' })
  const link = sessionHref(stable, data, here)
  expect(link).toBe('https://board.example/#session=abc-123')
  expect(sessionTarget(new URL(link ?? '').hash, data)).toBe(stable.key)
  expect(sessionHref({ ...stable, key: stable.cwd }, data, here)).toBeNull()
  expect(sessionHref({ ...stable, key: '@node:/private/a' }, data, here)).toBeNull()
  expect(sessionHref(local, {}, here)).toBeNull()
  const nodeMaster = { nodeId: 'example-node', online: true, name: 'master', url: null }
  expect(sessionHref(local, { ...other, nodeMaster }, `${there}/private?viewer=secret`)).toBe(
    `${there}/?local=1#session=pane-w1%3Ap2&pin=other`,
  )
})
