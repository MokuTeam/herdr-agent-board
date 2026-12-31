// Sub-lanes on the board (#1251): which are folded in this browser, kept in localStorage as
// board.subFolds (a JSON list of "lane/sub", models/board-view.ts foldKey). What is not such a list
// reads as nothing folded.
import { laneStorageKey, storage } from '../state/storage.ts'
import { withFold } from './segment-fold.ts'

/** Where the folds are kept. */
export const SUB_FOLDS_KEY = 'board.subFolds'

export interface FoldStore {
  read(key: string): string | null
  set(key: string, value: string): void
}

export const NO_SUB_FOLDS: ReadonlySet<string> = new Set()

/** The sub-lanes folded, as saved. */
export function loadSubFolds(store: FoldStore = storage): ReadonlySet<string> {
  const raw = store.read(laneStorageKey(SUB_FOLDS_KEY))
  if (!raw) return NO_SUB_FOLDS
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : NO_SUB_FOLDS
  } catch {
    return NO_SUB_FOLDS
  }
}

export function saveSubFolds(folded: ReadonlySet<string>, store: FoldStore = storage): void {
  store.set(laneStorageKey(SUB_FOLDS_KEY), JSON.stringify([...folded]))
}

/** The folds with `key` folded, or unfolded when it was. */
export const toggledFold = (folded: ReadonlySet<string>, key: string): ReadonlySet<string> =>
  withFold(folded, key, !folded.has(key))
