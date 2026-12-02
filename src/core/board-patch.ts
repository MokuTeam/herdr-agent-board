// What changed from one board payload to the next, for a reader of `GET /api/events?delta=1`: the
// stream starts with the payload whole and sends `patch` events after it (#1075). The server makes
// them (server/sse.ts); the page (web/src/models/lifecycle.ts) and a master reading a node
// (services/nodes/link.ts) apply them. Pure, and works on the payload as parsed from its JSON.

/** An object's fields as they changed: the new values, and the names that are gone. */
export interface FieldChanges {
  set?: Record<string, unknown>
  unset?: string[]
}

export interface BoardPatch extends FieldChanges {
  /** Cards that changed (the fields that did) and new ones (all of theirs). */
  cards?: (FieldChanges & { key: string })[]
  /** Every card's key in the board's order; only when a card came, went or moved. */
  order?: string[]
}

type Json = Record<string, unknown>
type Board = Json & { items: unknown[] }

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const isBoard = (v: unknown): v is Board => isObject(v) && Array.isArray(v.items)
const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const isChanges = (v: Json): v is Json & FieldChanges =>
  (v.set === undefined || isObject(v.set)) && (v.unset === undefined || isNames(v.unset))

/** The cards by their keys, in their order; null unless each has a key of its own. */
function byKey(items: unknown[]): Map<string, Json> | null {
  const out = new Map<string, Json>()
  for (const item of items) {
    if (!isObject(item) || typeof item.key !== 'string' || out.has(item.key)) return null
    out.set(item.key, item)
  }
  return out
}

const same = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))

/** The fields of `after` that differ from `before`'s, leaving out `skip`; null when none does. */
function changes(before: Json, after: Json, skip?: string): FieldChanges | null {
  const set = Object.entries(after).filter(
    ([name, value]) => name !== skip && !(Object.hasOwn(before, name) && same(before[name], value)),
  )
  const unset = Object.keys(before).filter(name => name !== skip && !Object.hasOwn(after, name))
  if (!set.length && !unset.length) return null
  return { ...(set.length && { set: Object.fromEntries(set) }), ...(unset.length && { unset }) }
}

function changed(before: Json, { set, unset }: FieldChanges): Json {
  const out: Json = { ...before, ...set }
  for (const name of unset ?? []) delete out[name]
  return out
}

/** The patch that makes `next` of `prev`; null when either is no board with a key to each card. */
export function diffBoard(prev: unknown, next: unknown): BoardPatch | null {
  if (!isBoard(prev) || !isBoard(next)) return null
  const before = byKey(prev.items)
  const after = byKey(next.items)
  if (!before || !after) return null
  const cards: NonNullable<BoardPatch['cards']> = []
  for (const [key, item] of after) {
    const fields = changes(before.get(key) ?? {}, item)
    if (fields) cards.push({ key, ...fields })
  }
  const order = [...after.keys()]
  const moved = order.length !== before.size || [...before.keys()].some((key, i) => key !== order[i])
  return { ...changes(prev, next, 'items'), ...(cards.length && { cards }), ...(moved && { order }) }
}

/**
 * `base` with `patch` applied; what did not change is the same object as in `base`. Null when the
 * patch does not fit it (not a patch, a card it names that neither has): the reader is out of step
 * and takes the payload whole from a new stream.
 */
export function applyBoardPatch(base: unknown, patch: unknown): Board | null {
  if (!isBoard(base) || !isObject(patch) || !isChanges(patch)) return null
  const { cards = [], order } = patch
  if (!Array.isArray(cards) || (order !== undefined && !isNames(order))) return null
  let items = base.items
  if (cards.length || order) {
    const held = byKey(base.items)
    if (!held) return null
    const keys = order ?? [...held.keys()]
    for (const card of cards) {
      if (!isObject(card) || typeof card.key !== 'string' || !isChanges(card)) return null
      const item = changed(held.get(card.key) ?? {}, card)
      if (item.key !== card.key) return null
      held.set(card.key, item)
    }
    items = []
    for (const key of keys) {
      const item = held.get(key)
      if (!item) return null
      items.push(item)
    }
  }
  return { ...changed(base, patch), items }
}

/**
 * diffBoard over payloads as text, for the broadcaster: the patch's JSON, or null when the payload
 * is to go whole (no patch for it, or one no shorter). The last payload read is kept parsed.
 */
export function boardPatcher(): (prev: string, next: string) => string | null {
  let kept: { text: string; value: unknown } | null = null
  return (prev, next) => {
    const before: unknown = kept?.text === prev ? kept.value : JSON.parse(prev)
    kept = { text: next, value: JSON.parse(next) }
    const patch = diffBoard(before, kept.value)
    const text = patch && JSON.stringify(patch)
    return text && text.length < next.length ? text : null
  }
}
