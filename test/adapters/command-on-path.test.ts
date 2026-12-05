// commandOnPathCached (#1119, adapters/setup-facts.ts): whether a command is on PATH, looked for again
// only once PATH changes, for what the payload says at every refresh. agy's check is the same one
// (adapters/agy-limits.ts agyOnPathCached).
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { commandOnPathCached } from '../../src/adapters/setup-facts.ts'

test('found where PATH has it; the same PATH is not looked at again, another one is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'on-path-'))
  try {
    const bin = join(dir, 'bin dir 50%')
    const empty = join(dir, 'empty')
    mkdirSync(bin)
    mkdirSync(empty)
    const name = `claude-test-${process.pid}`
    const file = join(bin, process.platform === 'win32' ? `${name}.cmd` : name)
    writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o755)
    const env = (path: string) => ({ PATH: path, PATHEXT: '.CMD' })
    expect(commandOnPathCached(name, env(bin))).toBe(true)
    rmSync(file)
    // The same PATH: the answer it had, the folders not looked at again.
    expect(commandOnPathCached(name, env(bin))).toBe(true)
    // Another PATH: looked at again, and the file is gone.
    expect(commandOnPathCached(name, env([bin, empty].join(delimiter)))).toBe(false)
    expect(commandOnPathCached(name, env(bin))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
