// Only structured attachments reach here. Never discover a file by parsing a prompt.
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { oddWindowsPath, underFolder } from '../core/own-files.ts'
import type { Item } from '../core/types.ts'
import { MAX_UPLOAD } from '../core/upload-name.ts'
import { transcriptCwd } from './claude-home.ts'
import { realOrNearest } from './own-files.ts'
import { configDir, stateDir, uploadsDir } from './paths.ts'

const refuse = (): never => {
  throw new Error('attachment unavailable')
}
const real = realpathSync.native
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const boardFolder = (path: string) =>
  [stateDir(), configDir()].some(dir => underFolder(path, realOrNearest(dir), process.platform))

export async function launchFolder(item: Pick<Item, 'cwd' | 'transcript'>): Promise<string> {
  const cwd = await transcriptCwd(item.transcript, item.cwd)
  if (
    !isAbsolute(cwd) ||
    (process.platform === 'win32' && oddWindowsPath(cwd)) ||
    !lstatSync(cwd).isDirectory() ||
    boardFolder(real(cwd))
  )
    refuse()
  // A linked ancestor can redirect a previously valid launch path. macOS itself
  // aliases /var and /tmp under /private, including the system temporary folder.
  const full = resolve(cwd)
  const expected = process.platform === 'darwin' ? full.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : full
  if (relative(expected, real(cwd)) !== '') refuse()
  return cwd
}

// Check the opened file too, so replacing a parent between the path check and open cannot
// turn a permitted source into a different one. Reject hard links as well as symbolic ones.
export function readAttachment(path: string, root: string): Buffer {
  const full = resolve(path)
  if (process.platform === 'win32' && oddWindowsPath(full)) refuse()
  const rel = relative(root, full)
  if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..') refuse()
  const expected = join(real(root), rel)
  if (real(full) !== expected) refuse()
  const before = lstatSync(full)
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_UPLOAD) refuse()
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!same(before, fstatSync(fd)) || real(full) !== expected) refuse()
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) refuse()
      offset += n
    }
    if (fstatSync(fd).size !== before.size) refuse()
    return bytes
  } finally {
    closeSync(fd)
  }
}

/** A project-owned copy. A stable identity lets a queue retry or thread read reuse only identical bytes. */
export function incomingFile(cwd: string, name: string, bytes: Buffer, identity?: string): string {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name === '.gitignore' ||
    /[\\/:\p{Cc}]/u.test(name) ||
    /[. ]$/.test(name)
  )
    refuse()
  const dir = join(cwd, '.board-incoming')
  const expected = join(real(cwd), '.board-incoming')
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
  const check = () => {
    if (!lstatSync(dir).isDirectory() || real(dir) !== expected) refuse()
  }
  const write = (path: string, data: Buffer | string) => {
    check()
    const fd = openSync(path, 'wx', 0o600)
    try {
      check()
      const st = lstatSync(path)
      if (!st.isFile() || st.nlink !== 1 || !same(st, fstatSync(fd))) refuse()
      writeFileSync(fd, data)
    } finally {
      closeSync(fd)
    }
  }
  check()
  const ignore = join(dir, '.gitignore')
  const existing = lstatSync(ignore, { throwIfNoEntry: false })
  if (!existing) write(ignore, '*\n')
  else if (!existing.isFile() || existing.size > 16 || readAttachment(ignore, dir).toString().trim() !== '*') refuse()
  const tag = identity ? `${createHash('sha256').update(identity).digest('hex').slice(0, 16)}-` : ''
  for (let i = 1; i <= 100; i++) {
    const path = join(dir, tag + (i === 1 ? '' : `${i}-`) + name)
    check()
    const taken = lstatSync(path, { throwIfNoEntry: false })
    if (taken) {
      if (!taken.isFile() || taken.nlink !== 1) refuse()
      if (!identity || taken.size !== bytes.length || !readAttachment(path, dir).equals(bytes)) continue
    } else write(path, bytes)
    check()
    if (real(path) !== join(expected, basename(path)) || !lstatSync(path).isFile()) refuse()
    return path
  }
  return refuse()
}

// Keep a snapshot under the normal retention policy. A closed caller can supply a regular
// file in its own project, never a path into state (even when the project is its home).
export function stageFiles(files: readonly string[], project?: string): string[] {
  const slot = join(uploadsDir(), new Date().toISOString().slice(0, 10), randomUUID())
  let total = 0
  return files.map((file, i) => {
    const path = resolve(file)
    if (process.platform === 'win32' && oddWindowsPath(path)) refuse()
    if (project && (!underFolder(path, project, process.platform) || boardFolder(path) || boardFolder(real(path))))
      refuse()
    const bytes = project ? readAttachment(path, project) : readAttachment(path, dirname(path))
    total += bytes.length
    if (total > MAX_UPLOAD) refuse()
    const folder = join(slot, String(i))
    if (realOrNearest(folder) !== join(real(stateDir()), relative(stateDir(), folder))) refuse()
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const dest = join(folder, basename(path))
    writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 })
    return dest
  })
}

export function readUpload(file: string): Buffer {
  if (!underFolder(resolve(file), uploadsDir(), process.platform)) refuse()
  return readAttachment(file, stateDir())
}

export async function incomingUploads(item: Pick<Item, 'cwd' | 'transcript'>, files: string[], identity?: string) {
  const cwd = await launchFolder(item)
  return files.map(file => incomingFile(cwd, basename(file), readUpload(file), identity))
}
