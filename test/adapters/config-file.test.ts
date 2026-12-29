import { expect, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dropKey } from '../../src/adapters/backup-store.ts'
import { readCard, writeCard } from '../../src/adapters/cards.ts'
import {
  addTimeProjects,
  configFile,
  type EditResult,
  editAutoUpdate,
  editBackup,
  editCategories,
  editFeatures,
  editHousekeeping,
  editMokupilot,
  editNodeSlice,
  editNodes,
  editNodesAdding,
  editPresence,
  editProfiles,
  editSettings,
  editTeamServices,
  editThreads,
  editTodos,
  editTunnel,
  editTunnelAdmin,
  editWake,
  joinTeam,
  leaveTeam,
  loadConfig,
  saveFoundProfiles,
  setPwaOn,
  setRemoteOn,
  setRemoteOwnerAdmin,
  setTunnelOn,
  setTunnelSetup,
  takeOverWake,
} from '../../src/adapters/config-file.ts'
import { isRecord, renameWithRetry, replaceFile } from '../../src/adapters/json-store.ts'
import { configDir, stateDir } from '../../src/adapters/paths.ts'
import { loadProfiles } from '../../src/adapters/profiles.ts'
import { TimeError } from '../../src/adapters/time-store.ts'
import { useLanguage } from '../../src/core/lang.ts'
import { sameDir } from '../../src/core/launch/names.ts'
import { timeConfig } from '../../src/core/time.ts'
import { dispatch, type GuardState } from '../../src/server/http.ts'
import { settingsRoute } from '../../src/server/routes/settings.ts'
import { wakeRoutes } from '../../src/server/routes/wake.ts'
import { newDropKey } from '../../src/services/backup-server.ts'
import { editCalendarSettings } from '../../src/services/calendar-settings.ts'
import { withNewProject } from '../../src/services/time.ts'
import { createWakeControl } from '../../src/services/wake/control.ts'
import { isolatedHome } from '../support/env.ts'
import { canSymlink } from '../support/fs.ts'

const saved = (): Record<string, unknown> => JSON.parse(readFileSync(configFile(), 'utf8'))
const seed = (obj: unknown) => {
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(configFile(), JSON.stringify(obj))
}

test('renameWithRetry rides out a brief Windows file lock but not a real error', () => {
  const lock = (code: string) => Object.assign(new Error(code), { code })
  let calls = 0
  renameWithRetry('a', 'b', () => {
    if (++calls < 3) throw lock('EPERM')
  })
  assert.equal(calls, 3)
  assert.throws(
    () =>
      renameWithRetry('a', 'b', () => {
        throw lock('ENOENT')
      }),
    /ENOENT/,
  )
  calls = 0
  assert.throws(
    () =>
      renameWithRetry('a', 'b', () => {
        calls++
        throw lock('EBUSY')
      }),
    /EBUSY/,
  )
  assert.equal(calls, 10)
})

test('replaceFile puts the whole text in place, or leaves the file and no temp file behind', () => {
  const dir = join(isolatedHome(), 'files')
  mkdirSync(dir)
  const file = join(dir, 'usage.json')
  replaceFile(file, '{"a":1}')
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}')
  // A brief lock is ridden out; a lock that stays (or a real error) keeps the old file.
  const lock = Object.assign(new Error('EPERM'), { code: 'EPERM' })
  let calls = 0
  replaceFile(file, '{"a":2}', (from, to) => {
    if (++calls < 2) throw lock
    renameSync(from, to)
  })
  assert.equal(readFileSync(file, 'utf8'), '{"a":2}')
  assert.throws(
    () =>
      replaceFile(file, '{"a":3}', () => {
        throw lock
      }),
    /EPERM/,
  )
  assert.equal(readFileSync(file, 'utf8'), '{"a":2}')
  assert.deepEqual(readdirSync(dir).sort(), ['usage.json'])
})

test('loadConfig writes the defaults on first use', () => {
  isolatedHome()
  const cfg = loadConfig()
  assert.ok(cfg.categories.length > 0)
  assert.equal(saved().language, cfg.language)
})

test('editSettings keeps keys it does not know', () => {
  isolatedHome()
  seed({ language: 'en', futureKey: 1 })
  assert.deepEqual(editSettings({ language: 'ru' }), { ok: true })
  assert.equal(saved().futureKey, 1)
  assert.equal(saved().language, 'ru')
  assert.equal(loadConfig().language, 'ru')
})

test('editMokupilot writes the mode, keeps the launcher and every other key, and drops the older link', () => {
  isolatedHome()
  seed({ language: 'en', futureKey: 1, mokupilot: { dir: '/opt/MokuPilot', link: true } })
  // Reading never rewrites: loading the config leaves `link: true` where it is.
  loadConfig()
  assert.deepEqual(saved().mokupilot, { dir: '/opt/MokuPilot', link: true })
  assert.deepEqual(editMokupilot({ mode: 'local' }), { ok: true })
  assert.deepEqual(saved().mokupilot, { dir: '/opt/MokuPilot', mode: 'local' })
  assert.equal(saved().futureKey, 1)
  assert.deepEqual(editMokupilot({ mode: 'link' }), { ok: true })
  assert.deepEqual(saved().mokupilot, { dir: '/opt/MokuPilot', mode: 'link' })
  assert.deepEqual(editMokupilot({ mode: 'auto' }), { ok: true })
  assert.deepEqual(saved().mokupilot, { dir: '/opt/MokuPilot', mode: 'auto' })
  // None set before: a section of its own.
  seed({ language: 'en' })
  assert.deepEqual(editMokupilot({ mode: 'link' }), { ok: true })
  assert.deepEqual(saved().mokupilot, { mode: 'link' })
})

test('editMokupilot refuses a mode it does not know, and MokuPilot turned off, leaving config.json as it was', () => {
  isolatedHome()
  useLanguage('en')
  seed({ language: 'en', mokupilot: { link: true } })
  for (const body of [{ mode: 'remote' }, { mode: 'LINK' }, {}, null, 'link', { mode: true }]) {
    const r = editMokupilot(body)
    assert.equal(r.ok, false)
    assert.match(r.ok ? '' : r.error, /Unknown MokuPilot mode/)
  }
  assert.deepEqual(saved().mokupilot, { link: true })
  seed({ language: 'en', mokupilot: false })
  const off = editMokupilot({ mode: 'auto' })
  assert.match(off.ok ? '' : off.error, /turned off/)
  assert.equal(saved().mokupilot, false)
})

test('editSettings refuses an unknown language', () => {
  isolatedHome()
  seed({ language: 'en' })
  assert.equal(editSettings({ language: 'xx' }).ok, false)
  assert.equal(saved().language, 'en')
})

