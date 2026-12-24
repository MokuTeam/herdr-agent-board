// #1223. One animation clock per page. Dry winter keeps a still sky behind the frost.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Weather } from '../../../src/core/seasons.ts'
import { type FlipSnapshot, observeFlip } from '../hooks/useFlip.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { moonPercent } from '../models/moon.ts'
import { SeasonParticles, type Sky } from '../models/season-particles.ts'
import { crosswind, forecastKey, previewMoon, previewWeather, sceneAt, skyScene } from '../models/seasons.ts'
import { stepFade } from '../models/snow.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useSeasons } from '../state/SeasonProvider.tsx'
import { useThaw } from '../state/winter.ts'
import { besideApp } from './files/viewers.ts'
import type { RainLayout, RainMessage, RainView } from './rain-worker.ts'
import { seasonPainter } from './SeasonPainter.ts'
import { SkyCanvas, type SkyFrame } from './SkyCanvas.tsx'
import { isDarkTheme, SnowCanvas, useReducedMotion, useSnowQuality } from './SnowCanvas.tsx'
import { FROG_MARGIN, FROG_W, SnowFrog } from './SnowFrog.tsx'
import {
  placeOf,
  seasonAnchor,
  seasonContext,
  seasonEngine,
  seasonViewport,
  touchScreen,
  winterSurface,
} from './season-engine.ts'
import { seasonHud } from './season-hud.ts'
import { particleScale, seasonTier } from './season-tier.ts'

export function SeasonLayer() {
  useEffect(seasonHud, [])
  const { settings, forecasts, now } = useSeasons()
  const [preview] = useState(() => (typeof window === 'undefined' ? undefined : previewWeather(window.location)))
  const [moonTime] = useState(() => (typeof window === 'undefined' ? undefined : previewMoon(window.location)))
  const key = settings.weather ? forecastKey(settings.home) : ''
  const weather = preview ?? (key ? forecasts.get(key) : undefined) ?? undefined
  const sky = sceneAt(preview ? { ...settings, weather: true } : settings, now, weather)
  // Only the real weather melts a snowman, never one looked at through ?weather=, and only while he is
  // on the page.
  useThaw(sky === 'winter' && !preview ? weather : undefined)
  // Wait for the forecast before allocating the page-size winter buffers.
  // A failed lookup has a null result and falls through to the seasonal fallback.
  if (!sky || (!preview && key && !forecasts.has(key))) return null
  const moon =
    weather && !weather.day && (weather.sky === 'clear' || weather.sky === 'partly')
      ? moonPercent(moonTime ?? now, settings.home?.point?.lat)
      : 0
  if (sky === 'winter') {
    const backdrop = weather && skyScene(weather)
    return (
      <>
        {weather && backdrop && <SkyCanvas scene={backdrop} weather={weather} moon={moon} still />}
        <SnowCanvas
          intensity={backdrop ? 0 : (weather?.intensity ?? 1)}
          snowDepthCm={weather?.snowDepthCm}
          crosswind={crosswind(weather?.wind)}
        />
      </>
    )
  }
  if (sky === 'spring' || sky === 'summer' || sky === 'autumn' || sky === 'storm')
    return <OutdoorCanvas sky={sky === 'storm' ? 'spring' : sky} weather={weather} />
  return weather ? <SkyCanvas scene={sky} weather={weather} moon={moon} /> : null
}

// A transferred canvas cannot be reclaimed. If the worker fails, remount just
// the canvas and let the page draw the same rain on each display frame.
function desktopRain(element: HTMLCanvasElement, failed: () => void) {
  if (!window.OffscreenCanvasRenderingContext2D || !element.transferControlToOffscreen || !window.Worker) return
  let worker: Worker | undefined
  let last: RainView | undefined
  const send = (data: RainMessage) => worker?.postMessage(data)
  const dispose = () => {
    if (!worker) return
    worker.onerror = null
    worker.terminate()
    worker = undefined
  }
  return {
    // Measure runs in a microtask. StrictMode's discarded effect is already
    // disposed by then, so only the live effect transfers the canvas.
    layout(data: RainLayout) {
      if (!worker) {
        try {
          worker = new window.Worker(besideApp('rain-worker.js'), { type: 'module' })
          worker.onerror = failed
          const canvas = element.transferControlToOffscreen()
          worker.postMessage({ canvas }, [canvas])
        } catch {
          dispose()
          failed()
          return
        }
      }
      send(data)
    },
    frame(x: number, y: number, alpha: number, dark: boolean) {
      if (last && last.x === x && last.y === y && last.alpha === alpha && last.dark === dark) return
      last = { x, y, alpha, dark }
      send(last)
    },
    stop() {
      last = undefined
      send(null)
    },
    dispose,
  }
}

