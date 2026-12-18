// One clock for the board's effects. Sample real display frames, not the slower paint cadence.
// Scroll anchoring moves the document under a folding toolbar too. Like a gesture, it shouldn't
// enter a five-minute power saving mode (#1215, #1216).
import { LIGHT_AFTER, LIGHT_FRAME_MS, SLOW_REST_MS, type SnowPace, tooSlow } from './snow.ts'

const WARMUP_MS = 10_000
const PAINT_MS = 1000 / 30
const SCROLL_TAIL_MS = 110

export class SeasonClock {
  constructor(
    private readonly software = false,
    private readonly limitParticles?: () => boolean,
    private readonly effect?: 'snow' | 'wind',
    private readonly mobile?: () => boolean,
  ) {}
  get softwareDesktop() {
    return this.software && !this.mobile?.()
  }

  skyDue(scene: string) {
    if (!this.softwareDesktop) return this.due
    if (scene === 'wind') return this.particleDue
    if (scene !== 'storm' || !this.due) return this.due
    // At low refresh rates every tick may also be a rain tick. Defer at most once.
    this.skyDeferred = this.particleDue && !this.skyDeferred
    return !this.skyDeferred
  }

  private skyDeferred = false
  particleDue = false
  private nextParticle = 0
  private readonly pace: SnowPace = { n: 0, avg: 0 }
  private readonly full: SnowPace = { n: 0, avg: 0 }
  private warmUntil = 0
  private retryAt = 0
  private skip = 0
  private prevX = 0
  private prevY = 0
  private scrollingUntil = 0
  private nextDraw = 0
  private deferred = false
  private last = 0
  gap = 0
  scrolling = false
  due = false
  restUntil = 0

  /** Start of a visible interval. Keep a pending retry, but forget the old frame samples. */
  resume(): void {
    this.last = this.nextParticle = this.nextDraw = this.scrollingUntil = this.warmUntil = 0
    this.pace.n = this.full.n = 0
    this.scrolling = this.deferred = false
  }

  /** During a long frame the next touch delta can reach us before the new scroll position. */
  gesture(now: number) {
    this.scrollingUntil = Math.max(this.scrollingUntil, now + SCROLL_TAIL_MS)
  }

  /** The first draw of all the ice and the browser's subsequent commit are not steady state. */
  rebuilt(): void {
    this.skip = 2
  }

  frame(
    now: number,
    x: number,
    y: number,
    light: boolean,
    auto: boolean,
    lagMs = 0,
  ): 'light' | 'retry' | 'rest' | undefined {
    if (!this.warmUntil) this.warmUntil = now + WARMUP_MS
    this.gap = this.last ? now - this.last : 0
    const afterScroll = this.scrolling
    if (this.last && (x !== this.prevX || y !== this.prevY)) this.gesture(now)
    this.prevX = x
    this.prevY = y
    this.last = now
    this.scrolling = now < this.scrollingUntil
    // Carry the fraction forward (e.g. 4/5 display frames per paint at 144 Hz). Never catch up
    // a queue of drawings after a long frame.
    this.due = now + 1 >= this.nextDraw
    // If the browser is already a whole paint behind, leave this turn for input and card
    // updates. The next draw is still due, even if the queue remains busy. Urgent work
    // (such as moving a heap with its card) can still run on every display frame.
    this.deferred = this.due && !this.deferred && lagMs > PAINT_MS
    if (this.deferred) this.due = false
    if (this.due) this.nextDraw = (now - this.nextDraw >= PAINT_MS ? now : this.nextDraw) + PAINT_MS

    // A full viewport costs the software compositor even at a smaller backing scale.
    if (this.software) {
      // At 60 Hz preview wind advances about six CSS pixels in six frames.
      let interval = 50
      if (this.softwareDesktop) {
        if (this.effect === 'wind') interval = ((light ? 7 : 6) * 1000) / 60
        if (this.effect === 'snow') interval = 1000 / (light ? 12 : 15)
      }
      this.particleDue = !this.deferred && now + 1 >= this.nextParticle
      if (this.particleDue)
        this.nextParticle = (now - this.nextParticle >= interval ? now : this.nextParticle) + interval
    } else {
      this.particleDue = this.due || (!this.deferred && !light && !this.limitParticles?.())
    }

    if (!auto) this.retryAt = 0
    if (this.retryAt && now >= this.retryAt && now >= this.restUntil) {
      this.retryAt = 0
      this.pace.n = this.full.n = 0
      this.warmUntil = now + WARMUP_MS
      return 'retry'
    }
    if (this.skip) {
      this.skip--
      return
    }
    if (!this.gap || now < this.warmUntil || now < this.restUntil || afterScroll || this.scrolling) return
    if (!light && auto && !this.retryAt && tooSlow(this.full, this.gap, LIGHT_FRAME_MS, LIGHT_AFTER)) {
      this.pace.n = 0
      this.retryAt = now + SLOW_REST_MS
      return 'light'
    }
    if (tooSlow(this.pace, this.gap)) {
      this.restUntil = now + SLOW_REST_MS
      return 'rest'
    }
  }
}
