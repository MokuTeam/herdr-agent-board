// A picture of the tree to show around (#1415): drawn here, on a canvas, from what the window shows.
// Nothing is sent: it is copied or saved by whoever asked for it.
import { winterOf } from '../../../../src/core/winter.ts'
import { bodyOf, paintTree, sheets } from '../../components/tree-paint.ts'
import { BULB_LAYERS, dryness, garlandHangs, garlandLit, TOYS } from '../../models/tree.ts'
import { frameOf, heightOf, placeOf, sizeOf, TREE_ASPECT } from '../../models/tree-size.ts'
import { button, make } from './dom.ts'
import type { Task, TaskHost } from './host.ts'
import { paintGarland, paintGlow } from './lights.ts'

const [W, H] = [1200, 1500]

/** The frog as a picture: outside the page her colors are nobody's, so each part takes its own along. */
async function frogPicture(host: TaskHost): Promise<HTMLImageElement | null> {
  const svg = host.frog()
  if (!svg) return null
  const holder = make('div', 'tree-asker', { style: 'position:absolute;visibility:hidden' })
  holder.append(svg)
  host.room.append(holder)
  for (const el of [...svg.querySelectorAll<SVGElement>('*')]) {
    const look = getComputedStyle(el)
    if (look.display === 'none') el.dataset.gone = '1'
    for (const name of ['fill', 'stroke'] as const)
      if (el.getAttribute(name)?.startsWith('var(')) el.setAttribute(name, look[name])
  }
  for (const el of svg.querySelectorAll('[data-gone]')) el.remove()
  holder.remove()
  svg.querySelector('ellipse')?.setAttribute('transform', 'translate(29.5 22.4) scale(0.5 0.42)')
  svg.setAttribute('width', '320')
  svg.setAttribute('height', '490')
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  const el = new Image()
  el.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`
  return el.decode().then(
    () => el,
    () => null,
  )
}

function evening(ctx: CanvasRenderingContext2D, shines: boolean): void {
  const sky = ctx.createLinearGradient(0, 0, 0, H)
  for (const [at, color] of [
    [0, '#14213f'],
    [0.58, '#2b3f6c'],
    [0.86, '#58699a'],
    [1, '#8d8fb4'],
  ] as const)
    sky.addColorStop(at, color)
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, W, H)
  // The same stars every time: this is one evening.
  for (let i = 0; i < 70; i++) {
    const [x, y] = [(i * 379) % W, ((i * i * 53) % 1000) * 0.9]
    ctx.globalAlpha = 0.35 + ((i * 7) % 10) / 16
    ctx.fillStyle = i % 5 ? '#ffffff' : '#fff0c8'
    ctx.beginPath()
    ctx.arc(x, y, 0.9 + ((i * 3) % 5) * 0.34, 0, 7)
    ctx.fill()
  }
  ctx.globalAlpha = 1
  if (shines) {
    const warm = ctx.createRadialGradient(W / 2, H * 0.56, 0, W / 2, H * 0.56, H * 0.52)
    warm.addColorStop(0, 'rgba(255, 205, 130, 0.4)')
    warm.addColorStop(0.55, 'rgba(255, 205, 130, 0.13)')
    warm.addColorStop(1, 'rgba(255, 205, 130, 0)')
    ctx.fillStyle = warm
    ctx.fillRect(0, 0, W, H)
  }
  for (const [x, y, rx, ry, color] of [
    [0.78, 1.0, 0.72, 0.115, '#dfe9fb'],
    [0.24, 1.02, 0.62, 0.13, '#f4f8ff'],
  ] as const) {
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.ellipse(x * W, y * H, rx * W, ry * H, 0, 0, 7)
    ctx.fill()
  }
}

/** What some decorations have written on them, which on the tree is text over the picture. */
const WRITTEN: Record<string, { text: string; x: number; y: number; size: number; color: string; turn?: number }> = {
  limit: { text: '429', x: 0, y: 0.54, size: 0.23, color: '#ffffff' },
  undefined: { text: 'undefined', x: 0, y: 0.73, size: 0.1, color: '#54422c', turn: -Math.PI / 2 },
}

async function drawn(host: TaskHost): Promise<HTMLCanvasElement> {
  const tree = host.tree()
  const size = sizeOf(tree)
  const [body, both, frog] = await Promise.all([
    bodyOf(host.picture, size, dryness(Date.now())),
    sheets(host.picture, tree.hung),
    frogPicture(host),
  ])
  const canvas = make('canvas', 'shot-picture', { width: String(W), height: String(H) })
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no canvas')
  const lit = garlandLit(tree)
  evening(ctx, lit)
  const frame = frameOf(size)
  const high = Math.min((H * 0.945 - 60) / frame.h, (W * 0.96) / frame.w)
  const wide = high * TREE_ASPECT
  ctx.save()
  ctx.translate((W - wide) / 2, H * 0.945 - high * heightOf(size))
  if (tree.star) {
    const halo = ctx.createRadialGradient(wide / 2, -high * 0.04, 0, wide / 2, -high * 0.04, high * 0.34)
    halo.addColorStop(0, 'rgba(255, 226, 150, 0.85)')
    halo.addColorStop(0.3, 'rgba(255, 210, 120, 0.3)')
    halo.addColorStop(1, 'rgba(255, 205, 130, 0)')
    ctx.fillStyle = halo
    ctx.fillRect(-wide, -high * 0.5, wide * 3, high)
  }
  const spot = (x: number, y: number) => ({ x: x * wide, y: y * high })
  paintTree(ctx, body, both, tree, size, high, {
    larger: 1,
    garland() {
      if (!garlandHangs(tree)) return
      paintGarland(ctx, spot, high, both.toys, size)
      if (lit) for (let i = 0; i < BULB_LAYERS; i++) paintGlow(ctx, i, spot, high, size)
    },
  })
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (const { id, ...kept } of tree.hung) {
    const [line, toy] = [WRITTEN[id], TOYS[id]]
    if (!line || !toy) continue
    const { x, y } = placeOf(kept)
    const tall = toy.size * high
    ctx.save()
    ctx.translate(x * wide + line.x * tall, y * high + line.y * tall)
    ctx.rotate(line.turn ?? 0)
    ctx.font = `700 ${line.size * tall}px ui-monospace, Menlo, Consolas, monospace`
    ctx.fillStyle = line.color
    ctx.fillText(line.text, 0, 0)
    ctx.restore()
  }
  ctx.restore()
  if (frog) ctx.drawImage(frog, 74, H * 0.95 - 230, 150, 230)
  ctx.textAlign = 'right'
  ctx.fillStyle = 'rgba(40, 56, 96, 0.78)'
  ctx.font = '600 24px system-ui, sans-serif'
  ctx.fillText(host.t('tree.shot.line', { n: tree.hung.length }), W - 40, H - 34)
  return canvas
}

export function shot(host: TaskHost): Task {
  const { t, room } = host
  let gone = false
  let link = ''
  const note = make('p', 'tree-reply', { role: 'status' }, {}, t('tree.shot.note'))
  const frame = make('div', 'shot-frame')
  const ways = make('div', 'tree-ways')
  room.replaceChildren(make('div', 'tree-shot', {}, {}, frame, make('div', 'shot-side', {}, {}, note, ways)))
  const failed = () => {
    if (!gone) note.textContent = t('tree.shot.failed')
  }

  void drawn(host).then(async canvas => {
    const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/png'))
    if (gone) return
    if (!blob) return failed()
    frame.append(canvas)
    link = URL.createObjectURL(blob)
    // Only a page over https or on this computer may put a picture into the clipboard.
    if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
      const copy = button(t('tree.shot.copy'), 'button primary', () => {
        navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(() => {
          copy.textContent = t('tree.shot.copied')
        }, failed)
      })
      ways.append(copy)
    }
    const name = `${t('tree.shot.file')}-${winterOf(Date.now())}.png`
    ways.append(make('a', 'button', { href: link, download: name }, {}, t('tree.shot.save')))
    ways.querySelector<HTMLElement>('.button')?.focus({ preventScroll: true })
  }, failed)

  return {
    destroy() {
      gone = true
      if (link) URL.revokeObjectURL(link)
    },
  }
}
