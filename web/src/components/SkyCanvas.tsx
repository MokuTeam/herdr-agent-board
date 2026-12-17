import { useEffect, useRef } from 'react'
import type { Weather } from '../../../src/core/seasons.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'
import { stepFade, viewScale } from '../models/snow.ts'
import { LIGHTNING_PEAK, SKY_HEIGHT, skyPainter } from './SkyPainter.ts'
import { isDarkTheme, useReducedMotion, useSnowQuality } from './SnowCanvas.tsx'
import { seasonContext, seasonEngine } from './season-engine.ts'

export function SkyCanvas({ scene, weather, still = false }: { scene: SkyScene; weather: Weather; still?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const reduced = useReducedMotion()
  const { light, auto } = useSnowQuality()
  const { day, wind } = weather
  const quality = useRef({ light, auto })
  quality.current = { light, auto }

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    canvas.hidden = false
    const ctx = seasonContext(canvas)
    if (!ctx) return
    const painter = skyPainter(scene, wind, day)
    const fixed = reduced || still
    let time = scene === 'storm' ? LIGHTNING_PEAK : 0
    let alpha = fixed ? 1 : 0
    let elapsed = 0
    let dark = isDarkTheme()
    let w = window.innerWidth
    const draw = () => {
      if (document.hidden) return
      const small = quality.current.light
      const scale = Math.min(
        viewScale(window.devicePixelRatio, small, w, SKY_HEIGHT),
        Math.sqrt(900_000 / (w * SKY_HEIGHT)),
      )
      const width = Math.floor(w * scale)
      const height = Math.floor(SKY_HEIGHT * scale)
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, SKY_HEIGHT)
      painter.paint(ctx, w, time, alpha, dark, small)
      // Only a still storm uses this strip. Moving drops belong to the spring canvas.
      if (scene === 'storm') {
        const slope = (crosswind(wind) ?? -0.22) * 0.54
        ctx.strokeStyle = dark ? '#a1daff55' : '#3272af44'
        ctx.beginPath()
        for (let i = 0; i < Math.min(small ? 12 : 42, w / 28); i++) {
          const x = ((i * 0.618 + 0.1) % 1) * w
          const y = 124 + ((i * 71) % 137)
          const len = 6 + (i % 7)
          ctx.moveTo(x, y)
          ctx.lineTo(x + slope * len, y + len)
        }
        ctx.stroke()
      }
    }
    const resize = () => {
      w = window.innerWidth
      if (fixed) draw()
    }
    const engine = fixed
      ? null
      : seasonEngine(canvas, {
          reduced: false,
          enabled: () => true,
          light: () => quality.current.light,
          auto: () => quality.current.auto,
          frame(_now, dt, awake) {
            alpha = stepFade(alpha, awake ? 1 : 0, dt, 0.8, 0.6)
            if (!awake && alpha <= 0.001) {
              canvas.width = canvas.height = 0
              return false
            }
            if (engine?.clock.scrolling && quality.current.light) return true
            time += dt
            elapsed += dt
            if (engine?.clock.due && elapsed >= (quality.current.light ? 0.095 : 0.06)) {
              draw()
              elapsed = 0
            }
            return true
          },
        })
    const theme = () => {
      dark = isDarkTheme()
      if (fixed) draw()
    }
    const observer = new MutationObserver(theme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener?.('change', theme)
    window.addEventListener('resize', resize)
    if (fixed) {
      document.addEventListener('visibilitychange', draw)
      draw()
    } else engine?.start()
    return () => {
      engine?.dispose()
      observer.disconnect()
      media?.removeEventListener?.('change', theme)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', draw)
      painter.dispose()
      canvas.width = canvas.height = 0
    }
  }, [scene, day, wind, still, reduced])

  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      data-season={scene}
      style={{
        position: 'fixed',
        pointerEvents: 'none',
        zIndex: -1,
        left: 0,
        width: '100%',
        height: SKY_HEIGHT,
        ...(scene === 'fog' ? { bottom: 0 } : { top: 0 }),
      }}
    />
  )
}
