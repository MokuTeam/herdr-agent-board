// Claude Code's per-session temp directories (<base>/claude-<uid>/<encoded cwd>/<session id>):
// resolves all candidate temp roots on Linux and macOS (board env, profile settings env, node env,
// ~/.cache/tmp, /tmp; Windows unchanged), removes a session's dir on archive, and scans for
// housekeeping sweeps.
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize, sep } from 'node:path'
import type { ClaudeTmpDirEntry } from '../core/housekeeping.ts'
import { projectFolderName, SESSION_ID } from '../core/resume.ts'
import type { Deps } from '../services/deps.ts'
import { isRecord } from './json-store.ts'
import { readAllNodeEnvFiles } from './node-env.ts'

const CLAUDE_ROOT_NAME = /^claude-\d+$/
const SCAN_YIELD_EVERY = 500

export type RemoveSessionTempResult = {
  removed: boolean
  removedProjectDir: boolean
  skipped?: 'platform' | 'invalid-id' | 'live' | 'not-found' | 'unsafe'
}

export interface ClaudeTmpScan {
  roots: string[]
  entries: ClaudeTmpDirEntry[]
  skippedReason?: 'unsupported-platform' | 'missing-root' | 'scan-failed'
}

const errorCode = (err: unknown): unknown => (err && typeof err === 'object' && 'code' in err ? err.code : undefined)
const isValidRoot = (root: string): boolean => isAbsolute(root) && CLAUDE_ROOT_NAME.test(basename(root))
const isValidProjectDir = (name: string): boolean =>
  name.startsWith('-') && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..'

function hasSessionId(set: ReadonlySet<string> | undefined, id: string): boolean {
  if (!set?.size) return false
  const low = id.toLowerCase()
  if (set.has(id) || set.has(low)) return true
  for (const s of set) if (s.toLowerCase() === low) return true
  return false
}

function safeSubdir(rootReal: string, dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false
  try {
    return realpathSync(dir).startsWith(`${rootReal}${sep}`)
  } catch {
    return false
  }
}

/**
 * Resolve all candidate Claude temp roots (`<base>/claude-<uid>`) on Linux and macOS:
 * board env (`CLAUDE_CODE_TMPDIR`, `TMPDIR`), profile `settings.local.json` / `settings.json` env,
 * node env files, `<home>/.cache/tmp` (#1050), and `/tmp`, deduplicated by path and realpath.
 * Returns `[]` on Windows or when uid cannot be determined.
 */
export function claudeTempRoots(opts?: {
  env?: NodeJS.ProcessEnv
  profileDirs?: readonly string[]
  nodeEnvVars?: readonly Readonly<Record<string, string>>[]
  home?: string
  uid?: number | null
  platform?: string
}): string[] {
  if ((opts?.platform ?? process.platform) === 'win32') return []
  const uid = opts?.uid !== undefined ? opts.uid : typeof process.getuid === 'function' ? process.getuid() : null
  if (uid === null || !Number.isInteger(uid) || uid < 0) return []

  const env = opts?.env ?? process.env
  const home = (opts?.home ?? env.HOME ?? '').trim() || homedir()
  const out: string[] = []
  const seenPaths = new Set<string>()
  const seenReal = new Set<string>()

  const addBase = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    let base = raw.trim()
    if (!base) return
    if (base === '~') base = home
    else if (base.startsWith('~/')) base = join(home, base.slice(2))
    if (!isAbsolute(base)) return
    const root = normalize(join(base, `claude-${uid}`))
    if (seenPaths.has(root)) return
    try {
      const real = realpathSync(root)
      if (seenReal.has(real)) return
      seenReal.add(real)
    } catch {}
    seenPaths.add(root)
    out.push(root)
  }

  addBase(env.CLAUDE_CODE_TMPDIR)
  addBase(env.TMPDIR)
  for (const dir of opts?.profileDirs ?? []) {
    for (const file of ['settings.local.json', 'settings.json']) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8').replace(/^\uFEFF/, ''))
        if (!isRecord(parsed) || !isRecord(parsed.env)) continue
        addBase(parsed.env.CLAUDE_CODE_TMPDIR)
        addBase(parsed.env.TMPDIR)
      } catch {}
    }
  }
  for (const vars of opts?.nodeEnvVars ?? []) {
    addBase(vars.CLAUDE_CODE_TMPDIR)
    addBase(vars.TMPDIR)
  }
  addBase(join(home, '.cache', 'tmp'))
  addBase('/tmp')
  return out
}

