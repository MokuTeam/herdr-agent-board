import type { Category, LaneMaster } from './types.ts'
export function eachAssignment(categories: readonly Category[], fn: (a: LaneMaster) => void) {
  for (const c of categories) {
    for (const row of [c, ...(Array.isArray(c?.subLanes) ? c.subLanes : [])]) {
      if (row?.laneMaster && typeof row.laneMaster === 'object') fn(row.laneMaster)
    }
  }
}
export function remapAssignments(categories: readonly Category[], map: (key: string) => string) {
  let changed = 0
  eachAssignment(categories, a => {
    for (const role of ['master', 'backup'] as const) {
      const old = a[role]
      if (typeof old !== 'string' || !old) continue
      const key = map(old)
      if (old !== key) {
        a[role] = key
        changed++
      }
    }
  })
  return changed
}

export function assignedKeys(categories: readonly Category[]) {
  const keys = new Set<string>()
  eachAssignment(categories, a => {
    for (const key of [a.master, a.backup]) if (typeof key === 'string' && key) keys.add(key)
  })
  return keys
}

/** Unset roles inherit independently. Keep the edit metadata of this row. */
export function inheritedRoles(parent: LaneMaster | undefined, own: LaneMaster | undefined) {
  if (!parent || !own || own === parent) return own ?? parent
  return { ...(parent.master && { master: parent.master }), ...(parent.backup && { backup: parent.backup }), ...own }
}
