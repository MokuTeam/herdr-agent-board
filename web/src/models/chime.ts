// The tree as a music box (#1495): a light goes round it, and what hangs there rings as the light passes, by
// its height and in a voice of its own. Every tree is a tune, and hanging something elsewhere is another one.
// No DOM and no Web Audio here: a tree is a list of strikes, a strike is samples, and what is saved is what
// was heard.
import type { HungToy, Tree } from '../../../src/core/winter-tree.ts'
import { halfOf, placeOf, sizeOf } from './tree-size.ts'

/** One way round, in steps and seconds: whatever hangs crooked still rings in time. */
export const STEPS = 16
export const TURN_S = 4.4
/** The spring takes so many turns. */
export const FULL = 8
export const RATE = 22_050

export type Voice = 'tine' | 'glass' | 'wood' | 'drum' | 'quack' | 'mew' | 'hush' | 'chip'

export interface Strike {
  /** What rings; null: the tree itself. */
  id: string | null
  voice: Voice
  /** Hz. */
  freq: number
  gain: number
  /** Later than its step, in steps. */
  late?: number
}

/** What does not sound like the comb of a music box. */
const VOICES: Record<string, Voice> = {
  'node-modules': 'drum',
  duck: 'quack',
  cat: 'mew',
  limit: 'glass',
  globe: 'glass',
  icicle: 'glass',
  bulb: 'glass',
  coffee: 'glass',
  mustard: 'glass',
  flake: 'glass',
  'flake-2': 'glass',
  'flake-3': 'glass',
  'flake-4': 'glass',
  'flake-5': 'glass',
  cron: 'wood',
  house: 'wood',
  walnut: 'wood',
  button: 'wood',
  sledge: 'wood',
  nutcracker: 'wood',
  cactus: 'wood',
  mitten: 'hush',
  'mitten-2': 'hush',
  candy: 'hush',
  receipt: 'hush',
  hedgehog: 'hush',
  alert: 'chip',
  'works-here': 'chip',
  floppy: 'chip',
  micro: 'chip',
  radio: 'chip',
}

/** Five tones that go with each other whatever hangs beside what. */
const SCALE = [0, 2, 4, 7, 9] as const
const TONES = 12
const LOW = 261.63
/** What the trunk hums under each turn, semitones from the lowest tone: the oldest way round there is. */
const BASS = [-12, -15, -19, -17] as const
/** More than this at once is a noise: the others have their turn the next time. */
const AT_ONCE = 3

const hz = (semitones: number): number => LOW * 2 ** (semitones / 12)
const tone = (n: number): number =>
  hz(12 * Math.floor(n / SCALE.length) + (SCALE[((n % SCALE.length) + SCALE.length) % SCALE.length] ?? 0))

/** The rings of a tree that has grown go down from there, so far at the most (#1634). */
const DEEP = -5
/** The higher it hangs the higher it rings: 0 to TONES - 1 on the first tree. */
export const toneOf = (y: number): number =>
  Math.max(DEEP, Math.min(TONES - 1, Math.round(((0.82 - y) / 0.76) * (TONES - 1))))
/** When the light is there. */
export const stepOf = (x: number): number => Math.max(0, Math.min(STEPS - 1, Math.floor(((x - 0.03) / 0.94) * STEPS)))

type Ringing = Pick<HungToy, 'id' | 'x' | 'y'>

/** What the light meets on its way: how far across the whole tree, 0 to 1, and how high. */
export function rungOf(tree: Pick<Tree, 'done' | 'hung'>): Ringing[] {
  const wide = 2 * halfOf(sizeOf(tree))
  return tree.hung.map(h => {
    const { x, y } = placeOf(h)
    return { id: h.id, x: 0.5 + (x - 0.5) / wide, y }
  })
}