test('editSettings keeps how sessions asleep in "Waiting" fold; refuses a way it does not know', () => {
  isolatedHome()
  seed({ language: 'en' })
  assert.deepEqual(editSettings({ foldWaiting: 'over' }), { ok: true })
  assert.equal(saved().foldWaiting, 'over')
  assert.equal(saved().language, 'en')
  assert.equal(loadConfig().foldWaiting, 'over')
  assert.equal(editSettings({ foldWaiting: 'sideways' }).ok, false)
  assert.equal(saved().foldWaiting, 'over')
  // The language alone leaves it as it was.
  assert.deepEqual(editSettings({ language: 'ru' }), { ok: true })
  assert.equal(saved().foldWaiting, 'over')
})

test("editSettings keeps auto-compact's default (#1052): a token limit or off; percentages, never and small limits refused", () => {
  isolatedHome()
  seed({ language: 'en', compact: { note: 'keep the plan' } })
  assert.deepEqual(editSettings({ compactAt: '300K' }), { ok: true })
  assert.deepEqual(saved().compact, { note: 'keep the plan', at: '300k' })
  assert.deepEqual(editSettings({ compactAt: '400k' }), { ok: true })
  assert.deepEqual(saved().compact, { note: 'keep the plan', at: '400k' })
  for (const bad of ['never', 'soon', '60%', '50k', '5k', 7]) assert.equal(editSettings({ compactAt: bad }).ok, false)
  assert.deepEqual(saved().compact, { note: 'keep the plan', at: '400k' })
  assert.deepEqual(editSettings({ compactAt: '' }), { ok: true })
  assert.deepEqual(saved().compact, { note: 'keep the plan' })
  // Off with no instructions: the key goes, config.json as it was before.
  seed({ language: 'en', compact: { at: '400k' } })
  assert.deepEqual(editSettings({ compactAt: '' }), { ok: true })
  assert.equal('compact' in saved(), false)
  // Other settings leave it as it was.
  seed({ language: 'en', compact: { at: '400k' } })
  assert.deepEqual(editSettings({ foldWaiting: 'over' }), { ok: true })
  assert.deepEqual(saved().compact, { at: '400k' })
})

test('editSettings keeps the limits on agent starts (#815): defaults not written, a wrong value refused', () => {
  isolatedHome()
  useLanguage('en')
  seed({ language: 'en' })
  assert.deepEqual(editSettings({ spawnLimits: { children: 5, agents: false } }), { ok: true })
  assert.deepEqual(saved().spawnLimits, { children: 5, agents: false })
  assert.deepEqual(editSettings({ spawnLimits: { perHour: 0 } }), { ok: true })
  assert.deepEqual(saved().spawnLimits, { children: 5, agents: false, perHour: 0 })
  for (const bad of [{ children: -1 }, { depth: 'x' }, { agents: 1 }, {}, { other: 2 }, 'x'])
    assert.equal(editSettings({ spawnLimits: bad }).ok, false)
  assert.deepEqual(saved().spawnLimits, { children: 5, agents: false, perHour: 0 })
  // Back to the defaults: the key goes, config.json as it was.
  assert.deepEqual(editSettings({ spawnLimits: { children: 10, agents: true, perHour: 30 } }), { ok: true })
  assert.equal('spawnLimits' in saved(), false)
  // Other settings leave it as it was.
  seed({ language: 'en', spawnLimits: { depth: 2 } })
  assert.deepEqual(editSettings({ foldWaiting: 'over' }), { ok: true })
  assert.deepEqual(saved().spawnLimits, { depth: 2 })
})

test('editCategories creates, updates, orders and deletes; unknown fields survive', () => {
  isolatedHome()
  seed({
    language: 'en',
    futureKey: 1,
    categories: [
      { id: 'work', color: 'blue', paths: [], extra: 'x' },
      { id: 'other', color: 'gray', paths: [] },
    ],
  })
  assert.deepEqual(editCategories({ op: 'create', id: 'home', title: 'Home' }), { ok: true })
  assert.deepEqual(editCategories({ op: 'update', id: 'work', title: 'Job' }), { ok: true })
  type Cat = { id: string; extra?: string; title?: string }
  assert.deepEqual(
    (saved().categories as Cat[]).map(c => c.id),
    ['work', 'home', 'other'],
  )
  assert.deepEqual(editCategories({ op: 'order', ids: ['other', 'home', 'work'] }), { ok: true })
  const cats = saved().categories as Cat[]
  assert.deepEqual(
    cats.map(c => c.id),
    ['other', 'home', 'work'],
  )
  assert.equal(cats.find(c => c.id === 'work')?.extra, 'x')
  assert.equal(cats.find(c => c.id === 'work')?.title, 'Job')
  assert.equal(saved().futureKey, 1)
  assert.equal(editCategories({ op: 'create', id: 'home' }).ok, false)
  assert.equal(editCategories({ op: 'delete', id: 'other' }).ok, false)
  assert.equal(editCategories({ op: 'nope' }).ok, false)
})

test('editCategories keeps hand-edited entries that are not objects in their place, and adds no fields to the others', () => {
  isolatedHome()
  seed({
    language: 'en',
    categories: [{ id: 'work' }, null, { id: 'home', title: 'Home' }, 'lane', { title: 'No id' }, { id: 'other' }],
  })
  assert.deepEqual(editCategories({ op: 'update', id: 'home', color: 'red' }), { ok: true })
  assert.deepEqual(saved().categories, [
    { id: 'work' },
    null,
    { id: 'home', title: 'Home', color: 'red' },
    'lane',
    { title: 'No id' },
    { id: 'other' },
  ])
  // Every object is a lane and sorts as upstream's do (one without an id after those named).
  assert.deepEqual(editCategories({ op: 'order', ids: ['other', 'home'] }), { ok: true })
  assert.deepEqual(saved().categories, [
    { id: 'other' },
    null,
    { id: 'home', title: 'Home', color: 'red' },
    'lane',
    { id: 'work' },
    { title: 'No id' },
  ])
  assert.deepEqual(editCategories({ op: 'create', id: 'acme', title: 'Acme' }), { ok: true })
  assert.deepEqual(editCategories({ op: 'delete', id: 'work' }), { ok: true })
  assert.deepEqual(saved().categories, [
    { id: 'acme', title: 'Acme', color: 'blue', paths: [] },
    { id: 'other' },
    null,
    { id: 'home', title: 'Home', color: 'red' },
    'lane',
    { title: 'No id' },
  ])
  // The board's lanes are the objects among them.
  assert.deepEqual(
    loadConfig().categories.map(c => c.title),
    ['Acme', 'Other', 'Home', 'No id'],
  )
})

