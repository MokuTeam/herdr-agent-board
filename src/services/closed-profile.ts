// Whether whoever runs this command or hook is a session of a closed profile (#1642), and what it
// sees then (core/closed-view.ts). The board tells that itself: the session's card, the profile
// folder of the process and of the processes it came from, never what the call says of itself.
// Without a closed profile in config.json nothing here reads anything past that file.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readCard } from '../adapters/cards.ts'
import { readConfigFile } from '../adapters/config-file.ts'
import { launchDir } from '../adapters/paths.ts'
import { realProcSys } from '../adapters/pi-processes.ts'
import { run } from '../adapters/process.ts'
import { loadProfiles } from '../adapters/profiles.ts'
import { categoryFor } from '../core/categories.ts'
import { type ClosedView, closedCaller, hasClosedProfile } from '../core/closed-view.ts'
import type { SpawnOptions } from '../core/launch/spawn-args.ts'
import { isOwnerServiceKey } from '../core/owner-services.ts'
import type { Profile } from '../core/profiles.ts'
import type { Config } from '../core/types.ts'

/**
 * Set by the board's MCP server on the commands it runs (entrypoints/mcp-http.ts): the agent the
 * board knows the caller to run when not Claude, else '1'.
 */
export const VIA_MCP = 'BOARD_VIA_MCP'

/** The most generations looked at: a shell or two and a wrapper stand between Claude and a command. */
const DEPTH = 16

/** Each process's parent. By ps's own path, whatever PATH the command was given. */
async function parentsOf(): Promise<Map<number, number>> {
  const r = process.platform === 'win32' ? null : await run('/bin/ps', ['-A', '-o', 'pid=', '-o', 'ppid='])
  if (!r || r.error || r.code !== 0) return new Map((await realProcSys.table()).map(row => [row.pid, row.ppid]))
  return new Map(r.stdout.split('\n').map(line => line.trim().split(/\s+/).map(Number) as [number, number]))
}

/**
 * The profile folders a process this one descends from is registered in (sessions/<pid>.json): a
 * command that dropped its session id and CLAUDE_CONFIG_DIR still came from that profile.
 */
async function ancestors(profiles: readonly Profile[]): Promise<{ dir: string; session: string }[]> {
  const parents = await parentsOf()
  const found: { dir: string; session: string }[] = []
  let pid = process.ppid
  for (let i = 0; i < DEPTH && pid > 1; i++) {
    for (const p of profiles) {
      const file = join(p.dir, 'sessions', `${pid}.json`)
      if (existsSync(file)) found.push({ dir: p.dir, session: registeredSession(file) })
    }
    pid = parents.get(pid) ?? 0
  }
  return found
}

/** The session id a registry file names; '' when it does not say. */
function registeredSession(file: string): string {
  try {
    const id = (JSON.parse(readFileSync(file, 'utf8')) as { sessionId?: unknown }).sessionId
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/**
 * The mark the board puts on a start of its own while a profile is closed: a file that is there once.
 * A session cannot say "this start is the board's" by setting a variable.
 */
export function mintStart(): string {
  const token = randomBytes(16).toString('hex')
  mkdirSync(launchDir(), { recursive: true, mode: 0o700 })
  writeFileSync(join(launchDir(), `start-${token}`), '', { mode: 0o600, flag: 'wx' })
  return token
}

export function takeStart(token: string | undefined): boolean {
  if (!token || !/^[0-9a-f]{32}$/.test(token)) return false
  try {
    unlinkSync(join(launchDir(), `start-${token}`))
    return true
  } catch {
    return false
  }
}

interface PaneFacts {
  agent?: string | null | undefined
  agent_session?: { value?: string | null | undefined } | null | undefined
  session?: string | null
}

export interface ClosedProbe {
  cfg: Pick<Config, 'categories'>
  cwd: string
  env?: Readonly<Record<string, string | undefined>>
  /** The session, where the caller has it from its hook input. */
  session?: string
  /** What herdr says of a pane, asked only when the env names no session. */
  paneOf?: (pane: string) => Promise<PaneFacts | undefined>
}

/** The closed caller's view; null for everyone else. */
export async function closedView(o: ClosedProbe): Promise<ClosedView | null> {
  if (!hasClosedProfile(readConfigFile())) return null
  const env = o.env ?? process.env
  const profiles = loadProfiles()
  const pane = env.HERDR_PANE_ID
  let key = o.session || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || ''
  let paneAgent = ''
  if (!key && pane) {
    const p = await o.paneOf?.(pane).catch(() => undefined)
    paneAgent = p?.agent ?? ''
    if (paneAgent) key = p?.agent_session?.value || p?.session || `pane-${pane}`
  }
  const via = env[VIA_MCP]
  const viaMcp = !!via
  const agent = env.CODEX_THREAD_ID
    ? 'codex'
    : env.ANTIGRAVITY_CONVERSATION_ID
      ? 'agy'
      : env.PI_CODING_AGENT
        ? 'pi'
        : [via === '1' ? '' : via, paneAgent].find(a => a && a !== 'claude') || null
  const from = await ancestors(profiles).catch(() => [])
  // What a closed profile's own registry names is who this is, whatever the env or a flag says.
  const shutDirs = new Set(profiles.filter(p => p.closed === true).map(p => p.dir))
  const registered = from.find(a => a.session && shutDirs.has(a.dir))?.session
  if (registered) key = registered
  const card = key ? readCard(key) : null
  const closed = closedCaller({
    profiles,
    env,
    home: homedir(),
    card,
    agent,
    viaMcp,
    // An owner's service is one by its token, which only the MCP server checks.
    ownerService: viaMcp && isOwnerServiceKey(key),
    ancestorDirs: from.map(a => a.dir),
  })
  if (!closed) return null
  const lane = (typeof card?.category === 'string' && card.category) || categoryFor(o.cfg as Config, o.cwd) || null
  return { self: key, profile: closed.profile, lane }
}

/**
 * The start a closed session may ask for: an executor of its own profile, in its own lane, on this
 * computer. What it leaves out is filled with its own; anything else is refused.
 */
export function closedStart(o: SpawnOptions, view: ClosedView): SpawnOptions {
  const refused = () => new Error('not available to sessions of this profile')
  if (!view.profile || !view.lane) throw refused()
  const elsewhere = [o.thread, o.resume, o.fork, o.sessionId, o.pane, o.configDir, o.keepEnv, o.agent, o.workdeskWorker]
  if (elsewhere.some(v => v !== undefined && v !== false)) throw refused()
  if (o.device !== undefined && o.device !== 'local') throw refused()
  if (o.profile !== undefined && o.profile !== view.profile) throw refused()
  if (o.lane !== undefined && o.lane.toLowerCase() !== view.lane) throw refused()
  const { device: _, ...rest } = o
  return { ...rest, profile: view.profile, lane: view.lane }
}
