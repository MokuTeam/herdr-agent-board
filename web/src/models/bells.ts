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

export interface Note {
  at: number
  freq: number
  gain: number
  ring: number
  voice: 'glock' | 'musicbox'
}

export interface Jingle {
  strikes: Strike[]
  /** The tune's notes, over the sleigh bells. */
  notes: Note[]
  tuneStart: number
  tuneEnd: number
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

/** One note of a tune: semitones above middle C (C4), and beats. A negative `st` is a rest. */
export type TuneNote = readonly [st: number, beats: number]
export interface Tune {
  name: string
  bpm: number
  notes: readonly TuneNote[]
}
const R = -99
/**
 * Melodies in the public domain (Jingle Bells, J. Pierpont, 1857; We Wish You a Merry Christmas, a
 * traditional carol; Deck the Halls, a Welsh air of the 16th century): written down here, in C or
 * G, and played by the synthesiser below. No recording is used, so there is no licence to carry.
 */
export const TUNES: readonly [Tune, ...Tune[]] = [
  {
    name: 'jingle-bells',
    bpm: 190,
    notes: [
      // Jingle bells, jingle bells, jingle all the way
      [4, 1],
      [4, 1],
      [4, 2],
      [4, 1],
      [4, 1],
      [4, 2],
      [4, 1],
      [7, 1],
      [0, 1.5],
      [2, 0.5],
      [4, 4],
      // Oh what fun it is to ride in a one-horse open sleigh
      [5, 1],
      [5, 1],
      [5, 1.5],
      [5, 0.5],
      [5, 1],
      [4, 1],
      [4, 1],
      [4, 0.5],
      [4, 0.5],
      [4, 1],
      [2, 1],
      [2, 1],
      [4, 1],
      [2, 2],
      [7, 2],
    ],
  },
  {
    name: 'we-wish-you',
    bpm: 150,
    notes: [
      [2, 1], // pickup D
      [7, 1],
      [7, 0.5],
      [9, 0.5],
      [7, 0.5],
      [6, 0.5],
      [4, 1],
      [4, 1],
      [4, 1],
      [9, 1],
      [9, 0.5],
      [11, 0.5],
      [9, 0.5],
      [7, 0.5],
      [6, 1],
      [2, 1],
      [2, 1],
      [11, 1],
      [11, 0.5],
      [12, 0.5],
      [11, 0.5],
      [9, 0.5],
      [7, 1],
      [4, 1],
      [2, 0.5],
      [2, 0.5],
      [4, 1],
      [9, 1],
      [6, 1],
      [7, 3],
    ],
  },
  {
    name: 'deck-the-halls',
    bpm: 150,
    notes: [
      [7, 1.5],
      [5, 0.5],
      [4, 1],
      [2, 1],
      [0, 1],
      [2, 1],
      [4, 1],
      [0, 1],
      [2, 1.5],
      [4, 0.5],
      [5, 1],
      [2, 1],
      [4, 1.5],
      [2, 0.5],
      [0, 1],
      [-1, 1],
      [0, 4],
    ],
  },
]

/** The two voices a tune is played in: how the bells ring and how the sleigh bells keep the beat. */
export const VOICES = {
  /** Small metal bells: bright, ringing on; a shake of sleigh bells on every beat. */
  glock: {
    partials: [
      [1, 1],
      [2.76, 0.35],
      [5.4, 0.15],
    ],
    ring: 0.5,
    shakeEvery: 1,
    shakeGain: 0.5,
  },
  /** A music box: softer and drier; sleigh bells only on the strong beats. */
  musicbox: {
    partials: [
      [1, 1],
      [3, 0.18],
      [4.2, 0.08],
    ],
    ring: 0.3,
    shakeEvery: 2,
    shakeGain: 0.35,
  },
} as const
export type Voice = keyof typeof VOICES
const VOICE_NAMES = Object.keys(VOICES) as Voice[]

/** Seconds of sleigh bells alone before the tune, and after it. */
export const LEAD_IN = 2.2
export const TAIL = 2.6

/**
 * Ded Moroz's sleigh comes from far away: sleigh bells shaken to the beat, a known tune on small
 * bells over them, and the whole of it fades out again. Roughly 10 to 15 seconds. `level` is the
 * loudest moment.
 */
export function planJingle(
  rand: () => number,
  level: number = pickLevel(rand(), rand()),
  tuneIndex: number = Math.floor(rand() * TUNES.length),
  voice: Voice = VOICE_NAMES[Math.floor(rand() * VOICE_NAMES.length)] ?? 'glock',
): Jingle {
  const tune = TUNES[tuneIndex % TUNES.length] ?? TUNES[0]
  const v = VOICES[voice]
  const beat = 60 / tune.bpm
  const strikes: Strike[] = []
  const notes: Note[] = []
  const shake = (at: number, gain: number) => {
    // A shake: four to six small bells, a few thousandths of a second apart.
    for (let i = 0, n = 4 + Math.floor(rand() * 3); i < n; i++) {
      strikes.push({
        at: at + rand() * 0.06,
        freq: 2300 + rand() * 1500,
        gain: gain * (0.5 + rand() * 0.5),
        ring: 0.1 + rand() * 0.15,
      })
    }
  }
  let t = LEAD_IN
  let beats = 0
  for (const [st, len] of tune.notes) {
    if (st !== R) {
      notes.push({
        at: t,
        freq: 261.63 * 2 ** ((st + 12) / 12),
        gain: 1,
        ring: Math.min(1.1, v.ring + len * beat * 0.5),
        voice,
      })
    }
    beats += len
    t += len * beat
  }
  const tuneEnd = t
  for (let b = 0; b < beats; b += v.shakeEvery) shake(LEAD_IN + b * beat, v.shakeGain)
  // The sleigh is heard before the tune and after it, at its own pace.
  for (let at = 0.2; at < LEAD_IN - 0.2; at += beat * v.shakeEvery) shake(at, v.shakeGain * 0.8)
  for (let at = tuneEnd; at < tuneEnd + TAIL - 0.5; at += beat * v.shakeEvery) shake(at, v.shakeGain * 0.8)
  strikes.sort((x, y) => x.at - y.at)
  return { strikes, notes, level, cutoff: 6000 + level * 20_000, length: tuneEnd + TAIL, tuneStart: LEAD_IN, tuneEnd }
}

/**
 * How near the sleigh is at `t`: far at the start, rising through the lead-in and the first
 * phrase, nearest while the tune plays, and away again over the tail.
 */
export function nearness(t: number, jingle: Pick<Jingle, 'length' | 'tuneStart' | 'tuneEnd'>): number {
  const rise = jingle.tuneStart + (jingle.tuneEnd - jingle.tuneStart) * 0.3
  const fall = jingle.tuneEnd - (jingle.tuneEnd - jingle.tuneStart) * 0.15
  const x = t < rise ? t / rise : t < fall ? 1 : (jingle.length - t) / (jingle.length - fall)
  const c = Math.max(0, Math.min(1, x))
  return c * c * (3 - 2 * c)
}

/** Inharmonic partials of a small brass sleigh bell: ratio to the lowest, and share of its level. */
const PARTIALS: readonly (readonly [number, number])[] = [
  [1, 1],
  [1.51, 0.6],
  [2.37, 0.4],
]

/** Adds a ringing bell to `out`. */
function addBell(
  out: Float32Array,
  rate: number,
  at: number,
  freq: number,
  ring: number,
  amp: number,
  partials: readonly (readonly [number, number])[],
  attack: number,
): void {
  const start = Math.floor(at * rate)
  const n = Math.min(out.length - start, Math.ceil(ring * rate))
  for (const [ratio, share] of partials) {
    const w = (2 * Math.PI * freq * ratio) / rate
    const decay = 5 / (ring / Math.sqrt(ratio))
    const a = amp * share
    for (let i = 0; i < n; i++) {
      const t = i / rate
      out[start + i] = (out[start + i] ?? 0) + Math.sin(w * i) * Math.min(1, t / attack) * Math.exp(-decay * t) * a
    }
  }
}

/** The tune is this much louder than the sleigh bells under it: it must be known at once, even far off. */
const TUNE_GAIN = 0.55

/** Renders a jingle to mono samples in [-1, 1]. */
export function renderJingle(jingle: Jingle, sampleRate: number = SAMPLE_RATE): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.ceil(jingle.length * sampleRate))
  for (const s of jingle.strikes) addBell(out, sampleRate, s.at, s.freq, s.ring, s.gain * 0.12, PARTIALS, 0.001)
  for (const n of jingle.notes)
    addBell(out, sampleRate, n.at, n.freq, n.ring, n.gain * TUNE_GAIN, [...VOICES[n.voice].partials], 0.002)
  // Distance: the nearer the sleigh, the louder and the brighter. One-pole low-passes, twice.
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < out.length; i++) {
    const near = nearness(i / sampleRate, jingle)
    const a = 1 - Math.exp((-2 * Math.PI * (jingle.cutoff * (0.4 + 0.6 * near))) / sampleRate)
    y1 += a * ((out[i] ?? 0) - y1)
    y2 += a * (y1 - y2)
    out[i] = Math.max(-1, Math.min(1, y2 * jingle.level * 2 * near))
  }
  return out
}