function OutdoorCanvas({ sky, weather }: { sky: Sky; weather: Weather | undefined }) {
  const intensity = weather?.intensity ?? 0.72
  const storm = weather?.sky === 'storm' ? weather : undefined
  const stormFrame = useRef<SkyFrame | null>(null)
  const wind = crosswind(weather?.wind)
  const t = useT()
  const reduced = useReducedMotion()
  const quality = useSnowQuality()
  // A streak covers 27 ms of travel. At 30 Hz even consecutive paints leave a gap.
  const desktop = sky === 'spring' && !quality.phone
  const [fallback, setFallback] = useState(false)
  const options = useRef({ ...quality, intensity, wind })
  options.current = { ...quality, intensity, wind }
  const { data, ui } = useBoardContext()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const anchorRef = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const auger = useRef<SVGGElement>(null)
  const front = useRef<SVGGElement>(null)
  const back = useRef<SVGGElement>(null)
  const clear = useRef<(() => void) | null>(null)
  const layout = useRef<(() => void) | null>(null)

  useEffect(() => {
    const element = canvasRef.current
    const anchor = anchorRef.current
    const page = anchor?.parentElement
    if (reduced || !element || !anchor || !page) return
    const desktopRainSurface = desktop && !touchScreen()
    const worker = desktopRainSurface && !fallback ? desktopRain(element, () => setFallback(true)) : undefined
    // On phones use the same independently composited surface as falling snow.
    const { canvas, ctx, emptySize } =
      sky === 'spring' && !worker
        ? winterSurface(element)
        : { canvas: element, ctx: worker ? null : seasonContext(element), emptySize: 0 }
    if (!ctx && !worker) return
    const world = worker ? null : new SeasonParticles(sky)
    const paint = worker ? null : seasonPainter(sky)
    let dark = isDarkTheme()
    let floor = 0
    let left = 0
    let width = 0
    let dpr = 1
    let alpha = 0
    let elapsed = 0
    let queued = false
    let resizeRaf = 0
    let stale = false
    let disposed = false
    let prevTrackW = -1
    let prevTrackH = -1
    let prevFrogTransform = ''
    let lastFlipMeasureAt = Number.NEGATIVE_INFINITY
    let lastFlipLayerW = 0
    interface SpringFlipEnv {
      anchorLeft: number
      anchorW: number
      pageBottom: number
      innerW: number
      innerH: number
      scrollX: number
      scrollY: number
    }
    let pendingFlipEnv: SpringFlipEnv | null = null
    let pendingFlipSnap: FlipSnapshot | null = null
    const watched = new WeakSet<Element>()

    const frog = () => {
      if (!button.current || !world) return
      const home = Math.max(0, width - FROG_MARGIN - FROG_W)
      const pos = home * world.frog
      const bob = world.clearing ? Math.sin(world.time * 23) * 1.2 : 0
      const nextTransform = `translate3d(${pos}px,${bob}px,0) scaleX(${world.facing})`
      if (nextTransform !== prevFrogTransform) {
        prevFrogTransform = nextTransform
        button.current.style.transform = nextTransform
      }
      const spin = world.clearing ? `rotate(${-world.time * 620}deg)` : ''
      if (auger.current && auger.current.style.transform !== spin) auger.current.style.transform = spin
      if (front.current && front.current.style.transform !== spin) front.current.style.transform = spin
      if (back.current && back.current.style.transform !== spin) back.current.style.transform = spin
      if (!world.clearing && button.current.dataset.clearing !== undefined) delete button.current.dataset.clearing
    }

    const measure = () => {
      queued = false
      if (resizeRaf) {
        cancelAnimationFrame(resizeRaf)
        resizeRaf = 0
      }
      if (disposed) return
      if (document.hidden) {
        stale = true
        return
      }
      stale = false
      const snap =
        sky === 'spring' && pendingFlipSnap && pendingFlipEnv && performance.now() - pendingFlipSnap.time < 50
          ? pendingFlipSnap
          : null
      const env = snap ? pendingFlipEnv : null
      pendingFlipSnap = null
      pendingFlipEnv = null

      const { light, intensity } = options.current
      const w = env ? env.innerW : window.innerWidth,
        h = env ? env.innerH : window.innerHeight
      const scale = particleScale(window.devicePixelRatio, light, w, h, desktopRainSurface)
      const placeCache = env ? null : new Map<HTMLElement, { left: number; top: number }>()
      const at = env
        ? { left: env.anchorLeft + env.scrollX, top: 0 }
        : placeOf(anchor, placeCache as Map<HTMLElement, { left: number; top: number }>)
      left = at.left
      width = env ? Math.round(env.anchorW) : anchor.offsetWidth
      floor = Math.max(
        h,
        env
          ? env.pageBottom + env.scrollY
          : placeOf(page, placeCache as Map<HTMLElement, { left: number; top: number }>).top + page.offsetHeight,
      )
      if (sky === 'spring') {
        const edges = []
        if (snap) {
          for (let i = 0; i < snap.cards.length; i++) {
            const c = snap.cards[i]
            if (!c || c.width <= 18) continue
            edges.push({ x: c.left + 5, right: c.left + c.width - 5, y: c.top })
          }
          lastFlipMeasureAt = performance.now()
          lastFlipLayerW = width
        } else {
          const cards = document.querySelectorAll<HTMLElement>('#board .card:not(.placeholder)')
          for (let i = 0; i < cards.length; i++) {
            const el = cards[i]
            if (!el) continue
            const cardW = el.offsetWidth
            if (cardW <= 18) continue
            const card = placeOf(el, placeCache as Map<HTMLElement, { left: number; top: number }>)
            edges.push({ x: card.left + 5, right: card.left + cardW - 5, y: card.top })
          }
        }
        if (worker)
          worker.layout({
            edges,
            width: w,
            height: h,
            floor,
            scale,
            software: seasonTier().software,
            light,
            intensity,
            wind: options.current.wind,
          })
        else world?.setEdges(edges)
        // Content can grow in a shorter column while the board retains its height.
        if (resize)
          for (const col of document.querySelectorAll('#board .col')) {
            if (watched.has(col)) continue
            watched.add(col)
            resize.observe(col)
          }
      }
      if (!world) {
        engine.start()
        return
      }
      if (world.width !== w || world.height !== h || dpr !== scale) {
        engine.clock.rebuilt()
        dpr = scale
        canvas.width = Math.max(1, Math.floor(w * dpr))
        canvas.height = Math.max(1, Math.floor(h * dpr))
      }
      world.resize(w, h, light, intensity)
      world.crosswind = options.current.wind
      if (track.current) {
        const trackH = floor - at.top
        if (width !== prevTrackW) {
          prevTrackW = width
          track.current.style.width = `${width}px`
        }
        if (trackH !== prevTrackH) {
          prevTrackH = trackH
          track.current.style.height = `${trackH}px`
        }
        frog()
      }
    }
    const schedule = () => {
      if (!queued && !disposed) {
        queued = true
        queueMicrotask(measure)
      }
    }
    const scheduleFromResize = () => {
      if (disposed || queued || resizeRaf) return
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0
        if (!disposed) measure()
      })
    }

    const engine = seasonEngine(element, {
      reduced,
      enabled: () => true,
      light: () => options.current.light,
      auto: () => options.current.auto,
      show: schedule,
      hide: () => {
        elapsed = 0
        worker?.stop()
      },
      frame(_now, dt, awake, x, y) {
        alpha = stepFade(alpha, awake ? 1 : 0, dt, 0.8, 0.6)
        stormFrame.current?.(dt, alpha, engine.clock)
        if (!awake && alpha <= 0.001 && !world?.clearing) {
          if (worker) worker.stop()
          else if (canvas.width !== emptySize) {
            canvas.width = emptySize
            canvas.height = emptySize
          }
          return false
        }
        if (stale && !engine.clock.scrolling) schedule()
        if (worker) {
          worker.frame(x, y, alpha, dark)
          if (!stormFrame.current && alpha === 1 && !engine.clock.scrolling) return 'worker'
          return true
        }
        if (!ctx || !world || !paint) return false
        const displayRate = desktopRainSurface && engine.clock.softwareDesktop
        if (!displayRate && engine.clock.scrolling && options.current.light && !world.clearing) {
          // Clear the floor on the first scroll frame; never pin a pile of leaves to a window.
          if (world.floorY < world.height + 140) {
            world.floorY = Infinity
            const wantW = Math.max(1, Math.floor(world.width * dpr))
            const wantH = Math.max(1, Math.floor(world.height * dpr))
            if (canvas.width !== wantW || canvas.height !== wantH) {
              canvas.width = wantW
              canvas.height = wantH
            }
            paint(ctx, world, dpr, alpha, dark, x, y)
          }
          elapsed = 0
          return true
        }
        elapsed += dt
        if (!displayRate && !engine.clock.particleDue && !world.clearing) return true
        const driving = world.clearing
        world.step(Math.min(0.065, elapsed), x, y, floor, left, width)
        elapsed = 0
        if (driving) frog()
        const wantW = Math.max(1, Math.floor(world.width * dpr))
        const wantH = Math.max(1, Math.floor(world.height * dpr))
        if (canvas.width !== wantW || canvas.height !== wantH) {
          canvas.width = wantW
          canvas.height = wantH
        }
        paint(ctx, world, dpr, alpha, dark, x, y)
        return true
      },
    })
    clear.current = () => {
      if (!world || world.clearing || performance.now() < engine.clock.restUntil) return
      world.clear()
      if (button.current) button.current.dataset.clearing = '1'
      engine.wake()
    }
    const theme = () => {
      dark = isDarkTheme()
      if (worker) engine.start()
    }
    const observer = new MutationObserver(theme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener?.('change', theme)
    const unobserveFlip =
      sky === 'spring'
        ? observeFlip({
            beforeWrite() {
              if (disposed || document.hidden) return
              const aRect = anchor.getBoundingClientRect()
              const pRect = page.getBoundingClientRect()
              pendingFlipEnv = {
                anchorLeft: aRect.left,
                anchorW: aRect.width,
                pageBottom: pRect.bottom,
                innerW: window.innerWidth,
                innerH: window.innerHeight,
                scrollX: window.scrollX || 0,
                scrollY: window.scrollY || 0,
              }
            },
            afterWrite(snap) {
              if (!disposed) pendingFlipSnap = snap
            },
          })
        : null
    const resize =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(entries => {
            if (sky === 'spring' && (pendingFlipSnap || performance.now() - lastFlipMeasureAt < 80)) {
              let resized = false
              for (let i = 0; i < entries.length; i++) {
                const e = entries[i]
                if (!e) continue
                if (e.target === page && Math.abs(e.contentRect.width - lastFlipLayerW) > 1) {
                  resized = true
                  break
                }
              }
              if (!resized) return
            }
            if (engine.clock.scrolling && engine.running) stale = true
            else scheduleFromResize()
          })
        : null
    resize?.observe(page)
    const board = document.getElementById('board')
    if (board) resize?.observe(board)
    window.addEventListener('resize', schedule, { passive: true })
    if (worker) window.addEventListener('scroll', engine.start, { passive: true })
    layout.current = schedule
    schedule()
    engine.start()
    return () => {
      disposed = true
      if (resizeRaf) cancelAnimationFrame(resizeRaf)
      engine.dispose()
      worker?.dispose()
      paint?.dispose()
      observer.disconnect()
      media?.removeEventListener?.('change', theme)
      window.removeEventListener('resize', schedule)
      if (worker) window.removeEventListener('scroll', engine.start)
      unobserveFlip?.()
      resize?.disconnect()
      layout.current = clear.current = null
    }
  }, [sky, reduced, desktop, fallback])

  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure a changed board or particle budget after commit.
  useEffect(() => {
    layout.current?.()
  }, [quality.light, intensity, wind, weather?.sky, data?.items, ui.column, ui.query, ui.filter, ui.sleepers])
  const onClearClick = useCallback(() => clear.current?.(), [])
  if (reduced) return storm ? <SkyCanvas scene="storm" weather={storm} still /> : null
  return (
    <>
      {storm && <SkyCanvas scene="storm" weather={storm} rainClock={stormFrame} />}
      <div ref={anchorRef} className="snow-layer" style={seasonAnchor} data-season={sky} aria-hidden="true">
        <canvas key={`${sky}-${desktop}-${fallback}`} ref={canvasRef} className="snow-canvas" style={seasonViewport} />
      </div>
      {sky === 'autumn' && (
        <SnowFrog
          label={t('season.clearLeaves')}
          stageRef={stage}
          trackRef={track}
          buttonRef={button}
          augerRef={auger}
          wheelFrontRef={front}
          wheelBackRef={back}
          onClick={onClearClick}
        />
      )}
    </>
  )
}
