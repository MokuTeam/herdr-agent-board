// A snowman as the page draws him (#1414): who he is, how he stands and how he melts, from what the
// board keeps of him (core/winter.ts) and nothing else, so he is the same on every device. No DOM.
import { MIN_BALL } from '../../../src/core/winter.ts'
import { STACK } from './snowball.ts'

export type Hat = 'bucket' | 'headset' | 'tophat' | 'propeller' | 'cone' | 'container' | 'pompom' | 'duck'
export type Eyes = 'coal' | 'glasses' | 'sleepy' | 'wide'
export type Mouth = 'smile' | 'flat' | 'oh' | 'crooked'
export type Scarf = 'red' | 'diff' | 'cable' | 'blue' | 'green'
export type Held = 'broom' | 'mug' | 'sign' | 'logs' | 'none'

export interface Look {
  id: string
  hat: Hat
  eyes: Eyes
  mouth: Mouth
  scarf: Scarf
  held: Held
}

/** Whole characters, not parts thrown together: what each one says fits what he wears (winter-strings.ts, man.<id>.*). */
export const LOOKS: readonly Look[] = [
  { id: 'classic', hat: 'bucket', eyes: 'coal', mouth: 'smile', scarf: 'red', held: 'broom' },
  { id: 'oncall', hat: 'headset', eyes: 'wide', mouth: 'flat', scarf: 'cable', held: 'mug' },
  { id: 'senior', hat: 'tophat', eyes: 'glasses', mouth: 'flat', scarf: 'diff', held: 'none' },
  { id: 'junior', hat: 'propeller', eyes: 'wide', mouth: 'oh', scarf: 'green', held: 'sign' },
  { id: 'incident', hat: 'cone', eyes: 'coal', mouth: 'crooked', scarf: 'blue', held: 'logs' },
  { id: 'container', hat: 'container', eyes: 'glasses', mouth: 'smile', scarf: 'cable', held: 'none' },
  { id: 'night', hat: 'pompom', eyes: 'sleepy', mouth: 'flat', scarf: 'blue', held: 'mug' },
  { id: 'duck', hat: 'duck', eyes: 'coal', mouth: 'crooked', scarf: 'green', held: 'broom' },
]
/** How many things each of them has to say (man.<id>.1 and on). */
export const LINES = 2

/** The look of that name; one this version does not know is the plain one. */
export const lookOf = (id: string): Look => LOOKS.find(l => l.id === id) ?? (LOOKS[0] as Look)

/** A look at random, none of those that stand already while there is another. */
export function pickLook(rand: () => number, taken: readonly string[] = []): string {
  const free = LOOKS.filter(l => !taken.includes(l.id))
  const from = free.length ? free : LOOKS
  return (from[Math.min(from.length - 1, Math.floor(rand() * from.length))] as Look).id
}

/** Numbers of his own, the same on every device. */
export function randOf(id: string): () => number {
  let s = 2166136261
  for (let i = 0; i < id.length; i++) s = Math.imul(s ^ id.charCodeAt(i), 16777619)
  return () => {
    s = (Math.imul(s >>> 0, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

/** The radius a ball has in him: the board keeps none smaller than MIN_BALL. */
export const kept = (r: number): number => Math.max(MIN_BALL, Math.round(r * 2) / 2)

export interface Figure {
  /** The middles of his balls over the ground, px, from the lowest up, before `scale`. */
  at: [number, number, number]
  /** The top of his head, without the hat. */
  high: number
  /** Smaller than built where a card hangs low over him or the screen is narrow. */
  scale: number
}

/** The hat, over his head. */
const HAT = 1.1

export function figureOf(r: readonly [number, number, number], room = Number.POSITIVE_INFINITY): Figure {
  const low = r[0] * 0.92
  const mid = low + (r[0] + r[1]) * STACK
  const top = mid + (r[1] + r[2]) * STACK
  const high = top + r[2]
  return { at: [low, mid, top], high, scale: Math.max(0.4, Math.min(1, room / (high + r[2] * HAT))) }
}

export interface Pose {
  /** Degrees he leans. */
  lean: number
  wide: number
  tall: number
  /** How much of the puddle there is, 0 to 1. */
  puddle: number
  gone: boolean
}

/** What the thaw did to him so far: first he leans, then he sinks into himself, last there is a puddle and the carrot. */
export function poseOf(id: string, melt: number): Pose {
  const side = randOf(id)() < 0.5 ? -1 : 1
  const lean = side * Math.min(11, Math.max(0, melt - 0.08) * 16)
  return {
    lean,
    wide: 1 + 0.24 * melt,
    tall: 1 - 0.52 * melt ** 1.25,
    puddle: Math.min(1, melt * 1.15),
    gone: melt >= 1,
  }
}
