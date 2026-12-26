// board switch's pure part (#1117, src/core/session-switch.ts): its arguments, why a session cannot
// move now (with every key's text in each language), and what is done with a move a stopped board
// left half done, for each phase and what its pane shows.
import { describe, expect, test } from 'bun:test'
import { SWITCH_STRINGS } from '../../src/core/i18n/switch-strings.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import {
  liveBlock,
  nodeMoves,
  type PaneNow,
  parseSwitchArgs,
  parseSwitchTarget,
  recoverMove,
  SWITCH_PHASES,
  type SwitchCandidate,
  type SwitchPhase,
  switchAgentOf,
  switchBlock,
  targetBlock,
  type UnfinishedMove,
} from '../../src/core/session-switch.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const AGY = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const NEW_SID = '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d'
const NAME = 'Счёт 50% Main'
const AGY_TO = { agent: 'agy' } as const

describe('parseSwitchArgs and parseSwitchTarget', () => {
  test('--to agy or claude[:profile], --model, --trust, the session given or the global one', () => {
    expect(parseSwitchArgs(['--to', 'agy'])).toEqual({ ok: true, to: { agent: 'agy' }, trust: false, json: false })
    expect(parseSwitchArgs([NAME, '--to=claude:work', '--model', 'opus', '--trust', '--json'])).toEqual({
      ok: true,
      session: NAME,
      to: { agent: 'claude', profile: 'work' },
      model: 'opus',
      trust: true,
      json: true,
    })
    expect(parseSwitchArgs(['--to', 'agy', '--allow-cut'])).toEqual({
      ok: true,
      to: { agent: 'agy' },
      trust: false,
      json: false,
      allowCut: true,
    })
    expect(parseSwitchArgs(['--to', 'Claude', '--model=gemini-3.1-pro'], 'pane-w1:p2')).toEqual({
      ok: true,
      session: 'pane-w1:p2',
      to: { agent: 'claude' },
      model: 'gemini-3.1-pro',
      trust: false,
      json: false,
    })
  })

  test('refused with the usage: no --to, another agent, a model that is not a plain word, two sessions', () => {
    const refused = (words: string[], global?: string): string => {
      const r = parseSwitchArgs(words, global)
      return r.ok ? '' : r.error
    }
    expect(refused([NAME])).toMatch(/^where to\? board switch \[<session>\] --to agy\|claude/)
    expect(refused(['--to'])).toMatch(/^--to needs agy or claude/)
    expect(refused(['--to', '--trust'])).toMatch(/^--to needs agy or claude/)
    expect(refused(['--to', 'pi'])).toBe(
      'board switch moves a session to Claude Code or agy; for pi, use board handoff',
    )
    expect(refused(['--to', 'codex'])).toMatch(/for codex, use board handoff/)
    for (const to of ['gemini', 'agy:work', 'claude:', ':work', ''])
      expect(refused(['--to', to]).length > 0, to).toBe(true)
    for (const m of ['opus 4', '$(id)', '-x', 'опус'])
      expect(refused(['--to', 'agy', '--model', m])).toMatch(/^--model needs a model name/)
    expect(refused(['--to', 'agy', '--model'])).toMatch(/^--model needs a model name/)
    expect(refused(['--to', 'agy', '--note', 'x'])).toMatch(/^unknown option "--note"/)
    expect(refused(['a', 'b', '--to', 'agy'])).toMatch(/^one session at a time/)
    expect(refused(['a', '--to', 'agy'], 'b')).toMatch(/^one session at a time/)
  })

  test("a node's payload: each earlier session of a chain that ends at its card's key, under the master's keys", () => {
    expect(
      nodeMoves('server-1', [
        { key: 'c', name: 'Anna', chain: [{ session: 'a' }, { session: 'b' }, { session: 'c' }] },
        { key: 'x', name: 'Ben' },
        { key: 'y', chain: [{ session: 'y' }] },
        // A chain whose head is not the card's key: nothing to follow from it.
        { key: 'z', chain: [{ session: 'p' }, { session: 'q' }] },
      ]),
    ).toEqual([
      { from: '@server-1:a', to: '@server-1:c', name: 'Anna' },
      { from: '@server-1:b', to: '@server-1:c', name: 'Anna' },
    ])
  })

  test('--give-up: a session and nothing else of a move', () => {
    expect(parseSwitchArgs([NAME, '--give-up'])).toEqual({ ok: true, session: NAME, giveUp: true, json: false })
    expect(parseSwitchArgs(['--give-up', '--json'], 'pane-w1:p2')).toEqual({
      ok: true,
      session: 'pane-w1:p2',
      giveUp: true,
      json: true,
    })
    for (const more of [['--to', 'agy'], ['--trust'], ['--model', 'opus'], ['--allow-cut']]) {
      const r = parseSwitchArgs(['--give-up', ...more])
      expect(r.ok ? '' : r.error).toMatch(/^--give-up takes no --to, --model, --trust or --allow-cut/)
    }
  })

  test("the body's to: the same parse, pi and Codex with the key that points to board handoff", () => {
    expect(parseSwitchTarget(' agy ')).toEqual({ ok: true, target: { agent: 'agy' } })
    expect(parseSwitchTarget('claude:Work profile')).toEqual({
      ok: true,
      target: { agent: 'claude', profile: 'Work profile' },
    })
    expect(parseSwitchTarget('pi')).toMatchObject({ ok: false, why: 'switch.err.otherTarget', agent: 'pi' })
    expect(parseSwitchTarget(undefined)).toMatchObject({ ok: false })
  })
})

