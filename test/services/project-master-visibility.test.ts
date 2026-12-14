import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { getArchived, updateArchived } from '../../src/adapters/archive-store.ts'
import { readCard, rewriteCard, writeCard } from '../../src/adapters/cards.ts'
import { wakeCodexFile } from '../../src/adapters/wake-files.ts'
import { planSend, targetsOf } from '../../src/core/agent-send.ts'
import { tidyList } from '../../src/core/archive.ts'
import { movedCard } from '../../src/core/card-chain.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { wake } from '../../src/services/actions.ts'
import { askArchive, closeDue, forgetArchived } from '../../src/services/archive.ts'
import { collect } from '../../src/services/board.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

test('a saved project master remains visible by SID and name after pane and sleeper loss', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const sid = '585ccda4-510b-40db-9a7f-c3b300237aec'
  const name = 'Example · project master'
  const worker = '585ccda4-510b-40db-9a7f-c3b300237aed'
  writeCard(sid, { teamMaster: true })
  writeCard(worker, { name, favorite: true })
  const deps = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  // No wake endpoint, no saved sleepers and no live herdr process.
  const snapshot = (panes: unknown[]) =>
    box.state({
      'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    })
  snapshot([
    {
      pane_id: 'p1',
      agent: 'codex',
      agent_session: { value: sid },
      agent_status: 'idle',
      cwd: box.dir,
      terminal_title_stripped: name,
    },
  ])
  expect((await collect(deps)).filter(item => item.key === sid)).toMatchObject([
    { session: sid, name, projectMaster: true },
  ])
  snapshot([{ pane_id: 'p1', agent: 'codex', agent_session: { value: sid }, terminal_title_stripped: 'w9:pDEMO' }])
  expect((await collect(deps)).find(item => item.key === sid)?.name).toBe(name)
  snapshot([])
  const restarted = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  const offline = await collect(restarted)
  expect(offline).toMatchObject([
    {
      session: sid,
      name,
      agent: 'codex',
      projectMaster: true,
      projectMasterOffline: true,
      pane: null,
      status: 'no-pane',
      sleeping: false,
    },
  ])
  const [item] = offline
  if (!item) throw new Error('missing saved master')
  expect(await wake(restarted, item)).toMatchObject({ ok: false })
  expect(
    planSend({
      targets: targetsOf(offline),
      to: sid,
      message: 'Example message',
      from: { key: worker, name: 'Worker', device: null },
      own: '',
      now: Date.now(),
    }),
  ).toMatchObject({ error: expect.stringContaining('cannot be woken') })

  const wakeFile = wakeCodexFile()
  mkdirSync(dirname(wakeFile), { recursive: true })
  writeFileSync(
    wakeFile,
    JSON.stringify({
      [sid]: { session: sid, pane: 'p1', name, cwd: box.dir, argv: ['codex'], slept_at: Date.now() },
    }),
  )
  const afterRestart = defaultDeps({ ...DEFAULT_CONFIG, wake: false, wakeUrl: null })
  const recovered = await collect(afterRestart)
  expect(recovered).toMatchObject([{ key: sid, name, status: 'sleeping', sleeping: true }])
  expect(recovered[0]).not.toHaveProperty('projectMasterOffline')
  writeFileSync(wakeFile, '{}')
  expect(
    planSend({
      targets: targetsOf(recovered),
      to: sid,
      message: 'Example message',
      from: { key: worker, name: 'Worker', device: null },
      own: '',
      now: Date.now(),
    }),
  ).toHaveProperty('entry')

  expect(tidyList([{ ...item, column: 'idle' }], 0)).toEqual([])
  expect(await askArchive(restarted, item, { grace: 0 })).toMatchObject({
    ok: false,
    why: 'archive.why.projectMaster',
  })

  const next = '585ccda4-510b-40db-9a7f-c3b300237aee'
  const original = readCard(sid)
  if (!original) throw new Error('missing master card')
  rewriteCard(next, () =>
    movedCard(original, null, {
      from: sid,
      to: next,
      source: { provider: 'codex' },
      target: { provider: 'claude' },
      at: Date.now(),
    }),
  )
  // Even if a rekey stops before removing its source file, the committed chain identifies its head.
  expect((await collect(restarted)).map(row => [row.key, row.agent, row.name])).toEqual([[next, 'claude', name]])
  writeCard(next, { teamMaster: '' })
  expect(await collect(restarted)).toEqual([])
  expect(box.calls().filter(call => call[1] !== 'snapshot')).toEqual([])
})

test('masters without explicit names save readable herdr titles and ignore stale transfer cards', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const project = '585ccda4-510b-40db-9a7f-c3b300237af0'
  const pilot = '585ccda4-510b-40db-9a7f-c3b300237af1'
  const remote = `@server-1:${project}`
  const snapshot = (panes: unknown[]) =>
    box.state({ 'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } } })
  writeCard(project, { teamMaster: true })
  writeCard(pilot, { teamMaster: true })
  snapshot(
    [
      [project, 'project'],
      [pilot, 'pilot'],
    ].map(([sid, name], i) => ({
      pane_id: `p${i + 1}`,
      agent: 'codex',
      agent_session: { value: sid },
      terminal_title_stripped: name,
    })),
  )
  const deps = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  const names = [
    expect.objectContaining({ key: project, name: 'project' }),
    expect.objectContaining({ key: pilot, name: 'pilot' }),
  ]
  expect(await collect(deps)).toEqual(expect.arrayContaining(names))
  snapshot([])
  const restarted = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  expect(await collect(restarted)).toEqual(expect.arrayContaining(names))

  // The pane snapshot has no source pane while a confirmed remote move records its destination.
  const afterMove = await collect({
    ...restarted,
    wake: {
      ...restarted.wake,
      sleepers: async () => {
        writeCard(project, { moved: { to: 'server-1', at: Date.now() } })
        writeCard(remote, { teamMaster: true, name: 'project' })
        return [{ session: project, agent: 'codex', name: 'project', cwd: box.dir }]
      },
    },
  })
  expect(afterMove).toMatchObject([{ key: pilot, name: 'pilot', status: 'no-pane', sleeping: false }])
  expect(await collect(restarted)).toMatchObject([{ key: pilot, status: 'no-pane' }])
})

test('a queued archive rechecks role, while a favorite worker can still be archived and removed', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const deps = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  const now = Date.now()
  const master = '491d769a-b5d7-4205-aba3-3bb5f7bc708b'
  const worker = '491d769a-b5d7-4205-aba3-3bb5f7bc708c'
  for (const key of [master, worker]) {
    writeCard(key, { name: 'Example · project master', favorite: true })
    updateArchived(key, () => ({
      key,
      session: key,
      name: 'Example',
      autoName: '',
      category: 'work',
      cwd: box.dir,
      workspace: '',
      workspaceId: '',
      pane: '',
      tab: '',
      note: '',
      title: '',
      sleeping: true,
      activity: 0,
      archivedAt: now,
      closeAt: now,
      by: 'user',
      state: 'closing',
      held: [],
      agent: 'agy',
    }))
  }
  writeCard(master, { teamMaster: true })
  expect(await closeDue(deps)).toEqual({ closed: 1, kept: 1 })
  expect(getArchived(master)).toBeNull()
  expect(getArchived(worker)?.state).toBe('archived')
  expect(forgetArchived(master)).toEqual({ ok: false, projectMaster: true })
  expect(forgetArchived(worker)).toMatchObject({ ok: true })
  expect(readCard(master)?.teamMaster).toBe(true)
  expect(readCard(worker)).toBeNull()
  expect(box.calls()).toEqual([])
})

test('#1265 + #1248: a spawned master keeps its native name offline and honors a manual rename', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const sid = '585ccda4-510b-40db-9a7f-c3b300237aec'
  writeCard(sid, { teamMaster: true, spawnName: 'Helper' })
  const deps = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  const pane = { pane_id: 'w1:p1', agent: 'agy', agent_session: { value: sid }, agent_status: 'idle', name: 'helper-2' }
  const snapshot = (panes: unknown[]) =>
    box.state({ 'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } } })
  snapshot([pane])
  expect(await collect(deps)).toMatchObject([{ key: sid, name: 'Helper', projectMaster: true }])
  const title = 'Проект · новое имя 50%'
  const agy = { ...deps.agy, sessionNativeTitle: () => title }
  const live = await collect({ ...deps, agy })
  expect(live).toMatchObject([{ key: sid, name: title, projectMaster: true }])
  expect(live[0]).not.toHaveProperty('nativeName')
  expect(live[0]).not.toHaveProperty('herdrName')
  snapshot([])
  const restarted = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
  expect(await collect(restarted)).toMatchObject([{ key: sid, name: title, projectMasterOffline: true }])
  writeCard(sid, { name: 'Pinned' })
  expect(await collect(restarted)).toMatchObject([{ key: sid, name: 'Pinned', projectMasterOffline: true }])
  snapshot([pane])
  expect(await collect({ ...deps, agy })).toMatchObject([{ key: sid, name: 'Pinned', projectMaster: true }])
})
