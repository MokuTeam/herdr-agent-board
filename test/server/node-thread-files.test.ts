// `board thread show` file caching by SHA-256 across paired nodes (#1035).
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cli, S1, S2, setupMesh } from '../support/send-files-mesh.ts'

test('thread files posted on Node 1 are readable from Node 2 and cached by SHA-256', async () => {
  const { node1, node2, node2Uploads } = await setupMesh()
  const made = await cli(node1.box, ['thread', 'new', '--session', S1, 'Cross-node files'])
  expect(made.code, made.stderr).toBe(0)
  const report = join(node1.box.dir, 'report.md')
  writeFileSync(report, '# Shared report\n\nfrom node 1\n')
  const posted = await cli(node1.box, ['thread', 'post', '--session', S1, 'atlas-1', '--file', report, 'here it is'])
  expect(posted.code, posted.stderr).toBe(0)

  const showJson = await cli(node2.box, ['thread', 'show', '--session', S2, 'atlas-1', '--json'])
  expect(showJson.code, showJson.stderr).toBe(0)
  const shown = JSON.parse(showJson.stdout) as { entries: { files?: { name: string; path: string }[] }[] }
  const threadFile = shown.entries.flatMap(e => e.files ?? []).find(f => f.name === 'report.md')
  expect(threadFile).toBeDefined()
  expect(threadFile?.path.startsWith(node2Uploads)).toBe(true)
  expect(readFileSync(threadFile?.path as string, 'utf8')).toBe('# Shared report\n\nfrom node 1\n')

  // Second show hits master's in-memory cache with zero /api/upload calls to Node 2.
  const n2BeforeSecond = node2.proxy.received.length
  const showText = await cli(node2.box, ['thread', 'show', '--session', S2, 'atlas-1'])
  expect(showText.code, showText.stderr).toBe(0)
  expect(showText.stdout).toContain(threadFile?.path as string)
  expect(node2.proxy.received.slice(n2BeforeSecond).some(r => r.request === 'POST /api/upload')).toBe(false)
}, 60_000)
