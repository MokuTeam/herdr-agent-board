// Nothing the board types into a pane, nor its close, goes while the pane's session is being moved
// to the other agent (#1117, adapters/pane-guard.ts, adapters/herdr.ts run): one guard every writer
// passes (the page, the board command, the scheduler, wake, a tell, the TUI), the move's own writes
// excepted; reads go on, and neither a read nor a hook loading the adapter pays for the guard. And the writers that answer first: a send waits as for a session at work,
// an archive is refused, the owner's answer to a question waits in the schedule for the session the
// card ends up with (services/session-switch.ts tellAfterMove).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HerdrError, herdr, paneWritten } from '../../src/adapters/herdr.ts'
import { asMove, moveRunsIn, paneHeld } from '../../src/adapters/pane-guard.ts'
import { listEntries } from '../../src/adapters/schedule-store.ts'
import { createMoveRecord, dropMoveRecord, type MoveRecord, switchesDir } from '../../src/adapters/switch-records.ts'
import { t } from '../../src/core/lang.ts'
import type { Item } from '../../src/core/types.ts'
import { send } from '../../src/services/actions.ts'
import { askArchive } from '../../src/services/archive.ts'
import type { Deps } from '../../src/services/deps.ts'
import { tellAfterMove } from '../../src/services/session-switch.ts'
import { isolatedHome } from '../support/env.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const KEY = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const NAME = 'Счёт 50%'
const ITEM = { key: KEY, name: NAME, agent: 'claude', status: 'idle', pane: 'w1:p1', session: KEY, cwd: '/w' } as Item

const record = (): MoveRecord => ({
  v: 1,
  pid: process.pid,
  at: Date.now(),
  phase: 'exiting',
  key: KEY,
  name: NAME,
  pane: 'w1:p1',
  cwd: '/w',
  label: null,
  log: `claude-${KEY}`,
  source: { agent: 'claude', session: KEY },
  target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
})

const WRITES = [
  ['pane', 'run', 'w1:p1', 'ls'],
  ['pane', 'send-keys', 'w1:p1', 'enter'],
  ['pane', 'send-text', 'w1:p1', 'hi'],
  ['pane', 'close', 'w1:p1'],
  ['agent', 'prompt', 'w1:p1', 'hi'],
  ['agent', 'send-keys', 'w1:p1', 'escape'],
]
const READS = [
  ['pane', 'get', 'w1:p1'],
  ['agent', 'get', 'w1:p1'],
  ['agent', 'read', 'w1:p1'],
  ['pane', 'rename', 'w1:p1', 'x'],
  ['api', 'snapshot'],
  ['agent', 'list'],
]
/** No herdr runs here: a command the guard lets through fails to start, as herdr not installed. */
const NO_HERDR = join(tmpdir(), 'no-herdr-here', 'herdr')
const was = process.env.HERDR_BIN_PATH
beforeAll(() => {
  process.env.HERDR_BIN_PATH = NO_HERDR
})
afterAll(() => {
  if (was === undefined) delete process.env.HERDR_BIN_PATH
  else process.env.HERDR_BIN_PATH = was
})