test('editCategories edits a hand-edited lane whose id is no string as upstream does', () => {
  isolatedHome()
  seed({ language: 'en', categories: [{ id: 7, title: 'Seven', paths: ['C:\\seven'] }, { id: 'other' }] })
  // The page sends the lane's id as the board gave it.
  assert.deepEqual(editCategories({ op: 'update', id: 7, title: 'Sieben' }), { ok: true })
  assert.deepEqual(editCategories({ op: 'order', ids: ['other', 7] }), { ok: true })
  assert.deepEqual(saved().categories, [{ id: 'other' }, { id: 7, title: 'Sieben', paths: ['C:\\seven'] }])
  assert.equal(editCategories({ op: 'update', id: '7', title: 'x' }).ok, false)
  assert.deepEqual(editCategories({ op: 'delete', id: 7 }), { ok: true })
  assert.deepEqual(saved().categories, [{ id: 'other' }])
})

test('with no lane in the file the editor works on the default lanes the board shows, as upstream', () => {
  // Upstream: a file without lanes shows the defaults, and an edit writes them with the change.
  isolatedHome()
  seed({ language: 'en' })
  assert.deepEqual(editCategories({ op: 'update', id: 'work', title: 'Job' }), { ok: true })
  assert.deepEqual(saved().categories, [
    { id: 'work', color: 'cyan', paths: [], title: 'Job' },
    { id: 'personal', color: 'green', paths: [] },
    { id: 'other', color: 'gray', paths: [] },
  ])
})

test('with only entries the board cannot make a lane of, the editor works on the defaults it shows, those kept after', () => {
  isolatedHome()
  seed({ language: 'en', categories: [null, 'lane'] })
  assert.deepEqual(
    loadConfig().categories.map(c => c.id),
    ['work', 'personal', 'other'],
  )
  assert.deepEqual(editCategories({ op: 'update', id: 'work', title: 'Job' }), { ok: true })
  assert.deepEqual(editCategories({ op: 'create', id: 'acme', title: 'Acme' }), { ok: true })
  assert.deepEqual(saved().categories, [
    { id: 'work', color: 'cyan', paths: [], title: 'Job' },
    { id: 'personal', color: 'green', paths: [] },
    { id: 'acme', title: 'Acme', color: 'blue', paths: [] },
    { id: 'other', color: 'gray', paths: [] },
    null,
    'lane',
  ])
  // The lanes on screen stay; the new one is among them.
  assert.deepEqual(
    loadConfig().categories.map(c => [c.id, c.title]),
    [
      ['work', 'Job'],
      ['personal', 'Personal'],
      ['acme', 'Acme'],
      ['other', 'Other'],
    ],
  )
})

test('category folders lose trailing slashes and backslashes and are de-duplicated', () => {
  isolatedHome()
  seed({ language: 'en', categories: [{ id: 'other', color: 'gray', paths: [] }] })
  assert.deepEqual(editCategories({ op: 'create', id: 'work', paths: ['C:\\work\\', 'C:\\work', '/home/x/'] }), {
    ok: true,
  })
  const cats = saved().categories as { id: string; paths: string[] }[]
  assert.deepEqual(cats.find(c => c.id === 'work')?.paths, ['C:\\work', '/home/x'])
})

test('deleting a category clears it from the cards that named it', () => {
  isolatedHome()
  seed({
    language: 'en',
    categories: [
      { id: 'work', color: 'blue', paths: [] },
      { id: 'other', color: 'gray', paths: [] },
    ],
  })
  writeCard('c1', { category: 'work', doing: 'x' })
  assert.deepEqual(editCategories({ op: 'delete', id: 'work' }), { ok: true })
  assert.equal(readCard('c1')?.category, undefined)
  assert.equal(readCard('c1')?.doing, 'x')
})

test('sub-lanes of a lane (#1251): made, changed and deleted; a deleted one leaves its cards in the lane', () => {
  isolatedHome()
  seed({
    language: 'en',
    categories: [
      { id: 'work', color: 'blue', paths: [] },
      { id: 'other', color: 'gray', paths: [] },
    ],
  })
  type Cat = { id: string; subLanes?: unknown }
  const subsOf = (): unknown => (saved().categories as Cat[]).find(c => c.id === 'work')?.subLanes
  assert.deepEqual(
    editCategories({ op: 'sub-create', id: 'work', sub: 'UI', title: 'Screens', color: 'red', paths: ['/w/ui'] }),
    { ok: true },
  )
  assert.deepEqual(editCategories({ op: 'sub-create', id: 'work', sub: 'api' }), { ok: true })
  assert.deepEqual(subsOf(), [
    { id: 'ui', title: 'Screens', color: 'red', paths: ['/w/ui'] },
    { id: 'api', title: 'api' },
  ])
  assert.equal(editCategories({ op: 'sub-create', id: 'work', sub: 'api' }).ok, false)
  assert.equal(editCategories({ op: 'sub-create', id: 'nope', sub: 'x' }).ok, false)
  assert.equal(editCategories({ op: 'sub-create', id: 'work', sub: 'bad/id' }).ok, false)
  assert.deepEqual(editCategories({ op: 'sub-update', id: 'work', sub: 'api', title: 'API', color: 'green' }), {
    ok: true,
  })
  assert.deepEqual(editCategories({ op: 'sub-update', id: 'work', sub: 'ui', paths: [] }), { ok: true })
  assert.equal(editCategories({ op: 'sub-update', id: 'work', sub: 'api', title: ' ' }).ok, false)
  assert.equal(editCategories({ op: 'sub-update', id: 'work', sub: 'gone', title: 'x' }).ok, false)
  assert.deepEqual(subsOf(), [
    { id: 'ui', title: 'Screens', color: 'red' },
    { id: 'api', title: 'API', color: 'green' },
  ])
  writeCard('c1', { category: 'work', subLane: 'ui', doing: 'x' })
  writeCard('c2', { category: 'other', subLane: 'ui' })
  assert.deepEqual(editCategories({ op: 'sub-delete', id: 'work', sub: 'ui' }), { ok: true })
  assert.equal(readCard('c1')?.category, 'work')
  assert.equal(readCard('c1')?.doing, 'x')
  assert.equal(readCard('c1')?.subLane, undefined)
  // Another lane's card of the same name stays as it is.
  assert.equal(readCard('c2')?.subLane, 'ui')
  // The last one gone, the lane is as it was before it had any.
  assert.deepEqual(editCategories({ op: 'sub-delete', id: 'work', sub: 'api' }), { ok: true })
  assert.equal(subsOf(), undefined)
})

test('deleting a lane takes the sub-lane off its cards too (#1251); a card without one gets nothing new', () => {
  isolatedHome()
  seed({
    language: 'en',
    categories: [
      { id: 'work', color: 'blue', paths: [], subLanes: [{ id: 'ui' }] },
      { id: 'other', color: 'gray', paths: [] },
    ],
  })
  writeCard('c1', { category: 'work', subLane: 'ui' })
  writeCard('c2', { category: 'work', doing: 'x' })
  assert.deepEqual(editCategories({ op: 'delete', id: 'work' }), { ok: true })
  assert.equal(readCard('c1')?.category, undefined)
  assert.equal(readCard('c1')?.subLane, undefined)
  assert.deepEqual(Object.keys(readCard('c2') ?? {}).sort(), ['doing', 'doingAt', 'key', 'updatedAt'])
})

