// Codex's TUI, started with no config override, joins the shared background server (the app-server
// daemon): the session runs in that process, with its env, not the pane's. herdr's hook then finds
// no HERDR_PANE_ID (the pane never learns the session's id), the board's hooks and `board` in the
// agent's tools do not know the pane, and a node's variables do not arrive. (CODEX_HOME of the tab was
// ignored too; 0.178.0 runs a server for each home.) `--no-daemon` runs the session in the TUI's own
// process, with the pane's env, and any `-c` override does the same: for a new, a resumed and a forked
// session alike (tried with 0.178.0, #1591).
import { runTree } from './process.ts'

const found = new Map<string, Promise<boolean>>()

/**
 * The option to start Codex with so the pane's env reaches the session: `['--no-daemon']` when the
 * program takes it (its `--help` lists it) and the line has it not already, else none: a Codex that
 * does not know the option would refuse to start. Asked once per program in a process.
 */
async function noDaemonArgs(program: readonly string[]): Promise<string[]> {
  if (program.includes('--no-daemon')) return []
  const key = JSON.stringify(program)
  let takes = found.get(key)
  if (!takes) {
    const [exe, ...rest] = program
    takes = runTree(String(exe), [...rest, '--help'], { timeout: 10_000, env: { ...process.env } })
      .then(r => r.code === 0 && /--no-daemon\b/.test(r.stdout))
      .catch(() => false)
    found.set(key, takes)
  }
  return (await takes) ? ['--no-daemon'] : []
}

/**
 * Codex's own setting for "check for a newer version at startup", off for this one start (config.toml is not
 * touched): with a newer version out Codex opens on a question whose highlighted answer is "Update now", and
 * whatever is typed for the session goes there (#1342).
 */
export const NO_UPDATE_CHECK: readonly string[] = ['-c', 'check_for_update_on_startup=false']

/** What the board starts or resumes Codex with, whoever asked for it. */
export const codexStartArgs = async (program: readonly string[]): Promise<string[]> => [
  ...(await noDaemonArgs(program)),
  ...NO_UPDATE_CHECK,
]
