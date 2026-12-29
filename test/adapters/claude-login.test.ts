// Whether a Claude profile is logged out, as `claude auth status` says it (#1745): true only for a plain
// "loggedIn": false, and asked in the profile's own folder.
import { afterEach, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeLoggedOut } from '../../src/adapters/claude-login.ts'
import type { runTree } from '../../src/adapters/process.ts'

const inherited = process.env.CLAUDE_CONFIG_DIR
afterEach(() => {
  if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = inherited
})

/** `claude auth status` answering `stdout`; what it was run with is in `calls`. */
function claude(stdout: string, code: number | string = 0) {
  const calls: { line: string[]; dir: string | undefined }[] = []
  const run: typeof runTree = (file, args, o) => {
    calls.push({ line: [file, ...args], dir: o?.env?.CLAUDE_CONFIG_DIR })
    return Promise.resolve({ code, killed: false, error: null, stdout, stderr: '' })
  }
  return { run, calls }
}

test('logged out only when Claude Code says so', async () => {
  const work = join(homedir(), '.claude-work 100%')
  const said = async (stdout: string, code?: number | string) => claudeLoggedOut(work, claude(stdout, code).run)
  expect(await said('{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}', 1)).toBe(true)
  expect(await said('{"loggedIn": false}', 1)).toBe(true)
  expect(await said('{"loggedIn": true, "authMethod": "claude.ai"}')).toBe(false)
  // A provider with no login of its own, an older Claude Code, none at all.
  expect(await said('{"loggedIn": false, "apiProvider": "bedrock"}', 1)).toBe(false)
  expect(await said("error: unknown command 'auth'", 1)).toBe(false)
  expect(await said('', 'ENOENT')).toBe(false)
})

test('asked in the profile’s folder; the default one without the variable, whatever wake inherited', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(homedir(), 'elsewhere')
  const work = join(homedir(), '.claude-work 100%')
  const { run, calls } = claude('{"loggedIn": true}')
  await claudeLoggedOut(work, run)
  await claudeLoggedOut(join(homedir(), '.claude'), run)
  expect(calls).toEqual([
    { line: ['claude', 'auth', 'status'], dir: work },
    { line: ['claude', 'auth', 'status'], dir: undefined },
  ])
})
