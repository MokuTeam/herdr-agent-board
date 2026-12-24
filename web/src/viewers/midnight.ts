// The firework of New Year's midnight (#1415): ten quiet seconds over the floor, and a line from the
// frog. A script of its own that the page asks for once a year (components/midnight.ts). It fades and
// falls, nothing flashes; with reduced motion there is only the line.
interface Midnight {
  /** Who says the line: it is over them. */
  by: Element | null
  line: string
  still: boolean
}

const LONG_MS = 10_000
const LINE_MS = 14_000
/** When each one goes up, seconds; where, a share of the width; how high, a share of the strip. */
const ROCKETS = [
  [0.2, 0.62, 0.66],
  [1.8, 0.34, 0.52],
  [3.2, 0.74, 0.74],
  [4.2, 0.22, 0.66],
  [6.1, 0.5, 0.62],
] as const
const RISE_S = 0.95
const COLORS = [
  ['#eda727', '#f9cd6b'],
  ['#ff6482', '#ffa3b5'],
  ['#43a6ef', '#93d0ff'],
  ['#4cbd82', '#98e2b8'],
] as const

interface Spark {
  vx: number
  vy: number
  /** How long it burns, seconds. */
  long: number
  pale: boolean
}

/** A ball of sparks, seen from the side: many of them fly at whoever looks. */
function ball(count: number, speed: number): Spark[] {
  return Array.from({ length: count }, (_, i) => {
    const a = i * 2.39996 + Math.random() * 0.3
    const v = speed * Math.sqrt(1 - (1 - (2 * (i + 0.5)) / count) ** 2) * (0.88 + Math.random() * 0.14)
    return { vx: Math.cos(a) * v, vy: Math.sin(a) * v, long: 1.5 + Math.random() * 1.1, pale: i % 3 === 0 }
  })
}

/** The last one ends the year the way a line should end. */
function semicolon(count: number, speed: number): Spark[] {
  return Array.from({ length: count }, (_, i) => {
    const a = i * 2.39996
    const r = 0.21 * Math.sqrt((i % (count / 2)) / (count / 2))
    let [x, y] = [Math.cos(a) * r, Math.sin(a) * r]
    if (i < count / 2) y -= 0.42
    else if (i % 5 < 3) y += 0.24
    // Its tail goes down and to the left, thinner and thinner.
    else {
      const p = Math.random()
      x = 0.14 - 0.3 * p * p + (Math.random() - 0.5) * 0.14 * (1 - p)
      y = 0.26 + p * 0.42
    }
    return { vx: x * speed * 1.5, vy: y * speed * 1.5, long: 2.5 + Math.random() * 0.35, pale: i % 3 === 0 }
  })
}

export function mount({ by, line, still }: Midnight): { destroy(): void } {
  const bubble = document.createElement('div')
  bubble.className = 'snow-say midnight-say'
  bubble.setAttribute('role', 'status')
  bubble.textContent = line
  document.body.append(bubble)
  const seat = () => {
    const r = by?.getBoundingClientRect()
    const x = r ? r.left + r.width / 2 : window.innerWidth / 2
    const half = bubble.offsetWidth / 2
    const left = Math.max(8, Math.min(window.innerWidth - half * 2 - 8, x - half))
    bubble.style.left = `${left}px`
    // Over their head, in view also when they are further down the page.
    bubble.style.bottom = `${Math.max(18, window.innerHeight - (r?.top ?? window.innerHeight) + 10)}px`
    bubble.style.setProperty('--tip', `${Math.max(14, Math.min(half * 2 - 14, x - left))}px`)
  }
  seat()
  const over = setTimeout(() => bubble.remove(), LINE_MS)
  let frame = 0
  const canvas = document.createElement('canvas')
  if (!still) burst()

  function burst(): void {
    canvas.className = 'midnight-sky'
    canvas.setAttribute('aria-hidden', 'true')
    document.body.append(canvas)
    const [w, h] = [canvas.clientWidth || window.innerWidth, canvas.clientHeight || 300]
    const scale = Math.min(1.5, window.devicePixelRatio || 1)
    canvas.width = Math.round(w * scale)
    canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const many = w < 760 ? 70 : 120
    const sparks = ROCKETS.map(([, , up], n) =>
      n < ROCKETS.length - 1 ? ball(many, h * (0.75 + up * 0.5)) : semicolon(many, h * 1.1),
    )
    ctx.lineCap = 'round'
    const began = performance.now()
    const dot = (x: number, y: number, r: number, alpha: number, color: string) => {
      ctx.globalAlpha = alpha
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(x, y, r, 0, 7)
      ctx.fill()
    }
    const draw = (now: number) => {
      const s = (now - began) / 1000
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      for (const [n, [start, across, up]] of ROCKETS.entries()) {
        const [main, pale] = COLORS[n % COLORS.length] ?? COLORS[0]
        const [x, top] = [across * w, h * (1 - up)]
        const t = s - start
        if (t < 0) continue
        if (t < RISE_S) {
          // Going up, slower and slower, with a thin tail.
          for (let k = 0; k < 9; k++) {
            const p = Math.max(0, t / RISE_S - k * 0.03)
            dot(
              x + Math.sin(p * 5 + n) * 2,
              h - (h - top) * (1 - (1 - p) ** 2),
              1.5 - k * 0.12,
              0.5 * (1 - k / 9),
              pale,
            )
          }
          continue
        }
        const u = t - RISE_S
        const last = n === ROCKETS.length - 1
        const place = (one: Spark, back: number): [number, number] => {
          const v = Math.max(0, u - back)
          const reach = (1 - Math.exp(-v * 3)) / 3
          return [x + one.vx * reach, top + one.vy * reach + (last ? 7 : 24) * v ** 2]
        }
        for (const one of sparks[n] ?? []) {
          const left = 1 - u / one.long
          if (left <= 0) continue
          ctx.strokeStyle = one.pale ? pale : main
          let from = place(one, 0)
          // A short tail of three pieces. In with a short fade, out with a long one.
          for (let k = 1; k <= 3; k++) {
            const to = place(one, k * 0.06)
            ctx.globalAlpha = Math.min(1, u * 5) * left ** 1.2 * (1.2 - k * 0.32)
            ctx.lineWidth = (last ? 2.6 : 2.1) * (1.15 - k * 0.25) * (0.5 + left / 2)
            ctx.beginPath()
            ctx.moveTo(...from)
            ctx.lineTo(...to)
            ctx.stroke()
            from = to
          }
        }
      }
      ctx.globalAlpha = 1
      if (s * 1000 < LONG_MS) frame = requestAnimationFrame(draw)
      else canvas.remove()
    }
    frame = requestAnimationFrame(draw)
  }

  return {
    destroy() {
      cancelAnimationFrame(frame)
      clearTimeout(over)
      canvas.remove()
      bubble.remove()
    },
  }
}
