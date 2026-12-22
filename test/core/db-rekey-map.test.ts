import { expect, test } from 'bun:test'
import {
  type ColumnRekeyKind,
  DB_SCHEMA_COLUMNS,
  mapActorText,
  mapColumnValue,
  mapOwnerWatchState,
  mapParty,
  mapScheduleEntry,
  mapTeamAgents,
  mapTeamThreads,
  rekeyColumnValue,
  rekeyKey,
  rekeyOwnerWatchState,
  rekeyScheduleEntry,
  rekeyTeamThreads,
  sessionKeyMap,
} from '../../src/core/db-rekey.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'

// Keys of every shape a card can have (#1118).
const SHAPES = [
  '0f8fad5b-d9cb-469f-a165-70867728950e', // a Claude session id
  '7c1e2a40-93b5-4f0e-8d2a-1b2c3d4e5f60', // an agy conversation id
  'pane-w2:p3',
  'my card name',
  'карточка',
  '50% done',
  '@node-1:0f8fad5b-d9cb-469f-a165-70867728950e',
]
const OTHER = '11111111-2222-3333-4444-555555555555'
const NEW = 'b9c068ec-1111-4222-8333-944455556666'

const party = (key: string) => ({ kind: 'session', key, name: 'Anna' })

/** A value of each kind of column that names `key`. */
const SAMPLES: Record<ColumnRekeyKind, (key: string) => string> = {
  none: key => key,
  key: key => key,
  'key-pk': key => key,
  'json-party': key => JSON.stringify(party(key)),
  'json-parties': key => JSON.stringify([party(OTHER), party(key)]),
  'json-actor': key => JSON.stringify({ key, name: 'Anna' }),
  'json-proposed': key => JSON.stringify({ by: party(key), at: 1 }),
  'json-state': key => JSON.stringify({ text: 'x', by: party(key) }),
  'json-pins': key =>
    JSON.stringify([
      { id: 'doc', by: party(OTHER) },
      { id: 'xlsx', by: party(key) },
    ]),
  'json-scope': key => JSON.stringify({ kind: 'local', request: { by: party(key) } }),
  'json-verify': key => JSON.stringify({ run: { key, at: 2 } }),
  'json-entry-set': key => JSON.stringify({ assignee: party(key), back: party(key), verifier: { key } }),
}

test('sessionKeyMap maps one key and leaves every other one, the empty key included', () => {
  for (const from of SHAPES) {
    const map = sessionKeyMap(from, NEW)
    expect(map(from)).toBe(NEW)
    expect(map(OTHER)).toBe(OTHER)
    expect(map('')).toBe('')
    expect(map(`${from} `)).toBe(`${from} `)
  }
})

test('mapColumnValue rewrites the one key in every kind of column the catalog has, other keys untouched', () => {
  const kinds = new Set<ColumnRekeyKind>()
  for (const spec of Object.values(DB_SCHEMA_COLUMNS)) for (const k of Object.values(spec.columns)) kinds.add(k)
  expect([...kinds].sort()).toEqual((Object.keys(SAMPLES) as ColumnRekeyKind[]).sort())
  for (const from of SHAPES) {
    const map = sessionKeyMap(from, NEW)
    for (const kind of kinds) {
      const raw = SAMPLES[kind](from)
      const want = kind === 'none' ? raw : SAMPLES[kind](NEW)
      expect(mapColumnValue(kind, raw, map)).toEqual({ value: want, changed: kind !== 'none' })
      // Another session's value stays byte for byte.
      const other = SAMPLES[kind](OTHER)
      expect(mapColumnValue(kind, other, map)).toEqual({ value: other, changed: false })
    }
    expect(mapColumnValue('key', null, map)).toEqual({ value: null, changed: false })
    expect(mapActorText('user', map)).toEqual({ value: 'user', changed: false })
    expect(mapParty({ kind: 'owner' }, map)).toEqual({ value: { kind: 'owner' }, changed: false })
  }
})

