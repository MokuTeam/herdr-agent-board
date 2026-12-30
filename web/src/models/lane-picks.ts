// The lanes control's picks: the lanes on show, any set of them, in the order they were picked;
// none picked shows every lane. Kept in localStorage as board.filter, which held one lane's id or
// 'all' before: those still read as they did, and one lane (or none) is still written that way.
// While sub-lanes are on (#1251) a pick may be "lane/sub": the lane on show with only the sub-lanes
// picked, not whole; while they are off such a pick shows its lane whole.
import type { BoardCategory } from '../../../src/core/payload.ts'
import { SUB_ID, splitLane } from '../../../src/core/sub-lanes.ts'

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

export function readChoices(text: string, parents = false): LaneChoices {
  try {
    const raw: unknown = JSON.parse(text)
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      return Object.fromEntries(
        Object.entries(raw).filter(
          ([id, subs]) =>
            (parents ? id.startsWith('parent:') : SUB_ID.test(id)) &&
            Array.isArray(subs) &&
            subs.every(s => typeof s === 'string' && SUB_ID.test(s)),
        ),
      )
  } catch {}
  return {}
}

// An explicit empty pick shows only the project's own cards. All clears
// the override. Keep the stored filter readable by older versions.
function withEmpty(picks: LanePicks, choices: LaneChoices): LanePicks {
  if (picks.group) return picks
  const ownOnly = picks.filter(id => Object.hasOwn(choices, id) && choices[id]?.length === 0)
  if (!ownOnly.length) return picks.ownOnly ? [...picks] : picks
  if (ownOnly.length === picks.ownOnly?.length && ownOnly.every((id, i) => id === picks.ownOnly?.[i])) return picks
  return Object.assign([...picks], { ownOnly })
}

export function wholeLane(filter: LanePicks, choices: LaneChoices, id: string) {
  if (!Object.hasOwn(choices, id)) return { filter, laneChoices: choices }
  const laneChoices = { ...choices }
  delete laneChoices[id]
  return { filter: withEmpty(filter, laneChoices), laneChoices }
}

export function chooseLane(
  filter: LanePicks,
  choices: LaneChoices,
  id: string,
  toggle: boolean,
  categories?: readonly BoardCategory[],
) {
  const { lane, sub } = splitLane(id)
  let next = toggle ? toggledLane(filter, id) : onlyLane(id)
  let laneChoices = choices
  if (id === 'all') return { filter: next, laneChoices }
  if (!toggle && !sub) return wholeLane(next, choices, lane)
  if (!categories?.some(c => c.id === lane && c.group && !c.nodeOnly))
    return { filter: withEmpty(next, choices), laneChoices: choices }
  if (sub) {
    const selected = next.filter(p => p.startsWith(`${lane}/`)).map(p => p.slice(lane.length + 1))
    laneChoices = { ...choices, [lane]: selected }
    if (!selected.length) next = [...next, lane]
  } else if (!filter.group && (filter.ownOnly?.includes(lane) || filter.some(p => p.startsWith(`${lane}/`)))) {
    return wholeLane(next.includes(lane) ? next : [...next, lane], choices, lane)
  } else {
    const saved = Object.hasOwn(choices, lane) ? choices[lane] : undefined
    if (saved?.length && next.includes(lane))
      next = next.flatMap(p => (p === lane ? saved.map(s => `${lane}/${s}`) : [p]))
  }
  return { filter: withEmpty(next, laneChoices), laneChoices }
}

export function reconcileChoices(choices: LaneChoices, filter: LanePicks, categories: readonly BoardCategory[]) {
  const grouped = new Set(categories.filter(c => c.group && !c.nodeOnly).map(c => c.id))
  if (!grouped.size && !Object.keys(choices).length) return { filter, laneChoices: choices }
  const valid = new Map(categories.map(c => [c.id, new Set(c.subLanes?.map(s => s.id))]))
  let changed: Record<string, readonly string[]> | undefined
  for (const [id, subs] of Object.entries(choices)) {
    const known = valid.get(id)
    if (!grouped.has(id) || !known?.size) {
      changed ??= { ...choices }
      delete changed[id]
    } else if (subs.some(s => !known.has(s))) {
      changed ??= { ...choices }
      changed[id] = subs.filter(s => known.has(s))
    }
  }
  let picks = filter
  if (!filter.group) {
    const released = new Set<string>()
    const keep = filter.filter(p => {
      const { lane, sub } = splitLane(p)
      if (!grouped.has(lane) && valid.has(lane)) {
        if (sub && Object.hasOwn(choices, lane)) {
          released.add(lane)
          return false
        }
        return true
      }
      return sub ? valid.get(lane)?.has(sub) : valid.has(lane)
    })
    // Older pages stored only the active addresses. Import the valid ones
    // in pick order, without replacing an explicit empty or newer choice.
    for (const address of keep) {
      const { lane, sub } = splitLane(address)
      if (!sub || !grouped.has(lane) || Object.hasOwn(choices, lane)) continue
      changed ??= { ...choices }
      changed[lane] = [...(Object.hasOwn(changed, lane) ? (changed[lane] ?? []) : []), sub]
    }
    if (keep.length !== filter.length) picks = [...keep, ...released]
  }
  const laneChoices = changed ?? choices
  return { filter: withEmpty(picks, laneChoices), laneChoices }
}

