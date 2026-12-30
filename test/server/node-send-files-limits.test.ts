// Same-device bypass, 30 MB limits, 25-file slot fallback, and long-message refusal for `board send --file` (#1035).
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cli, M1, M2, readSchedule, S1, S1B, S2, setupMesh, uploadedPathsFromText } from '../support/send-files-mesh.ts'

test('same-device sends transfer no bytes and allow >30 MB files and symlinks', async () => {
  const { pair, node1, node1Uploads, masterUploads } = await setupMesh()
  const bigSame = join(node1.box.dir, 'big-local.bin')
  const symDir = join(node1.box.dir, 'sym-dir')
  mkdirSync(symDir, { recursive: true })
  writeFileSync(bigSame, Buffer.alloc(31 << 20))
  writeFileSync(join(symDir, 'real.txt'), 'ok')
  symlinkSync(join(symDir, 'real.txt'), join(symDir, 'link.txt'))

  const n1ReqBefore = node1.proxy.received.length
  const sendSameNode = await cli(node1.box, [
    'send',
    '--session',
    S1,
    'p1b',
    'same node',
    '--file',
    bigSame,
    '--file',
    symDir,
  ])
  expect(sendSameNode.code, sendSameNode.stderr).toBe(0)
  const n1After = node1.proxy.received.slice(n1ReqBefore)
  expect(n1After.some(r => r.request.includes('/file/'))).toBe(false)
  expect(n1After.some(r => r.request === 'POST /api/upload')).toBe(false)
  expect(existsSync(node1Uploads)).toBe(false)
  const entrySameNode = readSchedule(pair.master.box).find(
    e => e.key === `@${node1.id}:${S1B}` && e.text.startsWith('same node\n\nFiles:\n'),
  )
  expect(uploadedPathsFromText(entrySameNode?.text ?? '')).toEqual([bigSame, symDir])

  const mf = join(pair.master.box.dir, 'local-master.txt')
  writeFileSync(mf, 'master local')
  const masterBefore = existsSync(masterUploads) ? readdirSync(masterUploads, { recursive: true }).length : 0
  const sendSameMaster = await cli(pair.master.box, ['send', '--session', M1, 'm2', 'same master', '--file', mf])
  expect(sendSameMaster.code, sendSameMaster.stderr).toBe(0)
  expect(existsSync(masterUploads) ? readdirSync(masterUploads, { recursive: true }).length : 0).toBe(masterBefore)
  const entrySameMaster = readSchedule(pair.master.box).find(
    e => e.key === M2 && e.text.startsWith('same master\n\nFile:\n'),
  )
  expect(uploadedPathsFromText(entrySameMaster?.text ?? '')).toEqual([mf])
}, 60_000)

test('cross-device sends over 30 MB are refused with nothing delivered', async () => {
  const { pair, node1, node2, node2Uploads } = await setupMesh()
  const big1 = join(node1.box.dir, 'big1.bin')
  const big2 = join(node1.box.dir, 'big2.bin')
  writeFileSync(big1, Buffer.alloc(16 << 20))
  writeFileSync(big2, Buffer.alloc(15 << 20))
  const n2ReqsBefore = node2.proxy.received.length
  const n2UploadsBefore = existsSync(node2Uploads) ? readdirSync(node2Uploads, { recursive: true }).length : 0
  const schedBefore = readSchedule(pair.master.box).length

  const bigNodeSend = await cli(node1.box, ['send', '--session', S1, 'p2', 'too huge', '--file', big1, '--file', big2])
  expect(bigNodeSend.code).not.toBe(0)
  expect(bigNodeSend.stderr).toContain('30 MB')
  expect(bigNodeSend.stderr).toContain('git or a shared place')

  const mBig1 = join(pair.master.box.dir, 'mbig1.bin')
  const mBig2 = join(pair.master.box.dir, 'mbig2.bin')
  writeFileSync(mBig1, Buffer.alloc(16 << 20))
  writeFileSync(mBig2, Buffer.alloc(15 << 20))
  const bigMasterSend = await cli(pair.master.box, [
    'send',
    '--session',
    M1,
    'p2',
    'too huge master',
    '--file',
    mBig1,
    '--file',
    mBig2,
  ])
  expect(bigMasterSend.code).not.toBe(0)
  expect(bigMasterSend.stderr).toContain('30 MB')
  expect(bigMasterSend.stderr).toContain('git or a shared place')

  expect(node2.proxy.received.slice(n2ReqsBefore).some(r => r.request === 'POST /api/upload')).toBe(false)
  expect(existsSync(node2Uploads) ? readdirSync(node2Uploads, { recursive: true }).length : 0).toBe(n2UploadsBefore)
  expect(readSchedule(pair.master.box).length).toBe(schedBefore)
}, 60_000)

