// What this computer sees of the paths a case's top block names (core/work-cases.ts): a folder
// there or not, a pinned file there and when it last changed. Read at each payload, never stored,
// so a file that changed on disk shows its new time without anyone pinning it again.
import { statSync } from 'node:fs'
import { pinTargetKind } from '../core/work-cases.ts'

/** Whether `path` is a folder on this computer. */
export function isDirHere(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** A pinned local path now: whether it is there and when it changed. A link or a thread key says nothing. */
export function statPin(target: string): { exists?: boolean; mtime?: number } {
  if (pinTargetKind(target) !== 'path') return {}
  try {
    return { exists: true, mtime: Math.round(statSync(target).mtimeMs) }
  } catch {
    return { exists: false }
  }
}
