// A closed profile (#1642): the folders the board keeps its settings and state in are not for its
// session to move. Imported first by the board's commands and hooks, before anything reads them.
// Nothing is read unless a variable moves a folder, and nothing changes unless the usual place has a
// closed profile and the caller is one of its sessions.
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hasClosedProfile } from '../core/closed-view.ts'

/** What moves the board's folders, or the home they are found in. */
const MOVERS = ['APPDATA', 'LOCALAPPDATA', 'HERDR_BOARD_CARDS_DIR', 'HOME'] as const

type Env = Record<string, string | undefined>

/** A home the system made for this user: a session cannot make such a folder itself. */
function ownHome(home: string): boolean {
  if (!['/Users', '/home', '/var/home'].includes(dirname(home)) && home !== '/root') return false
  try {
    return statSync(home).uid === process.getuid?.()
  } catch {
    return false
  }
}

/** The home the system has for this user, whatever HOME says. */
function systemHome(): string {
  const r = spawnSync('/bin/sh', ['-c', 'eval echo "~$(/usr/bin/id -un)"'], { env: {}, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

function closedAt(env: Env): boolean {
  const base = env.APPDATA || join(env.HOME ?? '', '.config')
  try {
    const text = readFileSync(join(base, 'herdr/plugins/config/agent-board/config.json'), 'utf8')
    return hasClosedProfile(JSON.parse(text.slice(text.indexOf('{'))))
  } catch {
    return false
  }
}

/** The env the board would have with no folder moved; null where nothing closed is there. */
function usualEnv(env: Env): Env | null {
  const home = systemHome()
  if (home && closedAt({ HOME: home })) return { HOME: home }
  // The tests' own "usual place" (unset in production); the system's, where closed, comes first.
  const test = env.BOARD_TEST_USUAL
  if (!test) return null
  const usual = JSON.parse(test) as Env
  return closedAt(usual) ? usual : null
}

export async function holdFolders(env: Env = process.env): Promise<void> {
  // Windows keeps APPDATA itself and its parents are not looked at (README).
  if (process.platform === 'win32') return
  const moved = env.APPDATA || env.LOCALAPPDATA || env.HERDR_BOARD_CARDS_DIR || (env.HOME && !ownHome(env.HOME))
  if (!moved) return
  const usual = usualEnv(env)
  if (!usual || MOVERS.every(k => env[k] === usual[k])) return
  const given = Object.fromEntries(MOVERS.map(k => [k, env[k]]))
  const set = (values: Env) => {
    for (const k of MOVERS) {
      if (values[k] === undefined) delete env[k]
      else env[k] = values[k]
    }
  }
  set(usual)
  const { closedView } = await import('./closed-profile.ts')
  // A closed caller keeps the usual folders; another keeps what it was given.
  if (!(await closedView({ cfg: { categories: [] }, cwd: '' }))) set(given)
}

await holdFolders()
