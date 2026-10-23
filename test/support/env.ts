import { mock, onTestFinished } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const KEYS = ['APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'HERDR_BOARD_CARDS_DIR'] as const

/** node:os as it was before any test mocked it: what a test's end puts back. */
const realOs = { ...os }

/**
 * The test that is isolated now. A test can call isolatedHome() more than once (a fresh world per
 * loop round); its end undoes all of them at once, back to the state before the first call. Undoing
 * each call on its own would put back an earlier call's temp folders, since Bun runs the
 * onTestFinished callbacks in the order they were added, and they would leak into later tests.
 */
let current: { saved: Partial<Record<(typeof KEYS)[number], string>>; dirs: string[]; mocked: boolean } | null = null

/**
 * Point the board's config and state folders, and the home folder (HOME and USERPROFILE: `<dir>/home`),
 * at a fresh temp dir for this test, without the CLAUDE_CONFIG_DIR of the shell that runs the tests
 * (paths are read at call time).
 */
export function isolatedHome(): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'board-adapters-'))
  const home = join(dir, 'home')
  mkdirSync(home)
  if (!current) {
    const run = { saved: Object.fromEntries(KEYS.map(k => [k, process.env[k]])), dirs: [] as string[], mocked: false }
    current = run
    onTestFinished(() => {
      if (run.mocked) mock.module('node:os', () => realOs)
      for (const [k, v] of Object.entries(run.saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      for (const d of run.dirs) rmSync(d, { recursive: true, force: true })
      current = null
    })
  }
  current.dirs.push(dir)
  process.env.APPDATA = join(dir, 'config')
  process.env.LOCALAPPDATA = join(dir, 'state')
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.HERDR_BOARD_CARDS_DIR
  // Bun on Linux and macOS can cache homedir() before HOME changes. Keep the fixture isolated there
  // too, including modules that already imported the named export; restore it after the test.
  if (os.homedir() !== home) {
    mock.module('node:os', () => ({ ...realOs, homedir: () => home }))
    current.mocked = true
  }
  return dir
}
