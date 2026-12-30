// The lanes control's picks: the lanes on show, any set of them, in the order they were picked;
// none picked shows every lane. Kept in localStorage as board.filter, which held one lane's id or
// 'all' before: those still read as they did, and one lane (or none) is still written that way.
// While sub-lanes are on (#1251) a pick may be "lane/sub": the lane on show with only the sub-lanes
// picked, not whole; while they are off such a pick shows its lane whole.
import { splitLane } from '../../../src/core/sub-lanes.ts'

/** The lanes on show in the order they were picked; empty: every lane. */
export type LanePicks = readonly string[] & {
  readonly group?: string
  readonly parentId?: string
  readonly emptyParent?: string
  readonly ownOnly?: readonly string[]
}

type Lane = { parentId?: string; nodeOnly?: boolean; id: string; group?: string; alwaysShow?: boolean }

/** Both the toolbar and the editor walk the same two edges. The last
 * edge is always the native lane/sub address, never a visual parent's key. */
export function laneTree<T extends Lane>(categories: readonly T[]) {
  const roots = new Map<string, T[]>()
  const titles = new Map<string, string>()
  for (const lane of categories)
    if (!lane.nodeOnly && lane.parentId && lane.group) titles.set(lane.parentId, lane.group)
  for (const c of categories) {
    const title = c.nodeOnly ? '' : ((c.parentId ? titles.get(c.parentId) : c.group) ?? '')
    const children = roots.get(title) ?? []
    children.push(c)
    roots.set(title, children)
  }
  return roots
}

/** A node can draw its own lanes before the main board's arrive. Empty picks show All
 * while keeping the name. Keep the same filter for effects until the ordered IDs change. */
export function groupPicks(group: string, categories?: readonly Lane[], previous?: LanePicks): LanePicks {
  const key = previous?.parentId ?? `parent:legacy:${group}`
  // A click addresses today's tab. Only a restored pick can predate a rename.
  const current = previous && categories?.find(c => !c.nodeOnly && c.parentId === key)?.group
  const title = current ?? group
  const named = laneTree(categories ?? []).get(title) ?? []
  // Never hand a saved ID to a different parent reusing the same label.
  const members = previous?.parentId && named[0]?.parentId && named[0].parentId !== previous.parentId ? [] : named
  const parentId = members[0]?.parentId ?? previous?.parentId
  const ids = members.map(c => c.id)
  if (
    previous?.group === title &&
    previous.parentId === parentId &&
    previous.length === ids.length &&
    ids.every((id, i) => previous[i] === id)
  )
    return previous
  return Object.assign(ids, { group: title, ...(parentId && { parentId }) })
}

export const groupId = (group: string): string => `group:${group}`

/** No lane picked: the board shows every lane. */
export const ALL_LANES: LanePicks = []

/** Extra lanes for display only. Picking a pin itself isolates it, even with several pins.
 * A named group stays a group even if its only member happens to be pinned. */
export function pinnedLanes(picks: LanePicks, categories: readonly Lane[]): ReadonlySet<string> | undefined {
  if (!picks.length && !picks.emptyParent) return
  const pins = categories.filter(c => c.alwaysShow)
  if (!pins.length || (!picks.group && picks.length === 1 && pins.some(c => c.id === picks[0]))) return
  return new Set(pins.map(c => c.id))
}

/** Whether the lanes control shows lane `category`: picked whole, or some of its sub-lanes (#1251). */
export const laneShown = (picks: LanePicks, category: string, pins?: ReadonlySet<string>): boolean =>
  (!picks.length && !picks.emptyParent) ||
  !!pins?.has(category) ||
  picks.includes(category) ||
  picks.some(p => p.startsWith(`${category}/`))

/**
 * The sub-lanes of `lane` picked (#1251) when only they show it; null when the lane shows whole (or
 * not at all).
 */
export function pickedSubs(picks: LanePicks, lane: string): string[] | null {
  if (picks.ownOnly?.includes(lane)) return []
  if (!picks.length || picks.includes(lane)) return null
  const subs = picks.filter(p => p.startsWith(`${lane}/`)).map(p => p.slice(lane.length + 1))
  return subs.length ? subs : null
}