/** What rings at a step of a turn, both counted from 0. */
export function strikesAt(hung: readonly Ringing[], turn: number, step: number): Strike[] {
  const strikes: Strike[] = []
  const bass = BASS[turn % BASS.length] ?? 0
  if (step === 0) strikes.push({ id: null, voice: 'tine', freq: hz(bass), gain: 0.5 })
  if (step === STEPS / 2) strikes.push({ id: null, voice: 'tine', freq: hz(bass + 7), gain: 0.3 })
  const here = hung
    .filter(h => stepOf(h.x) === step && rings(h.id, turn))
    .sort((a, b) => a.y - b.y || (a.id < b.id ? -1 : 1))
  const from = here.length > AT_ONCE ? (turn * AT_ONCE) % here.length : 0
  for (const { id, y } of [...here.slice(from), ...here.slice(0, from)].slice(0, AT_ONCE)) {
    // One that is sometimes red for no reason is sometimes off, too.
    const n = toneOf(y) + (id === 'flaky' && (turn * 7 + step) % 3 === 1 ? 1 : 0)
    const strike: Strike = { id, voice: VOICES[id] ?? 'tine', freq: tone(n), gain: 0.62 }
    // Hung without a look, and it comes in without one.
    strikes.push(id === 'lgtm' ? { ...strike, late: 0.5 } : strike)
  }
  // A tree with little on it answers itself.
  if (hung.length < 10 && turn % 2)
    for (const { id, y } of hung.filter(h => (stepOf(h.x) + STEPS / 2) % STEPS === step && rings(h.id, turn)))
      strikes.push({ id, voice: 'tine', freq: tone(toneOf(y)) * 2, gain: 0.2 })
  return strikes
}

/** An empty hook is a rest, and too many requests are too many. */
const rings = (id: string, turn: number): boolean => id !== 'undefined' && (id !== 'limit' || turn % 3 === 0)

/** How it ends, whatever it was: the last tones, a step apart. */
export const LAST: readonly Strike[] = [0, 3, 5, 7, 10].map((n, i) => ({
  id: null,
  voice: i === 4 ? 'glass' : 'tine',
  freq: tone(n),
  gain: 0.42,
}))

/** How fast it goes with so many turns left in the spring, turns a second: as ever, and at the end slower and slower. */
export const speedOf = (left: number): number => Math.min(1, 0.34 + left * 0.8) / TURN_S

/** How high, how loud, and how long, seconds. */
type Partials = readonly (readonly [ratio: number, gain: number, ring: number])[]
const TINE: Partials = [
  [1, 1, 1.5],
  [2, 0.2, 0.7],
  [3.01, 0.08, 0.4],
  [6.27, 0.1, 0.09],
]
const GLASS: Partials = [
  [2, 0.8, 1.7],
  [5.52, 0.22, 0.6],
  [10.8, 0.08, 0.2],
]
const WOOD: Partials = [
  [1, 1, 0.2],
  [3.93, 0.4, 0.06],
  [9.2, 0.16, 0.025],
]
const TAU = Math.PI * 2
const SECONDS: Record<Voice, number> = {
  tine: 2.4,
  glass: 2.6,
  wood: 0.5,
  drum: 0.6,
  quack: 0.26,
  mew: 0.5,
  hush: 0.9,
  chip: 0.34,
}

const struck = (partials: Partials, freq: number, t: number): number =>
  partials.reduce(
    (sum, [ratio, gain, ring]) =>
      freq * ratio < RATE * 0.45 ? sum + Math.sin(TAU * freq * ratio * t) * gain * Math.exp((-t * 4.2) / ring) : sum,
    0,
  )

/** A voice from a throat: overtones as far as a mouth of `open` Hz lets them out. */
const sung = (phase: number, freq: number, open: number): number => {
  let sum = 0
  for (let n = 1; n <= 12 && freq * n < RATE * 0.45; n++)
    sum += (Math.sin(phase * n) / n) * (0.25 + Math.exp(-(((freq * n - open) / 520) ** 2)))
  return sum
}

