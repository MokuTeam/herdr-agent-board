// Antigravity CLI (`agy`) conversation fork adapter:
// probes `agy --version` against MIN_AGY_FORK_VERSION, clones `conversations/<src>.db`
// safely via SQLite `VACUUM INTO` (WAL-safe, read-only on source), rewrites `trajectory_meta`
// and `parent_references`, and creates `brain/<newId>/` without touching the original session.
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { isAgySession } from '../core/agy.ts'
import { agyVersionSupportsFork, encodeParentReference, parseAgyVersion, sqlStringLiteral } from '../core/agy-fork.ts'
import { agyCommand } from '../core/launch/agents.ts'
import { choosesSession } from '../core/launch/spawn-args.ts'
import type { LaunchSpec } from '../core/types.ts'
import { readAgyDb } from './agy-db.ts'
import { defaultAgyRoot } from './agy-home.ts'
import { findCommand } from './setup-facts.ts'

export type AgyForkSupport =
  | { ok: true; version: string; executable: string; program: string[] }
  | { ok: false; reason: 'missing' | 'old' | 'launcher'; version?: string }

export type AgyCloneResult =
  | { ok: true; id: string; dbPath: string; brainDir: string }
  | { ok: false; code: 'no-db' | 'incompatible' | 'io'; error: string }

type Env = Record<string, string | undefined>

const probeCache = new Map<string, AgyForkSupport>()
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

const joinForPlatform = (platform: string, dir: string, ...parts: string[]): string =>
  platform === 'win32' && !dir.startsWith('/') ? win32.join(dir, ...parts) : posix.join(dir, ...parts)

/** Clear cached `agy --version` probe results (for tests). */
export function clearAgyForkCache(): void {
  probeCache.clear()
}

/** Resolve the `agy` executable path from `program[0]` on PATH or standard install folders. */
export function resolveAgyExecutable(
  exe: string,
  { env = process.env, home, platform = process.platform }: { env?: Env; home?: string; platform?: string } = {},
): string | null {
  const effectiveHome = home ?? env.HOME ?? env.USERPROFILE ?? homedir()
  if (/[\\/]/.test(exe)) return isFile(exe) ? exe : null
  const found = findCommand(exe, { env, platform })
  const onPath = found.sh?.file ?? found.ps?.file
  if (onPath && isFile(onPath)) return onPath
  if (exe.toLowerCase() !== 'agy') return null
  const candidates = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy.ps1', 'agy'] : ['agy']
  const dirs = [
    joinForPlatform(platform, effectiveHome, '.local', 'bin'),
    ...(platform === 'win32' && env.APPDATA ? [joinForPlatform(platform, env.APPDATA, 'npm')] : []),
  ]
  for (const dir of dirs) {
    for (const name of candidates) {
      const file = joinForPlatform(platform, dir, name)
      if (isFile(file)) return file
    }
  }
  return null
}

function runVersionProbe(executable: string, env: Env, platform: string): { ok: boolean; stdout: string } {
  let res: ReturnType<typeof spawnSync>
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    res = spawnSync(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', executable, '--version'], {
      timeout: 3000,
      encoding: 'utf8',
      env,
      windowsHide: true,
    })
  } else if (platform === 'win32' && /\.ps1$/i.test(executable)) {
    res = spawnSync('powershell', ['-NoProfile', '-File', executable, '--version'], {
      timeout: 3000,
      encoding: 'utf8',
      env,
      windowsHide: true,
    })
  } else {
    res = spawnSync(executable, ['--version'], {
      timeout: 3000,
      encoding: 'utf8',
      env,
      windowsHide: true,
    })
  }
  const stdout = typeof res.stdout === 'string' ? res.stdout : ''
  return { ok: !res.error && res.status === 0, stdout }
}

/**
 * Probe whether `agy` is installed, its launcher accepts a conversation override,
 * and its version supports conversation forks (`>= 1.5.18`).
 */
export function probeAgyForkSync(
  launch?: LaunchSpec,
  opts: {
    env?: Env
    home?: string
    platform?: string
    run?: (file: string, args: string[]) => { ok: boolean; stdout: string }
  } = {},
): AgyForkSupport {
  let program: string[]
  try {
    program = agyCommand(launch?.agy)
  } catch {
    return { ok: false, reason: 'launcher' }
  }
  if (choosesSession(program)) return { ok: false, reason: 'launcher' }
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const exe = program[0] ?? 'agy'
  const executable = resolveAgyExecutable(exe, { env, ...(opts.home !== undefined && { home: opts.home }), platform })
  if (!executable) return { ok: false, reason: 'missing' }

  const cacheKey = `${executable}\0${env.PATH ?? env.Path ?? ''}\0${JSON.stringify(program)}`
  if (!opts.run) {
    const cached = probeCache.get(cacheKey)
    if (cached) return cached
  }

  const probe = opts.run ? opts.run(executable, ['--version']) : runVersionProbe(executable, env, platform)
  const raw = probe.stdout.trim()
  const parsed = probe.ok ? parseAgyVersion(raw) : null
  const result: AgyForkSupport =
    parsed && agyVersionSupportsFork(parsed)
      ? { ok: true, version: parsed.join('.'), executable, program }
      : { ok: false, reason: 'old', ...(raw && { version: raw }) }

  if (!opts.run) probeCache.set(cacheKey, result)
  return result
}

