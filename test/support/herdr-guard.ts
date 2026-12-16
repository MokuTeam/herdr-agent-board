// Preloaded by bunfig.toml and gc-between-files.ts before any test runs: strips inherited
// HERDR_* variables (so a test started inside a herdr pane cannot reach the host's socket or
// pane identity), points HERDR_BIN_PATH / HERDR_SOCKET_PATH at nonexistent guard paths so any
// un-sandboxed herdr call fails loudly instead of touching the real herdr, and points the board's
// state/config dirs (LOCALAPPDATA, APPDATA, XDG_STATE_HOME) at a temp dir so no test can write
// into the live wake.log or state files even if it forgets isolatedHome().
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const HERDR_GUARD_BIN = join(tmpdir(), 'agent-board-test-no-real-herdr')
export const HERDR_GUARD_SOCKET = join(tmpdir(), 'agent-board-test-no-real-herdr.sock')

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

export const HERDR_GUARD_STATE_DIR: string | null = process.env.FAKE_HERDR_STATE
  ? null
  : (() => {
      guardHerdrEnv(process.env)
      return guardStateEnv(process.env)
    })()