describe('the guard every write into a pane passes', () => {
  test('a pane under a move: its writes refused, its reads and other panes not; the move itself writes', async () => {
    isolatedHome()
    for (const args of WRITES) expect(paneWritten(args)).toBe('w1:p1')
    for (const args of [...READS, ['constructor', 'x', 'w1:p1'], ['__proto__', 'has', 'w1:p1'], ['pane'], []])
      expect(paneWritten(args)).toBeNull()
    expect(await paneHeld('w1:p1')).toBeNull()
    expect(createMoveRecord(record())).toBe(true)
    const moving = t('switch.moving', { name: NAME })
    expect(await paneHeld('w1:p1')).toBe(moving)
    expect(await paneHeld('w1:p2')).toBeNull()
    // The move's own writes, after awaits too; another pane's move is not this one.
    expect(
      await asMove('w1:p1', async () => {
        await new Promise(r => setTimeout(r, 1))
        return paneHeld('w1:p1')
      }),
    ).toBeNull()
    expect(await asMove('w1:p2', () => paneHeld('w1:p1'))).toBe(moving)
    // A sleeper's move learns its pane as it goes (#1129): from then on that pane is its own, the
    // one it ran under no longer is; outside a move, naming a pane changes nothing.
    expect(
      await asMove('w1:p2', async () => {
        moveRunsIn('w1:p1')
        await new Promise(r => setTimeout(r, 1))
        return [await paneHeld('w1:p1'), await paneHeld('w1:p2')]
      }),
    ).toEqual([null, null])
    expect(
      await asMove('w1:p1', () => {
        moveRunsIn('w1:p2')
        return paneHeld('w1:p1')
      }),
    ).toBe(moving)
    moveRunsIn('w1:p1')
    expect(await paneHeld('w1:p1')).toBe(moving)
    // Through the herdr adapter: refused before herdr runs, unless it is the move's own.
    for (const args of WRITES) {
      const err = await herdr(args, 1_000).catch(e => e)
      expect([args.join(' '), err instanceof HerdrError && err.code]).toEqual([args.join(' '), 'moving'])
    }
    const own = await asMove('w1:p1', () => herdr(['pane', 'send-text', 'w1:p1', '/exit'], 1_000).catch(e => e))
    expect((own as HerdrError).code).not.toBe('moving')
    for (const args of READS) expect(((await herdr(args, 1_000).catch(e => e)) as HerdrError).code).not.toBe('moving')
    // The move ended: its folder goes with its last record, and the pane is written again.
    dropMoveRecord(KEY)
    expect(existsSync(switchesDir())).toBe(false)
    expect(await paneHeld('w1:p1')).toBeNull()
  })

  test("a pane id herdr gave to another terminal is no longer the move's: written again; a kept move names its way out", async () => {
    const box = await sandbox()
    enterSandbox(box)
    const pane = (terminal: string) => ({ result: { pane: { pane_id: 'w1:p1', terminal_id: terminal } } })
    box.state({ 'pane get': pane('term-A'), 'pane send-text': { result: {} } })
    expect(createMoveRecord({ ...record(), pid: 0, terminal: 'term-A', ended: Date.now() })).toBe(true)
    // The move's terminal: kept as it is, so the refusal names the command that gives it up.
    const kept = t('switch.paneKept', { name: NAME, pane: 'w1:p1', how: `board switch ${KEY} --give-up` })
    expect(await paneHeld('w1:p1')).toBe(kept)
    const refused = (await herdr(['pane', 'send-text', 'w1:p1', 'hi']).catch(e => e)) as HerdrError
    expect([refused.code, refused.message.endsWith(kept)]).toEqual(['moving', true])
    // On a node a master claimed, the way out is the master's.
    dropMoveRecord(KEY)
    createMoveRecord({
      ...record(),
      pid: 0,
      terminal: 'term-A',
      ended: Date.now(),
      giveUpAt: { key: `@node-1:${KEY}`, master: 'Office' },
    })
    expect(await paneHeld('w1:p1')).toBe(
      t('switch.paneKept', {
        name: NAME,
        pane: 'w1:p1',
        how: t('switch.giveUp.onMaster', { cmd: `board switch @node-1:${KEY} --give-up`, master: 'Office' }),
      }),
    )
    // Another terminal under the pane's id now, or none: the record does not hold it.
    box.state({ 'pane get': pane('term-B'), 'pane send-text': { result: {} } })
    expect(await paneHeld('w1:p1')).toBeNull()
    expect(await herdr(['pane', 'send-text', 'w1:p1', 'hi'])).toEqual({})
    box.state({ 'pane get': { error: 'pane w1:p1 not found', code: 'pane_not_found' } })
    expect(await paneHeld('w1:p1')).toBeNull()
    // herdr not answering: the move keeps its pane.
    box.state({ 'pane get': { error: 'herdr is starting', code: 'unavailable' } })
    expect(await paneHeld('w1:p1')).not.toBeNull()
  })

  test('agent start into a pane is a write into it; a pane named only after -- is not', () => {
    expect(paneWritten(['agent', 'start', 'n', '--kind', 'claude', '--pane', 'w1:p1', '--timeout', '9'])).toBe('w1:p1')
    expect(paneWritten(['agent', 'start', 'n', '--kind', 'claude', '--', '--pane', 'w1:p1'])).toBeNull()
    expect(paneWritten(['agent', 'start', 'n', '--kind', 'claude'])).toBeNull()
  })

  test('a hook and a read pay nothing for it: herdr.ts loads no guard, and a read looks at no folder', () => {
    isolatedHome()
    expect(createMoveRecord(record())).toBe(true)
    const adapter = pathToFileURL(fileURLToPath(new URL('../../src/adapters/herdr.ts', import.meta.url))).href
    const code = `
      const loaded = () => Object.keys(require.cache).map(k => k.replaceAll('\\\\', '/'))
      const { herdr, herdrText } = await import(${JSON.stringify(adapter)})
      const out = { atLoad: loaded() }
      out.reads = []
      for (const args of ${JSON.stringify(READS)}) out.reads.push((await herdr(args, 1000).catch(e => e)).code ?? null)
      out.reads.push((await herdrText(['pane', 'read', 'w1:p1'], 1000).catch(e => e)).code ?? null)
      out.afterReads = loaded()
      out.write = (await herdr(['pane', 'send-text', 'w1:p1', 'x'], 1000).catch(e => e)).code ?? null
      out.afterWrite = loaded()
      console.log(JSON.stringify(out))
    `
    const child = Bun.spawnSync([process.execPath, '-e', code], { env: { ...process.env } })
    const text = child.stdout.toString()
    if (child.exitCode !== 0) throw new Error(`${text}${child.stderr.toString()}`)
    const out = JSON.parse(text.trim().split('\n').at(-1) ?? '{}') as {
      atLoad: string[]
      reads: (string | null)[]
      afterReads: string[]
      write: string | null
      afterWrite: string[]
    }
    const has = (files: string[], name: string) => files.some(f => f.endsWith(`/src/adapters/${name}`))
    expect(has(out.atLoad, 'herdr.ts')).toBe(true)
    for (const files of [out.atLoad, out.afterReads])
      expect([has(files, 'pane-guard.ts'), has(files, 'switch-records.ts')]).toEqual([false, false])
    // Nor the built-in modules the guard and the records need. Bun's module registry does not list
    // built-in modules, so what imports them is looked for among what the adapter loads.
    const importers = (name: string): string[] =>
      out.atLoad
        .filter(f => f.endsWith('.ts'))
        .filter(f =>
          new RegExp(`^\\s*import\\s+(?!type\\s)[^;]*?from\\s+['"](?:node:)?${name}['"]`, 'm').test(
            readFileSync(f, 'utf8'),
          ),
        )
        .map(f => f.slice(f.lastIndexOf('/src/') + 1))
    expect(importers('async_hooks')).toEqual([])
    // node:crypto came with the adapter before the guard already: core/board.ts loads core/secrets.ts.
    expect(importers('crypto')).toEqual(['src/core/secrets.ts'])
    // The reads ran, not one refused; the write met the guard, which only then loaded.
    expect(out.reads.includes('moving')).toBe(false)
    expect([out.write, has(out.afterWrite, 'pane-guard.ts')]).toEqual(['moving', true])
  })
})