/** Resolve candidate Claude temp roots for a board's deps (all profile folders + node env files + process env). */
export function resolveClaudeTempRoots(
  deps: Partial<Pick<Deps, 'claude' | 'profiles'>>,
  opts?: { extraProfileDirs?: readonly string[]; platform?: string },
): string[] {
  const profileDirs = new Set<string>()
  try {
    if (deps.claude?.root) profileDirs.add(deps.claude.root)
  } catch {}
  try {
    for (const p of deps.profiles?.()?.list ?? []) if (p.dir) profileDirs.add(p.dir)
  } catch {}
  for (const d of opts?.extraProfileDirs ?? []) if (d) profileDirs.add(d)
  let nodeEnvVars: Readonly<Record<string, string>>[] = []
  try {
    nodeEnvVars = readAllNodeEnvFiles().map(f => f.vars)
  } catch {}
  return claudeTempRoots({
    profileDirs: [...profileDirs],
    nodeEnvVars,
    ...(opts?.platform !== undefined && { platform: opts.platform }),
  })
}

function verifySessionsReadable(root: string | undefined): boolean {
  if (!root) return true
  const dir = join(root, 'sessions')
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch (err) {
    return errorCode(err) === 'ENOENT'
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    try {
      accessSync(join(dir, file), constants.R_OK)
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') return false
    }
  }
  return true
}

/**
 * Collect lowercased session ids of currently alive Claude processes across all configured profiles.
 * Returns `null` (fail closed) if reading any live session registry fails (except ENOENT).
 */
export function liveClaudeSessions(deps: Partial<Pick<Deps, 'claude' | 'homes' | 'profiles'>>): Set<string> | null {
  const live = new Set<string>()
  const collect = (map: Map<string, unknown> | undefined): void => {
    if (!map) return
    for (const id of map.keys()) if (id) live.add(id.toLowerCase())
  }
  try {
    if (deps.claude) {
      if (!verifySessionsReadable(deps.claude.root)) return null
      collect(deps.claude.liveSessions())
    }
    for (const p of deps.profiles?.()?.list ?? []) {
      const home = deps.homes?.forDir?.(p.dir)
      if (!home) continue
      if (!verifySessionsReadable(home.root ?? p.dir)) return null
      collect(home.liveSessions())
    }
    return live
  } catch {
    return null
  }
}

function validatedRoot(root: string): { ok: true; real: string } | { ok: false; skipped: 'not-found' | 'unsafe' } {
  if (!isValidRoot(root)) return { ok: false, skipped: 'unsafe' }
  const st = lstatSync(root, { throwIfNoEntry: false })
  if (!st) return { ok: false, skipped: 'not-found' }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, skipped: 'unsafe' }
  try {
    return { ok: true, real: realpathSync(root) }
  } catch {
    return { ok: false, skipped: 'unsafe' }
  }
}

function removeCheckedEntry(root: string, rootReal: string, project: string, id: string): RemoveSessionTempResult {
  if (!isValidProjectDir(project)) return { removed: false, removedProjectDir: false, skipped: 'unsafe' }
  const projectDir = join(root, project)
  const sessionDir = join(projectDir, id)
  if (!lstatSync(sessionDir, { throwIfNoEntry: false }))
    return { removed: false, removedProjectDir: false, skipped: 'not-found' }
  if (!safeSubdir(rootReal, projectDir) || !safeSubdir(rootReal, sessionDir))
    return { removed: false, removedProjectDir: false, skipped: 'unsafe' }

  rmSync(sessionDir, { recursive: true, force: true })
  let removedProjectDir = false
  try {
    rmdirSync(projectDir)
    removedProjectDir = true
  } catch {}
  return { removed: true, removedProjectDir }
}

function validateTarget(
  sessionId: string,
  liveSessions?: ReadonlySet<string>,
  platform: string = process.platform,
): 'platform' | 'invalid-id' | 'live' | null {
  if (platform === 'win32') return 'platform'
  if (!SESSION_ID.test(sessionId)) return 'invalid-id'
  if (hasSessionId(liveSessions, sessionId)) return 'live'
  return null
}

/**
 * Remove one specific `<root>/<project>/<sessionId>` directory (and `<root>/<project>` if left empty).
 * Validates root name, project folder name, UUID session id, symlink safety, and live-session guard.
 */
export function removeClaudeTempEntry(opts: {
  root: string
  project: string
  sessionId: string
  liveSessions?: ReadonlySet<string>
  platform?: string
}): RemoveSessionTempResult {
  const denied = validateTarget(opts.sessionId, opts.liveSessions, opts.platform)
  if (denied) return { removed: false, removedProjectDir: false, skipped: denied }
  const r = validatedRoot(opts.root)
  if (!r.ok) return { removed: false, removedProjectDir: false, skipped: r.skipped }
  return removeCheckedEntry(opts.root, r.real, opts.project, opts.sessionId)
}

/**
 * Remove temp dirs for `sessionId` across all candidate roots (`roots`, else `claudeTempRoots()`).
 * Checks `<root>/<projectFolderName(cwd)>/<sessionId>` first in each root, then scans direct `-*` dirs.
 */
