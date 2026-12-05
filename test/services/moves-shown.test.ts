// What the web board's refresh reads of moves (#1119, services/session-switch.ts): a move's record as
// the card shows it (moveView), and their records read only while there may be one
// (createMovesShown), so a board that moves no card reads nothing more at a refresh.
import { describe, expect, test } from 'bun:test'
import type { MoveRecord } from '../../src/adapters/switch-records.ts'
import { t } from '../../src/core/lang.ts'
import { createMovesShown, moveView } from '../../src/services/session-switch.ts'

const K = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const T = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'

const record = (over: Partial<MoveRecord> = {}): MoveRecord => ({
  v: 1,
  pid: 0,
  at: 1_765_000_000_000,
  phase: 'asleep',
  key: K,
  name: 'Счёт 50%',
  pane: 'w1:p1',
  cwd: 'C:\\Users\\o w\\Проект',
  label: null,
  log: `claude-${K}`,
  source: { agent: 'claude', session: K, profile: 'work' },
  target: { agent: 'agy', session: T },
  ...over,
})

/** Record files as the folder holds them: each under a name of its own. */
const files = (...recs: (MoveRecord | null)[]) => recs.map((rec, i) => ({ file: `r${i}.json`, rec }))

describe('moveView', () => {
  test("a move under way: what its card needs, none of the record's own bookkeeping", () => {
    expect(moveView(record({ terminal: 'term-1', typedAt: 5 } as Partial<MoveRecord>))).toEqual({
      key: K,
      name: 'Счёт 50%',
      pane: 'w1:p1',
      cwd: 'C:\\Users\\o w\\Проект',
      at: 1_765_000_000_000,
      phase: 'asleep',
      terminal: 'term-1',
      source: { agent: 'claude', session: K },
      target: { agent: 'agy', session: T },
    })
  })

  test('a move kept as it is: why in the words the command gives, and the command that gives it up', () => {
    const rec = record({
      phase: 'committing',
      kept: { why: 'switch.err.commitStuck', at: 1, detail: 'locked 50%' },
      giveUpAt: { key: '@server-1:pane-3', master: 'Office' },
    })
    expect(moveView(rec)?.kept).toEqual({
      why: t('switch.err.commitStuck', {
        name: 'Счёт 50%',
        target: 'agy',
        pane: 'w1:p1',
        key: K,
        why: 'locked 50%',
        how: t('switch.giveUp.onMaster', { cmd: 'board switch @server-1:pane-3 --give-up', master: 'Office' }),
      }),
      how: t('switch.giveUp.onMaster', { cmd: 'board switch @server-1:pane-3 --give-up', master: 'Office' }),
    })
  })
})

