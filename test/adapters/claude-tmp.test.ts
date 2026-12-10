// Claude temp dir adapter (#1048): multi-root resolution (board env, profile settings env, node env,
// ~/.cache/tmp, /tmp), safe single-session removal on archive, fail-closed liveness, symlink refusal, and scan.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeHome } from '../../src/adapters/claude-home.ts'
import {
  claudeTempRoots,
  liveClaudeSessions,
  removeClaudeTempEntry,
  removeSessionTempDir,
  scanClaudeTempDirs,
} from '../../src/adapters/claude-tmp.ts'
import { planClaudeTmpSweep } from '../../src/core/housekeeping.ts'
import { projectFolderName } from '../../src/core/resume.ts'

const S1 = '0f8fad5b-d9cb-469f-a165-70867728950e'
const S2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

const scratchDirs: string[] = []
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-tmp-test-'))
  scratchDirs.push(dir)
  return dir
}
afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop() as string, { recursive: true, force: true })
})

describe('claudeTempRoots', () => {
  test('resolves board env, profile settings env, node env, ~/.cache/tmp, and /tmp; [] on win32', () => {
    const base = makeScratch()
    const home = join(base, 'home')
    const profA = join(home, '.claude')
    const profB = join(home, '.claude-work')
    mkdirSync(profA, { recursive: true })
    mkdirSync(profB, { recursive: true })
    writeFileSync(join(profA, 'settings.json'), JSON.stringify({ env: { TMPDIR: '~/.cache/session-tmp' } }))
    writeFileSync(join(profA, 'settings.local.json'), JSON.stringify({ env: { CLAUDE_CODE_TMPDIR: '/var/tmp/local' } }))
    writeFileSync(join(profB, 'settings.json'), JSON.stringify({ env: { TMPDIR: '/opt/work-tmp' } }))

    expect(
      claudeTempRoots({
        env: { TMPDIR: '/var/tmp/board' },
        profileDirs: [profA, profB],
        nodeEnvVars: [{ TMPDIR: '/srv/node-tmp' }, { TMPDIR: '/var/tmp/board' }],
        home,
        uid: 1001,
        platform: 'linux',
      }),
    ).toEqual([
      '/var/tmp/board/claude-1001',
      '/var/tmp/local/claude-1001',
      join(home, '.cache', 'session-tmp', 'claude-1001'),
      '/opt/work-tmp/claude-1001',
      '/srv/node-tmp/claude-1001',
      join(home, '.cache', 'tmp', 'claude-1001'),
      '/tmp/claude-1001',
    ])

    // Ignores relative paths and deduplicates /tmp.
    expect(claudeTempRoots({ env: { TMPDIR: 'relative/path' }, home, uid: 1001, platform: 'linux' })).toEqual([
      join(home, '.cache', 'tmp', 'claude-1001'),
      '/tmp/claude-1001',
    ])
    expect(claudeTempRoots({ env: { TMPDIR: '/tmp' }, home, uid: 1001, platform: 'win32' })).toEqual([])
  })
})

