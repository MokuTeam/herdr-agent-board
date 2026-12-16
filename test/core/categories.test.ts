import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  categoryFor,
  categoryInfo,
  DEFAULT_CONFIG,
  itemLane,
  LANE_ID,
  laneFor,
  laneRank,
  normalizeConfig,
  resolveSpawnLane,
  resolveSpawnSub,
  subLanesIn,
} from '../../src/core/categories.ts'
import { useLanguage } from '../../src/core/lang.ts'
import type { Config } from '../../src/core/types.ts'

beforeEach(() => {
  useLanguage('en')
})

const cfg: Config = {
  ...DEFAULT_CONFIG,
  categories: [
    { id: 'acme', title: 'Acme', color: 'blue', paths: ['C:\\Clients'] },
    { id: 'beta', title: 'Beta', color: 'blue', paths: ['C:\\Beta'] },
    { id: 'globex', title: 'Globex', color: 'blue', paths: ['C:\\Clients\\Globex'] },
    { id: 'personal', title: 'Personal', color: 'blue', paths: ['C:\\Home'] },
    { id: 'other', title: 'Other', color: 'gray', paths: [] },
  ],
}

test('category from the folder: longest match wins, case and slashes do not matter', () => {
  assert.equal(categoryFor(cfg, 'C:\\Clients\\Globex'), 'globex')
  assert.equal(categoryFor(cfg, 'c:/clients/globex/sub'), 'globex')
  assert.equal(categoryFor(cfg, 'C:\\Clients\\Initech'), 'acme')
  assert.equal(categoryFor(cfg, 'C:\\ClientsX'), null)
  assert.equal(categoryFor(cfg, 'C:\\'), null)
})

test('lanes agents made up sort before "other" and get their id as title', () => {
  assert.ok(laneRank(cfg, 'newclient') > laneRank(cfg, 'personal'))
  assert.ok(laneRank(cfg, 'newclient') < laneRank(cfg, 'other'))
  assert.equal(categoryInfo(cfg, 'newclient').title, 'newclient')
})

test('normalizeConfig fills defaults, titles built-in lanes, keeps unknown fields', () => {
  const c = normalizeConfig({ language: 'ru', futureKey: 1 })
  assert.equal(c.futureKey, 1)
  assert.equal(c.language, 'ru')
  assert.equal(c.refreshSec, 2)
  assert.deepEqual(
    c.categories.map(x => x.id),
    ['work', 'personal', 'other'],
  )
  assert.ok(c.categories.every(x => x.title))
  assert.equal(normalizeConfig(null).language, 'auto')
  assert.equal(
    normalizeConfig({ categories: [{ id: 'x', title: 'X', color: 'red', paths: [] }] }).categories[0]?.title,
    'X',
  )
})

test('normalizeConfig keeps every object of a hand-edited list as upstream, skips the rest, the defaults when none is left', () => {
  const c = normalizeConfig({
    categories: [
      null,
      'x',
      7,
      ['y'],
      { title: 'No id' },
      { id: 7, paths: ['C:\\Seven'] },
      { id: 'acme', title: 'Acme' },
    ],
  })
  // Upstream's lanes: a numeric id is titled by itself, an id-less one keeps its title.
  assert.deepEqual(
    c.categories.map(x => [x.id, x.title]),
    [
      [undefined, 'No id'],
      [7, 7],
      ['acme', 'Acme'],
    ],
  )
  // A numeric id still routes the sessions in its folders, as upstream's does.
  assert.equal(categoryFor(c, 'C:\\Seven\\app'), 7)
  assert.deepEqual(
    normalizeConfig({ categories: [null, { id: 3 }] }).categories.map(x => x.id),
    [3],
  )
  assert.deepEqual(
    normalizeConfig({ categories: [null, 'x', 7, []] }).categories.map(x => x.id),
    ['work', 'personal', 'other'],
  )
})

