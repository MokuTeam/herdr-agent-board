import { laneGroup as titleOf } from './categories.ts'
// Only visual parents have generated keys. A lane keeps its address and owns
// its sub-lanes. Neither a parent nor an extra slash enters an address.
export interface LaneParent {
  id: string
  title: string
  children: string[]
}
type Row = { id?: unknown; group?: unknown }

/** Old writers change only group. A changed label wins over stale membership.
 * Parents may contain only lane IDs, never another parent. Fail closed on
 * malformed relationships, leaving the lane visible at the root. */
export function laneParents(rows: readonly Row[], stored: unknown): Map<string, LaneParent> {
  const links = new Map<string, LaneParent>()
  const seen = new Set<string>(),
    repeated = new Set<string>()
  for (const { id } of rows)
    if (typeof id === 'string') {
      if (seen.has(id)) repeated.add(id)
      seen.add(id)
    }
  const parents = new Set<string>()
  const invalid = new Set<string>()
  const names = new Map<string, string>()
  if (Array.isArray(stored))
    for (const p of stored) {
      if (!p || typeof p.id !== 'string' || !Array.isArray(p.children)) continue
      const title = titleOf(p.title)
      if (
        !title ||
        !p.id.startsWith('parent:') ||
        parents.has(p.id) ||
        p.parent !== undefined ||
        p.children.some((id: unknown) => typeof id !== 'string' || id.startsWith('parent:'))
      )
        invalid.add(p.id)
      const other = names.get(title)
      if (other && other !== p.id) {
        invalid.add(other)
        invalid.add(p.id)
      }
      names.set(title, p.id)
      parents.add(p.id)
      for (const id of p.children) {
        if (links.has(id)) repeated.add(id)
        links.set(id, { id: p.id, title, children: p.children })
      }
    }
  const result = new Map<string, LaneParent>()
  for (const row of rows) {
    const id = row.id
    if (typeof id !== 'string' || repeated.has(id)) continue
    const link = links.get(id)
    if (link && invalid.has(link.id)) continue
    const label = titleOf(row.group)
    if (!label) continue
    const key = link?.title === label ? link.id : (names.get(label) ?? `legacy:${label}`)
    if (invalid.has(key)) continue
    const parent = result.get(key) ?? { id: key, title: label, children: [] }
    parent.children.push(id)
    result.set(key, parent)
  }
  return result
}

/** Called under the category edit lock, only for explicit hierarchy edits. */
export function savedParents(rows: readonly Row[], stored: unknown, from: string, to: string): LaneParent[] {
  const previous = Array.isArray(stored) ? stored : []
  const used = new Set<string>()
  return [...laneParents(rows, undefined).values()].map(parent => {
    const old = previous.find(
      p =>
        p?.title === (from && parent.title === to ? from : parent.title) &&
        typeof p.id === 'string' &&
        p.id.startsWith('parent:'),
    )
    // Preserve a selection made before the first explicit rename.
    const candidate = old?.id ?? (from && parent.title === to ? `parent:legacy:${from}` : undefined)
    const id =
      candidate && !used.has(candidate) && (old || !previous.some(p => p?.id === candidate))
        ? candidate
        : `parent:${crypto.randomUUID()}`
    used.add(id)
    return { ...parent, id }
  })
}
