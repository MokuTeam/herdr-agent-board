import { type RefObject, useEffect, useRef } from 'react'
import type { Weather } from '../../../src/core/seasons.ts'
import type { SeasonClock } from '../models/season-clock.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'
import { stepFade, viewScale } from '../models/snow.ts'
import { flashAge, LIGHTNING_PEAK, SKY_HEIGHT, skyPainter } from './SkyPainter.ts'
import { isDarkTheme, useReducedMotion, useSnowQuality } from './SnowCanvas.tsx'
import { seasonContext, seasonEngine } from './season-engine.ts'

export type SkyFrame = (dt: number, opacity: number, clock: SeasonClock) => void

interface Props {
  scene: SkyScene
  weather: Weather
  still?: boolean
  rainClock?: RefObject<SkyFrame | null>
}

export function SkyCanvas({ scene, weather, still = false, rainClock }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const reduced = useReducedMotion()
  const { light, auto } = useSnowQuality()
  const { day } = weather
  const wind = useRef(weather.wind)
  const redrawStill = useRef<(() => void) | null>(null)
  const fixed = reduced || still
  const fixedLight = fixed && light
  const quality = useRef({ light, auto })
  quality.current = { light, auto }

  useEffect(() => {
    const previous = wind.current
    wind.current = weather.wind
    if (previous?.speed !== weather.wind?.speed || previous?.from !== weather.wind?.from) redrawStill.current?.()
  }, [weather.wind])

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    canvas.hidden = false
    const ctx = seasonContext(canvas)
    if (!ctx) return
    const painter = skyPainter(scene, day)
    let time = fixed && scene === 'storm' ? LIGHTNING_PEAK : 0
    let alpha = fixed ? 1 : 0
    let elapsed = 0
    let dark = isDarkTheme()
    let w = window.innerWidth
    const draw = () => {
      if (document.hidden) return
      const small = fixed ? fixedLight : quality.current.light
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
      painter.paint(ctx, w, time, alpha, dark, small, wind.current)
      // Moving drops belong to the spring canvas. Only a still storm needs these streaks.
      if (fixed && scene === 'storm') {
        const slope = (crosswind(wind.current) ?? -0.22) * 0.54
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
    // Storms take the rain clock's fade and scroll state, but keep the dry sky's paint budget.
    const advance: SkyFrame = (dt, opacity, clock) => {
      alpha = opacity
      if (alpha <= 0.001) {
        if (canvas.width !== 0) canvas.width = canvas.height = 0
        return
      }
      if (clock.scrolling && quality.current.light) return
      time += dt
      elapsed += dt
      if (!clock.due) return
      const flashing = scene === 'storm' && flashAge(time) !== null
      const interval = flashing ? (quality.current.light ? 0.095 : 0.06) : 0.25
      if (elapsed >= interval) {
        draw()
        elapsed = 0
      }
    }
    if (rainClock && !fixed) rainClock.current = advance
    const engine =
      fixed || rainClock
        ? null
        : seasonEngine(canvas, {
            reduced: false,
            enabled: () => true,
            light: () => quality.current.light,
            auto: () => quality.current.auto,
            frame(_now, dt, awake) {
              if (engine) advance(dt, stepFade(alpha, awake ? 1 : 0, dt, 0.8, 0.6), engine.clock)
              return awake || alpha > 0.001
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
      redrawStill.current = draw
      document.addEventListener('visibilitychange', draw)
      draw()
    } else engine?.start()
    return () => {
      redrawStill.current = null
      if (rainClock) rainClock.current = null
      engine?.dispose()
      observer.disconnect()
      media?.removeEventListener?.('change', theme)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', draw)
      painter.dispose()
      if (canvas.width !== 0) canvas.width = canvas.height = 0
    }
  }, [scene, day, fixed, fixedLight, rainClock])

  return (
    <canvas
      ref={ref}
      inert
      data-season={scene}
      style={{
        position: 'fixed',
        pointerEvents: 'none',
        zIndex: -1,
        left: 0,
        width: '100%',
        height: SKY_HEIGHT,
        // Fade slanted currents at the strip boundary. Keep the left margin quiet under titles.
        maskImage:
          scene === 'wind'
            ? 'linear-gradient(black 68%, transparent)'
            : scene === 'day' || scene === 'night'
              ? undefined
              : 'linear-gradient(to right, transparent, #0002 min(22%, 160px), black min(60%, 390px))',
        ...(scene === 'fog' ? { bottom: 0 } : { top: 0 }),
      }}
    />
  )
}
