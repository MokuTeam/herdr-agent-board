/** Meeus, Astronomical Algorithms, chapters 47 and 48. The leading periodic terms
 * suffice for a small disc. The sine of the corrected elongation distinguishes waxing from waning. */
export function moonPhase(now: number) {
  const t = (now - Date.UTC(2000, 0, 1, 12)) / (36525 * 86_400_000)
  const rad = Math.PI / 180
  const d = (297.8501921 + 445267.1114034 * t - 0.0018819 * t * t) * rad
  const sun = (357.5291092 + 35999.0502909 * t - 0.0001536 * t * t) * rad
  const moon = (134.9633964 + 477198.8675055 * t + 0.0087414 * t * t) * rad
  const { sin, cos } = Math
  const correction =
    6.289 * sin(moon) -
    2.1 * sin(sun) +
    1.274 * sin(2 * d - moon) +
    0.658 * sin(2 * d) +
    0.214 * sin(2 * moon) +
    0.11 * sin(d)
  const angle = d + correction * rad
  return { fraction: (1 - cos(angle)) / 2, waxing: sin(angle) > 0 }
}

/** Sprite key. Positive lights the right side, negative the left. */
export function moonPercent(now: number, latitude = 0) {
  const { fraction, waxing } = moonPhase(now)
  const percent = Math.round(fraction * 100)
  if (percent <= 2) return 0
  const right = latitude < 0 ? !waxing : waxing
  return right || percent === 100 ? percent : -percent
}
