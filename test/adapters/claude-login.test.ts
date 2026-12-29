// Whether a Claude profile is logged out, as `claude auth status` says it (#1745): true only for a plain
// "loggedIn": false, and asked in the profile's own folder with its env file.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeLoggedOut } from '../../src/adapters/claude-login.ts'
import { nodeEnvFile } from '../../src/adapters/node-env.ts'
import type { runTree } from '../../src/adapters/process.ts'
import { isolatedHome } from '../support/env.ts'

const inherited = process.env.CLAUDE_CONFIG_DIR
afterEach(() => {
  if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = inherited
})

/** `claude auth status` answering `stdout`; what it was run with is in `calls`. */
function claude(stdout: string, code: number | string = 0) {
  const calls: { line: string[]; dir: string | undefined; token: string | undefined }[] = []
  const run: typeof runTree = (file, args, o) => {
    calls.push({ line: [file, ...args], dir: o?.env?.CLAUDE_CONFIG_DIR, token: o?.env?.CLAUDE_CODE_OAUTH_TOKEN })
    return Promise.resolve({ code, killed: false, error: null, stdout, stderr: '' })
  }
  return { run, calls }
}

test('logged out only when Claude Code says so; no answer is neither', async () => {
  isolatedHome()
  const work = join(homedir(), '.claude-work 100%')
  const said = async (stdout: string, code?: number | string) => claudeLoggedOut(work, 'work', claude(stdout, code).run)
  expect(await said('{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}', 1)).toBe(true)
  expect(await said('{"loggedIn": false}', 1)).toBe(true)
  expect(await said('{"loggedIn": true, "authMethod": "claude.ai"}')).toBe(false)
  // A provider with no login of its own; then an older Claude Code, one that hung, none at all.
  expect(await said('{"loggedIn": false, "apiProvider": "bedrock"}', 1)).toBe(false)
  expect(await said("error: unknown command 'auth'", 1)).toBeUndefined()
  expect(await said('{}')).toBeUndefined()
  expect(await said('', 'ENOENT')).toBeUndefined()
})

test('asked in the profile’s folder and with its env file; the default one without the variable, whatever wake inherited', async () => {
  isolatedHome()
  mkdirSync(dirname(nodeEnvFile('work')), { recursive: true })
  writeFileSync(nodeEnvFile('work'), 'CLAUDE_CODE_OAUTH_TOKEN=made-up\n')
  process.env.CLAUDE_CONFIG_DIR = join(homedir(), 'elsewhere')
  const work = join(homedir(), '.claude-work 100%')
  const { run, calls } = claude('{"loggedIn": true}')
  await claudeLoggedOut(work, 'work', run)
  await claudeLoggedOut(join(homedir(), '.claude'), 'default', run)
  expect(calls).toEqual([
    { line: ['claude', 'auth', 'status'], dir: work, token: 'made-up' },
    { line: ['claude', 'auth', 'status'], dir: undefined, token: undefined },
  ])
})