test('25 files fall back to the unpacked slot folder, and overlong messages refuse before delivery', async () => {
  const { pair, node1, node2, node2Uploads } = await setupMesh()
  const manyDir = join(node1.box.dir, 'many')
  mkdirSync(manyDir, { recursive: true })
  const args: string[] = []
  for (let i = 0; i < 25; i++) {
    const p = join(manyDir, `file-${String(i).padStart(2, '0')}-${'p'.repeat(40)}.txt`)
    writeFileSync(p, `payload-${i}`)
    args.push('--file', p)
  }

  const sent25 = await cli(node1.box, ['send', '--session', S1, 'p2', 'check all 25', ...args])
  expect(sent25.code, sent25.stderr).toBe(0)
  const entry25 = readSchedule(pair.master.box).find(
    e => e.key === `@${node2.id}:${S2}` && e.text.startsWith('check all 25\n\nFiles (25 in folder):\n'),
  )
  expect(entry25).toBeDefined()
  const slotPath = entry25?.text.split('\n').pop() ?? ''
  expect(slotPath.startsWith(node2Uploads)).toBe(true)
  expect(readdirSync(slotPath)).toHaveLength(25)

  // Messages leaving no room for paths fail before upload or schedule entry creation.
  const n2ReqsBefore = node2.proxy.received.length
  const n2UploadsBefore = readdirSync(node2Uploads, { recursive: true }).length
  const schedBefore = readSchedule(pair.master.box).length
  const longMsg = 'm'.repeat(1950)
  const oneFile = join(node1.box.dir, 'one.txt')
  writeFileSync(oneFile, 'small')

  const longNode = await cli(node1.box, ['send', '--session', S1, 'p2', longMsg, '--file', oneFile])
  expect(longNode.code).not.toBe(0)
  expect(longNode.stderr).toContain('leaves no room')

  const mOne = join(pair.master.box.dir, 'mone.txt')
  writeFileSync(mOne, 'small')
  const longMaster = await cli(pair.master.box, ['send', '--session', M1, 'p2', longMsg, '--file', mOne])
  expect(longMaster.code).not.toBe(0)
  expect(longMaster.stderr).toContain('leaves no room')

  expect(node2.proxy.received.slice(n2ReqsBefore).some(r => r.request === 'POST /api/upload')).toBe(false)
  expect(readdirSync(node2Uploads, { recursive: true }).length).toBe(n2UploadsBefore)
  expect(readSchedule(pair.master.box).length).toBe(schedBefore)
}, 60_000)

test('#1747 held same-node files survive a move without revealing their source path', async () => {
  const { pair, node1, masterUploads } = await setupMesh(true)
  const file = join(node1.box.dir, 'частное 100%.bin')
  const bytes = Buffer.from([0, 1, 255, 2, 0, 8])
  writeFileSync(file, bytes)
  const sent = await cli(node1.box, ['send', '--session', S1, 'p1b', 'one message', '--file', file])
  expect(sent.code, sent.stderr).toBe(0)
  expect(sent.stdout).toContain('Message held')
  renameSync(file, `${file}.moved`)
  const queued = readSchedule(pair.master.box).filter(e => e.key === `@${node1.id}:${S1B}`)
  expect(queued).toHaveLength(1)
  expect(queued[0]?.text).toBe('one message')
  expect(queued[0]?.attachments).toHaveLength(1)
  const stored = queued[0]?.attachments?.[0] ?? ''
  expect(stored.startsWith(masterUploads)).toBe(true)
  expect(readFileSync(stored)).toEqual(bytes)
}, 60000)