test('itemLane, LANE_ID and resolveSpawnLane (#903)', () => {
  assert.equal(LANE_ID.test('agent-board'), true)
  assert.equal(LANE_ID.test('-bad'), false)
  assert.equal(LANE_ID.test('UPPER'), false)

  assert.equal(itemLane({ category: 'acme' }, cfg), 'acme')
  assert.equal(itemLane({ category: 'other', categorySet: true }, cfg), 'other')
  assert.equal(itemLane({ category: 'other', categorySet: false, cwd: 'C:\\Unmatched' }, cfg), null)
  assert.equal(
    itemLane(
      { category: 'other', categorySet: false, cwd: 'C:\\OtherRoot\\proj' },
      { categories: [{ id: 'other', title: 'Other', color: 'gray', paths: ['C:\\OtherRoot'] }] },
    ),
    'other',
  )
  assert.equal(itemLane(null, cfg), null)

  assert.equal(resolveSpawnLane({ explicit: 'beta', folderLane: 'acme', callerLane: 'personal' }), 'beta')
  assert.equal(resolveSpawnLane({ explicit: undefined, folderLane: 'acme', callerLane: 'personal' }), 'acme')
  assert.equal(resolveSpawnLane({ explicit: null, folderLane: null, callerLane: 'personal' }), 'personal')
  assert.equal(resolveSpawnLane({ explicit: null, folderLane: null, callerLane: null }), undefined)
})

test('laneFor (#1251): a sub-lane folder routes to its lane and sub-lane only while sub-lanes are on', () => {
  const subs = {
    categories: [
      {
        id: 'acme',
        title: 'Acme',
        color: 'blue',
        paths: ['C:\\Clients'],
        subLanes: [
          { id: 'ui', paths: ['C:\\Clients\\Web'] },
          { id: 'api', paths: ['D:\\Api'] },
        ],
      },
      { id: 'globex', title: 'Globex', color: 'blue', paths: ['C:\\Clients\\Web\\Globex'] },
    ],
  }
  // Off: the lanes' own folders only, as before.
  assert.deepEqual(laneFor(subs, 'C:\\Clients\\Web\\x'), { lane: 'acme' })
  assert.deepEqual(laneFor(subs, 'D:\\Api'), { lane: null })
  assert.equal(categoryFor(subs, 'D:\\Api'), null)
  const on = { ...subs, subLanes: true }
  assert.deepEqual(laneFor(on, 'c:/clients/web/x'), { lane: 'acme', sub: 'ui' })
  assert.deepEqual(laneFor(on, 'C:\\Clients\\Other'), { lane: 'acme' })
  // A sub-lane's folder puts a session in its lane too; the longest folder still wins.
  assert.deepEqual(laneFor(on, 'D:\\Api\\src'), { lane: 'acme', sub: 'api' })
  assert.equal(categoryFor(on, 'D:\\Api'), 'acme')
  assert.deepEqual(laneFor(on, 'C:\\Clients\\Web\\Globex'), { lane: 'globex' })
  // What config.json lists that is no sub-lane is left out, a hand-edited id that is none too.
  assert.deepEqual(
    subLanesIn({ subLanes: [{ id: 'ui' }, null, 'x', { title: 'no id' }, { id: '' }] as never }).map(s => s.id),
    ['ui'],
  )
  assert.deepEqual(
    subLanesIn({ subLanes: [{ id: 'a/b' }, { id: 'Web App' }, { id: '-x' }, { id: 'web_2' }] as never }).map(s => s.id),
    ['web_2'],
  )
  assert.deepEqual(subLanesIn(null), [])
})

test('resolveSpawnSub (#1251): the sub-lane of whatever gave the lane, never another', () => {
  // --lane lane/sub; a bare --lane is the lane itself, whatever the caller's sub-lane.
  assert.equal(resolveSpawnSub({ explicit: 'acme', explicitSub: 'ui', callerLane: 'acme', callerSub: 'api' }), 'ui')
  assert.equal(resolveSpawnSub({ explicit: 'acme', callerLane: 'acme', callerSub: 'api' }), undefined)
  // The folder's, when the folder gives the lane.
  assert.equal(resolveSpawnSub({ folderLane: 'acme', folderSub: 'ui', callerLane: 'acme', callerSub: 'api' }), 'ui')
  assert.equal(resolveSpawnSub({ folderLane: 'acme', callerLane: 'acme', callerSub: 'api' }), undefined)
  // The caller's, only with the caller's lane.
  assert.equal(resolveSpawnSub({ callerLane: 'acme', callerSub: 'api' }), 'api')
  assert.equal(resolveSpawnSub({ callerSub: 'api' }), undefined)
  assert.equal(resolveSpawnSub({}), undefined)
})