describe('a record the card cannot be drawn from (written by hand, or by another build)', () => {
  // As a hand-edited file or another build's shape has it: what the adapter's check lets through.
  const bad = (over: Record<string, unknown>, drop?: keyof MoveRecord): MoveRecord => {
    const rec: Record<string, unknown> = { ...record(), ...over }
    if (drop) delete rec[drop]
    return rec as unknown as MoveRecord
  }
  const BAD = {
    'kept: {}': bad({ kept: {} }),
    'kept: null': bad({ kept: null }),
    'kept with an empty reason': bad({ kept: { why: '', at: 1 } }),
    'no name': bad({}, 'name'),
    'an empty name': bad({ name: '' }),
    'a name of spaces': bad({ name: '   ' }),
    'an empty key': bad({ key: '' }),
    'a key of 2 KB': bad({ key: 'k'.repeat(2048) }),
    'a key with a line break': bad({ key: `${K}\nx` }),
    'no folder': bad({}, 'cwd'),
    'a folder of 4 KB': bad({ cwd: `/${'x'.repeat(4096)}` }),
    'a folder with a NUL': bad({ cwd: '/home/o w\u0000x' }),
    'a source session of 4 KB': bad({ source: { agent: 'claude', session: 'x'.repeat(4096) } }),
    'a target session that is a path': bad({ target: { agent: 'agy', session: '../../x' } }),
    'no time': bad({}, 'at'),
    'time as text': bad({ at: '1765000000000' }),
    'an agent it does not know': bad({ source: { agent: 'codex', session: K } }),
    'no source agent': bad({ source: { session: K } }),
  }

  test('no view, and no throw', () => {
    for (const [what, rec] of Object.entries(BAD)) expect([what, moveView(rec)]).toEqual([what, null])
  })

  test('left out of what the refresh reads, said once by its file; the good one next to it is still drawn', () => {
    const good = record({ key: T, source: { agent: 'claude', session: T }, target: { agent: 'agy', session: K } })
    const lines: string[] = []
    const shown = createMovesShown(
      60_000,
      () => files(BAD['kept: {}'], good, BAD['no name'], null),
      Date.now,
      line => lines.push(line),
    )
    shown.seen(true)
    expect(shown.read()?.map(m => m.key)).toEqual([T])
    expect(shown.read()?.map(m => m.key)).toEqual([T])
    // Each file it cannot draw, by its name, once: not the good one's, nothing of their content.
    expect(lines.map(l => l.split(' ')[1])).toEqual(['r0.json', 'r2.json', 'r3.json'])
    expect(lines.join('\n')).not.toContain('Счёт')
    // Only bad ones: nothing drawn, and the look goes on while they are there.
    const onlyBad = createMovesShown(60_000, () => files(...Object.values(BAD)))
    onlyBad.seen(true)
    expect(onlyBad.read()).toBeNull()
  })

  test('a file that went, or was mended, is said again should it come back wrong', () => {
    let there = files(BAD['no name'])
    const lines: string[] = []
    const shown = createMovesShown(
      60_000,
      () => there,
      Date.now,
      line => lines.push(line),
    )
    const look = () => {
      shown.seen(true)
      shown.read()
    }
    look()
    look()
    there = files(record())
    look()
    there = files(BAD['no name'])
    look()
    there = []
    look()
    there = files(BAD['no name'])
    look()
    expect(lines).toHaveLength(3)
  })

  test('two records of one card: one card, from the first; the second is said once', () => {
    const lines: string[] = []
    const shown = createMovesShown(
      60_000,
      () => files(record({ phase: 'asleep' }), record({ phase: 'starting' })),
      Date.now,
      line => lines.push(line),
    )
    shown.seen(true)
    expect(shown.read()?.map(m => [m.key, m.phase])).toEqual([[K, 'asleep']])
    expect(lines.map(l => l.split(' ')[1])).toEqual(['r1.json'])
  })

  test("at the bounds, and ids of a shape the move does not check (herdr's, another setup's): drawn", () => {
    const at = record({
      key: 'k'.repeat(1024),
      name: 'n'.repeat(300),
      cwd: `/${'x'.repeat(1023)}`,
      source: { agent: 'claude', session: 's'.repeat(256) },
    })
    expect(moveView(at)).toMatchObject({ key: 'k'.repeat(1024), name: 'n'.repeat(200), cwd: at.cwd })
    expect(moveView(record({ key: 'pane-w1:p1' }))?.key).toBe('pane-w1:p1')
    expect(moveView(record({ key: 'sess-anna', source: { agent: 'claude', session: 'sess-anna' } }))?.key).toBe(
      'sess-anna',
    )
  })
})

describe('createMovesShown', () => {
  const setup = (recs: MoveRecord[] = []) => {
    // The folder's files: one per record.
    let clock = 1000
    let reads = 0
    const shown = createMovesShown(
      60_000,
      () => {
        reads++
        return files(...recs)
      },
      () => clock,
    )
    return {
      shown,
      reads: () => reads,
      later: (ms: number) => {
        clock += ms
      },
      recs,
    }
  }

  test('no folder seen and no move begun: nothing read at all', () => {
    const s = setup([record()])
    expect(s.shown.read()).toBeNull()
    s.shown.seen(false)
    expect(s.shown.read()).toBeNull()
    expect(s.reads()).toBe(0)
  })

  test('a move begun here: read from the next refresh, up to the window, and while one is found', () => {
    const s = setup()
    s.shown.begins()
    expect(s.shown.read()).toBeNull()
    s.recs.push(record())
    s.later(59_999)
    expect(s.shown.read()?.map(m => m.key)).toEqual([K])
    s.later(10 * 60_000)
    // Found at the last read: read on past the window, until none is there.
    expect(s.shown.read()?.map(m => m.key)).toEqual([K])
    s.recs.length = 0
    expect(s.shown.read()).toBeNull()
    const reads = s.reads()
    expect(s.shown.read()).toBeNull()
    expect(s.reads()).toBe(reads)
  })

  test("the look at the moves saw their folder: read, a kept move's too", () => {
    const s = setup([record({ kept: { why: 'switch.err.commitStuck', at: 1 } })])
    s.shown.seen(true)
    expect(s.shown.read()?.[0]?.kept?.how).toBe(`board switch ${K} --give-up`)
    s.shown.seen(false)
    s.recs.length = 0
    expect(s.shown.read()).toBeNull()
    expect(s.reads()).toBe(1)
  })
})