describe('removeSessionTempDir & removeClaudeTempEntry', () => {
  test('removes only the target session dir and removes empty project dir, keeping siblings and root', () => {
    const base = makeScratch()
    const root = join(base, 'claude-1001')
    const cwd = '/home/user/work/proj'
    const encoded = projectFolderName(cwd)
    const dir1 = join(root, encoded, S1)
    const dir2 = join(root, encoded, S2)
    mkdirSync(join(dir1, 'tasks'), { recursive: true })
    writeFileSync(join(dir1, 'tasks', 'out.txt'), 'done')
    mkdirSync(join(dir2, 'scratchpad'), { recursive: true })

    // Removing S1 leaves S2 and the project dir intact.
    const res1 = removeSessionTempDir({ sessionId: S1, cwd, roots: [root], platform: 'linux' })
    expect(res1).toEqual({ removed: true, removedProjectDir: false })
    expect(existsSync(dir1)).toBe(false)
    expect(existsSync(dir2)).toBe(true)
    expect(existsSync(join(root, encoded))).toBe(true)

    // Removing S2 leaves the project dir empty, so it is removed too, while root stays.
    const res2 = removeSessionTempDir({ sessionId: S2, cwd, roots: [root], platform: 'linux' })
    expect(res2).toEqual({ removed: true, removedProjectDir: true })
    expect(existsSync(dir2)).toBe(false)
    expect(existsSync(join(root, encoded))).toBe(false)
    expect(existsSync(root)).toBe(true)
  })

  test('removes session temp dirs across multiple candidate roots when board env and session env differ', () => {
    const base = makeScratch()
    const boardRoot = join(base, 'board', 'claude-1001')
    const sessionRoot = join(base, 'cache', 'claude-1001')
    const cwd = '/home/user/work/proj'
    const encoded = projectFolderName(cwd)
    const dBoard = join(boardRoot, encoded, S1)
    const dSession = join(sessionRoot, encoded, S1)
    mkdirSync(dBoard, { recursive: true })
    mkdirSync(dSession, { recursive: true })

    const res = removeSessionTempDir({ sessionId: S1, cwd, roots: [boardRoot, sessionRoot], platform: 'linux' })
    expect(res).toEqual({ removed: true, removedProjectDir: true })
    expect(existsSync(dBoard)).toBe(false)
    expect(existsSync(dSession)).toBe(false)
    expect(existsSync(join(boardRoot, encoded))).toBe(false)
    expect(existsSync(join(sessionRoot, encoded))).toBe(false)
  })

  test('falls back to scanning project dirs when cwd is missing or moved', () => {
    const base = makeScratch()
    const root = join(base, 'claude-1001')
    const dir = join(root, '-home-user-other-wt', S1)
    mkdirSync(dir, { recursive: true })

    const res = removeSessionTempDir({ sessionId: S1, cwd: '/home/user/different', roots: [root], platform: 'linux' })
    expect(res).toEqual({ removed: true, removedProjectDir: true })
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(join(root, '-home-user-other-wt'))).toBe(false)
  })

  test('never removes live sessions, invalid ids, symlinks, or on win32', () => {
    const base = makeScratch()
    const root = join(base, 'claude-1001')
    const outside = join(base, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'secret')

    const encoded = '-home-user-proj'
    const dir = join(root, encoded, S1)
    mkdirSync(dir, { recursive: true })

    // Live session check (case-insensitive).
    expect(
      removeSessionTempDir({
        sessionId: S1,
        cwd: '/home/user/proj',
        liveSessions: new Set([S1.toUpperCase()]),
        roots: [root],
        platform: 'linux',
      }),
    ).toEqual({ removed: false, removedProjectDir: false, skipped: 'live' })
    expect(existsSync(dir)).toBe(true)

    // Invalid session id / path traversal refused.
    expect(removeSessionTempDir({ sessionId: '../outside', roots: [root], platform: 'linux' }).skipped).toBe(
      'invalid-id',
    )
    expect(removeClaudeTempEntry({ root, project: 'not-dashed', sessionId: S1, platform: 'linux' }).skipped).toBe(
      'unsafe',
    )

    // Windows leaves everything alone.
    expect(removeSessionTempDir({ sessionId: S1, roots: [root], platform: 'win32' }).skipped).toBe('platform')
    expect(existsSync(dir)).toBe(true)

    // Symlink session dir refused, outside target preserved.
    const linkProj = '-home-user-link'
    mkdirSync(join(root, linkProj), { recursive: true })
    symlinkSync(outside, join(root, linkProj, S2))
    expect(removeClaudeTempEntry({ root, project: linkProj, sessionId: S2, platform: 'linux' }).skipped).toBe('unsafe')
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })
})

