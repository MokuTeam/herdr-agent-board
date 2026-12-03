export const WORKSPACE_ID = /^[A-Za-z0-9][\w:-]{0,39}$/

/** Keep routing on for a nonempty map even if an entry has an invalid ID. */
export function laneWorkspaces(raw: unknown): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return map
  for (const [lane, id] of Object.entries(raw)) {
    map.set(lane, typeof id === 'string' && WORKSPACE_ID.test(id) ? id : '')
  }
  return map
}

export function mappedWorkspace<T>(
  map: ReadonlyMap<string, string>,
  lane: string,
  spaces: readonly T[],
  idOf: (space: T) => string,
  log: (message: string) => void,
): T | undefined {
  const id = map.get(lane)
  if (id === undefined) return undefined
  if (!id) {
    log(`lane ${lane}: invalid workspace ID in laneWorkspaces`)
    return undefined
  }
  const space = spaces.find(space => idOf(space) === id)
  if (!space) log(`lane ${lane}: mapped herdr workspace ${id} is missing`)
  return space
}

export const workspaceRequired = (lane: string): string =>
  `No existing herdr workspace for lane ${lane}. Pass --workspace or add a valid laneWorkspaces entry.`