/** A temp home with the default profile folder and two others (isolatedHome's, so no real one). */
function profileHome(): string {
  const home = join(isolatedHome(), 'home')
  for (const name of ['.claude', '.claude-gamedev']) {
    mkdirSync(join(home, name), { recursive: true })
    writeFileSync(join(home, name, 'settings.json'), '{}')
  }
  mkdirSync(join(home, '.claude-work', 'projects'), { recursive: true })
  return home
}
type SavedProfile = Record<string, unknown> & { id: string }
const savedProfiles = (): unknown[] => (Array.isArray(saved().profiles) ? (saved().profiles as unknown[]) : [])
const savedProfile = (id: string): SavedProfile | undefined =>
  savedProfiles().find((p): p is SavedProfile => isRecord(p) && p.id === id)
const savedIds = (): unknown[] => savedProfiles().map(p => (isRecord(p) ? p.id : p))
const ok = (r: EditResult) => expect(r).toEqual({ ok: true })

test('saveFoundProfiles adds the folders once, the inherited one shown, keeping the rest of the file', () => {
  const home = profileHome()
  // No config.json yet: the board's loadConfig makes it, this does not.
  expect(saveFoundProfiles(join(home, '.claude-work'), home)).toBe(false)
  expect(readdirSync(join(home, '..'))).not.toContain('config')
  const own = {
    id: 'default',
    title: 'Private',
    dir: join(home, '.claude'),
    color: 'indigo',
    hidden: false,
    mine: true,
  }
  seed({ language: 'ru', keep: 1, profiles: [own, 7] })
  expect(saveFoundProfiles(join(home, '.claude-work'), home)).toBe(true)
  expect(saved().language).toBe('ru')
  expect(saved().keep).toBe(1)
  expect(savedIds()).toEqual(['default', 'gamedev', 'work', 7])
  expect(savedProfile('default')).toEqual(own)
  expect(savedProfile('work')).toMatchObject({ title: 'Work', dir: join(home, '.claude-work'), hidden: false })
  expect(savedProfile('gamedev')).toMatchObject({ title: 'Gamedev', dir: join(home, '.claude-gamedev'), hidden: true })
  const before = readFileSync(configFile(), 'utf8')
  expect(saveFoundProfiles(join(home, '.claude-work'), home)).toBe(false)
  expect(readFileSync(configFile(), 'utf8')).toBe(before)
})

test('a profile listed with ~ is the folder found there: no second one added, the file keeps ~', () => {
  const home = profileHome()
  const work = { id: 'work', title: 'BluBanyan', dir: '~/.claude-work', color: 'teal', hidden: false }
  seed({ language: 'en', profiles: [work] })
  expect(saveFoundProfiles(join(home, '.claude-work'), home)).toBe(true)
  expect(savedIds()).toEqual(['work', 'default', 'gamedev'])
  expect(savedProfile('work')).toEqual(work)
  // What the board goes by is the folder itself, never a literal ~.
  const listed = loadProfiles({ home }).find(p => p.id === 'work')
  expect(listed?.dir).toBe(join(home, '.claude-work'))
  // Nothing more to add on the next start; an edit keeps the folder as typed.
  expect(saveFoundProfiles(join(home, '.claude-work'), home)).toBe(false)
  ok(editProfiles({ op: 'update', id: 'work', title: 'Work' }, { home }))
  expect(savedProfile('work')).toEqual({ ...work, title: 'Work' })
  expect(savedIds()).toEqual(['work', 'default', 'gamedev'])
})

test('a relative folder is never a profile: a listed one stays in the file as it is, the board’s own is not saved', () => {
  const home = profileHome()
  const relative = { id: 'acme', title: 'Acme', dir: 'acme', color: 'teal', hidden: false }
  seed({ language: 'en', profiles: [relative] })
  // The board's env names a relative folder: the folders found are saved, that one is not, nor shown.
  expect(saveFoundProfiles('work', home)).toBe(true)
  expect(savedProfiles()).toEqual([
    { id: 'default', title: 'Default', dir: join(home, '.claude'), color: 'indigo', hidden: false },
    { id: 'gamedev', title: 'Gamedev', dir: join(home, '.claude-gamedev'), color: 'teal', hidden: true },
    { id: 'work', title: 'Work', dir: join(home, '.claude-work'), color: 'pink', hidden: true },
    relative,
  ])
  expect(saveFoundProfiles('work', home)).toBe(false)
  expect(loadProfiles({ home, shownDir: 'work' }).map(p => [p.id, p.dir, p.hidden])).toEqual([
    ['default', join(home, '.claude'), false],
    ['gamedev', join(home, '.claude-gamedev'), true],
    ['work', join(home, '.claude-work'), true],
  ])
  useLanguage('en')
  expect(editProfiles({ op: 'update', id: 'acme', title: 'x' }, { home })).toEqual({
    ok: false,
    error: 'No profile “acme”',
  })
  ok(editProfiles({ op: 'update', id: 'gamedev', title: 'Games' }, { home }))
  expect(savedProfiles().at(-1)).toEqual(relative)
})

test('editProfiles renames, recolors, shows and hides by id, never changing id or folder', () => {
  const home = profileHome()
  useLanguage('en')
  seed({ language: 'en', futureKey: 1 })
  ok(editProfiles({ op: 'update', id: 'default', title: ' Private ', color: 'teal' }, { home }))
  expect(savedProfile('default')).toMatchObject({ id: 'default', title: 'Private', color: 'teal', hidden: false })
  expect(sameDir(String(savedProfile('default')?.dir), join(home, '.claude'))).toBe(true)
  expect(saved().futureKey).toBe(1)
  ok(editProfiles({ op: 'update', id: 'default', color: 'nope' }, { home }))
  expect(savedProfile('default')?.color).toBe('teal')
  expect(editProfiles({ op: 'update', id: 'default', hidden: true }, { home })).toEqual({
    ok: false,
    error: 'At least one profile stays shown',
  })
  expect(editProfiles({ op: 'update', id: 'nope', title: 'x' }, { home })).toEqual({
    ok: false,
    error: 'No profile “nope”',
  })
  expect(editProfiles({ op: 'update', id: 'default', title: '  ' }, { home })).toEqual({
    ok: false,
    error: 'A profile needs a name',
  })
  expect(savedProfile('default')?.title).toBe('Private')
  // Work shown, then the default hidden; a folder sent along changes nothing, nor a hidden that is no boolean.
  ok(editProfiles({ op: 'update', id: 'work', hidden: false, dir: join(home, 'x'), title: 'BluBanyan' }, { home }))
  ok(editProfiles({ op: 'update', id: 'default', hidden: true }, { home }))
  ok(editProfiles({ op: 'update', id: 'work', hidden: 'yes' }, { home }))
  expect(savedProfile('work')).toMatchObject({ id: 'work', title: 'BluBanyan', hidden: false })
  expect(sameDir(String(savedProfile('work')?.dir), join(home, '.claude-work'))).toBe(true)
  expect(savedProfile('default')?.hidden).toBe(true)
  expect(savedIds()).toEqual(['default', 'gamedev', 'work'])
  expect(editProfiles({ op: 'nope' }, { home }).ok).toBe(false)
})