/**
 * Whether the lanes control shows a card in `lane` and its sub-lane `sub` ('' for the lane itself),
 * #1251: its lane picked whole, or its sub-lane. `sub` null: sub-lanes are off, as laneShown.
 */
export function itemShown(picks: LanePicks, lane: string, sub: string | null, pins?: ReadonlySet<string>): boolean {
  if (!laneShown(picks, lane, pins)) return false
  const subs = sub === null ? null : pickedSubs(picks, lane)
  return !subs || (subs.length === 0 ? !sub : subs.includes(sub ?? ''))
}

/**
 * A click on the lanes control: "All" (`id` 'all') shows every lane; a lane joins the picks, or
 * leaves them. `picks` may be the segments lit (litLanes), "All" among them.
 */
export function toggledLane(picks: LanePicks, id: string): LanePicks {
  if (picks.group) return onlyLane(id)
  if (id === 'all') return ALL_LANES
  const own = picks.filter(p => p !== 'all')
  if (own.includes(id)) return own.filter(p => p !== id)
  // A lane is on show whole or by some of its sub-lanes (#1251): picking one lets the other go.
  const { lane, sub } = splitLane(id)
  return [...own.filter(p => (sub === undefined ? !p.startsWith(`${id}/`) : p !== lane)), id]
}

/** The lanes control's segments lit: the lanes picked, else "All". */
export const litLanes = (picks: LanePicks): readonly string[] =>
  picks.emptyParent ? [] : !picks.length ? ['all'] : picks.group ? [groupId(picks.group)] : picks

/** "Show only", a digit key: that lane alone ('all': every lane). */
export const onlyLane = (id: string): LanePicks => (id === 'all' ? ALL_LANES : [id])

/**
 * A lane that must be on show (a session just started there) joins the picks whole, in place of
 * sub-lanes of it picked (#1251); with none picked, or it picked, it is on show already.
 */
export const withLane = (picks: LanePicks, id: string): LanePicks =>
  (!picks.length && !picks.emptyParent) || picks.includes(id)
    ? picks
    : [...picks.filter(p => !p.startsWith(`${id}/`)), id]

/** The lanes picked, each once, a sub-lane's as its lane (#1251). */
export const pickedLanes = (picks: LanePicks): LanePicks => [...new Set(picks.map(p => splitLane(p).lane))]

/** The lane a new session starts in when nothing else names one: the first picked (a sub-lane's lane, #1251). */
export const firstPicked = (picks: LanePicks): string | null =>
  picks[0] === undefined ? null : splitLane(picks[0]).lane

/**
 * board.filter holds 'all', a lane id, a list of ids or a named group. An old lane id
 * that merely starts like JSON still picks the lane.
 */
export function parseLanes(text: string): LanePicks {
  if (!text || text === 'all') return ALL_LANES
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(text)
      if (Array.isArray(value) && value.every(id => typeof id === 'string'))
        return [...new Set(value.filter(id => id !== '' && id !== 'all'))]
      if (
        value &&
        typeof value === 'object' &&
        'emptyParent' in value &&
        typeof value.emptyParent === 'string' &&
        'parentId' in value &&
        typeof value.parentId === 'string' &&
        value.parentId.startsWith('parent:')
      )
        return Object.assign([], { emptyParent: value.emptyParent, parentId: value.parentId })
      if (value && typeof value === 'object' && 'group' in value && typeof value.group === 'string' && value.group)
        return 'parentId' in value && typeof value.parentId === 'string' && value.parentId.startsWith('parent:')
          ? Object.assign([], { group: value.group, parentId: value.parentId })
          : groupPicks(value.group)
    } catch {
      // A lane id, as before.
    }
  }
  return [text]
}

/** Keep the stable key when available and the name for older readers. */
export function lanesText(picks: LanePicks): string {
  if (picks.emptyParent) return JSON.stringify({ emptyParent: picks.emptyParent, parentId: picks.parentId })
  if (picks.group) return JSON.stringify({ group: picks.group, parentId: picks.parentId })
  return picks.length === 0 ? 'all' : picks.length === 1 ? (picks[0] ?? 'all') : JSON.stringify(picks)
}

/** Addresses are always relative to one project. [] is an explicit cleared selection. */
export type LaneChoices = Readonly<Record<string, readonly string[]>>