/** One strike as samples at RATE, its peak about 1. */
export function render(voice: Voice, freq: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.round(SECONDS[voice] * RATE))
  const long = out.length / RATE
  let phase = 0
  let noise = 0
  let seed = 7
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE
    // In within three milliseconds and out at the end, so that nothing clicks.
    const edge = Math.min(1, t / 0.003) * Math.min(1, (long - t) / 0.03)
    let v = 0
    if (voice === 'tine') v = struck(TINE, freq, t) * 0.78
    else if (voice === 'glass') v = struck(GLASS, freq, t) * 0.8
    else if (voice === 'wood') v = struck(WOOD, freq, t) * 0.7
    else if (voice === 'chip') {
      const f = freq * (t < 0.07 ? 1 : 1.5)
      phase += (TAU * f) / RATE
      v = (Math.sin(phase) + Math.sin(phase * 3) / 3 + Math.sin(phase * 5) / 5) * Math.exp(-t * 11) * 0.5
    } else if (voice === 'drum') {
      phase += (TAU * (46 + 96 * Math.exp(-t * 26))) / RATE
      v = Math.sin(phase) * Math.exp(-t * 8)
    } else if (voice === 'quack') {
      phase += (TAU * Math.min(freq, 520) * (1.08 - t * 0.9)) / RATE
      v = sung(phase, Math.min(freq, 520), 1250) * Math.sin(Math.PI * Math.min(1, t / 0.24)) ** 0.6 * 0.8
    } else if (voice === 'mew') {
      const part = t / long
      const f = Math.max(330, Math.min(freq, 700)) * (0.86 + 0.24 * Math.sin(Math.PI * part ** 0.7))
      phase += (TAU * f) / RATE
      v = sung(phase, f, 700 + 1100 * Math.sin(Math.PI * part)) * Math.sin(Math.PI * part) ** 0.8 * 0.6
    } else {
      // Wool, paper and prickles: a breath, and the tone far behind it.
      seed = (seed * 16807) % 2147483647
      noise += ((seed / 2147483647) * 2 - 1 - noise) * 0.45
      v = noise * Math.exp(-t * 26) * 0.7 + struck(TINE, freq, t) * 0.34
    }
    out[i] = v * edge
  }
  return out
}

/** The room: each sound comes back once and again, softer. */
export const ECHO = { after: 0.23, back: 0.24 } as const

/** What was heard, from the first turn to the last tone: samples at RATE, -1 to 1. */
export function record(hung: readonly Ringing[], turns: number): Float32Array<ArrayBuffer> {
  const heard: { at: number; strike: Strike }[] = []
  let [at, left] = [0, turns]
  for (let n = 0; n < turns * STEPS; n++) {
    const pace = speedOf(left) * STEPS
    for (const strike of strikesAt(hung, Math.floor(n / STEPS), n % STEPS))
      heard.push({ at: at + (strike.late ?? 0) / pace, strike })
    at += 1 / pace
    left = turns - (n + 1) / STEPS
  }
  for (const [i, strike] of LAST.entries()) heard.push({ at: at + i * LAST_S, strike })
  const out = new Float32Array(Math.ceil((at + LAST.length * LAST_S + 3.4) * RATE))
  const known = new Map<string, Float32Array>()
  for (const { at: when, strike } of heard) {
    const key = `${strike.voice} ${strike.freq}`
    const samples = known.get(key) ?? render(strike.voice, strike.freq)
    known.set(key, samples)
    const from = Math.round(when * RATE)
    for (let i = 0; i < samples.length && from + i < out.length; i++)
      out[from + i] = (out[from + i] ?? 0) + (samples[i] ?? 0) * strike.gain * LOUD
  }
  const back = Math.round(ECHO.after * RATE)
  for (let i = back; i < out.length; i++) out[i] = (out[i] ?? 0) + (out[i - back] ?? 0) * ECHO.back
  for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i] ?? 0)
  return out
}
/** The last tones are this far apart, seconds, and all of it is this loud. */
export const LAST_S = 0.34
export const LOUD = 0.42

/** Samples as a sound file any player opens: WAV, one channel, 16 bits. */
export function wav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const word = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
  }
  word(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  word(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  word(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (const [i, v] of samples.entries())
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true)
  return bytes
}
