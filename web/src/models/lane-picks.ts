// The lanes control's picks: the lanes on show, any set of them, in the order they were picked;
// none picked shows every lane. Kept in localStorage as board.filter, which held one lane's id or
// 'all' before: those still read as they did, and one lane (or none) is still written that way.
// While sub-lanes are on (#1251) a pick may be "lane/sub": the lane on show with only the sub-lanes
// picked, not whole; while they are off such a pick shows its lane whole.
import { splitLane } from '../../../src/core/sub-lanes.ts'

/** The lanes on show in the order they were picked; empty: every lane. */
export type LanePicks = readonly string[]

/** No lane picked: the board shows every lane. */
export const ALL_LANES: LanePicks = []

/** Whether the lanes control shows lane `category`: picked whole, or some of its sub-lanes (#1251). */
export const laneShown = (picks: LanePicks, category: string): boolean =>
  !picks.length || picks.includes(category) || picks.some(p => p.startsWith(`${category}/`))

/**
 * The sub-lanes of `lane` picked (#1251) when only they show it; null when the lane shows whole (or
 * not at all).
 */
export function pickedSubs(picks: LanePicks, lane: string): string[] | null {
  if (!picks.length || picks.includes(lane)) return null
  const subs = picks.filter(p => p.startsWith(`${lane}/`)).map(p => p.slice(lane.length + 1))
  return subs.length ? subs : null
}

/**
 * Whether the lanes control shows a card in `lane` and its sub-lane `sub` ('' for the lane itself),
 * #1251: its lane picked whole, or its sub-lane. `sub` null: sub-lanes are off, as laneShown.
 */
export function itemShown(picks: LanePicks, lane: string, sub: string | null): boolean {
  if (!laneShown(picks, lane)) return false
  const subs = sub === null ? null : pickedSubs(picks, lane)
  return !subs || subs.includes(sub ?? '')
}

/**
 * A click on the lanes control: "All" (`id` 'all') shows every lane; a lane joins the picks, or
 * leaves them. `picks` may be the segments lit (litLanes), "All" among them.
 */
export function toggledLane(picks: readonly string[], id: string): LanePicks {
  if (id === 'all') return ALL_LANES
  const own = picks.filter(p => p !== 'all')
  if (own.includes(id)) return own.filter(p => p !== id)
  // A lane is on show whole or by some of its sub-lanes (#1251): picking one lets the other go.
  const { lane, sub } = splitLane(id)
  return [...own.filter(p => (sub === undefined ? !p.startsWith(`${id}/`) : p !== lane)), id]
}

/** The lanes control's segments lit: the lanes picked, else "All". */
export const litLanes = (picks: LanePicks): readonly string[] => (picks.length ? picks : ['all'])

/** "Show only", a digit key: that lane alone ('all': every lane). */
export const onlyLane = (id: string): LanePicks => (id === 'all' ? ALL_LANES : [id])

/**
 * A lane that must be on show (a session just started there) joins the picks whole, in place of
 * sub-lanes of it picked (#1251); with none picked, or it picked, it is on show already.
 */
export const withLane = (picks: LanePicks, id: string): LanePicks =>
  !picks.length || picks.includes(id) ? picks : [...picks.filter(p => !p.startsWith(`${id}/`)), id]

/** The lanes picked, each once, a sub-lane's as its lane (#1251). */
export const pickedLanes = (picks: LanePicks): LanePicks => [...new Set(picks.map(p => splitLane(p).lane))]

/** The lane a new session starts in when nothing else names one: the first picked (a sub-lane's lane, #1251). */
export const firstPicked = (picks: LanePicks): string | null =>
  picks[0] === undefined ? null : splitLane(picks[0]).lane

/**
 * board.filter as stored: 'all', one lane's id (as before), or a JSON list of them. Text that is
 * no such list is one lane's id, whatever it starts with.
 */
export function parseLanes(text: string): LanePicks {
  if (!text || text === 'all') return ALL_LANES
  const list = text.startsWith('[') ? jsonList(text) : null
  if (!list) return [text]
  return [...new Set(list.filter(id => id !== '' && id !== 'all'))]
}

function jsonList(text: string): string[] | null {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : null
  } catch {
    return null
  }
}

/** The picks for board.filter: 'all' and one lane's id as before, several as a JSON list. */
export const lanesText = (picks: LanePicks): string =>
  picks.length === 0 ? 'all' : picks.length === 1 ? (picks[0] ?? 'all') : JSON.stringify(picks)