/** A Claude session idle in its pane, as the board shows it. */
const claude = (more: Partial<SwitchCandidate> = {}): SwitchCandidate => ({
  key: SID,
  agent: 'claude',
  status: 'idle',
  pane: 'w1:p1',
  session: SID,
  cwd: '/work/Проект x 50%',
  ...more,
})

describe('switchBlock', () => {
  test('a sleeper moves without being woken (#1129): in its own pane, or with none where wake closed it', () => {
    const asleep = { sleeping: true, status: 'sleeping' } as const
    expect(switchBlock(claude(asleep), { agent: 'agy' })).toBe('')
    expect(switchBlock(claude({ ...asleep, pane: null }), { agent: 'agy' })).toBe('')
    const agy = { key: AGY, agent: 'agy', session: AGY } as const
    expect(switchBlock(claude({ ...asleep, ...agy }), { agent: 'claude' })).toBe('')
    expect(switchBlock(claude({ ...asleep, ...agy, pane: null }), { agent: 'claude', profile: 'work' })).toBe('')
    // A sleeper's helpers ran before it slept: they hold nothing back.
    expect(switchBlock(claude({ ...asleep, helpers: { running: 1 } }), { agent: 'agy' })).toBe('')
    expect(switchBlock(claude({ ...asleep, ...agy }), { agent: 'agy' })).toBe('switch.err.sameAgy')
  })

  test('a Claude session moves to agy, an agy one to Claude in any profile', () => {
    expect(switchBlock(claude(), { agent: 'agy' })).toBe('')
    expect(switchBlock(claude({ agent: undefined }), { agent: 'agy' })).toBe('')
    expect(switchBlock(claude({ key: AGY, agent: 'agy', session: AGY }), { agent: 'claude', profile: 'work' })).toBe('')
    expect(switchBlock(claude({ key: AGY, agent: 'agy', session: AGY }), { agent: 'claude' })).toBe('')
  })

  test.each([
    ['pi', claude({ agent: 'pi', key: '/home/u/.pi/sessions/a.jsonl' }), 'switch.err.otherAgent', AGY_TO],
    ['Codex', claude({ agent: 'codex' }), 'switch.err.otherAgent', AGY_TO],
    ['a session still starting', claude({ launchOnly: true }), 'switch.err.starting', AGY_TO],
    ['a launch under way', claude({ launch: { id: 'x' } }), 'switch.err.starting', AGY_TO],
    ['a session in no pane', claude({ pane: null }), 'switch.err.noPane', AGY_TO],
    [
      'pi asleep',
      claude({ agent: 'pi', sleeping: true, status: 'sleeping', pane: null }),
      'switch.err.otherAgent',
      AGY_TO,
    ],
    ['Codex asleep', claude({ agent: 'codex', sleeping: true, status: 'sleeping' }), 'switch.err.otherAgent', AGY_TO],
    [
      'a sleeper herdr gave no session id',
      claude({ sleeping: true, status: 'sleeping', session: null }),
      'switch.err.noSession',
      AGY_TO,
    ],
    [
      'a sleeper with no folder',
      claude({ sleeping: true, status: 'sleeping', cwd: undefined }),
      'switch.err.noFolder',
      AGY_TO,
    ],
    [
      'a card herdr gave no session id yet',
      claude({ key: 'pane-w1:p1', session: null }),
      'switch.err.noSession',
      AGY_TO,
    ],
    [
      'an agy card whose conversation the board could not read',
      claude({ key: 'pane-w1:p1', agent: 'agy', session: undefined }),
      'switch.err.noSession',
      { agent: 'claude' },
    ],
    ['Claude to Claude (board move)', claude(), 'switch.err.sameClaude', { agent: 'claude', profile: 'work' }],
    ['agy to agy', claude({ key: AGY, agent: 'agy', session: AGY }), 'switch.err.sameAgy', AGY_TO],
    ['no folder', claude({ cwd: undefined }), 'switch.err.noFolder', AGY_TO],
    ['mid-turn', claude({ status: 'working' }), 'switch.err.working', AGY_TO],
    ['a dialog open', claude({ status: 'blocked' }), 'switch.err.dialog', AGY_TO],
    ['helpers running', claude({ helpers: { running: 1 } }), 'switch.err.helpers', AGY_TO],
    ['a workflow running', claude({ helpers: { workflows: 1 } }), 'switch.err.helpers', AGY_TO],
  ] as const)('%s', (_, it, key, to) => {
    expect(switchBlock(it, to)).toBe(key)
  })

  test('the session that runs the command cannot move itself, by its key or its pane; another one can', () => {
    expect(switchBlock(claude(), { agent: 'agy' }, { by: SID.toUpperCase() })).toBe('switch.err.self')
    expect(switchBlock(claude(), { agent: 'agy' }, { pane: 'W1:P1' })).toBe('switch.err.self')
    expect(switchBlock(claude(), { agent: 'agy' }, { by: NEW_SID, pane: 'w1:p2' })).toBe('')
    expect(switchBlock(claude(), { agent: 'agy' }, { by: '', pane: '' })).toBe('')
  })

  test('switchAgentOf: Claude (also with no agent named) and agy; any other none', () => {
    expect([undefined, 'claude', 'agy', 'pi', 'codex', 'gemini'].map(agent => switchAgentOf({ agent }))).toEqual([
      'claude',
      'claude',
      'agy',
      null,
      null,
      null,
    ])
  })
})

