// The images an agy conversation keeps in files (#1475), read for a move (core/session-log-agy.ts
// importAgy). agy 1.6.4 writes an image a tool read into brain/<conversation>/.tempmediaStorage, one it made
// itself into the brain folder of the conversation that asked for it (a helper's into its parent's), and
// only the path into the step.
//
// The path is a stored conversation's word, so it is data: a step could name any file of the user's. Only a
// plain file inside agy's own brain folder is opened, by its real path too, so no symlink leads out of it;
// a path elsewhere is refused by its text alone, before the disk or a Windows share is asked. What is read
// is an image by its own bytes, and no larger than the limits.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { imageMime } from '../core/image-size.ts'
import type { LostImageWhy, ReadAgyImage } from '../core/session-log-agy.ts'

/**
 * How large one image and all images read for a move may be, in bytes. In base64, as Claude's API takes them,
 * one stays under its strictest limit (5 MB, on Amazon Bedrock) and all together take 16 MB of a request that
 * is sent again with every turn. The largest seen in 384 conversations: 1.4 MB one, 7.2 MB all of one.
 */
export const AGY_IMAGE_LIMITS = { one: 3_750_000, all: 12_000_000 }

/** POSIX: no link followed at the end of the path, no wait on a FIFO. Windows has neither flag. */
const NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/** The path a step names, from a file URL or as it is; null for anything else. */
function pathOf(uri: string): string | null {
  if (!uri.startsWith('file:')) return isAbsolute(uri) ? uri : null
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

const inside = (dir: string, path: string): boolean => {
  const below = relative(dir, path)
  return below !== '' && below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below)
}

/** Reads the images of one move out of the brain folder of the agy home `root`. */
export function agyImageReader(root: string, limits = AGY_IMAGE_LIMITS): ReadAgyImage {
  const brain = join(root, 'brain')
  let left = limits.all
  return ({ uri, size }) => {
    const path = pathOf(uri)
    if (!path || !inside(brain, path)) return 'place'
    try {
      const seen = lstatSync(path, { bigint: true })
      const real = realpathSync.native(path)
      if (!seen.isFile() || !inside(realpathSync.native(brain), real)) return 'place'
      const fd = openSync(real, constants.O_RDONLY | NO_FOLLOW)
      try {
        const held = fstatSync(fd, { bigint: true })
        if (!held.isFile() || held.dev !== seen.dev || held.ino !== seen.ino) return 'place'
        const length = Number(held.size)
        if (size !== null && length !== size) return 'size'
        if (length > limits.one) return 'large'
        if (length > left) return 'total'
        const bytes = new Uint8Array(length)
        let got = 0
        while (got < length) {
          const n = readSync(fd, bytes, got, length - got, got)
          if (!n) return 'size'
          got += n
        }
        const mime = imageMime(bytes)
        if (!mime) return 'notImage'
        left -= length
        return { mime, bytes }
      } finally {
        closeSync(fd)
      }
    } catch (err) {
      return failed((err as { code?: unknown }).code)
    }
  }
}

const failed = (code: unknown): LostImageWhy =>
  code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : code === 'ELOOP' || code === 'EMLINK' ? 'place' : 'unread'
