// What this browser keeps of the winter, the switches in Settings → Display → Seasons, and what each
// says while nobody has touched it. Every page reads these to know whether it snows, so they stand
// apart from the snow itself, which only a page where it snows has (#1460, parts.ts).
export const SNOW_KEY = 'board.snow'
export const ICICLES_KEY = 'board.icicles'
/**
 * The light winter (#1206): what a phone and a computer that cannot keep up get instead of the full
 * one. The ice stands as its age says, with no growth to watch, no drips, seams or frost bands
 * (models/icicles.ts `plain`), fewer flakes fall, and the canvases hold fewer pixels. Under
 * SNOW_FULL_KEY '1' asks for the full winter anyway and '0' for the light one anywhere.
 */
export const SNOW_FULL_KEY = 'board.snowFull'
/** A phone: a finger for a pointer and a small screen, whichever way it is held. A tablet lying on its side is no phone. */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-height: 500px)'

/** True during winter months: December (11), January (0), February (1). */
export function isWinterMonth(date: Date = new Date()): boolean {
  const month = date.getMonth()
  return month === 11 || month === 0 || month === 1
}

/**
 * Default snow state: on in winter months when reduced motion is off, off otherwise.
 * An explicit persisted choice ('1' or '0') always overrides the seasonal default.
 */
export function resolveSnowEnabled(
  raw: string | null,
  opts?: { now?: Date | undefined; reducedMotion?: boolean | undefined },
): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  return isWinterMonth(opts?.now) && !(opts?.reducedMotion ?? false)
}

/** Default icicles state: on unless explicitly disabled ('0'). */
export function resolveIciclesEnabled(raw: string | null): boolean {
  return raw !== '0'
}

/** Whether the winter is the light one: the owner's choice, else on a phone and after frames that stayed slow. */
export function resolveSnowLight(
  raw: string | null,
  opts?: { phone?: boolean | undefined; slow?: boolean | undefined },
): boolean {
  if (raw === '1') return false
  if (raw === '0') return true
  return (opts?.phone ?? false) || (opts?.slow ?? false)
}
