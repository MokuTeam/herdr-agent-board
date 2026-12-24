// What the board types into a session's pane waits for the end of a move of the session to the
// other agent (#1117): the page's and the board command's actions on the session are refused,
// saying so, and a reminder due meanwhile waits in the schedule, unclaimed, and goes once the move
// ended. The move is its record in the state folder (adapters/switch-records.ts), as `board switch`
// writes it. Every other write into the pane meets one guard (test/adapters/pane-guard.test.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import {
  createMoveRecord,
  dropMoveRecord,
  listMoveRecords,
  type MoveRecord,
} from '../../src/adapters/switch-records.ts'
import { t } from '../../src/core/lang.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { runSwitch } from '../../src/entrypoints/switch-cli.ts'
import type { Deps } from '../../src/services/deps.ts'
import { serveBoard } from '../support/board-server.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

const SID = 'sess-anna'
const rule = '─'.repeat(40)
const prompt = [rule, '❯ ', rule, '  ? for shortcuts'].join('\n')
const agent = { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } }

/** herdr with one idle Claude session SID in pane p. */
const herdr = (box: Sandbox): void =>
  box.state({
    'api snapshot': {
      result: { snapshot: { panes: [{ pane_id: 'p', cwd: box.dir, ...agent }], tabs: [], workspaces: [] } },
    },
    'agent get': { result: { agent } },
    'agent read': { text: prompt },
    'agent prompt': { result: {} },
    'agent send-keys': { result: {} },
    'pane send-text': { result: {} },
  })

/** The record of a move of `key` under way (`more`: cut short, kept), in the sandbox's state folder. */
function moving(box: Sandbox, key: string, on: boolean, more: Partial<MoveRecord> = {}): void {
  const was = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
  try {
    if (!on) {
      dropMoveRecord(key)
      return
    }
    const rec: MoveRecord = {
      v: 1,
      pid: process.pid,
      at: Date.now(),
      phase: 'exiting',
      key,
      name: 'Anna',
      pane: 'p',
      cwd: box.dir,
      label: null,
      log: `claude-${key}`,
      source: { agent: 'claude', session: key },
      target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
      ...more,
    }
    expect(createMoveRecord(rec)).toBe(true)
  } finally {
    if (was === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = was
  }
}

/** What went into a pane or closed one (a pane get reads which terminal it shows, a pane read its screen). */
const typing = (box: Sandbox): string[][] =>
  box
    .calls()
    .filter(
      a =>
        (a[0] === 'pane' && a[1] !== 'get' && a[1] !== 'read') ||
        a[1] === 'send-keys' ||
        a[1] === 'prompt' ||
        a[0] === 'tab',
    )

describe("the page's actions on a session being moved", () => {
  let box: Sandbox
  let base = ''
  let key = ''
  let name = ''
  const cleanups: (() => void | Promise<void>)[] = []

  beforeAll(async () => {
    box = await sandbox({ after: fn => void cleanups.push(fn) })
    herdr(box)
    base = (await serveBoard(box)).url
    for (let i = 0; i < 250 && !key; i++) {
      const board = (await (await fetch(`${base}/api/board`)).json()) as { items: { key?: string; name?: string }[] }
      key = board.items[0]?.key ?? ''
      name = board.items[0]?.name ?? ''
      if (!key) await new Promise(r => setTimeout(r, 20))
    }
    if (!key) throw Error('No fixture board')
  })
  afterAll(async () => {
    for (const fn of cleanups) await fn()
  })

  const post = async (action: string, body: Record<string, unknown> = {}) => {
    const r = await fetch(`${base}/api/session/${encodeURIComponent(key)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as Record<string, unknown> }
  }

  test('refused with a line that says so, nothing typed; a card edit goes on; once the move ended, a message goes', async () => {
    moving(box, key, true)
    const asks: [string, Record<string, unknown>][] = [
      ['message', { text: 'hi', session: SID, requestId: 'r1' }],
      ['stop', {}],
      ['sendnow', { text: 'now' }],
      ['urgent', { text: 'now, mid-turn', session: SID, requestId: 'r3' }],
      ['answer', { text: '1' }],
      ['permit', { text: '1' }],
      ['wake', {}],
      ['sleep', {}],
      ['restart', {}],
      ['archive', {}],
      ['handoff', { to: 'agy' }],
      ['aside', { question: 'what now?' }],
    ]
    try {
      for (const [action, body] of asks) {
        const r = await post(action, body)
        expect([action, r.status, r.body.ok, r.body.code]).toEqual([action, 409, false, 'moving'])
        expect(r.body.error).toBe(t('switch.moving', { name }))
        // board send --now reads why for the line that says it was queued instead (adapters/send-urgent.ts).
        expect(r.body.why).toBe('session is being moved to the other agent')
      }
      expect(typing(box)).toEqual([])
      expect((await post('card', { note: 'still mine' })).body.ok).toBe(true)
    } finally {
      // The tests after this one make a move of their own (#1404).
      moving(box, key, false)
    }
    expect((await post('message', { text: 'hi', session: SID, requestId: 'r2' })).body.ok).toBe(true)
    expect(typing(box).some(a => a[1] === 'prompt' || a[1] === 'send-text')).toBe(true)
  }, 30_000)

  test("the board command's actions on it and the page's bulk archive: refused too, nothing typed", async () => {
    moving(box, key, true)
    try {
      const before = typing(box).length
      const cli = async (...args: string[]) => {
        const out = await box.run('cli', { args, env: {} }).exited
        return { code: out.code, text: `${out.stdout}${out.stderr}`.trim() }
      }
      const archive = await cli('archive', '--session', key)
      expect(archive.code).toBe(1)
      expect(archive.text.toLowerCase()).toContain(t('archive.why.moving').toLowerCase())
      // Through herdr-wake here, which keeps it up; the board's own sleep meets the pane's guard.
      expect((await cli('sleep', key)).text).toMatch(/^ok · 0 put to sleep, 1 kept up/)
      const bulk = await fetch(`${base}/api/archive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ op: 'archive', keys: [key], immediate: true }),
      })
      const answer = (await bulk.json()) as { failed?: { key: string; why?: string }[] }
      expect([bulk.status, answer.failed?.map(f => [f.key, f.why])]).toEqual([409, [[key, 'archive.why.moving']]])
      expect(typing(box).length).toBe(before)
    } finally {
      moving(box, key, false)
    }
  }, 30_000)

  test('a kept part written from outside that does not read: refused all the same, saying so, never a 500 (#1119)', async () => {
    const before = typing(box).length
    for (const kept of ['broken', 5, {}, { why: 5 }, []]) {
      moving(box, key, true, { kept: kept as unknown as NonNullable<MoveRecord['kept']> })
      try {
        const r = await post('wake')
        expect([JSON.stringify(kept), r.status, r.body.code]).toEqual([JSON.stringify(kept), 409, 'moving'])
        expect(String(r.body.error)).toStartWith(t('switch.keptUnread', { name: 'Anna' }))
        expect((await fetch(`${base}/api/board`)).status).toBe(200)
      } finally {
        moving(box, key, false)
      }
    }
    expect(typing(box).length).toBe(before)
  }, 30_000)
})