test("liveBlock: readyToSleep's codes as keys; a why that is a text of its own stays it", () => {
  expect(['busy', 'dialog', 'tasks', 'draft', 'gone'].map(liveBlock)).toEqual([
    'switch.err.working',
    'switch.err.dialog',
    'switch.err.helpers',
    'switch.err.draft',
    'switch.err.gone',
  ])
  expect(liveBlock('herdr did not answer: timeout')).toBe('')
})

test('targetBlock: the program, board, and a Claude profile that is known, has its folder and a plain id', () => {
  const ok = { program: true, board: true, profile: { known: true, folder: true, plain: true } }
  expect(targetBlock({ agent: 'agy' }, { program: true, board: true })).toBe('')
  expect(targetBlock({ agent: 'claude', profile: 'work' }, ok)).toBe('')
  expect(targetBlock({ agent: 'agy' }, { program: false, board: true })).toBe('switch.err.noAgy')
  expect(targetBlock({ agent: 'claude' }, { ...ok, program: false })).toBe('switch.err.noClaude')
  expect(targetBlock({ agent: 'claude' }, { ...ok, board: false })).toBe('switch.err.noBoard')
  expect(targetBlock({ agent: 'claude' }, { ...ok, profile: { known: false, folder: true, plain: true } })).toBe(
    'switch.err.noProfile',
  )
  expect(targetBlock({ agent: 'claude' }, { ...ok, profile: { known: true, folder: false, plain: true } })).toBe(
    'switch.err.noProfile',
  )
  expect(targetBlock({ agent: 'claude' }, { ...ok, profile: { known: true, folder: true, plain: false } })).toBe(
    'switch.err.profileNotPlain',
  )
})

