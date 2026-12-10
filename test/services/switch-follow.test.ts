// The master's side of a node's move to the other agent (#1117, services/switch-follow.ts): what it
// keeps under the node session's old key (its threads, its schedule) goes to the key the node's card
// has now, from the chain the node's payload shows, whether or not the master's own request got its
// answer; each move once, and run again (a restart), it changes nothing.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { switchFollowsFile } from '../../src/adapters/paths.ts'
import { addEntry, listEntries } from '../../src/adapters/schedule-store.ts'
import { createThread, getThread } from '../../src/adapters/work-thread-store.ts'
import { nodePart } from '../../src/core/node-items.ts'
import { createSwitchFollow, followSwitch } from '../../src/services/switch-follow.ts'
import { withThreadsDb } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const OLD = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const MID = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const NEW = '11111111-2222-4333-8444-555555555555'
const at = (s: string): string => `@server-1:${s}`
/** A node's cards as its payload has them, as the master's aggregate checked them (core/node-items.ts): what it follows. */
const checked = (...items: Record<string, unknown>[]) => nodePart({ items }, 'server-1')?.items ?? []
/** A card's chain as a node shows it: Claude Code, then agy, and so on. */
const chain = (...sessions: string[]) => sessions.map((session, i) => ({ provider: i % 2 ? 'agy' : 'claude', session }))

/** A thread the node's session wrote and a reminder for it, on the master, under its old key. */
function seed(): { thread: string; entry: string } {
  isolatedHome()
  const me = { kind: 'session' as const, key: at(OLD), name: 'Счёт 50%' }
  const head = withThreadsDb(true, db =>
    db?.write('test', tx => createThread(tx, { lane: 'atlas', title: 'map', status: 'doing', author: me, at: 1 }).head),
  )
  const entry = addEntry({ key: at(OLD), text: 'check the CI run', next: Date.now() + 60_000 })
  return { thread: head?.id ?? '', entry: entry.id }
}

const keys = (s: { thread: string; entry: string }) => ({
  thread: withThreadsDb(false, db =>
    db ? (getThread(db, s.thread)?.createdBy as { key?: string } | undefined)?.key : null,
  ),
  entry: listEntries().find(e => e.id === s.entry)?.key,
})

describe("a node's move, on the master", () => {
  test('one it did not hear of: followed from the chain the payload shows, every earlier key, once', () => {
    const s = seed()
    const calls: string[] = []
    const follow = createSwitchFollow((from, to, name) => {
      calls.push(`${from} > ${to} ${name}`)
      return followSwitch(from, to, name)
    })
    const items = checked({ key: NEW, name: 'Счёт 50%', chain: chain(OLD, MID, NEW) }, { key: 'other', name: 'Ben' })
    expect(follow.node('server-1', items)).toBe(2)
    expect(calls).toEqual([`${at(OLD)} > ${at(NEW)} Счёт 50%`, `${at(MID)} > ${at(NEW)} Счёт 50%`])
    expect(keys(s)).toEqual({ thread: at(NEW), entry: at(NEW) })
    // The next payloads: nothing again.
    expect(follow.node('server-1', items)).toBe(0)
    expect(calls).toHaveLength(2)
  })

  test('a follow that throws is not thrown at the payload that brought it: said once, tried again at the next', () => {
    isolatedHome()
    const log: string[] = []
    const calls: string[] = []
    let opens = false
    const follow = createSwitchFollow(
      (from, to) => {
        if (!opens) throw new Error('the store does not open')
        calls.push(`${from} > ${to}`)
        return { threads: 0, time: 0, schedule: 0 }
      },
      line => {
        log.push(line)
      },
    )
    const items = checked({ key: NEW, name: 'Счёт 50%', chain: chain(OLD, NEW) })
    expect(follow.node('server-1', items)).toBe(0)
    expect(follow.node('server-1', items)).toBe(0)
    expect(log).toHaveLength(1)
    expect(log[0]).toContain('the store does not open')
    opens = true
    expect(follow.node('server-1', items)).toBe(1)
    expect(calls).toEqual([`${at(OLD)} > ${at(NEW)}`])
    expect(follow.node('server-1', items)).toBe(0)
  })

  test('one its own request was answered for: the payload does not follow it again; run again, nothing changes', () => {
    const s = seed()
    let n = 0
    const follow = createSwitchFollow((from, to, name) => {
      n++
      return followSwitch(from, to, name)
    })
    expect(follow.moved(at(OLD), at(NEW), 'Счёт 50%')).toBe(true)
    expect(follow.node('server-1', checked({ key: NEW, name: 'Счёт 50%', chain: chain(OLD, NEW) }))).toBe(0)
    expect(follow.moved(at(OLD), at(NEW), 'Счёт 50%')).toBe(false)
    expect(n).toBe(1)
    expect(keys(s)).toEqual({ thread: at(NEW), entry: at(NEW) })
    // Followed once more: nothing is under the old key, nothing changes.
    expect(followSwitch(at(OLD), at(NEW), 'Счёт 50%')).toEqual({ threads: 0, time: 0, schedule: 0 })
    expect(keys(s)).toEqual({ thread: at(NEW), entry: at(NEW) })
  })

  test('the master started again: what it followed is not followed again, so an earlier session started again keeps its own', () => {
    const s = seed()
    const items = checked({ key: NEW, name: 'Счёт 50%', chain: chain(OLD, NEW) })
    expect(createSwitchFollow().node('server-1', items)).toBe(1)
    expect(keys(s)).toEqual({ thread: at(NEW), entry: at(NEW) })
    // The owner starts OLD again on the node, a card of its own; the master gives it a reminder.
    const later = addEntry({ key: at(OLD), text: 'for the session started again', next: Date.now() + 60_000 })
    // The master's process starts again, and the node's payload still shows the card's chain.
    let n = 0
    const again = createSwitchFollow((from, to, name) => {
      n++
      return followSwitch(from, to, name)
    })
    expect(again.node('server-1', items)).toBe(0)
    expect(again.moved(at(OLD), at(NEW), 'Счёт 50%')).toBe(false)
    expect(n).toBe(0)
    expect(listEntries().find(e => e.id === later.id)?.key).toBe(at(OLD))
    // A move it has not followed yet still is.
    const next = '22222222-3333-4444-8555-666666666666'
    expect(again.node('server-1', checked({ key: next, name: 'Счёт 50%', chain: chain(NEW, next) }))).toBe(1)
  })
})

