// The board's lanes: colours, the default settings, and how raw settings from config.json become
// a Config. Categories are the board's lanes, in this order; `paths` guess the category of a
// session from its folder (the longest match wins) until the agent sets one itself. Agents may
// use ids that are not listed: they get a lane too.
import { t } from './lang.ts'
import { SUB_ID, subLanesOn } from './sub-lanes.ts'
import type { Category, Config, SubLane } from './types.ts'

// Apple's system colors; a category's color is one of these names or a #hex.
export const PALETTE: Readonly<Record<string, string>> = {
  blue: '#007AFF',
  cyan: '#32ADE6',
  teal: '#30B0C7',
  mint: '#00C7BE',
  green: '#34C759',
  yellow: '#FFCC00',
  orange: '#FF9500',
  red: '#FF3B30',
  pink: '#FF2D55',
  magenta: '#FF2D55',
  purple: '#AF52DE',
  indigo: '#5856D6',
  brown: '#A2845E',
  gray: '#8E8E93',
  white: '#8E8E93',
}

export const validColor = (c: unknown): boolean => !!PALETTE[String(c)] || /^#[0-9a-f]{3,8}$/i.test(String(c))

export const colorHex = (c: string): string => PALETTE[c] ?? (validColor(c) ? c : (PALETTE.gray as string))

export const DEFAULT_CONFIG: Config = {
  // "auto" (the system's language), "en" or "ru": the board's texts and the language agents
  // write their cards in.
  language: 'auto',
  // A start; lanes for clients come from the agents (`board cat <id> "<Title>"`) or the web
  // board's category editor, which also sets the folders that guess a session's lane. These
  // three have no title of their own: they read in the board's language until one is given.
  categories: [
    { id: 'work', color: 'cyan', paths: [] },
    { id: 'personal', color: 'green', paths: [] },
    { id: 'other', color: 'gray', paths: [] },
  ],
  // workspace: a workspace of its own that stays open (default); tab: a tab in the current
  // workspace; overlay: over the current pane, closed when you leave it
  placement: 'workspace',
  workspace: 'Board',
  refreshSec: 2,
  // herdr-wake router, for sleeping sessions; the board works without it
  wakeUrl: 'http://127.0.0.1:12421',
  // A reminder due while its session works or waits on a dialog is tried this long, then missed.
  scheduleWaitMin: 240,
  // The web board's terminal (a shell in a session's folder, the session's own pane): false
  // turns it off, say for a board opened from elsewhere through a tunnel.
  terminal: true,
}

/** Title of a lane that has none: the built-in ones in the board's language, else the id. */
export function builtinTitle(id: string): string {
  const key = `lane.${id}`
  const title = t(key)
  return title === key ? id : title
}

/**
 * A category entry a lane is made of: an object (a hand-edited file may hold others: null, a
 * string, a number, a list, which upstream crashed on or spread into a lane of garbage).
 */
const isEntry = (c: unknown): c is object => typeof c === 'object' && c !== null && !Array.isArray(c)

/** Raw settings (as read from config.json, or nothing) merged over the defaults. */
export function normalizeConfig(raw: unknown): Config {
  const file = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  // Every object is a lane with its fields as they are, as upstream's are: a hand-edited one
  // without a string id too (a number still routes its folders; one with no id is a lane at the end).
  const listed = (Array.isArray(file.categories) ? file.categories.filter(isEntry) : []) as Category[]
  const cats = listed.length ? listed : structuredClone(DEFAULT_CONFIG.categories)
  return {
    ...DEFAULT_CONFIG,
    ...file,
    categories: cats.map(c => (c.title ? c : { ...c, title: builtinTitle(c.id) })),
  } as Config
}