test('editProfiles adds a folder somewhere else, ~ included; not twice, not one that is not there', () => {
  const home = profileHome()
  useLanguage('en')
  mkdirSync(join(home, 'elsewhere', 'acme'), { recursive: true })
  seed({ language: 'en' })
  ok(editProfiles({ op: 'add', dir: '~/elsewhere/acme' }, { home }))
  expect(savedProfile('acme')).toMatchObject({ id: 'acme', title: 'Acme', color: 'brown', hidden: false })
  expect(sameDir(String(savedProfile('acme')?.dir), join(home, 'elsewhere', 'acme'))).toBe(true)
  expect(editProfiles({ op: 'add', dir: join(home, 'elsewhere', 'acme') + sep }, { home })).toEqual({
    ok: false,
    error: `${join(home, 'elsewhere', 'acme')} is the profile Acme already`,
  })
  expect(editProfiles({ op: 'add', dir: join(home, 'gone') }, { home })).toEqual({
    ok: false,
    error: `There is no folder ${join(home, 'gone')}`,
  })
  // A file is no folder; nor is a folder named relative to wherever the board runs.
  const file = join(home, '.claude', 'settings.json')
  expect(editProfiles({ op: 'add', dir: file }, { home })).toEqual({ ok: false, error: `There is no folder ${file}` })
  expect(editProfiles({ op: 'add', dir: 'acme' }, { home })).toEqual({ ok: false, error: 'There is no folder acme' })
  expect(savedIds()).toEqual(['default', 'gamedev', 'work', 'acme'])
})

test('editProfiles adds none of the board’s own folders: state, config, one inside them, the tunnel key’s; what lies beside that key it does', () => {
  const home = profileHome()
  useLanguage('en')
  const beside = join(home, 'beside')
  const uploads = join(stateDir(), 'uploads')
  for (const dir of [uploads, configDir(), beside]) mkdirSync(dir, { recursive: true })
  seed({ language: 'en', tunnel: { key: join(home, 'id_board') } })
  for (const dir of [stateDir(), uploads, configDir(), home])
    expect([dir, editProfiles({ op: 'add', dir }, { home })]).toEqual([
      dir,
      { ok: false, error: `${dir} is one of the board’s own folders: a profile needs a folder of its own` },
    ])
  if (canSymlink) {
    symlinkSync(stateDir(), join(home, 'link'))
    expect(editProfiles({ op: 'add', dir: join(home, 'link') }, { home }).ok).toBe(false)
  }
  ok(editProfiles({ op: 'add', dir: beside }, { home }))
  expect(savedIds()).toEqual(['default', 'gamedev', 'work', 'beside'])
})

test('a profile edit writes back the file’s own entries: what it does not set stays as typed, and what is no profile stays', () => {
  const home = profileHome()
  const work = { id: 'work', dir: join(home, '.claude-work'), args: '--model sonnet', color: 'nope', note: 'mine' }
  const noProfiles = [{ title: 'No id', dir: join(home, 'x') }, null, { id: 'old' }, 'stray']
  seed({ language: 'en', profiles: [noProfiles[0], work, ...noProfiles.slice(1)] })
  ok(editProfiles({ op: 'update', id: 'work', hidden: false }, { home }))
  // The listed one keeps every field as typed (its args a string, its color unknown) and gets the
  // ones it had not (title) and the edit's own; the folders found come after it, then the rest as it was.
  expect(savedProfiles()).toEqual([
    { ...work, title: 'Work', hidden: false },
    { id: 'default', title: 'Default', dir: join(home, '.claude'), color: 'teal', hidden: false },
    { id: 'gamedev', title: 'Gamedev', dir: join(home, '.claude-gamedev'), color: 'pink', hidden: true },
    ...noProfiles,
  ])
  // A later write keeps them so.
  ok(editProfiles({ op: 'update', id: 'gamedev', title: 'Games' }, { home }))
  expect(savedProfile('work')).toEqual({ ...work, title: 'Work', hidden: false })
  expect(savedProfiles().slice(3)).toEqual(noProfiles)
  expect(savedProfile('gamedev')?.title).toBe('Games')
})

test('editProfiles sets a profile’s start command, clears it with "", and refuses a bad one, writing nothing', () => {
  const home = profileHome()
  useLanguage('en')
  seed({
    language: 'en',
    profiles: [{ id: 'work', dir: join(home, '.claude-work'), args: ['--model', 'sonnet'], note: 'mine' }],
  })
  ok(editProfiles({ op: 'update', id: 'work', command: ' cld-work ' }, { home }))
  expect(savedProfile('work')).toMatchObject({ command: 'cld-work', args: ['--model', 'sonnet'], note: 'mine' })
  ok(editProfiles({ op: 'update', id: 'work', command: ['cld-work', '--verbose'] }, { home }))
  expect(savedProfile('work')?.command).toEqual(['cld-work', '--verbose'])
  ok(editProfiles({ op: 'update', id: 'work', title: 'Job' }, { home }))
  expect(savedProfile('work')?.command).toEqual(['cld-work', '--verbose'])
  const before = readFileSync(configFile(), 'utf8')
  expect(editProfiles({ op: 'update', id: 'work', command: '-cld' }, { home })).toEqual({
    ok: false,
    error: 'A start command begins with a program, not “-cld”, which starts with a dash',
  })
  expect(editProfiles({ op: 'update', id: 'work', title: 'Other', command: "cld-work 'x'" }, { home })).toEqual({
    ok: false,
    error:
      'The start command’s argument "\'x\'" has a quote or a control character in it, which cannot be typed into a shell',
  })
  expect(editProfiles({ op: 'update', id: 'work', command: 'CLAUDE_CONFIG_DIR=~/.claude claude' }, { home })).toEqual({
    ok: false,
    error:
      'A start command can’t set environment variables (“CLAUDE_CONFIG_DIR=~/.claude”): the board sets CLAUDE_CONFIG_DIR for the profile itself. Put them in your alias',
  })
  expect(editProfiles({ op: 'update', id: 'work', command: 42 }, { home })).toEqual({
    ok: false,
    error:
      'A start command is a program, or a list of the program and its arguments: "cld-work" or ["cld-work", "--model", "opus"]',
  })
  useLanguage('ru')
  expect(editProfiles({ op: 'update', id: 'work', command: '-cld' }, { home })).toEqual({
    ok: false,
    error: 'Команда запуска начинается с программы, а не с «-cld»: здесь в начале дефис',
  })
  useLanguage('en')
  expect(readFileSync(configFile(), 'utf8')).toBe(before)
  for (const none of ['', '   ']) {
    ok(editProfiles({ op: 'update', id: 'work', command: none }, { home }))
    expect('command' in (savedProfile('work') ?? {})).toBe(false)
  }
  expect(savedProfile('work')).toMatchObject({ title: 'Job', args: ['--model', 'sonnet'], note: 'mine' })
})

