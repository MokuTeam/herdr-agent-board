// Preloaded by bunfig.toml and gc-between-files.ts before any test runs: strips inherited
// HERDR_* variables (so a test started inside a herdr pane cannot reach the host's socket or
// pane identity) and points HERDR_BIN_PATH / HERDR_SOCKET_PATH at nonexistent guard paths so any
// un-sandboxed herdr call fails loudly instead of touching the real herdr.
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

if (!process.env.FAKE_HERDR_STATE) guardHerdrEnv(process.env)
