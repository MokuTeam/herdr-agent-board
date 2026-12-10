// The card move under way in this process (#1118, services/card-rekey.ts): its two keys, from the
// marker when the web board finds one at its start and from each move it begins, until the move
// is finished. Half moved, a card is under one key and what it carries (its decision's row, the
// watch its owner line follows) under the other, so what settles or withdraws something of a key
// because its card or its watch no longer carries it (services/decisions.ts, owner-watch.ts) leaves
// both keys alone meanwhile. Kept in memory: a refresh with no move pending reads nothing for it.

let keys: ReadonlySet<string> = new Set()

/** Whether `key` is one of the two keys of the card move under way. */
export const cardMoving = (key: string): boolean => keys.has(key)

/** The move under way (services/card-rekey.ts), or none once it finished. */
export function setCardMoving(move: { from: string; to: string } | null): void {
  keys = new Set(move ? [move.from, move.to] : [])
}
