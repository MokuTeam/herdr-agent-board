// Cross-device file and folder delivery for `board send --file` and MCP `agents` op `send` (#1035).
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tool } from '../support/mcp-client.ts'
import { cli, M1, readSchedule, S1, S2, setupMesh, uploadedPathsFromText } from '../support/send-files-mesh.ts'

test('Node 1 -> Node 2 sends two files and a directory atomically via CLI and MCP', async () => {
  const { pair, node1, node2, node2Uploads } = await setupMesh()
  const f1 = join(node1.box.dir, 'alpha.txt')
  const f2 = join(node1.box.dir, 'beta.txt')
  const dir1 = join(node1.box.dir, 'bundle-dir')
  mkdirSync(join(dir1, 'nested'), { recursive: true })
  mkdirSync(join(dir1, 'empty-sub'), { recursive: true })
  writeFileSync(f1, 'alpha bytes')
  writeFileSync(f2, 'beta bytes')
  writeFileSync(join(dir1, 'nested', 'inner.txt'), 'inside folder')

  const n2Before = node2.proxy.received.length
  const send12 = await cli(node1.box, [
    'send',
    '--session',
    S1,
    'p2',
    'check these',
    '--file',
    f1,
    '--file',
    f2,
    '--file',
    dir1,
  ])
  expect(send12.code, send12.stderr).toBe(0)
  // Delivered in one single tar upload.
  const uploads12 = node2.proxy.received.slice(n2Before).filter(r => r.request === 'POST /api/upload')
  expect(uploads12).toHaveLength(1)
  expect(uploads12[0]?.headers['x-unpack']).toBe('tar')

  const entry12 = readSchedule(pair.master.box).find(
    e => e.key === `@${node2.id}:${S2}` && e.text.startsWith('check these\n\nFiles:\n'),
  )
  const paths12 = uploadedPathsFromText(entry12?.text ?? '')
  expect(paths12).toHaveLength(3)
  for (const p of paths12) expect(p.startsWith(node2Uploads)).toBe(true)
  expect(readFileSync(paths12[0] as string, 'utf8')).toBe('alpha bytes')
  expect(readFileSync(paths12[1] as string, 'utf8')).toBe('beta bytes')
  expect(basename(paths12[2] as string)).toBe('bundle-dir')
  expect(readFileSync(join(paths12[2] as string, 'nested', 'inner.txt'), 'utf8')).toBe('inside folder')
  expect(existsSync(join(paths12[2] as string, 'empty-sub'))).toBe(true)

  const mcpSend = await tool(
    node1.url,
    'agents',
    { op: 'send', to: 'p2', message: 'via mcp', files: [f1, dir1] },
    { 'x-board-pane': 'p1' },
  )
  expect(mcpSend.error, mcpSend.text).toBe(false)
  const entryMcp = readSchedule(pair.master.box).find(
    e => e.key === `@${node2.id}:${S2}` && e.text.startsWith('via mcp\n\nFiles:\n'),
  )
  const pathsMcp = uploadedPathsFromText(entryMcp?.text ?? '')
  expect(pathsMcp).toHaveLength(2)
  expect(readFileSync(pathsMcp[0] as string, 'utf8')).toBe('alpha bytes')
  expect(readFileSync(join(pathsMcp[1] as string, 'nested', 'inner.txt'), 'utf8')).toBe('inside folder')
}, 60_000)

test('Master -> Node 2 and Node 1 -> Master deliver files and directories to target uploads', async () => {
  const { pair, node1, node2, node2Uploads, masterUploads } = await setupMesh()
  const mf = join(pair.master.box.dir, 'from-master.txt')
  const mdir = join(pair.master.box.dir, 'master-dir')
  mkdirSync(mdir, { recursive: true })
  writeFileSync(mf, 'master file')
  writeFileSync(join(mdir, 'sub.txt'), 'master folder')

  const sendM2 = await cli(pair.master.box, [
    'send',
    '--session',
    M1,
    'p2',
    'from master',
    '--file',
    mf,
    '--file',
    mdir,
  ])
  expect(sendM2.code, sendM2.stderr).toBe(0)
  const entryM2 = readSchedule(pair.master.box).find(
    e => e.key === `@${node2.id}:${S2}` && e.text.startsWith('from master\n\nFiles:\n'),
  )
  const pathsM2 = uploadedPathsFromText(entryM2?.text ?? '')
  expect(pathsM2).toHaveLength(2)
  for (const p of pathsM2) expect(p.startsWith(node2Uploads)).toBe(true)
  expect(readFileSync(pathsM2[0] as string, 'utf8')).toBe('master file')
  expect(readFileSync(join(pathsM2[1] as string, 'sub.txt'), 'utf8')).toBe('master folder')

  const f1 = join(node1.box.dir, 'n1.txt')
  const d1 = join(node1.box.dir, 'n1-dir')
  mkdirSync(d1, { recursive: true })
  writeFileSync(f1, 'node1 file')
  writeFileSync(join(d1, 'item.txt'), 'node1 folder')
  const send1M = await cli(node1.box, ['send', '--session', S1, 'm1', 'to master', '--file', f1, '--file', d1])
  expect(send1M.code, send1M.stderr).toBe(0)
  const entry1M = readSchedule(pair.master.box).find(e => e.key === M1 && e.text.startsWith('to master\n\nFiles:\n'))
  const paths1M = uploadedPathsFromText(entry1M?.text ?? '')
  expect(paths1M).toHaveLength(2)
  for (const p of paths1M) expect(p.startsWith(masterUploads)).toBe(true)
  expect(readFileSync(paths1M[0] as string, 'utf8')).toBe('node1 file')
  expect(readFileSync(join(paths1M[1] as string, 'item.txt'), 'utf8')).toBe('node1 folder')
}, 60_000)
