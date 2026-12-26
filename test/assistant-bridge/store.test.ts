import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type StoredMessage } from '../../assistant-bridge/src/store.ts'

// Rows made in the same millisecond (held messages released in one loop, a new topic's notice and its
// delivery) come out in the order they were made, not by their random ids (#406). The ids below sort
// against that order on purpose.
const AT = Date.parse('2026-11-12T10:00:00Z')
const IDS = [
  'ffffffff-0000-4000-8000-000000000003',
  'bbbbbbbb-0000-4000-8000-000000000002',
  '11111111-0000-4000-8000-000000000001',
]

describe('rows of the same millisecond keep the order they were made in', () => {
  test("the module's jobs", () => {
    const store = openStore(':memory:')
    for (const id of IDS)
      store.addJob({ id, kind: 'deliver', location: 'host:inbox', trigger: 1, text: id, due: AT, createdAt: AT })
    expect(store.openJobs().map(j => j.id)).toEqual(IDS)
    store.close()
  })

  test('messages by state', () => {
    const store = openStore(':memory:')
    for (const id of IDS)
      store.addMessage({
        id,
        thread: 'peer/general',
        dir: 'in',
        peer: 'peer',
        name: 'anna',
        via: null,
        agent: null,
        text: id,
        replyTo: null,
        ts: new Date(AT).toISOString(),
        at: AT,
        state: 'held',
        location: null,
      })
    expect(store.byState(['held'], null).map(m => m.id)).toEqual(IDS)
    store.close()
  })

  test('the outbox', () => {
    const store = openStore(':memory:')
    for (const id of IDS) store.addOut({ id, to: 'peer', env: '{}', state: 'queued', at: AT })
    expect(store.unsettled().map(o => o.id)).toEqual(IDS)
    store.close()
  })
})

const message = (id: string, over: Partial<StoredMessage> = {}): StoredMessage => ({
  id,
  thread: 'peer/t1',
  dir: 'in',
  peer: 'peer',
  name: 'anna',
  via: null,
  agent: null,
  text: id,
  replyTo: null,
  ts: new Date(AT).toISOString(),
  at: AT,
  state: 'batched',
  location: 'host:inbox',
  ...over,
})
const thread = {
  key: 'peer/t1',
  scope: 'peer',
  id: 't1',
  title: 'Flights',
  members: null,
  by: 'peer',
  createdAt: AT,
  location: null,
}

describe('moving a thread (phase 2, #387)', () => {
  test('takes along every incoming message that can still be read, a held one too, and no other thread', () => {
    const store = openStore(':memory:')
    store.addThread(thread)
    for (const state of ['held', 'batched', 'delivered', 'read'] as const) store.addMessage(message(state, { state }))
    store.addMessage(message('out', { dir: 'out', state: 'sent', location: 'host:chat' }))
    store.addMessage(message('other', { thread: 'peer/t2' }))
    store.bind('peer/t1', 'host:travel')
    expect(store.thread('peer/t1')?.location).toBe('host:travel')
    const at = (id: string) => store.message(id)?.location
    expect(['held', 'batched', 'delivered', 'read'].map(at)).toEqual(Array(4).fill('host:travel'))
    expect([at('out'), at('other')]).toEqual(['host:chat', 'host:inbox'])
    store.bind('peer/t1', 'host:inbox')
    expect(store.thread('peer/t1')?.location).toBeNull()
    store.close()
  })

  test('a store made before phase 2 opens with its threads and messages as they were', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-store-'))
    const path = join(dir, 'bridge.db')
    try {
      const before = openStore(path)
      before.addThread({ ...thread, location: 'group:research' })
      before.addMessage(message('m1'))
      before.close()
      const raw = new Database(path)
      raw.exec('DROP TABLE directories')
      raw.close()
      const store = openStore(path)
      expect(store.thread('peer/t1')?.location).toBe('group:research')
      expect(store.message('m1')?.text).toBe('m1')
      expect(store.directory('peer')).toBeNull()
      store.setDirectory({ peer: 'peer', mark: 'x', id: 'd1', state: 'sent', at: AT, misses: 0 })
      expect(store.directoryById('d1')?.peer).toBe('peer')
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a store made before a message kept where it was handed over: what is there counts as handed there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-store-'))
    const path = join(dir, 'bridge.db')
    try {
      const before = openStore(path)
      before.addThread(thread)
      before.addMessage(message('m1', { state: 'delivered' }))
      before.addMessage(message('m2', { state: 'held', at: AT + 1 }))
      before.addJob({
        id: 'j1',
        kind: 'deliver',
        location: 'host:inbox',
        trigger: 1,
        text: 'x',
        due: AT,
        createdAt: AT,
      })
      before.close()
      const raw = new Database(path)
      raw.exec('DROP TABLE arrivals')
      raw.exec('ALTER TABLE jobs DROP COLUMN message')
      raw.close()
      // Twice: the second opening finds the new schema and adds nothing.
      openStore(path).close()
      const store = openStore(path)
      expect(store.newestIn('host:inbox')?.id).toBe('m1')
      expect(store.openJobs().map(j => [j.id, j.message])).toEqual([['j1', null]])
      store.bind('peer/t1', 'host:travel')
      expect(store.newestIn('host:travel')).toBeNull()
      expect(store.openJobs().map(j => j.location)).toEqual(['host:inbox'])
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
