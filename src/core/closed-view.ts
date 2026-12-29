// A closed profile (#1642): config.json `profiles[].closed`, off by default. What a session of one
// may get from the board: its own lane, the sessions of its own profile, and nothing else. One rule,
// which the brief, the wake hook and the `board` command ask.
//
// Pure: the callers read the card, the env and the config and hand them in.
import { type Profile, profileForDir, resolveProfileDir, sessionProfile } from './profiles.ts'
import type { Card, Config, Item } from './types.ts'

/** The closed caller: its own key ('' when not known), profile (null: not known) and lane. */
export interface ClosedView {
  /** The processes it came from do not say which session this is, or say another than it names. */
  stranger?: boolean
  /** herdr reports another session in the pane its env names. */
  foreignPane?: boolean
  /** The pane its env names is its own, as herdr says. */
  pane?: boolean
  /** It runs under the board's MCP server, which says who calls. */
  relayed?: boolean
  self: string
  profile: string | null
  lane: string | null
}

/** config.json closes a profile. Without one nothing below asks anything of anyone. */
export function hasClosedProfile(raw: { profiles?: unknown } | null | undefined): boolean {
  const list = raw?.profiles
  return Array.isArray(list) && list.some(p => !!p && typeof p === 'object' && (p as Profile).closed === true)
}

export interface CallerFacts {
  /** The profiles config.json lists, merged with the folders found (loadProfiles). */
  profiles: readonly Profile[]
  env: Readonly<Record<string, string | undefined>>
  home: string
  platform?: string
  /** The card of the caller's session. */
  card: Pick<Card, 'profile' | 'profileDir' | 'profileWant'> | null
  /** What the board knows the caller runs, when not Claude: 'codex', 'agy', 'pi'. */
  agent: string | null
  /** The call came through the board's MCP server: there is no owner at a terminal behind it. */
  viaMcp?: boolean
  /** The board's own MCP server says one of the owner's services calls (core/owner-services.ts). */
  ownerService?: boolean
  /** Profile folders whose registry of running sessions names a process this one was started by. */
  ancestorDirs?: readonly string[]
}

/**
 * The profile of a closed caller (null: not known); false when the caller is not closed. A folder of
 * a closed profile closes it whatever else is known. A Claude session whose profile cannot be told
 * is closed; an agent the board knows to be another one, and the owner's own terminal, are not.
 */
export function closedCaller(f: CallerFacts): { profile: string | null } | false {
  const closed = new Set(f.profiles.filter(p => p.closed === true).map(p => p.id))
  if (!closed.size) return false
  const dirOf = (v: string) => resolveProfileDir(v, f.home, f.platform)
  const envDir = f.env.CLAUDE_CONFIG_DIR?.trim()
  // Under the MCP server CLAUDECODE is the board server's own, not the caller's.
  const claudeCode = !f.viaMcp && (!!f.env.CLAUDECODE || !!f.ancestorDirs?.length)
  const claude = !!(f.env.CLAUDE_CODE_SESSION_ID || claudeCode || envDir) && !f.agent
  const found: (string | null)[] = []
  const at = (dir: string) => found.push(profileForDir(f.profiles, dirOf(dir))?.id ?? null)
  if (envDir) at(envDir)
  // Under the MCP server the ancestors are the server's: they may close a caller, never tell who it is.
  for (const dir of f.ancestorDirs ?? []) {
    const id = profileForDir(f.profiles, dirOf(dir))?.id
    if (!f.viaMcp || (id !== undefined && closed.has(id))) at(dir)
  }
  const card = f.card?.profileDir || f.card?.profile ? sessionProfile(f.card, f.profiles).profile : undefined
  // A folder on the card that no profile lists any more (renamed) gives way to the open profile a
  // parent process is registered in: the hook writes the card again, and the session recovers.
  const openParent =
    !f.viaMcp &&
    (f.ancestorDirs ?? []).some(dir => {
      const id = profileForDir(f.profiles, dirOf(dir))?.id
      return id !== undefined && !closed.has(id)
    })
  if (card !== undefined && !(card === null && openParent)) found.push(card ?? null)
  const shut = found.find(id => id !== null && closed.has(id))
  if (shut !== undefined) return { profile: shut }
  if (f.agent || f.ownerService) return false
  // A Claude session with no folder anywhere is in the default one, as Claude Code reads it. Through
  // the MCP server only one the board has a card of: a session id alone is anyone's word.
  if (claude && !found.length && (!f.viaMcp || f.card)) at('')
  if (!claude && !f.viaMcp) return false
  return found.length && found.every(id => id !== null) ? false : { profile: null }
}

