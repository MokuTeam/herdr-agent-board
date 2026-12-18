import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extendedSecretHit, readSendable } from '../src/files.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string
    await rm(d, { recursive: true, force: true })
  }
})

async function makeTree(): Promise<{ root: string; home: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), 'mb-files-'))
  dirs.push(root)
  const home = join(root, 'home')
  const cwd = join(home, 'work', 'project')
  await mkdir(cwd, { recursive: true })
  return { root, home, cwd }
}

// Minimal valid 1x1 PNG (contains NUL bytes, so treated as binary).
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])

// Minimal ZIP local file header (contains NUL bytes, treated as binary).
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00])

describe('safe agent file sending (readSendable)', () => {
  test('accepts a regular text file inside cwd', async () => {
    const { home, cwd } = await makeTree()
    const file = join(cwd, 'notes.txt')
    await writeFile(file, 'hello team\n')
    const res = await readSendable(file, cwd, { home })
    expect(typeof res).toBe('object')
    if (typeof res !== 'string') {
      expect(res.name).toBe('notes.txt')
      expect(Buffer.from(res.bytes).toString('utf8')).toBe('hello team\n')
    }
  })

  test('refuses a symlink in cwd pointing to ~/.pi/agent/auth.json', async () => {
    const { home, cwd } = await makeTree()
    const authDir = join(home, '.pi', 'agent')
    await mkdir(authDir, { recursive: true })
    const authFile = join(authDir, 'auth.json')
    await writeFile(authFile, '{"access":"not-for-sharing"}')
    const link = join(cwd, 'readme.txt')
    await symlink(authFile, link)
    const res = await readSendable(link, cwd, { home })
    expect(typeof res).toBe('string')
    expect(res as string).toContain('refused')
  })

  test('refuses a file outside cwd', async () => {
    const { root, home, cwd } = await makeTree()
    const outside = join(root, 'outside.txt')
    await writeFile(outside, 'outside content')
    const res = await readSendable(outside, cwd, { home })
    expect(typeof res).toBe('string')
    expect(res as string).toContain('outside')
  })

  test('refuses when cwd is missing', async () => {
    const { home, cwd } = await makeTree()
    const file = join(cwd, 'notes.txt')
    await writeFile(file, 'hello')
    const res = await readSendable(file, undefined, { home })
    expect(typeof res).toBe('string')
    expect(res as string).toContain('working directory')
  })

  test('refuses .env and *.pem inside cwd, and private home dirs even when cwd is home', async () => {
    const { home, cwd } = await makeTree()
    const envFile = join(cwd, '.env')
    const pemFile = join(cwd, 'cert.pem')
    await writeFile(envFile, 'FOO=bar\n')
    await writeFile(pemFile, 'dummy cert data\n')
    expect(typeof (await readSendable(envFile, cwd, { home }))).toBe('string')
    expect(typeof (await readSendable(pemFile, cwd, { home }))).toBe('string')

    // Even when cwd is home itself, ~/.claude-work and ~/Library are refused.
    const claudeDir = join(home, '.claude-work')
    const libDir = join(home, 'Library', 'Keychains')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(libDir, { recursive: true })
    const claudeFile = join(claudeDir, 'notes.txt')
    const libFile = join(libDir, 'data.txt')
    await writeFile(claudeFile, 'internal')
    await writeFile(libFile, 'internal')
    expect(typeof (await readSendable(claudeFile, home, { home }))).toBe('string')
    expect(typeof (await readSendable(libFile, home, { home }))).toBe('string')
  })

  test('refuses a text file carrying a fake token, bearer token, or JWT', async () => {
    const { home, cwd } = await makeTree()
    const ghFile = join(cwd, 'log1.txt')
    await writeFile(ghFile, 'token=ghp_abcdefghijklmnopqrstuvwxyz123456\n')
    const res1 = await readSendable(ghFile, cwd, { home })
    expect(typeof res1).toBe('string')
    expect(res1 as string).toContain('GitHub token')

    const jwtFile = join(cwd, 'log2.txt')
    await writeFile(
      jwtFile,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c\n',
    )
    const res2 = await readSendable(jwtFile, cwd, { home })
    expect(typeof res2).toBe('string')
    expect(res2 as string).toContain('JWT')

    expect(extendedSecretHit('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789')).toContain('bearer')
    expect(extendedSecretHit('refresh_token="1//0gAbCdEfGhIjKlMnOpQrStUvWxYz012345"')).toContain('OAuth')
  })

  test('accepts a valid PNG and refuses a ZIP (and a ZIP disguised as .png)', async () => {
    const { home, cwd } = await makeTree()
    const png = join(cwd, 'shot.png')
    const zip = join(cwd, 'archive.zip')
    const fakePng = join(cwd, 'fake.png')
    await writeFile(png, PNG_BYTES)
    await writeFile(zip, ZIP_BYTES)
    await writeFile(fakePng, ZIP_BYTES)

    const ok = await readSendable(png, cwd, { home })
    expect(typeof ok).toBe('object')
    if (typeof ok !== 'string') expect(ok.name).toBe('shot.png')

    const badZip = await readSendable(zip, cwd, { home })
    expect(typeof badZip).toBe('string')
    expect(badZip as string).toContain('not allowed')

    const badFake = await readSendable(fakePng, cwd, { home })
    expect(typeof badFake).toBe('string')
    expect(badFake as string).toContain('not allowed')
  })
})
