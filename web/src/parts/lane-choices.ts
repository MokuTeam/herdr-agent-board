// Loaded only for a board with groups. Plain boards keep their standard
// reducer and never need to load, read or write grouped choices.
import { useEffect } from 'react'
import type { BoardCategory } from '../../../src/core/payload.ts'
import { SUB_ID, splitLane } from '../../../src/core/sub-lanes.ts'
import {
  ALL_LANES,
  groupPicks,
  type LaneChoices,
  type LanePicks,
  laneTree,
  onlyLane,
  pickedLanes,
  toggledLane,
  withLane,
} from '../models/lane-picks.ts'
import { type BoardAction, type BoardUi, boardUi as plain } from '../state/board-ui.ts'
import { laneStorageKey, storage } from '../state/storage.ts'

function readChoices(text: string, parents = false): LaneChoices {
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

function wholeLane(filter: LanePicks, choices: LaneChoices, id: string) {
  if (!Object.hasOwn(choices, id)) return { filter, laneChoices: choices }
  const laneChoices = { ...choices }
  delete laneChoices[id]
  return { filter: withEmpty(filter, laneChoices), laneChoices }
}

function chooseLane(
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

function reconcileChoices(choices: LaneChoices, filter: LanePicks, categories: readonly BoardCategory[]) {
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

function rememberParent(choices: LaneChoices, filter: LanePicks, id: string, categories?: readonly BoardCategory[]) {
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

function openParent(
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

function reconcileParents(choices: LaneChoices, filter: LanePicks, categories: BoardCategory[]) {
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
export function savedChoices(
  read: (key: string, fallback: string) => string = (key, fallback) => storage.get(laneStorageKey(key), fallback),
) {
  return {
    parentChoices: readChoices(read('board.parentChoices', '{}'), true),
    laneChoices: readChoices(read('board.laneChoices', '{}')),
  }
}

export function boardUi(state: BoardUi, action: BoardAction): BoardUi {
  switch (action.type) {
    case 'pickGroup':
      return {
        ...state,
        filter: openParent(action.group, action.categories, state.filter, state.parentChoices, state.laneChoices),
      }
    case 'filter':
    case 'toggleLane': {
      const picked = chooseLane(
        state.filter,
        state.laneChoices,
        action.id,
        action.type === 'toggleLane',
        action.categories,
      )
      return {
        ...state,
        ...picked,
        ...rememberParent(state.parentChoices, picked.filter, action.id, action.categories),
      }
    }
    case 'showLane': {
      const filter = withLane(state.filter, action.id)
      const shown = wholeLane(filter, state.laneChoices, action.id)
      return shown.filter === state.filter && shown.laneChoices === state.laneChoices ? state : { ...state, ...shown }
    }
    case 'settle': {
      const next = plain(state, action)
      const selected = next.filter
      let saved = action.saved ?? state
      // The plain reducer has already applied these clicks. Update only
      // memory from their actual results, without replaying any UI action.
      if (action.saved && state.interim) {
        const choices = { ...saved.laneChoices }
        let parents = saved.parentChoices
        for (const [id, picks] of state.interim) {
          const { lane, sub } = splitLane(id)
          if (!action.categories?.some(c => c.id === lane && c.group && !c.nodeOnly)) continue
          if (sub) choices[lane] = picks.filter(p => p.startsWith(`${lane}/`)).map(p => splitLane(p).sub ?? '')
          else delete choices[lane]
          parents = rememberParent(parents, picks, id, action.categories).parentChoices
        }
        saved = { parentChoices: parents, laneChoices: choices }
      }
      const { filter: manual, laneChoices } =
        action.subLanes && action.categories
          ? reconcileChoices(saved.laneChoices, selected, action.categories)
          : { filter: selected, laneChoices: saved.laneChoices }
      const { filter, parentChoices } =
        action.categories && action.fresh !== false
          ? reconcileParents(saved.parentChoices, manual, action.categories)
          : { filter: manual, parentChoices: state.parentChoices }

      return !next.interim &&
        next.filter === filter &&
        next.parentChoices === parentChoices &&
        next.laneChoices === laneChoices
        ? next
        : { ...next, filter, parentChoices, laneChoices, interim: action.saved ? undefined : next.interim }
    }
    default:
      return plain(state, action)
  }
}

// Preferences load after the first render. Pruning the last missing lane
// can yield the initial {} again, so compare with storage, not that render.
function useChoiceStorage(key: string, choices: LaneChoices) {
  const value = JSON.stringify(choices)
  useEffect(() => {
    if (storage.get(key, '{}') !== value) storage.set(key, value)
  }, [key, value])
}

export function Save({ ui }: { ui: BoardUi }) {
  useChoiceStorage(laneStorageKey('board.parentChoices'), ui.parentChoices)
  useChoiceStorage(laneStorageKey('board.laneChoices'), ui.laneChoices)
  return null
}
