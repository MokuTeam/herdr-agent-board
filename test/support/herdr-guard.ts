// Preloaded by bunfig.toml and gc-between-files.ts before any test runs: strips inherited GIT_*
// variables (so tests run from a git hook do not write into the repository it runs for), strips
// inherited HERDR_* ones (so a test started inside a herdr pane cannot reach the host's socket or
// pane identity), points HERDR_BIN_PATH / HERDR_SOCKET_PATH at nonexistent guard paths so any
// un-sandboxed herdr call fails loudly instead of touching the real herdr, and points the board's
// state/config dirs (LOCALAPPDATA, APPDATA, XDG_STATE_HOME) at a temp dir so no test can write
// into the live wake.log or state files even if it forgets isolatedHome().
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const HERDR_GUARD_BIN = join(tmpdir(), 'agent-board-test-no-real-herdr')
export const HERDR_GUARD_SOCKET = join(tmpdir(), 'agent-board-test-no-real-herdr.sock')

/**
 * Delete every `GIT_*` variable from `env` (#1421). Git gives a hook GIT_DIR, GIT_INDEX_FILE and
 * others, and they win over the folder git is started in: a test's own `git init` and `git commit`
 * then go into the repository the hook runs for. A test sets the ones it wants itself.
 */
export function stripGitEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of Object.keys(env)) {
    if (k.startsWith('GIT_')) delete env[k]
  }
}

/**
 * Bun.spawn and Bun.spawnSync without an `env` start the child with the environment this process
 * was started with, whatever process.env says by now: everything the guards took out would be back
 * there. From here on they take a copy of process.env as it is now, so call it after the guards. A
 * copy, not process.env itself: a variable the board's code sets later does not reach such a child
 * in production, and must not here either.
 */
export function spawnWithGuardedEnv(): void {
  type Spawn = (cmd: unknown, options?: { env?: unknown }) => unknown
  const { spawn, spawnSync } = Bun as unknown as Record<'spawn' | 'spawnSync', Spawn>
  const guarded = { ...process.env }
  const own = (o?: object & { env?: unknown }): object => ({ ...o, env: o?.env ?? guarded })
  const over =
    (real: Spawn): Spawn =>
    (cmd, options) =>
      Array.isArray(cmd) ? real(cmd, own(options)) : real(own(cmd as object))
  Object.assign(Bun, { spawn: over(spawn), spawnSync: over(spawnSync) })
}

/** Delete every `HERDR_*` variable from `env`. */
export function stripHerdrEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of Object.keys(env)) {
    if (k.startsWith('HERDR_')) delete env[k]
  }
}

/** Strip inherited `HERDR_*` and aim `HERDR_BIN_PATH` / `HERDR_SOCKET_PATH` at nonexistent paths. */
export function guardHerdrEnv(env: NodeJS.ProcessEnv = process.env): void {
  stripHerdrEnv(env)
  env.HERDR_BIN_PATH = HERDR_GUARD_BIN
  env.HERDR_SOCKET_PATH = HERDR_GUARD_SOCKET
}

/** Point board state/config dirs at a temp directory cleaned up on exit (#1295). */
export function guardStateEnv(env: NodeJS.ProcessEnv = process.env): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-test-state-'))
  const state = join(dir, 'state')
  env.LOCALAPPDATA = state
  env.APPDATA = join(dir, 'config')
  env.XDG_STATE_HOME = state
  process.on('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

stripGitEnv()

export const HERDR_GUARD_STATE_DIR: string | null = process.env.FAKE_HERDR_STATE
  ? null
  : (() => {
      guardHerdrEnv(process.env)
      return guardStateEnv(process.env)
    })()

spawnWithGuardedEnv()
