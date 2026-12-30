// Whether a Claude profile is logged out, asked of Claude Code itself (#1745): `claude auth status` reads
// the profile's own records, at once and without the network. Its login file alone does not say: with
// an expired login it is still there.
import { homedir } from 'node:os'
import { sameDir } from '../core/launch/names.ts'
import { defaultProfileDir } from '../core/profiles.ts'
import { withNodeEnv } from '../core/resume.ts'
import { isRecord } from './json-store.ts'
import { readNodeEnv } from './node-env.ts'
import { runTree } from './process.ts'

const TIMEOUT_MS = 10_000

/**
 * What Claude Code says of the profile's login; undefined when it says nothing: not there, too slow,
 * or older than the question. `profile` is its id, by which it is started with its env file (#507):
 * a key or a token there is a login too.
 */
export async function claudeLoggedOut(
  dir: string,
  profile: string,
  run: typeof runTree = runTree,
): Promise<boolean | undefined> {
  const env = { ...process.env }
  // As `board resume` starts it: the default folder is Claude's own without the variable.
  if (sameDir(dir, defaultProfileDir(homedir()))) delete env.CLAUDE_CONFIG_DIR
  else env.CLAUDE_CONFIG_DIR = dir
  const r = await run('claude', ['auth', 'status'], {
    timeout: TIMEOUT_MS,
    env: withNodeEnv(
      env,
      readNodeEnv(profile, () => {}),
    ),
  })
  try {
    const said: unknown = JSON.parse(r.stdout)
    if (!isRecord(said) || typeof said.loggedIn !== 'boolean') return undefined
    // Bedrock and the like have no login of their own to be missing.
    return !said.loggedIn && (said.apiProvider ?? 'firstParty') === 'firstParty'
  } catch {
    return undefined
  }
}
