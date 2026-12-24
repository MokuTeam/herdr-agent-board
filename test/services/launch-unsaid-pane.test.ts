// A launcher of one's own (launch.command without {sessionId}) says its pane only at the end. Until then
// the board has no pane for the start, and a session the owner starts by hand in the same folder is not
// taken for it (#1580): nothing the board does to a start reaches that session's tab. The launch
// pipeline runs in this process against a sandbox's fake herdr.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Item } from '../../src/core/types.ts'
import { enterSandbox, sandbox, until } from '../support/sandbox.ts'
import { trustScreen } from '../support/trust-screen.ts'

const OWNERS = '01a1e9a1-0037-7510-b480-5ee1c3f01e5b'

/** A start whose launcher runs `script`, once the board has seen the owner's session beside it twice. */
async function startBeside(script: string, timeoutSec = 60) {
  const box = await sandbox()
  const dir = join(box.dir, 'Gamma')
  mkdirSync(dir)
  const go = join(box.dir, 'go')
  const launcher = join(box.dir, 'launcher.ts')
  const wait = `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(20)`
  writeFileSync(launcher, `${wait}\n${script}\n`)
  const pane = { pane_id: 'wA:p7', tab_id: 'wA:t7', workspace_id: 'wA', agent: 'claude', agent_status: 'blocked' }
  const workspaces = [{ workspace_id: 'wA', label: 'Alpha' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces } } },
    'workspace list': { result: { workspaces } },
    'pane get': { result: { pane } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'blocked' } } },
    'agent list': { result: { agents: [] } },
    // The owner's session asks to trust that folder too.
    'pane read': { text: trustScreen(dir, { selected: 'yes' }) },
    'pane send-keys': { result: null },
    'tab close': { result: null },
  })
  enterSandbox(box, { BOARD_TEST_PACE: '0.02', CLAUDE_CODE_SESSION_ID: '' })
  const home = box.env.HOME ?? ''
  mkdirSync(join(home, '.claude'), { recursive: true })
  // Loaded after the env is the sandbox's: herdr's binary is read once.
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { mergeProfiles, profileSet } = await import('../../src/core/profiles.ts')
  const command = [process.execPath, launcher, '{name}']
  const cfg = normalizeConfig({ categories: [], wakeUrl: null, launch: { command, timeoutSec } })
  const profiles = profileSet(mergeProfiles([], [], home).list, join(home, '.claude'))
  const deps = { cfg, profiles: () => profiles, log: () => {} } as unknown as Parameters<
    typeof createLaunches
  >[0]['deps']
  const launches = createLaunches({ deps })
  const r = await launches.start({ name: 'Gamma job', cwd: dir, workspace: { id: 'wA', label: 'Alpha' }, message: '' })
  if (!r.ok) throw new Error(JSON.stringify(r))
  await until(() => launches.list()[0]?.step === 'command')
  const owners = { key: OWNERS, session: OWNERS, pane: 'wA:p7', agent: 'claude', workspace: 'Alpha', cwd: dir }
  const seen = [{ ...owners, name: 'gamma', category: 'other' } as unknown as Item]
  for (const _ of [1, 2]) launches.observe(seen)
  return {
    launches,
    id: r.id,
    go: () => writeFileSync(go, ''),
    ended: async () => {
      await until(() => ['failed', 'trust'].includes(launches.list()[0]?.state ?? ''), 20_000)
      return launches.list()[0]
    },
    /** What went to herdr that closes a tab or a pane, or types into one. */
    touched: () => box.calls().filter(c => ['close', 'send-keys', 'prompt', 'run'].includes(c[1] ?? '')),
  }
}

test('cancelled while its launcher runs: no tab is closed', async () => {
  const s = await startBeside('')
  expect(await s.launches.cancel(s.id)).toEqual({ ok: true })
  expect(s.touched()).toEqual([])
  expect(s.launches.list()).toEqual([])
}, 40_000)

test('its launcher runs out of time: it failed, and there is no pane to go to or tab to close', async () => {
  const s = await startBeside('', 2)
  expect(await s.ended()).toMatchObject({ state: 'failed', kind: 'timeout', pane: null, key: null })
  expect(await s.launches.closeTab(s.id)).toMatchObject({ ok: false })
  expect(s.touched()).toEqual([])
}, 40_000)

test('its launcher gives up at the folder-trust dialog and names no pane: the same dialog of the owner’s session is not the start’s', async () => {
  const s = await startBeside("console.error('Claude waits for a dialog (folder trust?)')\nprocess.exit(1)")
  s.go()
  expect(await s.ended()).toMatchObject({ state: 'failed', kind: 'dialog', pane: null, key: null })
  expect(await s.launches.trust(s.id)).toMatchObject({ ok: false })
  expect(await s.launches.closeTab(s.id)).toMatchObject({ ok: false })
  expect(s.touched()).toEqual([])
}, 40_000)
