// The rules of board switch the card menu offers it by (#1119), in core/switch-block.ts and
// core/handoff-block.ts: the same functions the move refuses by (core/session-switch.ts and
// core/handoff.ts re-export them), and modules the web page can bundle (no node: import on their
// way, nor core/nodes.ts, core/pi.ts or core/profiles.ts).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import * as handoff from '../../src/core/handoff.ts'
import { handoffBlock } from '../../src/core/handoff-block.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { DEFAULT_PROFILE } from '../../src/core/item-profile.ts'
import * as profiles from '../../src/core/profiles.ts'
import * as core from '../../src/core/session-switch.ts'
import {
  SWITCH_PHASES,
  type SwitchCandidate,
  switchAgentOf,
  switchBlock,
  switchProfileOf,
  switchScheduled,
} from '../../src/core/switch-block.ts'

const SRC = join(import.meta.dir, '..', '..', 'src')
const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'

/** The modules a file brings at run time (type-only imports and exports left out), followed through. */
function runtimeGraph(entry: string): { files: string[]; outside: string[] } {
  const files: string[] = []
  const outside = new Set<string>()
  const todo = [entry]
  while (todo.length) {
    const file = todo.pop() as string
    if (files.includes(file)) continue
    files.push(file)
    const text = readFileSync(file, 'utf8')
    const specs = [
      ...text.matchAll(
        /^(?:import|export)\s+(?!type\b)(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s+'([^']+)'/gm,
      ),
      ...text.matchAll(/^import\s+'([^']+)'/gm),
      ...text.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g),
    ].map(m => m[1] as string)
    for (const spec of specs) {
      if (spec.startsWith('.')) todo.push(resolve(dirname(file), spec))
      else outside.add(spec)
    }
  }
  return { files: files.map(f => f.slice(SRC.length + 1).replaceAll('\\', '/')), outside: [...outside] }
}

describe('the page can bundle them', () => {
  test.each(['core/switch-block.ts', 'core/handoff-block.ts'])('%s brings no node: module, nor one that does', leaf => {
    const { files, outside } = runtimeGraph(join(SRC, leaf))
    expect(outside).toEqual([])
    expect(files.filter(f => /^core\/(nodes|team|pi|profiles|resume|session-switch|handoff)\.ts$/.test(f))).toEqual([])
  })
})

describe('one rule for the move and the menu', () => {
  test('the modules the move reads them from give the same functions', () => {
    expect(core.switchBlock).toBe(switchBlock)
    expect(core.switchAgentOf).toBe(switchAgentOf)
    expect(core.SWITCH_PHASES).toBe(SWITCH_PHASES)
    expect(handoff.handoffBlock).toBe(handoffBlock)
    expect(profiles.DEFAULT_PROFILE).toBe(DEFAULT_PROFILE)
  })

  const idle = (more: Partial<SwitchCandidate> = {}): SwitchCandidate => ({
    key: SID,
    agent: 'claude',
    status: 'idle',
    pane: 'w1:p1',
    session: SID,
    cwd: '/w/Проект 50%',
    ...more,
  })

  test('handoff and switch explain how to leave a quota picker without bypassing the busy guard', () => {
    for (const status of ['working', 'blocked']) {
      const it = idle({
        agent: 'agy',
        status,
        lostAccess: { source: 'agy-quota', agyPicker: true, kind: 'limit', at: 1, resetsAt: 2 },
      })
      for (const why of [handoffBlock(it), switchBlock(it, { agent: 'claude' })]) {
        for (const lang of ['en', 'ru']) expect(translator(lang)(why)).toMatch(/Esc.*board sleep/)
      }
      expect(handoffBlock({ ...it, sleeping: true, status: 'sleeping' })).toBe('')
      expect(handoffBlock({ ...it, lostAccess: undefined })).toBe(
        status === 'working' ? 'handoff.err.working' : 'handoff.err.dialog',
      )
    }
  })

  test('why a card cannot move now, in the order the move asks', () => {
    const to = { agent: 'agy' } as const
    expect(
      [
        idle(),
        idle({ agent: 'pi' }),
        idle({ launchOnly: true }),
        // A sleeper moves without being woken (#1129), with its pane or with none.
        idle({ sleeping: true, status: 'sleeping' }),
        idle({ sleeping: true, status: 'sleeping', pane: null }),
        idle({ pane: null }),
        idle({ session: null, key: 'pane-w1:p1' }),
        idle({ status: 'working' }),
        idle({ status: 'blocked' }),
        idle({ helpers: { running: 1, workflows: 0 } }),
        idle({ cwd: '' }),
      ].map(it => switchBlock(it, to)),
    ).toEqual([
      '',
      'switch.err.otherAgent',
      'switch.err.starting',
      '',
      '',
      'switch.err.noPane',
      'switch.err.noSession',
      'switch.err.working',
      'switch.err.dialog',
      'switch.err.helpers',
      'switch.err.noFolder',
    ])
  })

  test('a move waits for what the schedule does to the session itself, nothing else', () => {
    const entries = [
      { id: 'a1', key: 'other', kind: 'restart' },
      { id: 'a2', key: SID, kind: 'remind' },
      { id: 'a3', key: SID },
      { id: 'a4', key: SID, kind: 'sleep' },
      { id: 'a5', key: SID, kind: 'turn-resume' },
    ]
    expect(switchScheduled(SID, entries)?.id).toBe('a4')
    expect(switchScheduled(SID, entries.slice(0, 3))).toBeUndefined()
    expect(switchScheduled(SID, [{ id: 'b', key: SID, kind: 'turn-resume' }])?.id).toBe('b')
    expect(switchScheduled('pane-w1:p1', entries)).toBeUndefined()
  })

  test('the profile a move to Claude starts in: the one named, the last Claude one of the chain, the default', () => {
    const chain = [
      { provider: 'claude', profile: 'work', session: 'a' },
      { provider: 'claude', profile: 'Личный 50%', session: 'b' },
      { provider: 'agy', session: 'c' },
    ]
    expect(switchProfileOf({ agent: 'claude', profile: 'home' }, chain)).toBe('home')
    expect(switchProfileOf({ agent: 'claude' }, chain)).toBe('Личный 50%')
    expect(switchProfileOf({ agent: 'claude' }, [...chain, { provider: 'claude', session: 'd' }])).toBe(DEFAULT_PROFILE)
    expect(switchProfileOf({ agent: 'claude' }, [{ provider: 'agy' }])).toBe(DEFAULT_PROFILE)
    expect(switchProfileOf({ agent: 'claude' }, undefined)).toBe('default')
    expect(switchProfileOf({ agent: 'agy' }, chain)).toBeUndefined()
  })
})