describe("the master's memory of the moves it followed (switch-follows.json)", () => {
  const items = checked({ key: NEW, name: 'Счёт 50%', chain: chain(OLD, NEW) })

  test('its folder not there yet: made, and the move kept for the next start', () => {
    isolatedHome()
    expect(existsSync(dirname(switchFollowsFile()))).toBe(false)
    expect(createSwitchFollow(() => ({ threads: 0, time: 0, schedule: 0 })).node('server-1', items)).toBe(1)
    expect(JSON.parse(readFileSync(switchFollowsFile(), 'utf8'))).toEqual({ done: [`${at(OLD)}\n${at(NEW)}`] })
    expect(createSwitchFollow().node('server-1', items)).toBe(0)
  })

  test('a file that cannot be written: the moves are followed all the same, said once', () => {
    isolatedHome()
    // Something in the file's way: a folder of that name, with something in it.
    mkdirSync(join(switchFollowsFile(), 'x'), { recursive: true })
    const lines: string[] = []
    let n = 0
    const f = createSwitchFollow(
      () => {
        n++
        return { threads: 0, time: 0, schedule: 0 }
      },
      line => lines.push(line),
    )
    expect(f.node('server-1', items)).toBe(1)
    expect(f.moved(at(NEW), at('22222222-3333-4444-8555-666666666666'), 'Счёт 50%')).toBe(true)
    expect(n).toBe(2)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toStartWith(`switch: ${switchFollowsFile()} not written`)
    // Followed once in this process all the same.
    expect(f.node('server-1', items)).toBe(0)
    expect(n).toBe(2)
  })

  test('a file that does not read: empty, so a move the payload still shows is followed once more', () => {
    isolatedHome()
    mkdirSync(dirname(switchFollowsFile()), { recursive: true })
    writeFileSync(switchFollowsFile(), '{"done": [1,2')
    let n = 0
    const f = createSwitchFollow(() => {
      n++
      return { threads: 0, time: 0, schedule: 0 }
    })
    expect(f.node('server-1', items)).toBe(1)
    expect(n).toBe(1)
    expect(JSON.parse(readFileSync(switchFollowsFile(), 'utf8'))).toEqual({ done: [`${at(OLD)}\n${at(NEW)}`] })
  })
})

describe("a node's chain the master does not follow (#1119)", () => {
  test('a link that is no session id, or no link: no follow, nothing thrown; a good chain next to it follows', () => {
    const s = seed()
    const calls: string[] = []
    const follow = createSwitchFollow((from, to, name) => {
      calls.push(`${from} > ${to}`)
      return followSwitch(from, to, name)
    })
    const items = checked(
      {
        key: MID,
        name: 'Path',
        chain: [
          { provider: 'claude', session: '/etc/x' },
          { provider: 'agy', session: '@other:y' },
          { provider: 'claude', session: MID },
        ],
      },
      {
        key: '44444444-5555-4666-8777-888888888888',
        name: 'Null',
        chain: [null, { provider: 'agy', session: '44444444-5555-4666-8777-888888888888' }],
      },
      { key: NEW, name: 'Счёт 50%', chain: chain(OLD, NEW) },
    )
    expect(follow.node('server-1', items)).toBe(1)
    expect(calls).toEqual([`${at(OLD)} > ${at(NEW)}`])
    expect(keys(s)).toEqual({ thread: at(NEW), entry: at(NEW) })
  })

  test("another device's card, or one under no device's prefix, is not this device's to follow", () => {
    isolatedHome()
    let n = 0
    const follow = createSwitchFollow(() => {
      n++
      return { threads: 0, time: 0, schedule: 0 }
    })
    const card = { name: 'Счёт 50%', chain: chain(OLD, NEW) }
    expect(
      follow.node('server-1', [
        { ...card, key: `@server-2:${NEW}` },
        { ...card, key: NEW },
      ]),
    ).toBe(0)
    expect(n).toBe(0)
  })
})
