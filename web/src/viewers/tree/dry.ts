// The tree after its time (#1415): it dries, needles fall where it is touched, and the frog sweeps
// them up and looks at whoever is to say what happens to it.

import { dryOver } from '../../components/tree-paint.ts'
import { treeDay } from '../../models/tree.ts'
import { make } from './dom.ts'
import { type TreeHost, timers } from './host.ts'

/** The tree's picture, as dry as it is. */
export function dried(body: HTMLImageElement, dry: number): HTMLCanvasElement | HTMLImageElement {
  const el = make('canvas', '', { width: String(body.width), height: String(body.height) })
  const ctx = el.getContext('2d')
  if (!ctx) return body
  ctx.drawImage(body, 0, 0)
  dryOver(ctx, body, el.width, el.height, dry)
  return el
}

/** More needles than this on the floor are swept before they are counted. */
const MOST = 140

export function sweeping(
  host: TreeHost,
  scene: HTMLElement,
  frog: HTMLElement,
  say: (text: string, ms?: number) => void,
) {
  const wait = timers()
  let needles: HTMLElement[] = []
  let busy = false

  /** `count` needles fall from (x, y) to the floor and lie there. */
  function shed(x: number, y: number, count: number): void {
    const floor = scene.clientHeight
    for (let i = 0; i < count; i++) {
      const el = make('i', 'tree-needle', { 'aria-hidden': 'true' })
      const [dx, turn] = [(Math.random() - 0.5) * 90, Math.random() * 360]
      const down = floor * (0.94 + Math.random() * 0.045) - y
      el.style.left = `${x + (Math.random() - 0.5) * 26}px`
      el.style.top = `${y}px`
      el.style.transform = `translate(${dx}px, ${down}px) rotate(${turn}deg)`
      if (!host.still())
        el.animate?.(
          [
            { transform: 'translate(0, 0) rotate(0deg)', easing: 'cubic-bezier(0.4, 0, 0.8, 0.7)' },
            { transform: `translate(${dx}px, ${down}px) rotate(${turn}deg)` },
          ],
          { duration: 700 + Math.random() * 900 + down },
        )
      scene.append(el)
      needles.push(el)
    }
    while (needles.length > MOST) needles.shift()?.remove()
    if (needles.length > 45) wait.after(2600, sweep)
  }

  /** A few strokes with the broom, and a look. */
  function sweep(): void {
    if (busy) return
    busy = true
    const lying = needles
    needles = []
    frog.classList.add('sweeps')
    for (const el of lying) el.classList.add('swept')
    const first = !lying.length
    if (first) say(t('tree.dry.say', { n: treeDay(Date.now()) }), 8000)
    wait.after(host.still() ? 300 : 2700, () => {
      busy = false
      frog.classList.remove('sweeps')
      for (const el of lying) el.remove()
      if (!first) say(t('tree.dry.swept'))
    })
  }
  const { t } = host

  return { shed, sweep, destroy: wait.clear }
}
