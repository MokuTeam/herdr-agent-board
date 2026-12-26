// Shared formatting for `board list` across local CLI and node uplink (#698).
import { bgTaskActive, bgTaskLabel, isBgTaskStuck } from './bg-task.ts'
import { COLUMNS, noteOf, statusText } from './board.ts'
import { categoryInfo, laneRank, subLanesIn } from './categories.ts'
import { t } from './lang.ts'
import { laneLabel } from './sub-lanes.ts'
import type { Config, Item } from './types.ts'
import { shortWhen, span } from './when-format.ts'

export interface ListLinesOptions {
  /** Soonest scheduled entry timestamp per session key (`⏰ ...`). */
  soonest?: ReadonlyMap<string, number>
  now?: number
  /** Free-text card notes (doing/waiting/asking/done). Omitted on node uplink replies so private notes stay on master. */
  includeNote?: boolean
}

/**
 * Formats board sessions sorted by lane rank, lane id, and column order, matching `board list`.
 */
export function formatListLines(items: readonly Item[], cfg: Config, opts: ListLinesOptions = {}): string[] {
  const order = new Map(COLUMNS.map((c, i) => [c.id, i]))
  const sorted = [...items].sort(
    (a, b) =>
      laneRank(cfg, a.category) - laneRank(cfg, b.category) ||
      a.category.localeCompare(b.category) ||
      (order.get(a.column) ?? 0) - (order.get(b.column) ?? 0),
  )
  const now = opts.now ?? Date.now()
  return sorted.map(i => {
    const col = COLUMNS.find(c => c.id === i.column)?.title
    const note = opts.includeNote ? noteOf(i) : ''
    const next = opts.soonest?.get(i.key)
    const alarm = next !== undefined ? ` ⏰ ${shortWhen(next, t)}` : ''
    let bgNote = ''
    if (bgTaskActive(i.bgTasks)) {
      const stuck = isBgTaskStuck(i.bgTasks, now)
      const ageText = i.bgTasks.since
        ? now - i.bgTasks.since < 60_000
          ? t('ago.now')
          : span(now - i.bgTasks.since, t)
        : ''
      bgNote = ` [${bgTaskLabel(i.bgTasks, ageText, stuck, t)}]`
    }
    // Its sub-lane beside its lane (#1251): an item has one only while sub-lanes are on.
    return `${i.name} [${laneLabel(i.category, i.subLane)}] ${col}${i.sleeping ? ` (${statusText('sleeping')})` : ''}${alarm}${bgNote}${note ? `: ${note.slice(0, 80)}` : ''}`
  })
}

/**
 * The configured lanes as `board cats` lists them, `id (Title)`; while sub-lanes are on (#1251), each
 * lane's sub-lanes after its title as lane/sub.
 */
export function laneList(cfg: Config, subLanes: boolean): string {
  return cfg.categories
    .map(c => {
      const subs = subLanes ? subLanesIn(c) : []
      const named = subs.length ? `; ${subs.map(s => laneLabel(c.id, s.id)).join(', ')}` : ''
      return `${c.id} (${categoryInfo(cfg, c.id).title}${named})`
    })
    .join(', ')
}