function findConvDb(root: string, session: string): string | null {
  const direct = join(root, 'conversations', `${session}.db`)
  if (isFile(direct)) return direct
  const lower = session.toLowerCase()
  if (lower !== session) {
    const low = join(root, 'conversations', `${lower}.db`)
    if (isFile(low)) return low
  }
  return null
}

function cleanupFiles(paths: readonly string[]): void {
  for (const file of paths) {
    try {
      rmSync(file, { force: true })
    } catch {}
  }
}

/**
 * Clone an existing `agy` conversation SQLite DB on disk to a new UUID, matching `agy /fork`:
 * - `VACUUM INTO` from a read through agy-db.ts (WAL-safe, never writes to or locks the source DB)
 * - New `trajectory_id` and `cascade_id` in `trajectory_meta`
 * - `ParentReference` row appended to `parent_references` pointing at the source conversation
 * - Empty `brain/<newId>/.user_uploaded` and `brain/<newId>/scratch` directories
 */
export function cloneAgyConversation(
  srcSessionId: string,
  opts: { root?: string; newSessionId?: string } = {},
): AgyCloneResult {
  if (!isAgySession(srcSessionId)) {
    return { ok: false, code: 'no-db', error: `invalid Antigravity conversation id: ${srcSessionId}` }
  }
  const root = opts.root ?? defaultAgyRoot()
  const srcDb = findConvDb(root, srcSessionId)
  if (!srcDb) {
    return { ok: false, code: 'no-db', error: `conversation database for ${srcSessionId} not found` }
  }
  const newId = opts.newSessionId ?? randomUUID()
  if (!isAgySession(newId)) {
    return { ok: false, code: 'io', error: `invalid target conversation id: ${newId}` }
  }
  const convDir = join(root, 'conversations')
  const dstDb = join(convDir, `${newId}.db`)
  if (existsSync(dstDb)) {
    return { ok: false, code: 'io', error: `target conversation database already exists: ${newId}` }
  }

  const tmpDb = join(convDir, `.fork-${newId}-${process.pid}.db.tmp`)
  cleanupFiles([tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`])

  let dst: Database | null = null
  try {
    mkdirSync(convDir, { recursive: true })
    const meta = readAgyDb(srcDb, src => {
      const tables = src
        .query(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('trajectory_meta', 'steps', 'parent_references')`,
        )
        .all() as { name: string }[]
      if (tables.length < 3) return 'source conversation database is missing required tables'
      const row = src.query('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1').get() as {
        trajectory_id?: unknown
        cascade_id?: unknown
      } | null
      if (!row || typeof row.trajectory_id !== 'string' || !row.trajectory_id)
        return 'source conversation database has no trajectory_meta row'
      cleanupFiles([tmpDb]) // of a try before this one: VACUUM INTO takes no file that is there
      src.exec(`VACUUM INTO ${sqlStringLiteral(tmpDb)}`)
      return { trajectory: row.trajectory_id, cascade: row.cascade_id }
    })
    if (typeof meta === 'string') return { ok: false, code: 'incompatible', error: meta }

    dst = new Database(tmpDb)
    const stepRow = dst.query('SELECT COUNT(*) AS n FROM steps').get() as { n: number } | null
    const stepCount = typeof stepRow?.n === 'number' ? stepRow.n : 0
    const newTrajectoryId = randomUUID()
    dst.query('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?').run(newTrajectoryId, newId)
    const idxRow = dst.query('SELECT COALESCE(MAX(idx), -1) + 1 AS n FROM parent_references').get() as {
      n: number
    } | null
    const nextIdx = typeof idxRow?.n === 'number' ? idxRow.n : 0
    const refBlob = encodeParentReference({
      sourceTrajectoryId: meta.trajectory,
      sourceCascadeId: typeof meta.cascade === 'string' && meta.cascade ? meta.cascade : srcSessionId,
      stepCount,
    })
    dst.query('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(nextIdx, refBlob)
    dst.close(false)
    dst = null

    try {
      chmodSync(tmpDb, 0o600)
    } catch {}
    renameSync(tmpDb, dstDb)

    const brainDir = join(root, 'brain', newId)
    mkdirSync(join(brainDir, '.user_uploaded'), { recursive: true })
    mkdirSync(join(brainDir, 'scratch'), { recursive: true })
    return { ok: true, id: newId, dbPath: dstDb, brainDir }
  } catch (err) {
    cleanupFiles([tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`])
    return { ok: false, code: 'io', error: messageOf(err) }
  } finally {
    try {
      dst?.close(false)
    } catch {}
  }
}

/** Remove an unused cloned conversation if launching `agy` failed before opening a session. */
export function cleanupAgyClone(root: string, id: string): void {
  if (!isAgySession(id)) return
  const convDir = join(root, 'conversations')
  const db = join(convDir, `${id}.db`)
  cleanupFiles([db, `${db}-wal`, `${db}-shm`])
  try {
    rmSync(join(root, 'brain', id), { recursive: true, force: true })
  } catch {}
}
