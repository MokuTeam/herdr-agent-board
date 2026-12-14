// json-store.ts writes a file whole and hands it to the disk before it takes its name (#1232): a
// power cut or a crash of the system can keep a rename and lose data that was never synced, which
// left the laptop node's masters.json as 226 bytes of zeros. A cache written with sync off is not
// waited on.
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createFile, isRecord, replaceFile, updateJson } from '../../src/adapters/json-store.ts'

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'json-store-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** What reaches the disk, in order: each fsync, rename and link by the name it gives. */
function watchDisk(): string[] {
  const steps: string[] = []
  const realFsync = fs.fsyncSync
  const realRename = fs.renameSync
  const realLink = fs.linkSync
  const fsync = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    steps.push('fsync')
    realFsync(fd)
  })
  const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    steps.push(`rename ${basename(String(to))}`)
    realRename(from, to)
  })
  const link = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    steps.push(`link ${basename(String(to))}`)
    realLink(from, to)
  })
  onTestFinished(() => {
    fsync.mockRestore()
    rename.mockRestore()
    link.mockRestore()
  })
  return steps
}

// After the name: the folder too, on POSIX only (Windows opens no folder).
const folderToo = process.platform === 'win32' ? [] : ['fsync']

test('replaceFile, updateJson and createFile hand the file to the disk before it takes its name', () => {
  const dir = folder()
  const steps = watchDisk()
  replaceFile(join(dir, 'a.json'), '{"a":1}')
  expect(steps.splice(0)).toEqual(['fsync', 'rename a.json', ...folderToo])
  updateJson(join(dir, 'b.json'), () => ({ b: 1 }), isRecord)
  expect(steps.splice(0)).toEqual(['fsync', 'rename b.json', ...folderToo])
  expect(createFile(join(dir, 'c.json'), '{"c":1}')).toBe(true)
  expect(steps.splice(0)).toEqual(['fsync', 'link c.json', ...folderToo])
  expect(createFile(join(dir, 'c.json'), '{"c":2}')).toBe(false)
  for (const [name, text] of Object.entries({ 'a.json': '{"a":1}', 'b.json': '{"b":1}', 'c.json': '{"c":1}' }))
    expect(readFileSync(join(dir, name), 'utf8')).toBe(text)
})

test('sync off (a cache whose loss costs nothing): whole by a rename, never waited on to the disk', () => {
  const dir = folder()
  const steps = watchDisk()
  replaceFile(join(dir, 'a.json'), '{"a":1}', undefined, undefined, false)
  updateJson(join(dir, 'b.json'), () => ({ b: 1 }), isRecord, { sync: false })
  expect(steps).toEqual(['rename a.json', 'rename b.json'])
  expect(readFileSync(join(dir, 'a.json'), 'utf8')).toBe('{"a":1}')
  expect(readFileSync(join(dir, 'b.json'), 'utf8')).toBe('{"b":1}')
})
