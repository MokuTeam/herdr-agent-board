// Distant sleigh bells (#1091): a New Year easter egg. Now and then, at random, a faint jingle,
// sometimes a little less faint. No DOM and no Web Audio here: the jingle is a plan (when, which
// pitch, how loud) and a function that renders the plan to samples, so a test and the sample file
// for the owner hear exactly what the board plays.

export const BELLS_KEY = 'board.bells'
/** When a tab last rang (ms since epoch), shared by every tab of the browser so that they do not ring together. */
export const BELLS_LAST_KEY = 'board.bells.last'
/** The shortest and longest wait between two jingles, ms: a jingle every 20 minutes or so on average. */
export const MIN_WAIT_MS = 8 * 60_000
export const MAX_WAIT_MS = 35 * 60_000
/** No tab rings within this long of the last jingle of any tab, ms. */
export const MIN_GAP_MS = 6 * 60_000
export const SAMPLE_RATE = 44_100

export interface Strike {
  /** Seconds from the start. */
  at: number
  /** Pitch of the lowest partial, Hz. */
  freq: number
  /** Peak level, 0..1 before the master gain. */
  gain: number
  /** Seconds the bell rings on. */
  ring: number
}

export interface Jingle {
  strikes: Strike[]
  /** Master gain, 0..1: how near the bells are. */
  level: number
  /** Cutoff of the low-pass that puts them far away, Hz. */
  cutoff: number
  /** Total length, seconds. */
  length: number
}

/** Winter default like the snow: on in December to February. An explicit '1' or '0' always wins. */
export function resolveBellsEnabled(raw: string | null, now: Date = new Date()): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  const month = now.getMonth()
  return month === 11 || month === 0 || month === 1
}

/** How long to wait for the next jingle, ms. `rand`: a number in [0, 1). */
export function nextWaitMs(rand: number): number {
  return Math.round(MIN_WAIT_MS + rand * (MAX_WAIT_MS - MIN_WAIT_MS))
}

/** Whether a tab may ring now, given when any tab last did (null when none did). */
export function mayRing(last: number | null, now: number): boolean {
  if (last === null || !Number.isFinite(last)) return true
  return now - last >= MIN_GAP_MS || now < last
}

/**
 * The master gain of a jingle: mostly barely there, one in four a little nearer. 0.03 to 0.07 is
 * faint (a far-off window), up to 0.14 is "somewhere down the street"; never loud.
 */
export function pickLevel(rand: number, rand2: number): number {
  return rand < 0.25 ? 0.09 + rand2 * 0.05 : 0.03 + rand2 * 0.04
}

/** How the sleigh goes: beats a second and how the bells fall within a beat (offsets, share of a beat). */
export const GAITS = {
  trot: { hz: 2.6, beat: [0, 0.5] },
  gallop: { hz: 2.1, beat: [0, 0.22, 0.5] },
  troika: { hz: 1.7, beat: [0, 0.33, 0.66] },
} as const
export type Gait = keyof typeof GAITS
const GAIT_NAMES = Object.keys(GAITS) as Gait[]

/**
 * A sleigh that comes from far away, passes and goes on (Ded Moroz): a team of horses trotting, a
 * clutter of small bells shaken at every hoof beat. It begins almost inaudible, swells to its
 * nearest about two thirds of the way through and dies away, 8 to 15 seconds all told. `level` is
 * the loudest moment.
 */
export function planJingle(
  rand: () => number,
  level: number = pickLevel(rand(), rand()),
  gait: Gait = GAIT_NAMES[Math.floor(rand() * GAIT_NAMES.length)] ?? 'trot',
): Jingle {
  const { hz, beat } = GAITS[gait]
  const length = 8 + rand() * 7
  const strikes: Strike[] = []
  const period = 1 / (hz * (0.94 + rand() * 0.12))
  for (let b = 0; b * period < length - 0.4; b++) {
    for (const off of beat) {
      // A hoof beat shakes four to seven bells, a few thousandths of a second apart.
      const bells = 4 + Math.floor(rand() * 4)
      for (let i = 0; i < bells; i++) {
        strikes.push({
          at: b * period + off * period + rand() * 0.07,
          freq: 2300 + rand() * 1500,
          gain: 0.25 + rand() * 0.45,
          ring: 0.12 + rand() * 0.2,
        })
      }
    }
  }
  strikes.sort((x, y) => x.at - y.at)
  return { strikes, level, cutoff: 3500 + level * 20_000, length: length + 0.3 }
}

/** The sleigh's nearness at `p` (0 start, 1 end of the jingle): 0 far, 1 nearest at p = 0.65. */
export function nearness(p: number): number {
  const x = p < 0.65 ? p / 0.65 : (1 - p) / 0.35
  const c = Math.max(0, Math.min(1, x))
  return c * c * (3 - 2 * c) * c
}

/** Inharmonic partials of a small brass bell: ratio to the lowest, and share of its level. */
const PARTIALS: readonly (readonly [number, number])[] = [
  [1, 1],
  [1.51, 0.6],
  [2.37, 0.4],
]

/** Renders a jingle to mono samples in [-1, 1]. */
export function renderJingle(jingle: Jingle, sampleRate: number = SAMPLE_RATE): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.ceil(jingle.length * sampleRate))
  for (const s of jingle.strikes) {
    const start = Math.floor(s.at * sampleRate)
    const n = Math.min(out.length - start, Math.ceil(s.ring * sampleRate))
    for (const [ratio, share] of PARTIALS) {
      const w = (2 * Math.PI * s.freq * ratio) / sampleRate
      const decay = 5 / (s.ring / Math.sqrt(ratio))
      const amp = s.gain * share * 0.12
      for (let i = 0; i < n; i++) {
        const t = i / sampleRate
        const env = Math.min(1, t / 0.001) * Math.exp(-decay * t)
        out[start + i] = (out[start + i] ?? 0) + Math.sin(w * i) * env * amp
      }
    }
  }
  // Distance: the nearer the sleigh, the louder and the brighter. One-pole low-passes, twice.
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < out.length; i++) {
    const near = nearness(i / out.length)
    const a = 1 - Math.exp((-2 * Math.PI * (jingle.cutoff * (0.35 + 0.65 * near))) / sampleRate)
    y1 += a * ((out[i] ?? 0) - y1)
    y2 += a * (y1 - y2)
    out[i] = Math.max(-1, Math.min(1, y2 * jingle.level * 6 * near))
  }
  return out
}
