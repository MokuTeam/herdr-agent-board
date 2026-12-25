// `bun run check` builds the page for the browser (#1554, src/entrypoints/page-check.ts): this one's
// builds, and one that reaches for a module the browser does not have fails with the bundler's words.
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BREAKS, BUILDS, putPage } from '../support/plugin-page.ts'

const ROOT = join(import.meta.dir, '..', '..')

function check(root: string): { code: number; said: string } {
  const r = Bun.spawnSync([process.execPath, join(root, 'src', 'entrypoints', 'page-check.ts')], { cwd: root })
  return { code: r.exitCode, said: `${r.stdout}${r.stderr}` }
}

test("the board's own page builds, and `bun run check` asks", () => {
  expect(check(ROOT)).toEqual({ code: 0, said: '' })
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  expect(scripts.check).toContain('bun run page')
  expect(scripts.page).toBe('bun src/entrypoints/page-check.ts')
})

test('node:path in a file of src/core the page imports: refused, with the message and the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page check %-'))
  try {
    putPage(dir, BUILDS)
    expect(check(dir)).toEqual({ code: 0, said: '' })
    putPage(dir, BREAKS)
    const { code, said } = check(dir)
    expect(code).toBe(1)
    expect(said).toContain('"node:path" doesn\'t have a matching export named "win32"')
    expect(said).toMatch(/src.core.core\.ts:1\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