const norm = (p: unknown): string =>
  String(p ?? '')
    .replace(/[\\/]+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase()

type LaneConfig = { categories?: readonly Category[]; subLanes?: unknown } | null | undefined

/** The category id configured for a folder, or null. */
export function categoryFor(cfg: LaneConfig, cwd: string): string | null {
  return laneFor(cfg, cwd).lane
}

/**
 * The lane and sub-lane configured for a folder (#1251): the longest of the lanes' folders and, while
 * sub-lanes are on, their sub-lanes' folders (a sub-lane's folder puts a session in its lane too).
 */
export function laneFor(cfg: LaneConfig, cwd: string): { lane: string | null; sub?: string } {
  const dir = norm(cwd)
  const subs = subLanesOn(cfg)
  let best: { lane: string | null; sub?: string } = { lane: null }
  let bestLen = -1
  const match = (paths: Iterable<unknown> | undefined, lane: string, sub?: string) => {
    for (const p of paths ?? []) {
      const n = norm(p)
      if (n && (dir === n || dir.startsWith(`${n}/`)) && n.length > bestLen) {
        best = { lane, ...(sub && { sub }) }
        bestLen = n.length
      }
    }
  }
  for (const c of cfg?.categories ?? []) {
    match(c.paths, c.id)
    if (subs) for (const s of subLanesIn(c)) match(Array.isArray(s.paths) ? s.paths : [], c.id, s.id)
  }
  return best
}

/**
 * A lane's configured sub-lanes (#1251): the entries with a sub-lane id (SUB_ID), as config.json has
 * them; a hand-edited id that is none never reaches a card, the payload or the page.
 */
export function subLanesIn(c: Pick<Category, 'subLanes'> | null | undefined): SubLane[] {
  const list = c?.subLanes
  return Array.isArray(list)
    ? list.filter(
        (s): s is SubLane => typeof s === 'object' && s !== null && typeof s.id === 'string' && SUB_ID.test(s.id),
      )
    : []
}

export function hasLaneMaster(cfg: Pick<Config, 'categories' | 'subLanes'>): boolean {
  const subs = subLanesOn(cfg)
  return !!cfg.categories?.some(c => c?.laneMaster?.master || (subs && subLanesIn(c).some(s => s.laneMaster?.master)))
}

/** Sort key of a lane: config order, with lanes agents made up just before "other". */
export function laneRank(cfg: Pick<Config, 'categories'>, id: string): number {
  const order = cfg.categories.map(c => c.id)
  const i = order.indexOf(id)
  if (i >= 0) return i
  const other = order.indexOf('other')
  return other >= 0 ? other - 0.5 : order.length
}

/** Category record for an id, including ids agents made up. */
export function categoryInfo(cfg: Pick<Config, 'categories'>, id: string): Category & { title: string } {
  const found = cfg.categories.find(c => c.id === id)
  return { id, color: 'gray', paths: [], ...found, title: found?.title ?? builtinTitle(id) }
}

// The same short title in hand-written settings and the Categories panel. Only lanes have one.
export const laneGroup = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 40) : '')

/** Lane id shape accepted by launch requests and `spawn-agent --lane`. */
export const LANE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/

/**
 * A session's real lane from its board item (#903): null when `other` is only an unmatched folder
 * fallback (not set on its card and not matched by a configured `other` path).
 */
export function itemLane(
  item: { category?: unknown; categorySet?: unknown; cwd?: unknown } | null | undefined,
  cfg?: { categories: readonly Category[] },
): string | null {
  const cat = typeof item?.category === 'string' ? item.category.trim().toLowerCase() : ''
  if (!cat || !/^[a-z0-9_-]{1,64}$/.test(cat)) return null
  if (
    cat === 'other' &&
    item?.categorySet !== true &&
    !(cfg && typeof item?.cwd === 'string' && categoryFor(cfg, item.cwd) === 'other')
  )
    return null
  return cat
}

/** Pick the lane for a spawned session (#903): explicit --lane > folder match > caller's lane. */
export function resolveSpawnLane(o: {
  explicit?: string | null | undefined
  folderLane?: string | null | undefined
  callerLane?: string | null | undefined
}): string | undefined {
  return o.explicit || o.folderLane || o.callerLane || undefined
}

/**
 * The sub-lane for a spawned session (#1251), from whatever gave resolveSpawnLane its lane: the one
 * --lane names with it (a bare --lane is the lane itself), the folder's, or the caller's.
 */
export function resolveSpawnSub(o: {
  explicit?: string | null | undefined
  explicitSub?: string | null | undefined
  folderLane?: string | null | undefined
  folderSub?: string | null | undefined
  callerLane?: string | null | undefined
  callerSub?: string | null | undefined
}): string | undefined {
  if (o.explicit) return o.explicitSub || undefined
  if (o.folderLane) return o.folderSub || undefined
  return (o.callerLane && o.callerSub) || undefined
}