test('a lane’s usual profile: set, cleared, a bad id ignored', () => {
  isolatedHome()
  seed({ language: 'en', categories: [{ id: 'acme', color: 'blue', paths: [] }, { id: 'other' }] })
  const acme = () => (saved().categories as Record<string, unknown>[]).find(c => c.id === 'acme')
  ok(editCategories({ op: 'update', id: 'acme', profile: 'work' }))
  expect(acme()?.profile).toBe('work')
  expect(loadConfig().categories.find(c => c.id === 'acme')?.profile).toBe('work')
  ok(editCategories({ op: 'update', id: 'acme', profile: 'Bad Id' }))
  ok(editCategories({ op: 'update', id: 'acme', profile: 7 }))
  expect(acme()?.profile).toBe('work')
  ok(editCategories({ op: 'update', id: 'acme', profile: '' }))
  expect(acme()).toEqual({ id: 'acme', color: 'blue', paths: [] })
})

test("editTunnel sets the tunnel's fields given, keeping the others, a hand-written note and the file's other keys", () => {
  isolatedHome()
  seed({ language: 'en', futureKey: 1, tunnel: { on: true, user: 'boardtunnel', sshPort: 2222, note: 'mine' } })
  expect(editTunnel({ host: 'ssh.example.com' })).toEqual({ ok: true })
  expect(saved()).toEqual({
    language: 'en',
    futureKey: 1,
    tunnel: { on: true, user: 'boardtunnel', sshPort: 2222, note: 'mine', host: 'ssh.example.com' },
  })
  expect(editTunnel({ domain: 'board.example.com', port: 12500 })).toEqual({ ok: true })
  expect(saved().tunnel).toEqual({
    on: true,
    user: 'boardtunnel',
    sshPort: 2222,
    note: 'mine',
    host: 'ssh.example.com',
    domain: 'board.example.com',
    port: 12500,
  })
})

test('editTunnel: a null or empty value removes the field (its default then), a field not given stays', () => {
  isolatedHome()
  seed({ language: 'en', tunnel: { host: 'h', user: 'u', socket: '/srv/x/b.sock', port: 12500, note: 'mine' } })
  expect(editTunnel({ socket: '', port: null, user: undefined })).toEqual({ ok: true })
  expect(saved().tunnel).toEqual({ host: 'h', user: 'u', note: 'mine' })
})

test('editTunnel and setTunnelOn make the tunnel object where there is none, or none that is an object', () => {
  isolatedHome()
  seed({ language: 'en', tunnel: 'on' })
  expect(editTunnel({ host: 'ssh.example.com' })).toEqual({ ok: true })
  expect(saved()).toEqual({ language: 'en', tunnel: { host: 'ssh.example.com' } })
  isolatedHome()
  seed({ language: 'en' })
  expect(setTunnelOn(true)).toEqual({ ok: true })
  expect(saved()).toEqual({ language: 'en', tunnel: { on: true } })
})

test('setTunnelOn turns the tunnel on and off, keeping its other fields and the file', () => {
  isolatedHome()
  seed({ language: 'en', futureKey: 1, tunnel: { host: 'ssh.example.com', user: 'boardtunnel', note: 'mine' } })
  expect(setTunnelOn(true)).toEqual({ ok: true })
  expect(saved()).toEqual({
    language: 'en',
    futureKey: 1,
    tunnel: { host: 'ssh.example.com', user: 'boardtunnel', note: 'mine', on: true },
  })
  expect(setTunnelOn(false)).toEqual({ ok: true })
  expect(saved().tunnel).toEqual({ host: 'ssh.example.com', user: 'boardtunnel', note: 'mine', on: false })
})

test('projects added to a lane: each one it has not got, neither listed nor retired, case and spaces aside', () => {
  isolatedHome()
  seed({
    language: 'en',
    time: { zone: 'America/New_York', clients: { a: { projects: ['Support'], retired: ['Old'] }, any: {} } },
  })
  assert.deepEqual(addTimeProjects('a', ['support ', 'old', 'Audit', 'audit', ' Calls ']), { ok: true })
  const time = saved().time as { clients: Record<string, Record<string, unknown>> }
  assert.deepEqual(time.clients.a, { projects: ['Support', 'Audit', 'Calls'], retired: ['Old'] })
  addTimeProjects('any', ['X'])
  assert.deepEqual(time.clients.any, (saved().time as typeof time).clients.any, 'a lane that takes any stays so')
})

const CONFIG_WRITER = fileURLToPath(new URL('../support/config-writer.ts', import.meta.url))

test('two writers of config.json at once: one waits for the other’s lock, so neither loses what the other added', async () => {
  isolatedHome()
  seed({ language: 'en', time: { zone: 'America/New_York', clients: { a: { projects: ['A'] } } } })
  // another writer is mid-way: it holds the file's lock, and read the file before its change
  const lock = `${configFile()}.lock`
  mkdirSync(lock)
  const read = saved()
  const child = Bun.spawn([process.execPath, CONFIG_WRITER, 'a', 'B'], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  })
  const reader = child.stdout.getReader()
  let said = ''
  while (!said.includes('ready')) {
    const { value, done } = await reader.read()
    if (done) break
    said += new TextDecoder().decode(value)
  }
  // time enough for a writer that does not wait to have written and gone
  const early = await Promise.race([child.exited.then(() => true), Bun.sleep(400).then(() => false)])
  const projectsOf = (c: Record<string, unknown>) =>
    ((c.time as Record<string, unknown>).clients as Record<string, { projects: string[] }>).a?.projects ?? []
  projectsOf(read).push('C')
  writeFileSync(configFile(), JSON.stringify(read))
  rmdirSync(lock)
  await child.exited
  assert.equal(early, false, 'the second writer waited for the lock')
  assert.deepEqual(projectsOf(saved()), ['A', 'C', 'B'])
})

test('a writer that stopped holding the lock: a moment ago, an edit is refused in words and the file stays; past 30 s, it is taken over', () => {
  isolatedHome()
  // The lock stays held: what counts is the refusal in words, not the 2 s each edit waits first.
  process.env.BOARD_LOCK_TIMEOUT_MS = '300'
  onTestFinished(() => {
    delete process.env.BOARD_LOCK_TIMEOUT_MS
  })
  seed({ language: 'en', keep: 1 })
  const lock = `${configFile()}.lock`
  // stopped a moment ago (killed mid-write): the edit waits for it, then says so
  mkdirSync(lock)
  const before = readFileSync(configFile(), 'utf8')
  const r = editSettings({ language: 'ru' })
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /config\.json is being changed by another process/)
  assert.equal(readFileSync(configFile(), 'utf8'), before)
  assert.deepEqual(addTimeProjects('a', ['X']).ok, false, 'the import’s projects: refused, not thrown')
  // stopped long ago: its lock is taken over, the edit goes through and leaves no lock behind
  const old = new Date(Date.now() - 31_000)
  utimesSync(lock, old, old)
  assert.deepEqual(editSettings({ language: 'ru' }), { ok: true })
  assert.deepEqual([saved().language, saved().keep], ['ru', 1])
  assert.equal(existsSync(lock), false)
})

