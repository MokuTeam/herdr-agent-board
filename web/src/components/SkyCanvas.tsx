import { type RefObject, useEffect, useRef } from 'react'
import type { Weather } from '../../../src/core/seasons.ts'
import type { SeasonClock } from '../models/season-clock.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'
import { stepFade, viewScale } from '../models/snow.ts'
import { LIGHTNING_PEAK, SKY_HEIGHT, skyPainter, windStrip } from './SkyPainter.ts'
import { isDarkTheme, useReducedMotion, useSnowQuality } from './SnowCanvas.tsx'
import { seasonContext, seasonEngine } from './season-engine.ts'
import { skyPainted } from './season-hud.ts'
import { seasonTier } from './season-tier.ts'

export type SkyFrame = (dt: number, opacity: number, clock: SeasonClock) => void

interface Props {
  scene: SkyScene
  weather: Weather
  moon?: number
  still?: boolean
  rainClock?: RefObject<SkyFrame | null>
}

export function SkyCanvas({ scene, weather, moon = 0, still = false, rainClock }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const layers = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion()
  const { light, auto } = useSnowQuality()
  const { day } = weather
  const wind = useRef(weather.wind)
  const phase = useRef(moon)
  const refresh = useRef<(() => void) | null>(null)
  const fixed = reduced || still
  const fixedLight = fixed && light
  const quality = useRef({ light, auto })
  quality.current = { light, auto }

  useEffect(() => {
    const previous = wind.current
    wind.current = weather.wind
    if (phase.current !== moon || previous?.speed !== weather.wind?.speed || previous?.from !== weather.wind?.from) {
      phase.current = moon
      refresh.current?.()
    }
  }, [weather.wind, moon])

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    canvas.hidden = false
    const ctx = seasonContext(canvas)
    if (!ctx) return
    const painter = skyPainter(scene, day, phase.current)
    let time = fixed && scene === 'storm' ? LIGHTNING_PEAK : 0
    let alpha = fixed ? 1 : 0
    const group = layers.current
    if (!group) return
    const gpu =
      !fixed &&
      !seasonTier().software &&
      typeof group.animate === 'function' &&
      typeof group.getAnimations === 'function'
    let dirty = true
    let previousLight = false
    let previousWind = wind.current
    const strip = group.parentElement
    if (!strip) return
    const clearLayers = () => {
      for (const child of group.children) for (const animation of child.getAnimations?.() ?? []) animation.cancel()
      group.replaceChildren()
    }
    let dark = isDarkTheme()
    let w = window.innerWidth
    let separate = false
    const draw = () => {
      if (document.hidden) return
      const small = fixed ? fixedLight : quality.current.light
      const band = separate && scene === 'wind' ? windStrip(wind.current, small, w) : undefined
      const rows = band?.height ?? SKY_HEIGHT
      const scale = Math.min(
        // Diagonal streaks need a larger transparent bounding box after rotation.
        band?.scale ?? (fixed ? Infinity : !gpu && scene === 'wind' ? 0.68 : 1),
        viewScale(window.devicePixelRatio, small, w, SKY_HEIGHT),
        Math.sqrt(900_000 / (w * SKY_HEIGHT)),
      )
      if (!fixed) {
        const changed =
          previousLight !== small ||
          previousWind?.from !== wind.current?.from ||
          previousWind?.speed !== wind.current?.speed
        previousWind = wind.current
        previousLight = small
        if (!painter.needsPaint(time, scale, gpu, dirty || changed, separate, band?.reach)) {
          if ((gpu || separate) && scene === 'storm') painter.updateFlash(time, w, dark)
          return
        }
        if (gpu || (separate && (dirty || changed))) clearLayers()
        if (scene === 'wind' && (dirty || changed)) {
          canvas.style.top = `${band?.top ?? 0}px`
          canvas.style.height = `${rows}px`
        }
      }
      dirty = false
      skyPainted?.()
      const width = Math.floor(w * scale)
      const height = Math.floor(rows * scale)
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, SKY_HEIGHT)
      painter.paint(
        ctx,
        w,
        time,
        dark,
        small,
        wind.current,
        gpu ? group : undefined,
        scale,
        separate || (phase.current && window.devicePixelRatio > 1) ? group : undefined,
        band?.top,
      )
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
      if (phase.current) {
        if (!gpu) clearLayers()
        painter.setMoon(phase.current)
      }
      dirty = true
      if (fixed) draw()
    }
    // Storms take the rain clock's fade and scroll state, but keep the dry sky's paint budget.
    const advance: SkyFrame = (dt, opacity, clock) => {
      if (alpha !== opacity || dirty) {
        strip.style.opacity = String(opacity)
      }
      alpha = opacity
      if (alpha <= 0.001) {
        clearLayers()
        dirty = true
        if (canvas.width !== 0) canvas.width = canvas.height = 0
        return
      }
      if (!gpu && clock.scrolling && quality.current.light) return
      time += dt
      painter.advance(time, wind.current)
      const split = clock.softwareDesktop && (scene === 'wind' || scene === 'storm')
      if (split !== separate) {
        separate = split
        clearLayers()
        dirty = true
      }
      if (gpu || clock.skyDue(scene)) draw()
      else if (separate && scene === 'storm' && clock.due) painter.updateFlash(time, w, dark)
    }
    if (rainClock && !fixed) rainClock.current = advance
    const engine =
      fixed || rainClock
        ? null
        : seasonEngine(canvas, {
            wind: scene === 'wind',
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
      dirty = true
      if (fixed) draw()
    }
    const observer = new MutationObserver(theme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener?.('change', theme)
    const visible = () => {
      if (gpu) dirty = true
    }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('resize', resize)
    strip.style.opacity = String(alpha)
    refresh.current = () => {
      painter.setMoon(phase.current)
      dirty = true
      if (fixed) draw()
    }
    if (fixed) {
      document.addEventListener('visibilitychange', draw)
      draw()
    } else engine?.start()
    return () => {
      refresh.current = null
      if (rainClock) rainClock.current = null
      engine?.dispose()
      document.removeEventListener('visibilitychange', visible)
      observer.disconnect()
      media?.removeEventListener?.('change', theme)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', draw)
      clearLayers()
      painter.dispose()
      if (scene === 'wind') {
        canvas.style.top = '0'
        canvas.style.height = '100%'
      }
      if (canvas.width !== 0) canvas.width = canvas.height = 0
    }
  }, [scene, day, fixed, fixedLight, rainClock])

  // The page behind the sky is a solid --bg. A stationary gradient over the
  // pictures gives the same fade without masking or re-rasterizing any of them.
  const edge =
    scene === 'wind'
      ? 'linear-gradient(transparent 68%, var(--bg))'
      : scene === 'night' || scene === 'day'
        ? undefined
        : 'linear-gradient(to right, var(--bg), color-mix(in srgb,var(--bg) 86.67%,transparent) min(22%,160px), transparent min(60%,390px))'
  return (
    <div
      inert
      data-sky={scene}
      style={{
        position: 'fixed',
        pointerEvents: 'none',
        overflow: 'hidden',
        zIndex: -1,
        left: 0,
        width: '100%',
        height: SKY_HEIGHT,
        ...(scene === 'fog' ? { bottom: 0 } : { top: 0 }),
      }}
    >
      <canvas
        ref={ref}
        data-season={scene}
        style={{ position: 'absolute', inset: 0, zIndex: -1, width: '100%', height: '100%' }}
      />
      <div ref={layers} />
      {edge && <div style={{ position: 'absolute', inset: 0, background: edge }} />}
    </div>
  )
}