export function removeSessionTempDir(opts: {
  sessionId: string
  cwd?: string
  liveSessions?: ReadonlySet<string>
  roots?: readonly string[]
  platform?: string
}): RemoveSessionTempResult {
  const platform = opts.platform ?? process.platform
  const denied = validateTarget(opts.sessionId, opts.liveSessions, platform)
  if (denied) return { removed: false, removedProjectDir: false, skipped: denied }

  const rawRoots = opts.roots ?? claudeTempRoots({ platform })
  if (!rawRoots.length) return { removed: false, removedProjectDir: false, skipped: 'not-found' }

  const encoded = opts.cwd?.trim() ? projectFolderName(opts.cwd.trim()) : ''
  let removed = false
  let removedProjectDir = false
  let sawUnsafe = false

  for (const root of rawRoots) {
    const r = validatedRoot(root)
    if (!r.ok) {
      if (r.skipped === 'unsafe') sawUnsafe = true
      continue
    }
    let res: RemoveSessionTempResult = { removed: false, removedProjectDir: false, skipped: 'not-found' }
    if (encoded && isValidProjectDir(encoded)) res = removeCheckedEntry(root, r.real, encoded, opts.sessionId)
    if (!res.removed && res.skipped === 'not-found') {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || !isValidProjectDir(entry.name) || entry.name === encoded) continue
          res = removeCheckedEntry(root, r.real, entry.name, opts.sessionId)
          if (res.removed || res.skipped !== 'not-found') break
        }
      } catch {}
    }
    if (res.removed) {
      removed = true
      if (res.removedProjectDir) removedProjectDir = true
    } else if (res.skipped === 'unsafe') {
      sawUnsafe = true
    }
  }

  if (removed) return { removed: true, removedProjectDir }
  return { removed: false, removedProjectDir: false, skipped: sawUnsafe ? 'unsafe' : 'not-found' }
}

async function latestMtimeMs(dir: string, cutoffMs?: number): Promise<number> {
  const failClosed = (max: number): number => Math.max(max, cutoffMs !== undefined ? cutoffMs + 1 : Date.now())
  const rootStat = lstatSync(dir, { throwIfNoEntry: false })
  if (!rootStat) return 0
  let max = rootStat.mtimeMs
  if (cutoffMs !== undefined && max > cutoffMs) return max

  const stack = [dir]
  let visited = 1
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (err) {
      if (errorCode(err) === 'ENOENT') continue
      return failClosed(max)
    }
    for (const entry of entries) {
      if (++visited % SCAN_YIELD_EVERY === 0) await new Promise<void>(resolve => setImmediate(resolve))
      const full = join(current, entry.name)
      const st = lstatSync(full, { throwIfNoEntry: false })
      if (!st) continue
      if (st.mtimeMs > max) {
        max = st.mtimeMs
        if (cutoffMs !== undefined && max > cutoffMs) return max
      }
      if (!st.isSymbolicLink() && st.isDirectory()) stack.push(full)
    }
  }
  return max
}

/**
 * Scan direct `<root>/<encoded-cwd>/<uuid>` Claude temp directories across candidate roots on Linux/macOS.
 * Ignores non-project dirs, top-level files, non-UUID entries, and symlinks; yields periodically for large trees.
 */
export async function scanClaudeTempDirs(opts?: {
  roots?: readonly string[] | null
  platform?: string
  cutoffMs?: number
}): Promise<ClaudeTmpScan> {
  const platform = opts?.platform ?? process.platform
  if (platform === 'win32') return { roots: [], entries: [], skippedReason: 'unsupported-platform' }
  const validRoots = (opts?.roots !== undefined ? (opts.roots ?? []) : claudeTempRoots({ platform })).filter(
    isValidRoot,
  )
  if (!validRoots.length) return { roots: [], entries: [], skippedReason: 'missing-root' }

  const scannedRoots: string[] = []
  const seenReal = new Set<string>()
  const entries: ClaudeTmpDirEntry[] = []
  let anyExisting = false
  let anyFailed = false

  for (const root of validRoots) {
    const r = validatedRoot(root)
    if (!r.ok) {
      if (r.skipped === 'unsafe') {
        anyExisting = true
        anyFailed = true
      }
      continue
    }
    anyExisting = true
    if (seenReal.has(r.real)) continue
    seenReal.add(r.real)

    let projects: import('node:fs').Dirent[]
    try {
      projects = readdirSync(root, { withFileTypes: true })
    } catch {
      anyFailed = true
      continue
    }
    scannedRoots.push(root)
    for (const proj of projects) {
      if (!proj.isDirectory() || !isValidProjectDir(proj.name)) continue
      let sessions: import('node:fs').Dirent[]
      try {
        sessions = readdirSync(join(root, proj.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const sub of sessions) {
        if (!sub.isDirectory() || !SESSION_ID.test(sub.name)) continue
        const lastTouchedAt = await latestMtimeMs(join(root, proj.name, sub.name), opts?.cutoffMs)
        entries.push({ root, project: proj.name, sessionId: sub.name, lastTouchedAt })
      }
    }
  }

  if (!anyExisting) return { roots: validRoots, entries: [], skippedReason: 'missing-root' }
  if (!scannedRoots.length && anyFailed) return { roots: validRoots, entries: [], skippedReason: 'scan-failed' }
  return { roots: scannedRoots, entries }
}
