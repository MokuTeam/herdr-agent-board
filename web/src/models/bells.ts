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

/** A jingle: a shaken string of bells, quick at first and fading, a few seconds all told. */
export function planJingle(rand: () => number, level: number = pickLevel(rand(), rand())): Jingle {
  const count = 9 + Math.floor(rand() * 9)
  const span = 1.1 + rand() * 1.1
  const strikes: Strike[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    const p = i / count
    // The shake slows and softens as it dies away.
    at += (0.045 + rand() * 0.06) * (1 + p * 1.6)
    if (at > span) break
    strikes.push({
      at,
      freq: 1900 + rand() * 900,
      gain: (0.35 + rand() * 0.65) * (1 - p * 0.7),
      ring: 0.35 + rand() * 0.35,
    })
  }
  const last = strikes[strikes.length - 1]
  return { strikes, level, cutoff: 3200 + level * 12_000, length: (last ? last.at + last.ring : 0) + 0.3 }
}

/** Inharmonic partials of a small brass bell: ratio to the lowest, and share of its level. */
const PARTIALS: readonly (readonly [number, number])[] = [
  [1, 1],
  [1.51, 0.7],
  [2.37, 0.5],
  [3.1, 0.3],
]

/** Renders a jingle to mono samples in [-1, 1]. */
export function renderJingle(jingle: Jingle, sampleRate: number = SAMPLE_RATE): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.ceil(jingle.length * sampleRate))
  for (const s of jingle.strikes) {
    const start = Math.floor(s.at * sampleRate)
    const n = Math.min(out.length - start, Math.ceil(s.ring * sampleRate))
    for (const [ratio, share] of PARTIALS) {
      const w = (2 * Math.PI * s.freq * ratio) / sampleRate
      // Higher partials die sooner.
      const decay = 5 / (s.ring / Math.sqrt(ratio))
      const amp = s.gain * share * 0.25
      for (let i = 0; i < n; i++) {
        const t = i / sampleRate
        // A 2 ms attack so that a strike does not click.
        const env = Math.min(1, t / 0.002) * Math.exp(-decay * t)
        out[start + i] = (out[start + i] ?? 0) + Math.sin(w * i) * env * amp
      }
    }
  }
  // Far away: two one-pole low-passes take the glitter off, then the master gain.
  const a = 1 - Math.exp((-2 * Math.PI * jingle.cutoff) / sampleRate)
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < out.length; i++) {
    y1 += a * ((out[i] ?? 0) - y1)
    y2 += a * (y1 - y2)
    out[i] = Math.max(-1, Math.min(1, y2 * jingle.level * 2.2))
  }
  return out
}
