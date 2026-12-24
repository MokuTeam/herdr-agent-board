// Git's `status --porcelain=v1` read into files: for the Changes view (web/src/models/diff.ts) and
// for the changes shown through the tunnel (adapters/git.ts).

/** A file's state: modified, added, deleted, renamed, unmerged, or untracked (`??`). */
export type StatusCode = 'M' | 'A' | 'D' | 'R' | 'U' | '??'

export interface StatusEntry {
  path: string
  from: string | null
  code: StatusCode
}

const STATUS: Record<string, StatusCode> = { M: 'M', T: 'M', A: 'A', D: 'D', R: 'R', C: 'A', U: 'U' }

/** Porcelain v1 lines to [{ path, from, code }]; code is M, A, D, R, U or ?? (untracked). */
export function parseStatus(text: unknown): StatusEntry[] {
  const out: StatusEntry[] = []
  for (const line of String(text ?? '').split('\n')) {
    if (line.length < 4) continue
    const xy = line.slice(0, 2)
    let path = line.slice(3)
    let from: string | null = null
    // only a rename or a copy names two files; a name with spaces is quoted, one holding ' -> ' too
    const two = /[RC]/.test(xy) ? /^("(?:[^"\\]|\\.)*"|.+?) -> (.+)$/.exec(path) : null
    if (two) {
      from = unquote(two[1] ?? '')
      path = two[2] ?? ''
    }
    path = unquote(path)
    const code: StatusCode =
      xy === '??'
        ? '??'
        : xy.includes('U') || xy === 'AA' || xy === 'DD'
          ? 'U'
          : (STATUS[xy[0] ?? ''] ?? STATUS[xy[1] ?? ''] ?? 'M')
    out.push({ path, from, code })
  }
  return out
}

const ESCAPED: Record<string, number> = { n: 10, t: 9, '"': 34, '\\': 92 }

/** Git quotes paths with unusual characters: "a\tb.txt", octal escapes for UTF-8 bytes. */
export function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p
  const bytes: number[] = []
  const s = p.slice(1, -1)
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      bytes.push(...new TextEncoder().encode(s[i]))
      continue
    }
    const next = s[++i] ?? ''
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(s.slice(i, i + 3), 8))
      i += 2
    } else bytes.push(ESCAPED[next] ?? next.charCodeAt(0))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
