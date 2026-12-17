// Spring, summer and autumn share a fixed pool. Falling particles use viewport coordinates,
// splashes use document coordinates and leaves at rest keep their fraction of the page width.
import type { Season } from '../../../src/core/seasons.ts'

export type Sky = Exclude<Season, 'winter'>
export interface Edge {
  x: number
  right: number
  y: number
}
export interface Particle {
  x: number
  y: number
  depth: number
  phase: number
  speed: number
  variant: number
}
export interface Leaf {
  x: number
  lift: number
  angle: number
  size: number
  variant: number
  flight: number
}
interface Splash {
  x: number
  y: number
  age: number
  size: number
}

const TAU = Math.PI * 2
const FLOOR_LIMIT = 144
export function particleCount(sky: Sky, width: number, height: number, light: boolean, intensity: number): number {
  if (width <= 0 || height <= 0) return 0
  const area = (width * height) / 1_000_000
  const target =
    sky === 'spring'
      ? Math.min(light ? 54 : 172, 32 + area * 85) * intensity
      : sky === 'summer'
        ? Math.min(light ? 12 : 38, 7 + area * 17)
        : Math.min(light ? 13 : 44, 9 + area * 20)
  return Math.max(1, Math.round(target))
}

export class SeasonParticles {
  readonly particles: Particle[] = []
  readonly leaves: Leaf[] = []
  readonly splashes: Splash[] = Array.from({ length: 22 }, () => ({ x: 0, y: 0, age: 1, size: 0 }))
  private edges: Edge[] = []
  private splashSlot = 0
  private maxLeaves = 0
  private seeded = false
  private distance = 0
  width = 0
  height = 0
  time = 0
  crosswind: number | undefined
  rainSlope = 0.12
  // A single sweep across the floor and home. At rest, there is no frog animation.
  clearing = false
  frog = 1
  facing = 1
  floorY = 0
  floorLeft = 0
  floorWidth = 0

  constructor(
    readonly sky: Sky,
    private readonly random: () => number = Math.random,
  ) {}

  resize(width: number, height: number, light: boolean, intensity: number) {
    const count = particleCount(this.sky, width, height, light, intensity)
    if (this.width && this.height)
      for (const p of this.particles) {
        p.x *= width / this.width
        p.y *= height / this.height
      }
    this.width = width
    this.height = height
    this.particles.length = Math.min(count, this.particles.length)
    while (this.particles.length < count) {
      const depth = this.random()
      this.particles.push({
        x: this.random() * width,
        y: this.random() * height,
        depth,
        phase: this.random() * TAU,
        variant: Math.floor(this.random() * 6),
        speed: this.sky === 'spring' ? 240 + depth * 340 : this.sky === 'autumn' ? 23 + depth * 26 : 3 + depth * 7,
      })
    }
    if (this.sky === 'autumn' && width > 0) {
      this.maxLeaves = Math.min(light ? 56 : FLOOR_LIMIT, Math.ceil(width / 8))
      this.leaves.length = Math.min(this.leaves.length, this.maxLeaves)
      if (!this.seeded) {
        this.seeded = true
        for (let i = 0; i < this.maxLeaves * 0.58; i++) this.land(this.random(), i % 6)
      }
    }
  }

  setEdges(edges: Edge[]) {
    this.edges = edges.sort((a, b) => a.y - b.y)
  }

  // A drop crosses only a few pixels per frame, even on a board with hundreds of cards.
  private firstBelow(y: number) {
    let lo = 0,
      hi = this.edges.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if ((this.edges[mid] as Edge).y <= y) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  private land(x: number, variant: number) {
    if (this.leaves.length >= this.maxLeaves || this.clearing) return
    this.leaves.push({
      x,
      variant,
      lift: 2 + this.random() ** 2 * (4 + (this.leaves.length / this.maxLeaves) * 15),
      angle: (this.random() - 0.5) * 1.6,
      size: 12 + this.random() * 12,
      flight: -1,
    })
  }

  clear() {
    if (this.clearing) return
    this.distance = 0
    this.clearing = true
  }

  private sweep(dt: number) {
    this.distance += dt / Math.max(0.9, Math.min(2.6, this.width / 700))
    this.facing = this.distance < 1 ? 1 : -1
    this.frog = Math.min(1, Math.abs(1 - this.distance))
    let kept = 0
    for (const l of this.leaves) {
      if (l.flight < 0 && l.x >= this.frog - 0.015) l.flight = 0
      if (l.flight >= 0) l.flight += dt
      if (l.flight < 0.68) this.leaves[kept++] = l
    }
    this.leaves.length = kept
    if (this.distance >= 2) {
      this.clearing = false
      this.facing = 1
      this.frog = 1
      this.leaves.length = 0
    }
  }

  step(dt: number, viewX: number, viewY: number, floor: number, left = 0, width = this.width) {
    this.time += dt
    this.floorY = floor - viewY
    this.floorLeft = left - viewX
    this.floorWidth = width
    if (this.clearing) this.sweep(dt)
    const rain = this.sky === 'spring'
    const summer = this.sky === 'summer'
    if (rain) for (const splash of this.splashes) if (splash.age < 1) splash.age += dt * 2
    const breeze = Math.sin(this.time * 0.43)
    if (rain) {
      this.rainSlope = this.crosswind === undefined ? 0.12 + breeze * 0.045 : -this.crosswind * (0.54 + breeze * 0.07)
    }
    for (const p of this.particles) {
      const t = p.phase + this.time * (0.8 + p.depth * 0.6)
      const prev = p.y
      if (summer) {
        p.x += (Math.cos(t) * 17 + Math.cos(t * 0.31) * 12) * dt
        p.y += (Math.sin(t * 0.73) * 15 - p.speed) * dt
      } else if (rain) {
        p.x -= this.rainSlope * p.speed * dt
        p.y += p.speed * dt
      } else {
        p.x += (Math.sin(t * 1.52) * 36 + breeze * 18 + p.depth * 7) * dt
        p.y += (p.speed + Math.cos(t * 3) * 11) * dt
      }
      if (p.x < -18) p.x = this.width + 16
      else if (p.x > this.width + 18) p.x = -16
      if (summer) {
        if (p.y < -16) p.y = this.height + 12
        continue
      }

      let hit = this.floorY
      if (rain && p.depth > 0.52) {
        const x = p.x + viewX
        for (let i = this.firstBelow(prev + viewY); i < this.edges.length; i++) {
          const edge = this.edges[i] as Edge
          if (edge.y > p.y + viewY) break
          // Only some drops are at the depth of this ledge. Let the rest fall through
          // to the next card or the ground, especially on a single-column phone.
          if (x >= edge.x && x <= edge.right && this.random() >= 0.76) {
            hit = edge.y - viewY
            break
          }
        }
      }
      const landed = p.y >= hit && prev < hit
      if (landed && p.x >= 0 && p.x < this.width) {
        if (rain) {
          const splash = this.splashes[this.splashSlot++ % this.splashes.length]
          if (splash) {
            splash.x = p.x + viewX
            splash.y = hit + viewY - (hit === this.floorY ? 5 : 1)
            splash.age = 0
            splash.size = 4 + p.depth * 9
          }
        } else if (p.x >= this.floorLeft && p.x < this.floorLeft + width)
          this.land((p.x - this.floorLeft) / width, p.variant)
      }
      if (landed || p.y > this.height + 20) {
        p.x = this.random() * this.width
        p.y = -12 - this.random() * 35
      }
    }
  }
}
