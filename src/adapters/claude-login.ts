// Whether a Claude profile is logged out, asked of Claude Code itself (#1745): `claude auth status` reads
// the profile's own records, at once and without the network. Its login file alone does not say: with
// an expired login it is still there.
import { homedir } from 'node:os'
import { sameDir } from '../core/launch/names.ts'
import { defaultProfileDir } from '../core/profiles.ts'
import { isRecord } from './json-store.ts'
import { runTree } from './process.ts'

const TIMEOUT_MS = 10_000

/** true only when Claude Code says so; a program that is not there, or answers otherwise, says nothing. */
export async function claudeLoggedOut(dir: string, run: typeof runTree = runTree): Promise<boolean> {
  const env = { ...process.env }
  // As the board starts it: the default folder is Claude's own without the variable.
  if (sameDir(dir, defaultProfileDir(homedir()))) delete env.CLAUDE_CONFIG_DIR
  else env.CLAUDE_CONFIG_DIR = dir
  const r = await run('claude', ['auth', 'status'], { timeout: TIMEOUT_MS, env })
  try {
    const said: unknown = JSON.parse(r.stdout)
    // Bedrock and the like have no login of their own to be missing.
    return isRecord(said) && said.loggedIn === false && (said.apiProvider ?? 'firstParty') === 'firstParty'
  } catch {
    return false
  }
}
