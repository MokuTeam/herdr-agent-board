// A closed profile (#1642): config.json `profiles[].closed`, off by default. What a session of one
// may get from the board: its own lane, the sessions of its own profile, and nothing else. One rule,
// which the brief, the wake hook and the `board` command ask.
//
// Pure: the callers read the card, the env and the config and hand them in.
import { type Profile, profileForDir, resolveProfileDir, sessionProfile } from './profiles.ts'
import type { Card, Config, Item } from './types.ts'

/** The closed caller: its own key ('' when not known), profile (null: not known) and lane. */
export interface ClosedView {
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
  card: Pick<Card, 'profile' | 'profileDir' | 'profileWant' | 'agent'> | null
  /** What the board knows the caller runs, when not Claude: 'codex', 'agy', 'pi'. */
  agent: string | null
  /** The call came through the board's MCP server: there is no owner at a terminal behind it. */
  viaMcp?: boolean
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
  const claude = !!(f.env.CLAUDE_CODE_SESSION_ID || f.env.CLAUDECODE || envDir) && !f.agent
  const found: (string | null)[] = []
  const at = (dir: string) => found.push(profileForDir(f.profiles, dirOf(dir))?.id ?? null)
  if (envDir) at(envDir)
  const card = f.card?.profileDir || f.card?.profile ? sessionProfile(f.card, f.profiles).profile : undefined
  if (card !== undefined) found.push(card ?? null)
  const shut = found.find(id => id !== null && closed.has(id))
  if (shut !== undefined) return { profile: shut }
  if (f.agent) return false
  // A Claude session with no folder anywhere is in the default one, as Claude Code reads it.
  if (claude && !found.length) at('')
  if (!claude && !f.viaMcp) return false
  return found.length && found.every(id => id !== null) ? false : { profile: null }
}

/** A session a closed caller may know of: itself, and those of its own profile. */
export function seesItem(view: ClosedView, item: Pick<Item, 'key' | 'profile'>): boolean {
  return item.key === view.self || (view.profile !== null && item.profile === view.profile)
}

/** The sessions a closed caller sees, each with no lane but its own lane's name. */
export function visibleItems(view: ClosedView, items: readonly Item[]): Item[] {
  return items
    .filter(i => seesItem(view, i))
    .map(i => (i.category === view.lane ? i : { ...i, category: '', subLane: undefined }))
}

/** `cfg` with the closed caller's own lane alone. */
export function ownLanes<C extends Pick<Config, 'categories'>>(cfg: C, lane: string | null): C {
  return { ...cfg, categories: cfg.categories.filter(c => c.id === lane) }
}