test('a config folder with spaces in its path (a Windows user name, say): edits and their lock work there', () => {
  const dir = isolatedHome()
  process.env.APPDATA = join(dir, 'App Data', 'Roaming Folder')
  seed({ language: 'en', time: { zone: 'America/New_York', clients: { a: { projects: ['A'] } } } })
  assert.ok(configFile().includes(' '))
  assert.deepEqual(editSettings({ language: 'ru' }), { ok: true })
  assert.deepEqual(addTimeProjects('a', ['B']), { ok: true })
  assert.deepEqual(
    [
      saved().language,
      ((saved().time as Record<string, unknown>).clients as Record<string, { projects: string[] }>).a?.projects,
    ],
    ['ru', ['A', 'B']],
  )
  assert.equal(existsSync(`${configFile()}.lock`), false)
})

test('a config.json that does not read as JSON is never replaced by the defaults: an edit is refused in words, the file as it was', () => {
  isolatedHome()
  seed({ language: 'en', time: { zone: 'America/New_York' } })
  const broken = `${readFileSync(configFile(), 'utf8').slice(0, -1)},}`
  writeFileSync(configFile(), broken)
  const r = editSettings({ language: 'ru' })
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /does not read as JSON/)
  assert.equal(addTimeProjects('a', ['X']).ok, false)
  assert.equal(readFileSync(configFile(), 'utf8'), broken)
})

test('a busy lock in a writer that answers for itself: the takeover says it in words, the found profiles wait for the next start, a new drop key keeps the old one', async () => {
  isolatedHome()
  seed({
    language: 'en',
    backup: { server: { host: 'example.org', port: 22, admin: { user: 'me', key: '' }, set: 'x' } },
  })
  const key = dropKey()
  mkdirSync(join(key, '..'), { recursive: true })
  writeFileSync(key, 'old key')
  mkdirSync(`${configFile()}.lock`)
  const taken = takeOverWake({ enabled: true })
  assert.equal(taken.ok, false)
  assert.match((taken as { error: string }).error, /config\.json is being changed by another process/)
  assert.equal(saveFoundProfiles(join(process.env.HOME as string, '.claude')), false)
  // the server stays set for the key it has: nothing goes while config.json cannot be changed
  const fresh = await newDropKey()
  assert.equal(fresh.ok, false)
  assert.equal(readFileSync(key, 'utf8'), 'old key')
  assert.equal(((saved().backup as Record<string, unknown>).server as Record<string, unknown>).set, 'x')
}, 15_000)

test('every config.json writer refuses a broken or non-object file with the parse failure, keeps it byte for byte, and writes defaults when missing', async () => {
  const home = profileHome()
  useLanguage('en')

  const writers = (backupDir: string): Array<[string, () => EditResult]> => [
    ['setRemoteOn', () => setRemoteOn(true)],
    ['setRemoteOwnerAdmin', () => setRemoteOwnerAdmin(true)],
    ['setPwaOn', () => setPwaOn(true)],
    ['editTunnel', () => editTunnel({ host: 'ssh.example.com' })],
    ['editTunnelAdmin', () => editTunnelAdmin({ user: 'admin' })],
    [
      'setTunnelSetup',
      () => setTunnelSetup({ case: '2', address: 'https://board.example.com', at: '2026-11-28T00:00:00.000Z' }),
    ],
    ['setTunnelOn', () => setTunnelOn(true)],
    ['editSettings', () => editSettings({ language: 'ru' })],
    ['editMokupilot', () => editMokupilot({ mode: 'local' })],
    ['editPresence', () => editPresence({ on: true, mode: 'auto' })],
    ['editTodos', () => editTodos({ mode: 'agents' })],
    ['editThreads', () => editThreads({ mode: 'agents' })],
    ['editFeatures', () => editFeatures({ watches: true })],
    ['editAutoUpdate', () => editAutoUpdate({ on: true })],
    ['editHousekeeping', () => editHousekeeping({ memory: { on: true } })],
    ['joinTeam', () => joinTeam({ hub: 'ws://127.0.0.1:7443', name: 'me' })],
    ['leaveTeam', () => leaveTeam()],
    ['editTeamServices', () => editTeamServices(() => ({ ok: true, services: [] }))],
    ['editBackup', () => editBackup({ folder: backupDir })],
    ['addTimeProjects', () => addTimeProjects('a', ['X'])],
    ['editWake', () => editWake({ on: true })],
    ['takeOverWake', () => takeOverWake({ enabled: true })],
    ['editCategories', () => editCategories({ op: 'create', id: 'acme', title: 'Acme' })],
    ['editProfiles', () => editProfiles({ op: 'update', id: 'default', title: 'Mine' }, { home })],
    [
      'editNodes',
      () =>
        editNodes(n => {
          n.x = 1
          return true
        }),
    ],
    [
      'editNodesAdding',
      () =>
        editNodesAdding(n => {
          n.x = 1
          return true
        }),
    ],
    ['editNodeSlice', () => editNodeSlice(r => ({ ...r, node: { id: 'n1', port: 1 } }))],
    ['editCalendarSettings', () => editCalendarSettings({ op: 'on', on: true })],
  ]

  // 1. Broken JSON and non-object JSON: every writer refuses with the parse error and leaves the file byte for byte.
  for (const [label, broken, errPattern] of [
    ['syntax error', '{"language": "en",', /JSON Parse error|Unexpected/],
    ['array root', '[1, 2, 3]', /JSON root must be an object/],
    ['string root', '"hello"', /JSON root must be an object/],
  ] as const) {
    const backupDir = join(home, 'backup')
    mkdirSync(backupDir, { recursive: true })
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(configFile(), broken)
    for (const [name, run] of writers(backupDir)) {
      const r = run()
      assert.equal(r.ok, false, `${label}: ${name} must refuse`)
      const err = r.ok ? '' : r.error
      assert.match(err, /does not read as JSON/, `${label}: ${name} error`)
      assert.match(err, errPattern, `${label}: ${name} parse failure`)
      assert.equal(readFileSync(configFile(), 'utf8'), broken, `${label}: ${name} left file untouched`)
    }
    assert.equal(saveFoundProfiles(join(home, '.claude'), home), false, `${label}: saveFoundProfiles`)
    assert.equal(readFileSync(configFile(), 'utf8'), broken)
    const loaded = loadConfig()
    assert.ok(loaded.categories.length > 0)
    assert.equal(readFileSync(configFile(), 'utf8'), broken)

    const tc = timeConfig({ zone: 'UTC' })
    assert.ok(tc)
    let called = false
    assert.throws(
      () =>
        withNewProject(
          tc,
          c => {
            called = true
            return c
          },
          () => ({
            id: 'e1',
            client: 'a',
            project: 'NewP',
            description: '',
            tags: [],
            start: '2026-11-28T00:00:00.000Z',
            stop: '2026-11-28T00:01:00.000Z',
            date: '2026-11-28',
            by: 'user',
            at: 0,
            changed: 0,
            changedBy: 'user',
            rev: 1,
          }),
        ),
      (e: unknown) => e instanceof TimeError && /does not read as JSON/.test(e.message) && errPattern.test(e.message),
    )
    assert.equal(called, false)
    assert.equal(readFileSync(configFile(), 'utf8'), broken)
  }

  // 2. Missing config.json: creating writers seed DEFAULT_CONFIG + their change.
  for (const [name, check] of [
    [
      'setRemoteOn',
      () => {
        assert.deepEqual(setRemoteOn(true), { ok: true })
        assert.deepEqual(saved().remote, { on: true })
      },
    ],
    [
      'joinTeam',
      () => {
        assert.deepEqual(joinTeam({ hub: 'ws://127.0.0.1:7443', name: 'me' }), { ok: true })
        assert.deepEqual(saved().team, { hub: 'ws://127.0.0.1:7443', name: 'me' })
      },
    ],
    [
      'editWake',
      () => {
        assert.deepEqual(editWake({ on: true }), { ok: true })
        assert.deepEqual(saved().wake, { enabled: true })
      },
    ],
    [
      'editCalendarSettings',
      () => {
        assert.deepEqual(editCalendarSettings({ op: 'on', on: true }), { ok: true })
        assert.equal((saved().calendar as Record<string, unknown>).on, true)
      },
    ],
  ] as const) {
    isolatedHome()
    check()
    assert.ok(Array.isArray(saved().categories), `${name} wrote default categories`)
  }

  // 3. Valid config.json: edits succeed and keep unrelated keys.
  isolatedHome()
  seed({ language: 'en', keepMe: 42 })
  assert.deepEqual(setRemoteOn(true), { ok: true })
  assert.deepEqual(joinTeam({ hub: 'ws://127.0.0.1:7443', name: 'me' }), { ok: true })
  assert.deepEqual(editWake({ on: true }), { ok: true })
  assert.equal(saved().keepMe, 42)
  assert.deepEqual(saved().team, { hub: 'ws://127.0.0.1:7443', name: 'me' })
  assert.deepEqual(leaveTeam(), { ok: true })
  assert.equal('team' in saved(), false)
  assert.equal(saved().keepMe, 42)
})

