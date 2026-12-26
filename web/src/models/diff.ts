// Git output for the quick look's Changes view: `git status --porcelain=v1` (core/git-status.ts) and
// a unified `git diff` read into files, lines and counts. Used by the page and by the tests.
import { parseStatus, type StatusCode, type StatusEntry, unquote } from '../../../src/core/git-status.ts'

export { parseStatus, type StatusCode, type StatusEntry }

export interface DiffLine {
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'note'
  old: number | null
  new: number | null
  text: string
}

export interface FileDiff {
  path: string
  from: string | null
  binary: boolean
  added: number
  removed: number
  lines: DiffLine[]
}

export interface ChangedFile extends StatusEntry {
  diff: FileDiff | null
}

/**
 * A unified diff to [{ path, from, binary, added, removed, lines }]; a line is
 * { kind: hunk | add | del | ctx | note, old, new, text } with the line numbers on each side.
 */
export function parseDiff(text: unknown): FileDiff[] {
  const files: FileDiff[] = []
  let f: FileDiff | null = null
  let o = 0
  let n = 0
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line)
      f = {
        path: m ? unquote(`"${m[2]}"`) : line.slice(11),
        from: null,
        binary: false,
        added: 0,
        removed: 0,
        lines: [],
      }
      if (m && m[1] !== m[2]) f.from = unquote(`"${m[1]}"`)
      files.push(f)
      continue
    }
    if (!f) continue
    if (line.startsWith('Binary files')) {
      f.binary = true
      continue
    }
    if (
      !f.lines.length &&
      /^(index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to)/.test(
        line,
      )
    )
      continue
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hunk) {
      o = Number(hunk[1])
      n = Number(hunk[2])
      f.lines.push({ kind: 'hunk', old: null, new: null, text: line })
    } else if (line.startsWith('+')) {
      f.lines.push({ kind: 'add', old: null, new: n++, text: line.slice(1) })
      f.added++
    } else if (line.startsWith('-')) {
      f.lines.push({ kind: 'del', old: o++, new: null, text: line.slice(1) })
      f.removed++
    } else if (line.startsWith(' ')) {
      f.lines.push({ kind: 'ctx', old: o++, new: n++, text: line.slice(1) })
    } else if (line.startsWith('\\')) {
      f.lines.push({ kind: 'note', old: null, new: null, text: line })
    }
  }
  return files
}

/** Status and diff together: every changed file once, in status order, with its diff when there is one. */
export function changedFiles(status: unknown, diff: unknown): ChangedFile[] {
  const blocks = new Map(parseDiff(diff).map(f => [f.path, f]))
  const out: ChangedFile[] = parseStatus(status).map(s => ({ ...s, diff: blocks.get(s.path) ?? null }))
  for (const [path, block] of blocks)
    if (!out.some(f => f.path === path)) out.push({ path, from: block.from, code: 'M', diff: block })
  return out
}