describe('recoverMove', () => {
  const move = (phase: SwitchPhase, pane: PaneNow, targetUsed = false): UnfinishedMove => ({
    phase,
    source: { agent: 'claude', session: SID },
    target: { agent: 'agy', session: AGY },
    pane,
    targetUsed,
  })
  const shell: PaneNow = { gone: false, runs: null }
  const gone: PaneNow = { gone: true, runs: null }
  const source: PaneNow = { gone: false, runs: { agent: 'claude', session: SID.toUpperCase() } }
  const target: PaneNow = { gone: false, runs: { agent: 'agy', session: AGY } }
  const targetUnnamed: PaneNow = { gone: false, runs: { agent: 'agy' } }
  const other: PaneNow = { gone: false, runs: { agent: 'claude', session: NEW_SID } }

  test('before the source was asked to leave: nothing to undo', () => {
    for (const pane of [shell, gone, source, target, other])
      expect(recoverMove(move('checked', pane))).toEqual({ do: 'drop' })
  })

  test('once the target was up: the move is finished whatever the pane shows', () => {
    for (const pane of [shell, gone, source, other])
      expect(recoverMove(move('committing', pane))).toEqual({ do: 'commit' })
  })

  test.each([
    ['exiting', source, false, { do: 'rollback', wake: false }],
    ['exiting', shell, false, { do: 'rollback', wake: true }],
    ['exiting', gone, false, { do: 'rollback', wake: false }],
    ['exiting', other, false, { do: 'keep', why: 'switch.recover.paneTaken' }],
    ['exiting', targetUnnamed, false, { do: 'keep', why: 'switch.recover.paneTaken' }],
    ['asleep', shell, false, { do: 'rollback', wake: true }],
    ['asleep', source, false, { do: 'rollback', wake: false }],
    ['written', shell, false, { do: 'rollback', wake: true }],
    ['written', gone, false, { do: 'rollback', wake: false }],
    ['written', source, false, { do: 'rollback', wake: false }],
    ['written', other, false, { do: 'keep', why: 'switch.recover.paneTaken' }],
    // What is there first: a target that runs is finished forward, a used one kept, whatever the phase says.
    ['written', target, false, { do: 'commit' }],
    ['asleep', target, false, { do: 'commit' }],
    ['exiting', target, false, { do: 'commit' }],
    ['exiting', shell, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['asleep', shell, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['asleep', gone, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['written', source, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['starting', target, false, { do: 'commit' }],
    ['starting', target, true, { do: 'commit' }],
    ['starting', shell, false, { do: 'rollback', wake: true }],
    ['starting', shell, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['starting', gone, false, { do: 'rollback', wake: false }],
    ['starting', gone, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['starting', source, false, { do: 'rollback', wake: false }],
    ['starting', source, true, { do: 'keep', why: 'switch.recover.targetUsed' }],
    ['starting', targetUnnamed, false, { do: 'keep', why: 'switch.recover.unsure' }],
    ['starting', other, false, { do: 'keep', why: 'switch.recover.paneTaken' }],
  ] as const)('%s, the pane %j, the target used: %s', (phase, pane, used, expected) => {
    expect(recoverMove(move(phase, pane, used))).toEqual(expected)
  })

  test('a shell in the pane while the target may still be starting: not yet, until its start had time', () => {
    const starting = (ago: number, pane: PaneNow = shell): UnfinishedMove => ({
      ...move('starting', pane),
      typed: { ago, readyMs: 120_000 },
    })
    expect(recoverMove(starting(1000))).toEqual({ do: 'keep', why: 'switch.recover.notYet' })
    expect(recoverMove(starting(119_999))).toEqual({ do: 'keep', why: 'switch.recover.notYet' })
    expect(recoverMove(starting(120_000))).toEqual({ do: 'rollback', wake: true })
    expect(recoverMove(starting(1000, gone))).toEqual({ do: 'rollback', wake: false })
    expect(recoverMove(starting(1000, target))).toEqual({ do: 'commit' })
    expect(recoverMove({ ...starting(1000), targetUsed: true })).toEqual({
      do: 'keep',
      why: 'switch.recover.targetUsed',
    })
    // Its start had time, but something still runs in front of the shell (an agy only slow):
    // its files are not removed from under it; at the shell's prompt, undone.
    expect(recoverMove(starting(120_000, { ...shell, shell: false }))).toEqual({
      do: 'keep',
      why: 'switch.recover.slow',
    })
    expect(recoverMove(starting(120_000, { ...shell, shell: true }))).toEqual({ do: 'rollback', wake: true })
    expect(recoverMove(starting(120_000, { ...gone, shell: false }))).toEqual({ do: 'rollback', wake: false })
  })

  test('agy to Claude: the same, by the agents the record names', () => {
    const back: UnfinishedMove = {
      phase: 'starting',
      source: { agent: 'agy', session: AGY },
      target: { agent: 'claude', session: NEW_SID },
      pane: { gone: false, runs: { agent: 'claude', session: NEW_SID } },
      targetUsed: false,
    }
    expect(recoverMove(back)).toEqual({ do: 'commit' })
    expect(recoverMove({ ...back, pane: { gone: false, runs: { agent: 'agy', session: AGY } } })).toEqual({
      do: 'rollback',
      wake: false,
    })
  })

  test('every phase is one the decision knows', () => {
    expect([...SWITCH_PHASES]).toEqual(['checked', 'exiting', 'asleep', 'written', 'starting', 'committing'])
  })
})

test('every key the checks and the decision give has its text in each language, without a dash', () => {
  const keys = [
    ...Object.keys(SWITCH_STRINGS.en),
    'switch.err.starting',
    'switch.err.noFolder',
    'switch.err.working',
    'switch.err.dialog',
    'switch.err.helpers',
  ]
  expect(Object.keys(SWITCH_STRINGS.ru).sort()).toEqual(Object.keys(SWITCH_STRINGS.en).sort())
  for (const lang of ['en', 'ru'] as const) {
    const t = translator(lang)
    for (const key of keys) {
      const text = t(key, {
        name: NAME,
        agent: 'pi',
        program: 'claude',
        profile: 'work',
        target: 'agy',
        pane: 'w1:p1',
        kind: 'restart',
        id: 'r1',
        log: 'claude-x',
        why: 'x',
        head: 'agy:x',
        session: SID,
        file: '/x',
        cwd: '/w',
        step: 3,
        type: 15,
        reasons: 'x',
        list: 'x',
        woken: '',
        key: SID,
        source: 'Claude Code x',
        resume: 'board resume x',
        master: 'Office',
        device: 'server-1',
        how: 'board switch x --give-up',
        cmd: 'board switch x --give-up',
        size: 1_500_000,
        limit: 1_400_000,
        count: 2,
        n: 3,
        image: 'a'.repeat(64),
        minutes: 240,
        model: 'opus',
        last: 'claude-opus-5-5',
      })
      expect(text, key).not.toBe(key)
      expect(text, key).not.toMatch(/[\u2013\u2014]|\{\w+\}/)
    }
  }
})