describe('the writers that answer first', () => {
  test('a send waits as for a session at work; an archive is refused; nothing reaches herdr', async () => {
    isolatedHome()
    createMoveRecord(record())
    expect(await send({} as Deps, ITEM, 'hi')).toEqual({
      ok: false,
      busy: true,
      error: t('switch.moving', { name: NAME }),
    })
    expect(await askArchive({} as Deps, ITEM)).toEqual({ ok: false, why: 'archive.why.moving' })
  })

  test("the owner's answer: kept in the schedule while the session is being moved, here or on its node", async () => {
    isolatedHome()
    let told = 0
    const tell = async () => {
      told++
      return { ok: true as const }
    }
    expect(await tellAfterMove(KEY, '[board thread atlas-1] yes', tell)).toEqual({ ok: true })
    expect([told, listEntries()]).toEqual([1, []])
    createMoveRecord(record())
    expect(await tellAfterMove(KEY, '[board thread atlas-1] yes', tell)).toEqual({ ok: true })
    expect(told).toBe(1)
    // A node's session the node says is being moved, on the master.
    const node = '@server-1:3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
    expect(await tellAfterMove(node, 'option 2', async () => ({ ok: false, error: 'moving', moving: true }))).toEqual({
      ok: true,
    })
    expect(listEntries().map(e => [e.key, e.text])).toEqual([
      [KEY, '[board thread atlas-1] yes'],
      [node, 'option 2'],
    ])
    // Any other refusal is said as it is.
    expect(await tellAfterMove(node, 'x', async () => ({ ok: false, error: 'gone' }))).toEqual({
      ok: false,
      error: 'gone',
    })
  })
})