describe('scanClaudeTempDirs & liveClaudeSessions', () => {
  test('ignores non-project dirs, files, symlinks, scans multiple roots, and uses newest nested mtime', async () => {
    const base = makeScratch()
    const rootA = join(base, 'a', 'claude-1001')
    const rootB = join(base, 'b', 'claude-1001')
    const missingRoot = join(base, 'missing', 'claude-1001')
    const oldMs = 1_700_000_000_000
    const recentMs = 1_780_000_000_000

    // Valid session dir whose top-level mtime is old, but nested tasks file is recent.
    const nestedDir = join(rootA, '-home-user-a', S1)
    mkdirSync(join(nestedDir, 'tasks'), { recursive: true })
    const taskFile = join(nestedDir, 'tasks', 'run.output')
    writeFileSync(taskFile, 'ok')
    utimesSync(taskFile, new Date(recentMs), new Date(recentMs))
    utimesSync(join(nestedDir, 'tasks'), new Date(oldMs), new Date(oldMs))
    utimesSync(nestedDir, new Date(oldMs), new Date(oldMs))

    // Second root entry.
    mkdirSync(join(rootB, '-home-user-b', S2), { recursive: true })

    // Symlink inside nested dir (e.g. node_modules) must not cause crash or traversal outside.
    const outside = join(base, 'external')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(nestedDir, 'node_modules'))

    // Non-project dirs, top-level files, non-UUID dirs, and symlinked dirs must all be skipped.
    mkdirSync(join(rootA, 'wt-main', S2), { recursive: true })
    mkdirSync(join(rootA, '-home-user-a', 'not-a-uuid'), { recursive: true })
    writeFileSync(join(rootA, 'stray-file.log'), 'hi')
    symlinkSync(outside, join(rootA, '-home-user-symlink'))

    const scan = await scanClaudeTempDirs({ roots: [rootA, missingRoot, rootB], platform: 'linux' })
    expect(scan.skippedReason).toBeUndefined()
    expect(scan.roots).toEqual([rootA, rootB])
    expect(scan.entries).toHaveLength(2)
    const e1 = scan.entries.find(e => e.sessionId === S1)
    expect(e1?.root).toBe(rootA)
    expect(e1?.project).toBe('-home-user-a')
    expect(e1?.lastTouchedAt).toBeGreaterThanOrEqual(recentMs - 1000)
    expect(scan.entries.find(e => e.sessionId === S2)?.root).toBe(rootB)

    expect((await scanClaudeTempDirs({ roots: [rootA], platform: 'win32' })).skippedReason).toBe('unsupported-platform')
    expect((await scanClaudeTempDirs({ roots: [missingRoot], platform: 'linux' })).skippedReason).toBe('missing-root')
  })

  test('scans and removes an old dir with more than 20,000 entries without capping', async () => {
    const base = makeScratch()
    const root = join(base, 'claude-1001')
    const now = 1_780_000_000_000
    const oldMs = now - 10 * 86_400_000
    const oldDate = new Date(oldMs)
    const dir = join(root, '-home-user-huge', S1)
    const subCount = 20
    const perSub = 1002
    for (let s = 0; s < subCount; s++) {
      const sub = join(dir, `d${s}`)
      mkdirSync(sub, { recursive: true })
      for (let i = 0; i < perSub; i++) {
        const f = join(sub, `f${i}`)
        writeFileSync(f, '')
        utimesSync(f, oldDate, oldDate)
      }
      utimesSync(sub, oldDate, oldDate)
    }
    utimesSync(dir, oldDate, oldDate)

    const scan = await scanClaudeTempDirs({ roots: [root], platform: 'linux', cutoffMs: now - 3 * 86_400_000 })
    const plan = planClaudeTmpSweep({
      roots: scan.roots,
      entries: scan.entries,
      boardSessions: new Set(),
      maxAgeDays: 3,
      now,
    })
    expect(plan.kept).toEqual([])
    expect(plan.remove).toEqual([{ root, project: '-home-user-huge', sessionId: S1, ageDays: 10 }])

    const res = removeClaudeTempEntry({ root, project: '-home-user-huge', sessionId: S1, platform: 'linux' })
    expect(res.removed).toBe(true)
    expect(existsSync(dir)).toBe(false)
  }, 20_000)

  test('liveClaudeSessions uses real ClaudeHome and fails closed (null) when sessions/ is unreadable', () => {
    const base = makeScratch()
    const homeDir = join(base, '.claude')
    const emptyHomeDir = join(base, '.claude-empty')
    mkdirSync(emptyHomeDir, { recursive: true })
    const emptyHome = createClaudeHome(emptyHomeDir)
    // Missing sessions/ (ENOENT) means no live sessions, not an error.
    expect(liveClaudeSessions({ claude: emptyHome })).toEqual(new Set())

    const sessionsDir = join(homeDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ sessionId: S1.toUpperCase(), kind: 'interactive', pid: process.pid, status: 'idle' }),
    )
    const realHome = createClaudeHome(homeDir)
    expect(liveClaudeSessions({ claude: realHome })).toEqual(new Set([S1.toLowerCase()]))

    // Unreadable sessions/ (mode 000) causes liveClaudeSessions to fail closed with null.
    chmodSync(sessionsDir, 0o000)
    try {
      expect(liveClaudeSessions({ claude: realHome })).toBeNull()
    } finally {
      chmodSync(sessionsDir, 0o755)
    }
  })
})