/**
 * A line another computer asks to type that names who sent it (#1642): a board of a version that
 * does not veil them. It is not typed into a closed session.
 */
export const namesAnother = (text: string): boolean =>
  /^\[board (?:reminder|schedule [^\]:]*) from (?!the board \(S-|watch\b)/.test(text)

/** A session a closed caller may know of: itself, and those of its own profile. */
export function seesItem(view: ClosedView, item: Pick<Item, 'key' | 'profile'>): boolean {
  return item.key === view.self || (view.profile !== null && item.profile === view.profile)
}

/** The sessions a closed caller sees, each with no lane but its own lane's name. */
export function visibleItems(view: ClosedView, items: readonly Item[]): Item[] {
  return items
    .filter(i => seesItem(view, i))
    .map(i => {
      if (i.category === view.lane) return i
      const { subLane: _, ...rest } = i
      return { ...rest, category: '' }
    })
}

/** `cfg` with the closed caller's own lane alone. */
export function ownLanes<C extends Pick<Config, 'categories'>>(cfg: C, lane: string | null): C {
  return { ...cfg, categories: cfg.categories.filter(c => c.id === lane) }
}

/** What the brief of a closed session says besides: what the board will refuse it. */
export const closedBriefLine =
  "[agent-board] This session's profile is closed: the board shows it its own lane and the sessions of its own profile only. Threads of its lane: `board thread new|show|post|done|ask|set|watch`. Executors: `spawn-agent` in this profile and lane. A message from outside is answered with `board send` to the address it names. Team, the calendar, moves and other profiles or lanes are not available."

/**
 * Every `board` command and what a closed caller gets of it: 'own' acts on its own session,
 * 'filtered' lists only what it sees, 'refused' is not for it. A command not named here is refused
 * too, and the test that walks cli.ts fails until it is.
 */
export const CLOSED_COMMANDS: Readonly<Record<string, 'own' | 'filtered' | 'refused'>> = {
  help: 'own',
  cats: 'filtered',
  'lane-master': 'refused',
  list: 'filtered',
  agents: 'filtered',
  tail: 'filtered',
  show: 'own',
  cat: 'own',
  doing: 'own',
  wait: 'own',
  ask: 'own',
  done: 'own',
  clear: 'own',
  favorite: 'own',
  restart: 'own',
  remind: 'own',
  every: 'own',
  schedule: 'own',
  unschedule: 'own',
  todo: 'own',
  compact: 'own',
  sleep: 'own',
  presence: 'own',
  // On the board's own server: the session's own browser there (core/desktop.ts), as a command and
  // as its MCP, and its own start with its profile's secrets (`board launch`).
  browser: 'own',
  'browser-mcp': 'own',
  launch: 'own',
  // Its tools are each held to the rule where they run.
  mcp: 'filtered',
  archive: 'refused',
  away: 'refused',
  backup: 'refused',
  cal: 'refused',
  'call-end': 'refused',
  'call-report': 'refused',
  'call-start': 'refused',
  db: 'refused',
  decisions: 'refused',
  doctor: 'refused',
  fork: 'refused',
  handoff: 'refused',
  housekeeping: 'refused',
  journal: 'refused',
  // The domain login of the board's own server: the owner's.
  login: 'refused',
  master: 'refused',
  move: 'refused',
  node: 'refused',
  nodes: 'refused',
  'ns-sessions': 'refused',
  remote: 'refused',
  resume: 'refused',
  secret: 'refused',
  // To its own profile, or to an address it was given (runSend).
  send: 'filtered',
  spend: 'refused',
  switch: 'refused',
  team: 'refused',
  'tg-key': 'refused',
  // Its lane's threads its profile takes part in (entrypoints/thread-cli.ts).
  thread: 'filtered',
  time: 'refused',
  tunnel: 'refused',
  update: 'refused',
  workdesk: 'refused',
}
