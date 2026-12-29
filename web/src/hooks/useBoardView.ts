// The items on show and the lane each is in, from the live data, the page's filters and the
// cards the user moved (until the server agrees), less those on their way to the archive; sessions
// on their way show whatever the search, and those of the profile the switch shows, and of the device
// its switch shows (#502, only on a master's board with more than one device). With one column
// shown alone (the Terminal style's W M O D I), only that column's.
import { useMemo } from 'react'
import type { BoardCategory } from '../../../src/core/payload.ts'
import type { Item, LaunchView } from '../../../src/core/types.ts'
import type { BoardPayload } from '../api/client.ts'
import { catOf, colOf, deviceLanes, subOf, visibleItems } from '../models/board-view.ts'
import { deviceShown, pickedDevice } from '../models/devices.ts'
import { pendingLaunches, placeholderOf } from '../models/launch.ts'
import { pickedProfile, profileShown } from '../models/profiles.ts'
import { matchesLabel } from '../models/thread-label.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useThreadLabels, useThreadsContext } from './useThreads.tsx'

export interface BoardView {
  visible: Item[]
  categoryOf: (item: Item) => string
  /** A card's sub-lane (#1251) with the user's drop, '' for the lane itself (and while sub-lanes are off). */
  subOf: (item: Item) => string
  /** The items on show whatever the profile switch picks: what it counts. */
  anyProfile: Item[]
  /** The items on show whatever the device switch picks: what it counts (#502). */
  anyDevice: Item[]
  /** The lanes drawn: the payload's, or the picked device's own (#923, deviceLanes). */
  lanes: BoardCategory[]
}

/** Launches not yet a session on the board: the server's, and the page's own until the server has them. */
export const launchesOnTheirWay = (
  data: Pick<BoardPayload, 'launches' | 'items'> | null,
  launched: readonly LaunchView[],
  now: number,
): LaunchView[] => (data ? pendingLaunches(data.launches, launched, data.items, now) : [])

export function useBoardView(): BoardView {
  const rows = useThreadsContext()?.rows
  const { alias } = useThreadLabels()
  const { data, ui, now } = useBoardContext()
  const { query, sleepers, moves, launched, archiving, column } = ui
  const profile = pickedProfile(ui.profile, data?.profiles)
  const device = pickedDevice(ui.device ?? 'all', data?.devices)
  return useMemo(() => {
    const categoryOf = (item: Item): string => catOf(moves, item)
    const subOfItem = (item: Item): string => subOf(moves, item)
    if (!data) return { visible: [], categoryOf, subOf: subOfItem, anyProfile: [], anyDevice: [], lanes: [] }
    const matchingThreads = new Set<string>()
    const needle = query.trim().toLowerCase()
    if (rows && /^i?ndrive-\d+(?:@[a-z0-9_-]+)?$/.test(needle)) {
      for (const r of rows) {
        if (
          r.assignee?.kind === 'session' &&
          r.status !== 'done' &&
          r.status !== 'dropped' &&
          matchesLabel(r.key, needle, alias)
        )
          matchingThreads.add(r.assignee.key)
      }
    }
    const options = {
      alias,
      matchingThreads,
      query,
      sleepers,
      categories: data.categories,
      categoryOf,
      archiving,
      subOf: subOfItem,
    }
    const onTheirWay = launchesOnTheirWay(data, launched, now).map(placeholderOf)
    const anyProfileHere = visibleItems(data.items, options).concat(onTheirWay)
    const anyDevice =
      profile === 'all'
        ? anyProfileHere
        : visibleItems(data.items, { ...options, profile }).concat(onTheirWay.filter(l => profileShown(profile, l)))
    // The device switch: 'all' on every board but a master's with a device picked, the lists as they are.
    const onDevice = (list: Item[]): Item[] =>
      device === 'all' ? list : list.filter(it => deviceShown(device, it, data.devices))
    const anyProfile = onDevice(anyProfileHere)
    const all = onDevice(anyDevice)
    const visible = column ? all.filter(it => colOf(moves, it) === column) : all
    const lanes = deviceLanes(data.categories, data.devices, device, all, categoryOf)
    return { visible, categoryOf, subOf: subOfItem, anyProfile, anyDevice, lanes }
  }, [data, rows, alias, query, sleepers, profile, device, moves, launched, now, archiving, column])
}
