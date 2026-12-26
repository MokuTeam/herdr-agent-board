import { LIGHT_MAX_FLAKES, targetFlakeCount, viewScale } from '../models/season-pace.ts'

export function softwareRenderer(renderer: string) {
  return /swiftshader|llvmpipe|softpipe|software|basic render|swrast|lavapipe|no webgl/i.test(renderer)
}

function probe() {
  try {
    const gl = document.createElement('canvas').getContext('webgl')
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info')
      const renderer = String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) || 'masked WebGL')
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      return { renderer, software: softwareRenderer(renderer) }
    }
  } catch {
    // Privacy settings can block WebGL entirely.
  }
  return { renderer: 'no WebGL', software: true }
}

const tiers = new WeakMap<Document, ReturnType<typeof probe>>()
export function seasonTier() {
  let tier = tiers.get(document)
  if (!tier) {
    tier = probe()
    tiers.set(document, tier)
  }
  return tier
}

export function particleScale(dpr: number, light: boolean, width: number, height: number, desktopRainOrSnow = false) {
  // Desktop rain and snow keep their native view budget even without WebGL.
  const scale = viewScale(dpr, light, width, height)
  if (desktopRainOrSnow || !seasonTier().software) return scale
  return Math.min(scale, 0.75, Math.sqrt(900_000 / Math.max(1, width * height)))
}

export function snowCount(width: number, height: number, light: boolean, intensity: number, softwareDesktop: boolean) {
  const cap = softwareDesktop ? LIGHT_MAX_FLAKES / 2 : LIGHT_MAX_FLAKES
  return Math.round(targetFlakeCount(width, height, light ? cap : undefined) * intensity)
}