test('the master-move wrappers give what the mappers give with rekeyKey', () => {
  const master = (key: string) => rekeyKey(key, 'laptop', 'server-1')
  for (const key of [OTHER, `@server-1:${OTHER}`, `@atlas:${OTHER}`]) {
    for (const kind of Object.keys(SAMPLES) as ColumnRekeyKind[]) {
      const raw = SAMPLES[kind](key)
      expect(rekeyColumnValue(kind, raw, 'laptop', 'server-1')).toEqual(mapColumnValue(kind, raw, master))
    }
    const e: ScheduleEntry = { id: 'a1b2c3', key, text: 't', at: 1, next: 1, from: { key, name: 'B' } }
    expect(rekeyScheduleEntry(e, 'laptop', 'server-1')).toEqual(mapScheduleEntry(e, master))
    const ow = { [key]: { at: 1, told: { [`card:${key}`]: { who: 'x', text: 'y' } } } }
    expect(rekeyOwnerWatchState(ow, 'laptop', 'server-1')).toEqual(mapOwnerWatchState(ow, master))
    const threads = { threads: { a: { handler: { key } } } }
    expect(rekeyTeamThreads(threads, 'laptop', 'server-1')).toEqual(mapTeamThreads(threads, master))
  }
})

test('mapScheduleEntry moves key, a session from and movedFrom; a synthetic from stays', () => {
  for (const from of SHAPES) {
    const map = sessionKeyMap(from, NEW)
    const e: ScheduleEntry = {
      id: 'a1b2c3',
      key: from,
      text: 't',
      at: 1,
      next: 1,
      from: { key: from, name: 'Anna' },
      movedFrom: { key: from, name: 'Anna' },
    }
    const r = mapScheduleEntry(e, map)
    expect(r.fields).toEqual(['key', 'from', 'movedFrom'])
    expect(r.entry).toEqual({
      ...e,
      key: NEW,
      from: { key: NEW, name: 'Anna' },
      movedFrom: { key: NEW, name: 'Anna' },
    })
    const other: ScheduleEntry = {
      id: 'a1b2c3',
      key: OTHER,
      text: 't',
      at: 1,
      next: 1,
      from: { key: OTHER, name: 'B' },
    }
    expect(mapScheduleEntry(other, map)).toEqual({ entry: other, changed: false, fields: [] })
  }
  const tagged = mapScheduleEntry(
    { id: 'a1', key: OTHER, text: 't', at: 1, next: 1, from: { key: 'housekeeping', name: '' } },
    sessionKeyMap('housekeeping', NEW),
  )
  expect(tagged.changed).toBe(false)
})

test('mapOwnerWatchState and the Team maps move the one key', () => {
  for (const from of SHAPES) {
    const map = sessionKeyMap(from, NEW)
    const told = (text: string) => ({ who: 'x', text })
    const ow = mapOwnerWatchState(
      {
        [from]: { at: 1, told: { [`card:${from}`]: told('a'), [`card:${OTHER}`]: told('b') } },
        [OTHER]: { at: 2, told: {} },
      },
      map,
    )
    expect(ow.state).toEqual({
      [NEW]: { at: 1, told: { [`card:${NEW}`]: told('a'), [`card:${OTHER}`]: told('b') } },
      [OTHER]: { at: 2, told: {} },
    })
    expect(mapTeamAgents({ v: 1, listener: { key: from, name: 'L' } }, map).state).toEqual({
      v: 1,
      listener: { key: NEW, name: 'L' },
    })
    const threads = mapTeamThreads({ threads: { a: { handler: { key: from } }, b: { handler: { key: OTHER } } } }, map)
    expect(threads.handlers).toBe(1)
    expect(threads.state).toEqual({ threads: { a: { handler: { key: NEW } }, b: { handler: { key: OTHER } } } })
  }
})
