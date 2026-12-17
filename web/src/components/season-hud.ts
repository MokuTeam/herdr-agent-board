import { backingSurface } from './season-engine.ts'
import { seasonTier } from './season-tier.ts'

export let skyPainted: (() => void) | undefined

export function seasonHud() {
  const query = new URLSearchParams(window.location.search)
  if (query.get('perf') !== '1') return
  const glassOff = query.get('glass') === '0'
  if (glassOff) document.documentElement.classList.add('perf-no-glass')
  const { renderer, software } = seasonTier()
  const hud = document.createElement('pre')
  hud.inert = true
  hud.style.cssText =
    'position:fixed;bottom:4px;right:4px;z-index:2147483647;margin:0;padding:6px;max-width:min(360px,95vw);white-space:pre-wrap;overflow-wrap:anywhere;background:#101820eb;color:white;font:11px/1.35 monospace;pointer-events:none'
  document.body.append(hud)
  const frames: number[] = []
  const paints: number[] = []
  skyPainted = () => paints.push(performance.now())
  let updated = 0
  let request = requestAnimationFrame(sample)
  function sample(now: number) {
    request = requestAnimationFrame(sample)
    frames.push(now)
    if (now - updated < 1000 || frames.length < 2) return
    updated = now
    while (frames.length > 2 && (frames[1] ?? now) <= now - 10000) frames.shift()
    const start = frames[0] ?? now
    while ((paints[0] ?? now) < start) paints.shift()
    const seconds = (now - start) / 1000
    const gaps = frames
      .slice(1)
      .map((end, i) => end - (frames[i] ?? end))
      .sort((a, b) => a - b)
    const percentile = (p: number) => gaps[Math.ceil(p * gaps.length) - 1]?.toFixed(1)
    const sizes = Array.from(
      document.querySelectorAll<HTMLCanvasElement>('.snow-layer canvas, canvas[data-season], [data-sky] canvas'),
      c => {
        const { width, height } = backingSurface(c)
        return `${width}×${height}`
      },
    )
    hud.textContent = [
      `${software ? 'Software' : 'GPU likely'} · ${renderer} · glass ${glassOff ? 'off' : 'on'}`,
      `${(gaps.length / seconds).toFixed(1)} fps · p50/p95/max ${[0.5, 0.95, 1].map(percentile).join('/')} ms`,
      gaps.filter(ms => ms > 25).length +
        ' >25 ms in ' +
        seconds.toFixed(1) +
        ' s · sky ' +
        (paints.length / seconds).toFixed(1) +
        '/s',
      `DPR ${window.devicePixelRatio} · ${sizes.join(' ')}`,
    ].join('\n')
  }
  function reset() {
    frames.length = paints.length = 0
  }
  document.addEventListener('visibilitychange', reset)
  return () => {
    skyPainted = undefined
    cancelAnimationFrame(request)
    document.removeEventListener('visibilitychange', reset)
    if (glassOff) document.documentElement.classList.remove('perf-no-glass')
    hud.remove()
  }
}
