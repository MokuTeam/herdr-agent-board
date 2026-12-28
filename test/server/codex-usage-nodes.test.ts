// The board's Codex usage when a node has the Codex sessions (#1710, server/board-state.ts), in a process
// of its own on a sandbox with a fake herdr.
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, sandbox } from '../support/sandbox.ts'

const src = join(root, 'src').replaceAll('\\', '/')
const SCRIPT = `
import { normalizeConfig } from '${src}/core/categories.ts'
import { defaultDeps } from '${src}/services/deps.ts'
import { createBoardState } from '${src}/server/board-state.ts'

const cfg = normalizeConfig({ language: 'en', wakeUrl: null, categories: [{ id: 'other', title: 'Other', color: 'gray' }] })
const launches = { decorate: i => i, list: () => [], shown: () => [], took: () => false, observe: () => {} }
const deps = { ...defaultDeps(cfg), log: () => {} }
const reading = (used, age) => ({
  profile: 'default', observedAt: Date.now() - age * 60_000, stale: false,
  windows: [{ minutes: 10080, usedPercentage: used, resetsAt: null }],
})
const device = (id, codexLimits, more = {}) => ({ id, status: { profiles: [], ...(codexLimits && { codexLimits }) }, ...more })
const board = devices => createBoardState({
  deps, launches, version: () => 'v1', push: () => {}, agyLimits: () => undefined, claudeOnPath: () => false,
  ...(devices && { nodes: () => ({ part: () => ({ items: [], launches: [], schedules: [], devices }), find: () => undefined }) }),
})
const boards = {
  alone: board(),
  older: board([device('laptop')]),
  node: board([device('laptop', [reading(12, 1)])]),
  two: board([device('laptop', [reading(12, 9)]), device('server-1', [reading(34, 1)])]),
  removed: board([device('laptop', [reading(12, 1)], { revoked: true })]),
  away: board([device('laptop', [reading(12, 45)])]),
}
const out = {}
for (const [name, b] of Object.entries(boards)) {
  await b.refresh()
  const p = JSON.parse(b.payload())
  out[name] = 'codexLimits' in p ? p.codexLimits.map(r => [r.profile, r.windows[0].usedPercentage, r.stale]) : null
}
console.log(JSON.stringify(out))
process.exit(0)
`

test("a node's Codex usage is on the master's board, the freshest of them; an older or removed node adds none", async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  const script = join(box.dir, 'codex-usage-nodes.ts')
  writeFileSync(script, SCRIPT)
  const proc = Bun.spawn([process.execPath, script], { cwd: root, env: box.env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  expect([await proc.exited, err]).toEqual([0, ''])
  expect(JSON.parse(out.trim().split('\n').at(-1) ?? 'null')).toEqual({
    alone: null,
    older: null,
    node: [['default', 12, false]],
    two: [['default', 34, false]],
    removed: null,
    away: [['default', 12, true]],
  })
}, 30_000)