// Visual parents have no card address. Remember their direct children in pick
// order, independently of the native sub-lanes picked inside each child.
const parentKey = (title: string, key?: string) => key ?? `parent:legacy:${title}`

export function rememberParent(
  choices: LaneChoices,
  filter: LanePicks,
  id: string,
  categories?: readonly BoardCategory[],
) {
  const lane = splitLane(id).lane
  const row = categories?.find(c => c.id === lane && !c.nodeOnly)
  if (!row?.group || !categories) return { parentChoices: choices, filter }
  const key = parentKey(row.group, row.parentId)
  const members = new Set(categories.filter(c => !c.nodeOnly && c.group === row.group).map(c => c.id))
  const ids = pickedLanes(filter).filter(p => members.has(p))
  return {
    parentChoices: { ...choices, [key]: ids },
    filter: filter.length ? filter : Object.assign([], { emptyParent: row.group, parentId: key }),
  }
}

export function openParent(
  title: string,
  categories: BoardCategory[],
  current: LanePicks,
  parents: LaneChoices,
  children: LaneChoices,
): LanePicks {
  const all = groupPicks(title, categories)
  const key = parentKey(title, all.parentId)
  const saved = parents[key]
  // Clicking the open frame's heading goes back to all its children.
  if (!saved || current.emptyParent === title || (!current.group && pickedLanes(current).some(id => all.includes(id))))
    return all
  const ids = saved.filter(id => all.includes(id))
  if (!ids.length) return Object.assign([], { emptyParent: title, parentId: key })
  return withEmpty(
    ids.flatMap(id => (children[id]?.length ? children[id].map(sub => `${id}/${sub}`) : [id])),
    children,
  )
}

export function reconcileParents(choices: LaneChoices, filter: LanePicks, categories: BoardCategory[]) {
  const members = new Map<string, Set<string>>()
  const titles = new Map<string, string>()
  for (const [title, rows] of laneTree(categories)) {
    if (!title) continue
    const key = parentKey(title, rows[0]?.parentId)
    members.set(key, new Set(rows.map(c => c.id)))
    titles.set(key, title)
  }
  let changed: Record<string, readonly string[]> | undefined
  const selected = filter.group ? [] : pickedLanes(filter)
  // Older pages only stored the active board.filter. Seed the remembered
  // subset from its exact IDs once, without turning a named All into a subset.
  for (const [key, allowed] of members) {
    if (choices[key]) continue
    const active = selected.filter(id => allowed.has(id))
    if (active.length) {
      changed ??= { ...choices }
      changed[key] = active
    }
  }
  for (const [key, ids] of Object.entries(choices)) {
    const allowed = members.get(key)
    if (!allowed) {
      changed ??= { ...choices }
      delete changed[key]
      // The first edit can assign an opaque ID to a legacy parent. A reused
      // label alone is insufficient evidence of identity.
      if (key.startsWith('parent:legacy:')) {
        const title = key.slice('parent:legacy:'.length)
        const replacement = categories.find(c => !c.nodeOnly && c.group === title)?.parentId
        if (replacement && !choices[replacement] && ids.length && ids.every(id => members.get(replacement)?.has(id)))
          changed[replacement] = ids
      }
    } else if (ids.some(id => !allowed.has(id))) {
      changed ??= { ...choices }
      changed[key] = ids.filter(id => allowed.has(id))
    }
  }
  let picks = filter
  if (filter.emptyParent && filter.parentId) {
    const title = titles.get(filter.parentId)
    if (title !== filter.emptyParent)
      picks = title ? Object.assign([], { emptyParent: title, parentId: filter.parentId }) : ALL_LANES
  }
  return { filter: picks, parentChoices: changed ?? choices }
}
