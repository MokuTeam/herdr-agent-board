// A CODEX_HOME of its own for the Codex sessions herdr runs (install.ts --codex-home). The global
// ~/.codex belongs to Codex Desktop too, so the board's hooks go in this folder only. What Codex
// must share with the global one is linked, never copied: a copy of auth.json lets two rotating
// refresh tokens drift apart, and a copy of config.toml loses later edits. Codex writes through a
// link (config.toml, checked with codex 0.169 features enable), so its trust entries land in the
// shared file. Hooks, sessions and the rest stay the dedicated folder's own.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { SKILL, skillAction, THREADS_SKILL } from '../core/setup.ts'
import { isLink, skillIn } from './agents-skill.ts'

/** Where the dedicated folder goes when --codex-home names none. */
export const defaultCodexHome = (home = homedir()): string => join(home, '.config', 'herdr', 'codex')

const SHARED = ['auth.json', 'config.toml', 'AGENTS.md'] as const
// Folders that stay real so the board can add its own files: one link per entry of the global one.
const FOLDERS = ['skills', 'rules'] as const

// Codex's sandbox (workspace-write) cannot reach herdr's socket or the board's state folder, so
// `board` and `spawn-agent` fail there with EPERM. A rule that allows them runs them outside the
// sandbox without a prompt; it is a file of its own, so the user's default.rules is not touched.
export const RULES_FILE = 'agent-board.rules'
/** The two rules; a plain --codex writes neither and shows them to the owner instead (#893). */
export const BOARD_RULES = `prefix_rule(pattern=["board"], decision="allow")
prefix_rule(pattern=["spawn-agent"], decision="allow")`
const RULES = `# agent-board: board and spawn-agent need herdr's socket and the board's state, outside the sandbox.
${BOARD_RULES}
`
// Only for a master (install.ts --codex-master): it messages and reads the sessions it coordinates.
// Nothing else of herdr: send-keys, pane and tab commands stay behind Codex's own approval.
const MASTER_RULES = `# agent-board --codex-master: a master messages and reads other sessions.
prefix_rule(pattern=["herdr", "agent", ["prompt", "read", "list", "get"]], decision="allow")
`

/** Whether `dir` was made for a master (install.ts --codex-master): its rules say so. */
export function madeForMaster(dir: string): boolean {
  try {
    return readFileSync(join(dir, 'rules', RULES_FILE), 'utf8').includes('--codex-master')
  } catch {
    return false
  }
}

const present = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Where a path leads; the path itself, absolute, when nothing is there. */
const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Whether two paths are one folder, however each is written: a slash at the end, a link. */
export const sameFolder = (a: string, b: string): boolean => real(a) === real(b)

/**
 * `dir` made ready: the shared files and folders of `source` linked in where `dir` has none, and
 * `skills/` and `rules/` real folders with a link per entry of `source`'s. The board's rules (`master`:
 * with the master's too) and its skills, which install.ts writes after this, are `dir`'s own and never
 * behind a link: the write would go into `source`, which Codex Desktop reads too (#1538). Returns what
 * was linked, what could not be (no right to link, as on Windows without developer mode), and which
 * links gave way to the board's own; nothing else there is replaced, and what a link led to stays.
 */
export function prepareCodexHome(
  dir: string,
  source: string,
  { master = false }: { master?: boolean } = {},
): { linked: string[]; failed: string[]; unlinked: string[] } {
  if (sameFolder(dir, source)) throw new Error('the dedicated Codex home is the global one')
  const unlinked: string[] = []
  const unlink = (name: string): void => {
    const path = join(dir, name)
    if (!isLink(path)) return
    try {
      unlinkSync(path)
    } catch (err) {
      // Windows may take a link to a folder (a junction) for the folder; this takes the link alone.
      if (process.platform !== 'win32') throw err
      rmdirSync(path)
    }
    unlinked.push(name)
  }
  for (const folder of FOLDERS) {
    // A link that leads nowhere too: no folder can be made in its place.
    if (!existsSync(join(dir, folder)) || sameFolder(join(dir, folder), join(source, folder))) unlink(folder)
    mkdirSync(join(dir, folder), { recursive: true })
  }
  // The board's own come first: the links below go only where there is nothing.
  unlink(join('rules', RULES_FILE))
  const rules = join(dir, 'rules', RULES_FILE)
  let had: string | null = null
  try {
    had = readFileSync(rules, 'utf8')
  } catch {}
  const wanted = master ? RULES + MASTER_RULES : RULES
  if (had !== wanted) writeFileSync(rules, wanted)
  for (const name of [SKILL, THREADS_SKILL]) {
    // Someone else's skill of that name is linked as any other: the install leaves it alone.
    const at = present(join(dir, 'skills', name)) ? dir : source
    if (skillAction(skillIn(at, null, name).installed, null) === 'foreign') continue
    unlink(join('skills', name))
    unlink(join('skills', name, 'SKILL.md'))
    mkdirSync(join(dir, 'skills', name), { recursive: true })
  }
  const linked: string[] = []
  const failed: string[] = []
  const link = (from: string, to: string, name: string): void => {
    if (!existsSync(from) || present(to)) return
    try {
      symlinkSync(from, to)
      linked.push(name)
    } catch {
      failed.push(name)
    }
  }
  for (const name of SHARED) link(join(source, name), join(dir, name), name)
  for (const folder of FOLDERS)
    try {
      for (const entry of readdirSync(join(source, folder)))
        link(join(source, folder, entry), join(dir, folder, entry), join(folder, entry))
    } catch {} // None there, or none readable: the dedicated folder has the board's own.
  return { linked, failed, unlinked }
}
