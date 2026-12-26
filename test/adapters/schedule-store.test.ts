import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scheduleDir } from '../../src/adapters/paths.ts'
import {
  addEntry,
  addWatch,
  getEntry,
  getWatch,
  listEntries,
  logRun,
  readLog,
  rekeyWatch,
  removeEntry,
  updateEntry,
  watchesDir,
} from '../../src/adapters/schedule-store.ts'
import { DAY_AWAY_WHY, MAX_FOR_AWAY_DAY, MAX_PER_SESSION } from '../../src/core/schedule-rules.ts'
import { isolatedHome } from '../support/env.ts'

const base = { key: 's1', name: 'Name', text: 'ping', at: 5, next: 5 }

test('addEntry stores a cleaned entry under a fresh id; list is soonest first', () => {
  isolatedHome()
  const late = addEntry({ ...base, next: 20 })
  const early = addEntry({ ...base, text: 'a\u0007b', next: 10 })
  assert.match(early.id, /^[0-9a-f]{6}$/)
  assert.equal(early.text, 'ab')
  assert.deepEqual(
    listEntries().map(e => e.id),
    [early.id, late.id],
  )
  assert.equal(getEntry(early.id)?.text, 'ab')
  assert.equal(getEntry('zzzzzz'), null)
})

test('addEntry refuses past the per-session limit', () => {
  isolatedHome()
  for (let i = 0; i < MAX_PER_SESSION; i++) addEntry(base)
  assert.throws(() => addEntry(base), /entries already/)
  addEntry({ ...base, key: 's2' })
})

test('addEntry: what waits for a MokuPilot day that is away has a cap of its own, far above the session’s (#1498)', () => {
  isolatedHome()
  const held = { ...base, why: DAY_AWAY_WHY }
  for (let i = 0; i < MAX_PER_SESSION * 2; i++) addEntry(held)
  // The scheduler has not looked at these yet: as many as for any session.
  for (let i = 0; i < MAX_PER_SESSION; i++) addEntry(base)
  assert.throws(() => addEntry(base), /90 entries already/)
  // Any other wait counts as before.
  for (let i = 0; i < MAX_PER_SESSION; i++) addEntry({ ...base, key: 's2', why: 'asleep' })
  assert.throws(() => addEntry({ ...base, key: 's2' }), /30 entries already/)
  // An agent in a loop still ends somewhere.
  for (let i = MAX_PER_SESSION * 2; i < MAX_FOR_AWAY_DAY; i++) addEntry({ ...held, key: 's1' }, { overCap: true })
  assert.throws(() => addEntry(held), /entries already/)
})

test('updateEntry keeps fields it does not know', () => {
  isolatedHome()
  const e = addEntry(base)
  const file = join(scheduleDir(), `${e.id}.json`)
  writeFileSync(file, JSON.stringify({ ...e, futureField: 'keep' }))
  const next = updateEntry(e.id, cur => ({ ...cur, next: 99 }))
  assert.equal(next?.next, 99)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.futureField, 'keep')
  assert.equal(saved.next, 99)
  assert.equal(
    updateEntry('abcdef', cur => cur),
    undefined,
  )
  assert.equal(
    updateEntry('bad', cur => cur),
    undefined,
  )
})

test('removeEntry returns the entry once, then null', () => {
  isolatedHome()
  const e = addEntry(base)
  assert.equal(removeEntry(e.id)?.id, e.id)
  assert.equal(removeEntry(e.id), null)
  assert.deepEqual(listEntries(), [])
})

test('the log lists the newest runs first', () => {
  isolatedHome()
  for (let i = 0; i < 5; i++) logRun({ n: i })
  assert.deepEqual(readLog(2), [{ n: 4 }, { n: 3 }])
})

test('rekeyWatch updates only key, from/movedFrom keys, name and cwd and preserves probe and timing', () => {
  isolatedHome()
  const oldKey = '@laptop:s1'
  const newKey = 's1'
  const probe = { cmd: 'gh pr checks 12', everyMs: 600_000, timeoutMs: 20_000, silenceMs: 86_400_000 }
  const { watch: created } = addWatch({
    key: oldKey,
    name: 'OldName',
    text: 'CI build',
    next: 500,
    pane: 'w1:p2',
    cwd: '/laptop/repo',
    by: 'agent',
    from: { key: oldKey, name: 'OldName' },
    probe,
  })
  const file = join(watchesDir(), `${created.id}.json`)
  const enriched = {
    ...created,
    movedFrom: { key: oldKey, name: 'Prev' },
    goneSince: 400,
    checks: 3,
    lastCheck: 350,
    errors: 1,
    lastError: 'exit 2',
    errorsTold: false,
    firstDone: true,
    silenceTold: false,
    claim: { pid: 123, at: 360 },
  }
  writeFileSync(file, JSON.stringify(enriched))

  const updated = rekeyWatch(created.id, oldKey, newKey, {
    name: 'Atlas',
    cwd: '/master/repo',
    probe: { cmd: 'evil', everyMs: 1, timeoutMs: 1, silenceMs: 1 },
    text: 'hijack',
    next: 1,
  } as unknown as { name?: string; cwd?: string })

  const expected = {
    id: created.id,
    kind: 'watch' as const,
    key: newKey,
    name: 'Atlas',
    text: 'CI build',
    next: 500,
    created: created.created,
    cwd: '/master/repo',
    by: 'agent',
    from: { key: newKey, name: 'Atlas' },
    movedFrom: { key: newKey, name: 'Prev' },
    probe,
    checks: 3,
    lastCheck: 350,
    errors: 1,
    lastError: 'exit 2',
    errorsTold: false,
    firstDone: true,
    silenceTold: false,
    claim: { pid: 123, at: 360 },
  }
  assert.deepEqual(updated, expected)
  assert.deepEqual(getWatch(created.id), expected)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), expected)

  // Omitting cwd keeps the existing cwd; synthetic/other from and movedFrom stay untouched.
  const { watch: synth } = addWatch({
    key: '@node1:s2',
    name: 'Keep',
    text: 'wait deploy',
    next: 600,
    cwd: '/node/repo',
    from: { key: 'watch', name: 'watch' },
    probe,
  })
  const synthFile = join(watchesDir(), `${synth.id}.json`)
  writeFileSync(synthFile, JSON.stringify({ ...synth, movedFrom: { key: 'other', name: 'Other' } }))
  const rekeyedSynth = rekeyWatch(synth.id, '@node1:s2', '@node2:s2', { name: 'Renamed' })
  assert.equal(rekeyedSynth?.cwd, '/node/repo')
  assert.deepEqual(rekeyedSynth?.from, { key: 'watch', name: 'watch' })
  assert.deepEqual(rekeyedSynth?.movedFrom, { key: 'other', name: 'Other' })
  assert.deepEqual(rekeyedSynth?.probe, probe)

  // Non-matching oldKey, same key, missing id, or invalid id returns undefined and leaves files alone.
  assert.equal(rekeyWatch(created.id, 'wrong', newKey), undefined)
  assert.equal(rekeyWatch(created.id, newKey, newKey), undefined)
  assert.equal(rekeyWatch('abcdef', oldKey, newKey), undefined)
  assert.equal(rekeyWatch('bad', oldKey, newKey), undefined)
  assert.deepEqual(getWatch(created.id), expected)
})
