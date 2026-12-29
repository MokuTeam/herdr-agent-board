// Cards: what agents (and the user, from the board) said about a session that herdr cannot
// see: its category, what it works on, what it waits for. One small JSON file per session, so
// sessions writing at the same time never clobber each other. Keyed by the Claude session id,
// which survives sleep and resume; agents without one are keyed by their pane. How a key's file is
// called: key-files.ts.
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { assignedKeys } from '../core/lane-roles.ts'
import type { AskGrant } from '../core/owner-grants.ts'
import { applyTodo, type Todo, type TodoOp, todosOf } from '../core/todos.ts'
import type { Card } from '../core/types.ts'
import { readClearMove } from './claude-clear-moves.ts'
import { isRecord, readJson, replaceFile } from './json-store.ts'
import { keyFiles } from './key-files.ts'
import { cardsDir, configDir, stateDir } from './paths.ts'

const files = keyFiles(
  cardsDir,
  (v: unknown): v is Card => isRecord(v),
  c => Number(c.updatedAt) || 0,
)

export function readCard(key: string): Card | null {
  return files.read(key)
}

/** The project role is owned by the native card on the device running the session. */
export function manuallyMarked(key: string): boolean {
  const seen = new Set<string>()
  while (!seen.has(key)) {
    if (readCard(key)?.teamMaster === true) return true
    const move = readClearMove(key)
    if (!move) return false
    seen.add(key)
    key = move.from
  }
  return false
}

// A node keeps the last protection set through an outage, including in the
// separate wake process. Assignment never changes the manual Team mark.
const assignedFile = () => join(stateDir(), 'assigned-lanes.json')
export function saveAssignedKeys(keys: string[]) {
  if (!keys.length && !existsSync(assignedFile())) return
  mkdirSync(stateDir(), { recursive: true })
  replaceFile(assignedFile(), JSON.stringify(keys))
}
export function localAssignments() {
  const raw = readJson(join(configDir(), 'config.json'), isRecord)
  if (raw?.node)
    return new Set(
      readJson(assignedFile(), (v): v is string[] => Array.isArray(v) && v.every(k => typeof k === 'string')) ?? [],
    )
  return assignedKeys(Array.isArray(raw?.categories) ? raw.categories : [])
}
export function isProjectMaster(key: string) {
  if (manuallyMarked(key)) return true
  const keys = localAssignments()
  const seen = new Set<string>()
  while (!seen.has(key)) {
    if (keys.has(key)) return true
    const move = readClearMove(key)
    if (!move) break
    seen.add(key)
    key = move.from
  }
  return false
}

/** A change to a card: any field, or '' to clear it. */
export type CardPatch = { [K in keyof Card]?: Card[K] | '' }

/** Merge `patch` into the card and save it. Empty strings clear a field. */
export function writeCard(key: string, patch: CardPatch): Card {
  return files.update(key, (saved): Card => {
    const now = Date.now()
    // When `doing` was written (#321), so a newer recap can stand over it; cleared with it.
    const at = patch.doing === undefined ? {} : { doingAt: patch.doing ? now : '' }
    // A card that goes to another lane leaves its sub-lane behind (#1251), sub-lanes on or off: only
    // a card that has one, as the feature was used, changes.
    const left =
      saved?.subLane !== undefined &&
      patch.subLane === undefined &&
      patch.category !== undefined &&
      (patch.category || undefined) !== saved.category
    // The same order as { ...saved, ...patch, updatedAt }; '' values go just below.
    const card: Card = Object.assign({ ...(saved ?? { key }) }, patch, at, left ? { subLane: '' } : {}, {
      updatedAt: now,
    })
    for (const [k, v] of Object.entries(card)) if (v === '' || v === null) delete card[k]
    return card
  }) as Card
}

/**
 * A change to a card's tasks (core/todos.ts applyTodo), read and written under the card's lock, so
 * the web board and `board todo` writing at once never lose each other's change. A card that is not
 * there gets one for an added point only.
 */
export function changeTodos(
  key: string,
  op: TodoOp,
  now = Date.now(),
): { ok: true; todo?: Todo } | { ok: false; error: string } {
  let result: { ok: true; todo?: Todo } | { ok: false; error: string } = { ok: false, error: 'todo.err.gone' }
  files.update(key, (saved): Card | undefined => {
    const seq = Number(saved?.todoSeq) || 0
    const r = applyTodo(todosOf(saved?.todos), op, now, () => crypto.randomUUID().slice(0, 8), seq)
    if ('error' in r) {
      result = { ok: false, error: r.error }
      return undefined
    }
    result = { ok: true, ...(r.todo && { todo: r.todo }) }
    const card: Card = { ...(saved ?? { key }), updatedAt: now }
    if (r.list.length) card.todos = r.list
    else delete card.todos
    // The last number given (#319), so a number never comes back once its point is gone.
    if (r.seq) card.todoSeq = r.seq
    return card
  })
  return result
}

/**
 * A change to a card read and written under its lock (secret requests, #273): `change` gets the
 * card as saved (null: none) and returns it changed, or undefined to leave it as it is.
 */
/** The grant the card's open question names (#1668), tied to that ask: a later one is not marked by it. */
export function noteCardGrant(key: string, grant: AskGrant): void {
  const since = readCard(key)?.askSince
  if (typeof since === 'number') writeCard(key, { askGrant: { ...grant, since } })
}

export function updateCard(key: string, change: (saved: Card | null) => Card | undefined): Card | null | undefined {
  return files.update(key, (saved): Card | undefined => {
    const next = change(saved)
    return next && { ...next, key: next.key ?? key, updatedAt: Date.now() }
  })
}

/**
 * A change to a card under its lock, written as `change` returns it (null: removed; undefined:
 * left), with no time stamped on it: a card that follows its session to another key (#1118) goes
 * back exactly as it was.
 */
export function rewriteCard(
  key: string,
  change: (saved: Card | null) => Card | null | undefined,
): Card | null | undefined {
  return files.update(key, change)
}

/** Remove a card; one that is not there is no error. */
export function removeCard(key: string): void {
  files.remove(key)
}

/** Every card by key. An invalid explicit store throws: it must not silently look like an empty board. */
export function allCards(): Map<string, Card> {
  return files.all()
}

/**
 * The same for the web board's refresh, which after a write looks only at the files its watcher named
 * (folder-records.ts): another process's write of the last moment can be missing until the refresh
 * that write brings. What is written because of a card goes by allCards, or by readCard again.
 */
export function shownCards(): Map<string, Card> {
  return files.all(true)
}