const CLI_ENTRY = fileURLToPath(new URL('../../src/entrypoints/cli.ts', import.meta.url))

test('CLI and web routes surface the parse failure and leave broken config.json byte for byte', async () => {
  isolatedHome()
  useLanguage('en')
  const broken = '{"language":"en",'
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(configFile(), broken)

  // CLI: board remote on & board tunnel off refuse non-zero with the parse failure.
  for (const args of [
    ['remote', 'on'],
    ['tunnel', 'off'],
  ]) {
    const res = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], {
      env: { ...process.env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const out = `${new TextDecoder().decode(res.stdout)}\n${new TextDecoder().decode(res.stderr)}`
    assert.notEqual(res.exitCode, 0, `board ${args.join(' ')} must fail`)
    assert.match(out, /does not read as JSON/)
    assert.match(out, /JSON Parse error|Unexpected/)
    assert.equal(readFileSync(configFile(), 'utf8'), broken)
  }

  // Web routes: POST /api/settings and POST /api/wake answer 409 with the parse failure.
  const wake = createWakeControl({ cfg: loadConfig(), starter: () => {} })
  try {
    const routes = [settingsRoute(), ...wakeRoutes(wake)]
    const state: GuardState = { port: 12399, token: 't', stale: () => false }
    for (const [path, payload] of [
      ['/api/settings', { language: 'ru' }],
      ['/api/wake', { op: 'on' }],
    ] as const) {
      const req = new Request(`http://127.0.0.1:12399${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify(payload),
      })
      const res = await dispatch(routes, req, new URL(req.url), path, state)
      assert.equal(res.status, 409)
      const body = (await res.json()) as { ok: boolean; error?: string }
      assert.equal(body.ok, false)
      assert.match(body.error ?? '', /does not read as JSON/)
      assert.match(body.error ?? '', /JSON Parse error|Unexpected/)
      assert.equal(readFileSync(configFile(), 'utf8'), broken)
    }
  } finally {
    wake.stop()
  }
})

test('the first part enables parts once, only on success and only when allowed', () => {
  isolatedHome()
  const categories = [{ id: 'a' }, { id: 'b' }]
  const create = { op: 'sub-create', id: 'a', sub: 'first' }
  for (const subLanes of [false, { on: false }]) {
    seed({ categories, subLanes })
    assert.equal(editCategories(create).ok, false)
    assert.deepEqual(saved(), { categories, subLanes })
  }
  seed({ categories })
  assert.equal(editCategories({ ...create, sub: 'a/b' }).ok, false)
  assert.equal(saved().subLanes, undefined)
  assert.equal(editCategories(create).ok, true)
  assert.equal(saved().subLanes, true)
  assert.equal(editCategories({ ...create, op: 'sub-delete' }).ok, true)
  assert.equal(saved().subLanes, true)
  // The CLI on a node can already have parts enabled through its main board.
  seed({ categories, node: { id: 'node' } })
  assert.equal(editCategories(create).ok, true)
  assert.equal(saved().subLanes, undefined)
})

test('part moves preserve the whole entry and reject stale or foreign targets', () => {
  isolatedHome()
  const part = { id: 'one', paths: ['/a/one'], laneMaster: { master: 'key' }, color: 'blue' }
  const categories = [
    { id: 'a', subLanes: [part, { id: 'two' }] },
    { id: 'b', subLanes: [{ id: 'three' }] },
  ]
  seed({ categories, subLanes: { on: true } })
  const move = { op: 'sub-move', id: 'a', sub: 'one', before: null }
  for (const before of ['one', 'three', 'b/three', 'gone', undefined])
    assert.equal(editCategories({ ...move, before }).ok, false)
  assert.deepEqual(saved().categories, categories)
  assert.equal(editCategories(move).ok, true)
  assert.deepEqual(saved().categories, [{ id: 'a', subLanes: [{ id: 'two' }, part] }, categories[1]])
  assert.equal(editCategories({ ...move, before: 'two' }).ok, true)
  assert.deepEqual(saved(), { categories, subLanes: { on: true } })
})
