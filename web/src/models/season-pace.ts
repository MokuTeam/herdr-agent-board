// What the scenes of all seasons share (#1460): when they move and when they rest, how a computer that
// cannot keep up is noticed, how they fade, and how many pixels and flakes a window gets. Apart from
// the snow's model, so that a page in summer does not load the winter for it. No DOM here.

export const IDLE_TIMEOUT_MS = 3 * 60 * 1000
export const MAX_FLAKES = 72
export const FADE_IN_SEC = 0.85
export const FADE_OUT_SEC = 0.75
export const MAX_DT = 0.05

export interface SnowPauseState {
  enabled: boolean
  hidden: boolean
  idleMs: number
  idleLimitMs?: number | undefined
  reducedMotion: boolean
}

/** Whether the rAF animation loop should stay active right now. */
export function shouldAnimateSnow(state: SnowPauseState): boolean {
  return state.enabled && !state.hidden && !state.reducedMotion && state.idleMs < (state.idleLimitMs ?? IDLE_TIMEOUT_MS)
}

/**
 * The screen's frames further apart than SLOW_FRAME_MS on average (22 a second) for SLOW_AFTER
 * of them running: the computer cannot keep the snow falling beside the board (a
 * window drawn without a graphics card, say). The snow then rests where it lies for SLOW_REST_MS.
 */
export const SLOW_FRAME_MS = 45
export const SLOW_AFTER = 90
export const SLOW_REST_MS = 5 * 60_000

export interface SnowPace {
  /** The running average of the gaps between frames, ms. */
  avg: number
  /** How many gaps it has seen since it began anew. */
  n: number
}

/**
 * One more gap between two frames. True when the snow has been too slow for too long; the
 * count then begins anew. A gap of over a second is a tab put aside or a computer asleep, not a
 * frame rate, and one long gap counts as a tenth of a second at most.
 */
export function tooSlow(pace: SnowPace, gapMs: number, frameMs = SLOW_FRAME_MS, after = SLOW_AFTER): boolean {
  if (gapMs > 1000) return false
  const gap = Math.min(gapMs, 100)
  pace.avg = pace.n === 0 ? gap : pace.avg + (gap - pace.avg) * 0.05
  if (++pace.n <= after || pace.avg <= frameMs) return false
  pace.n = 0
  return true
}

/**
 * Frames further apart than LIGHT_FRAME_MS on average (25 a second) for LIGHT_AFTER of them running
 * (three seconds and more, tooSlow): the full winter is too much here, and the light one takes over
 * until the next trial five minutes later. It comes before the rest of SLOW_AFTER,
 * which the light winter may still need.
 */
export const LIGHT_FRAME_MS = 40
export const LIGHT_AFTER = 75
/** The most flakes the light winter keeps in the air. */
export const LIGHT_MAX_FLAKES = 32

/** The most canvas pixels to a CSS pixel, for the flakes over the window: full and light. */
export const VIEW_DPR = 2
export const VIEW_LIGHT_DPR = 1

/** The scale the flakes' canvas over the window is drawn at on a screen of `deviceDpr`. */
export function viewScale(deviceDpr: number, light: boolean, width = 0, height = 0): number {
  // Soft sprites don't need a 30+ MB swap buffer on a large Retina display. Keep the detail on
  // smaller screens, and bound the whole surface even at very high zoom levels.
  const budget = light ? 1_800_000 : 3_200_000
  return Math.min(
    deviceDpr > 0 ? deviceDpr : 1,
    light ? VIEW_LIGHT_DPR : VIEW_DPR,
    Math.sqrt(budget / Math.max(1, width * height)),
  )
}

/** Smoothly advances linear fade progress toward `target` (0..1). */
export function stepFade(
  current: number,
  target: number,
  dt: number,
  fadeInSec: number = FADE_IN_SEC,
  fadeOutSec: number = FADE_OUT_SEC,
): number {
  if (dt <= 0) return current
  if (current < target) return Math.min(target, current + dt / Math.max(0.01, fadeInSec))
  if (current > target) return Math.max(target, current - dt / Math.max(0.01, fadeOutSec))
  return current
}

/** Smoothstep easing for fade-in and fade-out opacity. */
export function smoothFade(t: number): number {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

/** Area-scaled flake count (~40-70 on desktop screens, capped at MAX_FLAKES). */
export function targetFlakeCount(
  viewportWidth: number,
  viewportHeight: number = 900,
  cap: number = MAX_FLAKES,
): number {
  if (viewportWidth <= 0 || viewportHeight <= 0 || cap <= 0) return 0
  return Math.min(cap, Math.max(16, Math.round((viewportWidth * viewportHeight) / 24_000)))
}

export function seededRand(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}
