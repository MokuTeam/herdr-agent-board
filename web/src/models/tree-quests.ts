// What the tree's later tasks are reckoned with (#1415), without the page: the search for the dead
// lamp, the evening of commits, and the bug that walks over the tree. Drawn in viewers/tree/.
import { garland } from './tree.ts'

// ------------------------------------------------------------------ bisect

export const LAMPS = 16
/** As many as halving takes, and not one more. */
export const CHECKS = 4

/** Lamps up to `good` are known to light, from `bad` on they are known to be dark. */
export interface Bisect {
  dead: number
  good: number
  bad: number
  left: number
}

/** A garland with the lamp `dead` (from 0) burnt out: nobody knows more than that its end is dark. */
export const bisect = (dead: number): Bisect => ({ dead, good: -1, bad: LAMPS - 1, left: CHECKS })

/** The lamps it still may be. */
export const suspects = (b: Bisect): number => b.bad - b.good
export const isKnown = (b: Bisect, lamp: number): boolean => lamp <= b.good || lamp >= b.bad

/** One lamp checked; one that is settled already costs nothing. */
export function checkLamp(b: Bisect, lamp: number): Bisect {
  if (!b.left || isKnown(b, lamp)) return b
  const left = b.left - 1
  return lamp < b.dead ? { ...b, good: lamp, left } : { ...b, bad: lamp, left }
}

// ------------------------------------------------------------------ history

/** The order the lines are shown in at first: every one of them away from its place. */
export function shuffled(count: number, rand: () => number = Math.random): number[] {
  const order = Array.from({ length: count }, (_, i) => i)
  // Sattolo's shuffle: one ring through all of them, so that none stays where it was.
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(rand() * i)
    ;[order[i], order[j]] = [order[j] as number, order[i] as number]
  }
  return order
}

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  const [one] = next.splice(from, 1)
  if (one !== undefined) next.splice(to, 0, one)
  return next
}

// ------------------------------------------------------------------ the hunt

export interface Bug {
  /** Shares of the tree's picture. */
  x: number
  y: number
  /** Which way it looks: 1 to the right. */
  facing: number
  /** Seconds left of a stop to clean its whiskers; it sees nothing then. */
  rest: number
  /** Seconds to the next stop. */
  until: number
  /** Seconds left of a dash away from a snowball. */
  dash: number
  /** How far along its way it is, and which way it goes. */
  way: number
  turn: 1 | -1
}

/** It walks along the garland, swag after swag, and climbs from the end of one to the next. */
const WAY = garland().wires.flatMap((wire, i) => (i % 2 ? [...wire].reverse() : wire))
export const WAY_END = WAY.length - 1
const PACE = 7.5
const DASH = 5
export const REST_S = 1.25

const wayAt = (way: number) => {
  const at = Math.max(0, Math.min(WAY_END, way))
  const [a, b] = [WAY[Math.floor(at)], WAY[Math.ceil(at)]]
  if (!a || !b) return { x: 0.5, y: 0.5, dx: 1 }
  const part = at % 1
  return { x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part, dx: b.x - a.x }
}

export const bugAt = (way: number, turn: 1 | -1 = 1): Bug => {
  const { x, y } = wayAt(way)
  return { x, y, facing: 1, rest: 0, until: 1.6, dash: 0, way, turn }
}

/** One step of `dt` seconds; `hits` make it hurry. */
export function stepBug(bug: Bug, dt: number, hits = 0, rand: () => number = Math.random): void {
  if (bug.rest > 0) {
    bug.rest -= dt
    return
  }
  bug.dash = Math.max(0, bug.dash - dt)
  bug.until -= dt
  if (bug.until <= 0 && !bug.dash) {
    bug.rest = REST_S
    bug.until = 1.7 + rand() * 1.3
    return
  }
  bug.way += bug.turn * dt * PACE * (1 + hits * 0.25) * (bug.dash ? DASH : 1)
  if (bug.way <= 0 || bug.way >= WAY_END) {
    bug.way = Math.max(0, Math.min(WAY_END, bug.way))
    bug.turn = bug.turn > 0 ? -1 : 1
  }
  const at = wayAt(bug.way)
  ;[bug.x, bug.y] = [at.x, at.y]
  if (Math.abs(at.dx) > 1e-4) bug.facing = Math.sign(at.dx) * bug.turn
}

/**
 * It sees a snowball that will land at (x, y) `near` it and runs the other way. Not while it cleans
 * its whiskers, and not while it still runs from the last one.
 */
export function dodge(bug: Bug, x: number, y: number, near = 0.12): boolean {
  if (bug.rest > 0 || bug.dash > 0 || Math.hypot(bug.x - x, bug.y - y) > near) return false
  const ahead = wayAt(bug.way + bug.turn * 2)
  // Towards the ball: it turns round.
  if (Math.hypot(ahead.x - x, ahead.y - y) < Math.hypot(bug.x - x, bug.y - y)) bug.turn = bug.turn > 0 ? -1 : 1
  bug.dash = 0.42
  return true
}