describe('a move begun through this board, on its card from the next refresh (#1119)', () => {
  test("board switch's call before the move has the web board read the move's record at once, not at its look", async () => {
    const box = await sandbox()
    herdr(box)
    // A refresh a second; its look at the moves found no folder at its start and comes again in 30 s.
    const base = (await serveBoard(box, { refreshSec: 1 })).url
    const items = async (): Promise<Item[]> =>
      ((await (await fetch(`${base}/api/board`)).json()) as { items: Item[] }).items
    await until(async () => (await items()).length > 0)
    const key = (await items())[0]?.key ?? ''
    const card = async (): Promise<Item | undefined> => (await items()).find(i => i.key === key)
    // The move's record, as its process writes it: two refreshes go by and do not read it.
    moving(box, key, true)
    await new Promise(r => setTimeout(r, 2500))
    expect(await card()).not.toHaveProperty('switching')
    // The call board switch makes before every move (POST /api/switch/recover): the next refresh reads it.
    const told = await fetch(`${base}/api/switch/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ key }),
    })
    expect(told.status).toBe(200)
    await until(async () => (await card())?.switching !== undefined)
    expect((await card())?.switching).toEqual({ to: 'agy', phase: 'exiting', at: expect.any(Number) })
    moving(box, key, false)
  }, 30_000)
})

describe("a move kept as it is, as the board shows it: its target in the pane as a card of its own, the card that moved drawn from the move's record", () => {
  // A move of agy session SOURCE to Claude Code that the web board keeps as it is: Claude Code runs
  // in pane p, and the card cannot take its id (commitStuck). The source runs nowhere.
  const SOURCE = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
  const TARGET = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const there = { agent: 'claude', agent_status: 'idle', agent_session: { value: TARGET } }
  let box: Sandbox
  let base = ''
  const cleanups: (() => void | Promise<void>)[] = []
  /** `fn` with this board's state folder, to its end. */
  const inBox = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    const was = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
    try {
      return await fn()
    } finally {
      if (was === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = was
    }
  }
  const keys = async (): Promise<string[]> =>
    ((await (await fetch(`${base}/api/board`)).json()) as { items: { key: string }[] }).items.map(i => i.key)

  beforeAll(async () => {
    box = await sandbox({ after: fn => void cleanups.push(fn) })
    box.state({
      'api snapshot': {
        result: { snapshot: { panes: [{ pane_id: 'p', cwd: box.dir, ...there }], tabs: [], workspaces: [] } },
      },
      'pane get': { result: { pane: { pane_id: 'p', terminal_id: 'term-1', cwd: box.dir, ...there } } },
      'pane rename': { result: {} },
      'agent get': { result: { agent: there } },
      'agent read': { text: prompt },
      'agent send-keys': { result: {} },
    })
    await inBox(() => {
      writeCard(SOURCE, { name: 'Anna' })
      moving(box, SOURCE, true, {
        pid: 0,
        ended: Date.now(),
        phase: 'committing',
        terminal: 'term-1',
        source: { agent: 'agy', session: SOURCE },
        target: { agent: 'claude', session: TARGET, profile: 'default' },
        kept: { why: 'switch.err.commitStuck', at: Date.now(), detail: 'x' },
      })
    })
    base = (await serveBoard(box)).url
    await until(async () => (await keys()).length > 0)
  })
  afterAll(async () => {
    for (const fn of cleanups) await fn()
  })

  test("the card that moved says why and how to give it up; the page refuses the pane's card, naming the command; the command finds the move by the source's key", async () => {
    const why = t('switch.err.commitStuck', {
      name: 'Anna',
      target: 'Claude Code (default)',
      pane: 'p',
      key: SOURCE,
      why: 'x',
    })
    const how = `board switch ${SOURCE} --give-up`
    // The target in the pane, a card of its own as before; the card that moved under the source's key,
    // drawn from the move's record (#1119): no pane, its move kept with why and the way out.
    await until(async () => (await keys()).includes(SOURCE))
    const shown = new Map(
      ((await (await fetch(`${base}/api/board`)).json()) as { items: Item[] }).items.map(i => [i.key, i]),
    )
    expect([...shown.keys()].sort()).toEqual([SOURCE, TARGET].sort())
    expect(shown.get(TARGET)).toMatchObject({ pane: 'p', session: TARGET, agent: 'claude' })
    expect(shown.get(TARGET)).not.toHaveProperty('switching')
    expect(shown.get(SOURCE)).toMatchObject({ pane: null, session: SOURCE, agent: 'agy', name: 'Anna' })
    expect(shown.get(SOURCE)?.switching).toEqual({
      to: 'claude',
      phase: 'committing',
      at: expect.any(Number),
      kept: { why, how },
    })
    const stop = await fetch(`${base}/api/session/${TARGET}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: '{}',
    })
    expect([stop.status, await stop.json()]).toMatchObject([
      409,
      { code: 'moving', error: t('switch.kept', { why, how }) },
    ])
    expect(typing(box)).toEqual([])

    // The command as written there: the source runs nowhere, its record finds the move.
    const port = Number(new URL(base).port)
    const items = (await (await fetch(`${base}/api/board`)).json()) as { items: Item[] }
    const out = await inBox(() =>
      runSwitch({
        cfg: { port } as Config,
        deps: {} as Deps,
        words: ['--give-up'],
        target: SOURCE,
        collect: async () => items.items,
      }),
    )
    const source = `agy ${SOURCE}`
    const params = { name: 'Anna', target: 'Claude Code (default)', pane: 'p' }
    expect(out).toMatchObject({ ok: true, gaveUp: true })
    expect((out as { text: string }).text.split('. ').slice(0, 3)).toEqual([
      t('switch.gaveUp', { name: 'Anna', source, log: `claude-${SOURCE}` }),
      t('switch.gaveUp.sourceOff', { source, resume: `board resume --agy ${SOURCE}` }),
      t('switch.gaveUp.targetIn', { ...params, session: TARGET }),
    ])
    // As it says: the board shows the target in the pane and no card of the source (gone with the
    // move's record, at the refresh the give-up asked for), and the pane is the target's own again.
    expect(await inBox(() => listMoveRecords())).toEqual([])
    await until(async () => !(await keys()).includes(SOURCE))
    expect(await keys()).toEqual([TARGET])
    const again = await fetch(`${base}/api/session/${TARGET}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: '{}',
    })
    expect(again.status).toBe(200)
  }, 30_000)
})

describe('a reminder due while its session is being moved', () => {
  const dirOf = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')

  test('waits unclaimed, nothing typed; it goes once the move ended', async () => {
    const box = await sandbox()
    herdr(box)
    moving(box, SID, true)
    mkdirSync(dirOf(box), { recursive: true })
    const at = Date.now() - 1000
    writeFileSync(
      join(dirOf(box), 'ddddd1.json'),
      JSON.stringify({ id: 'ddddd1', key: SID, name: 'Anna', created: at, text: 'check the CI run', at, next: at }),
    )
    const proc = box.run('scheduler', {
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      scheduleTickSec: 0.2,
    })
    await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
    await new Promise(r => setTimeout(r, 1500))
    expect(box.calls().filter(a => a[1] === 'prompt')).toEqual([])
    const held = JSON.parse(readFileSync(join(dirOf(box), 'ddddd1.json'), 'utf8'))
    expect([held.claim, held.why, held.pendingSince]).toEqual([undefined, undefined, undefined])

    moving(box, SID, false)
    await until(() => box.calls().some(a => a[1] === 'prompt'))
    expect(
      box
        .calls()
        .filter(a => a[1] === 'prompt')
        .map(a => a[3]),
    ).toEqual(['[board reminder] check the CI run'])
    await until(() => !existsSync(join(dirOf(box), 'ddddd1.json')))
  }, 30_000)
})
