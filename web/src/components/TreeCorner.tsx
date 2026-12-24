// The small New Year tree on the floor beside the frog (#1415): a still picture of what hangs on the
// big one, and the button that opens it (TreeWindow.tsx). It is painted once and again only when
// something was hung elsewhere; its lights are three layers over it, one of which CSS fades now and then.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { emptyTree, type Tree } from '../../../src/core/winter-tree.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { reducedMotion } from '../models/spring.ts'
import {
  BULB_COLORS,
  BULB_LAYERS,
  dryness,
  garland,
  garlandLit,
  hasNews,
  LAST_GREEN,
  STAR_ROOM,
  TREE_ASPECT,
  treeDay,
} from '../models/tree.ts'
import { useSeasons } from '../state/SeasonProvider.tsx'
import { useStore } from '../state/store.ts'
import { frogHere, openTree, treeShine, useTreeStands } from '../state/tree.ts'
import { useWinter, useWinterKnown } from '../state/winter.ts'
import { classNames } from './class-names.ts'
import { besideApp } from './files/viewers.ts'
import { useMidnight } from './midnight.ts'
import { paintTree, picture } from './tree-paint.ts'

export function TreeCorner() {
  const { settings, now } = useSeasons()
  const on = useTreeStands(now) && settings.choice !== 'off'
  const winter = useWinter(on)
  // Not this page's to see (a guest's, a teammate's), or a board that does not know of it yet.
  const known = useWinterKnown()
  if (!on || !known) return null
  const tree = winter.tree ?? NOTHING
  // Past its time, and nobody has said what becomes of it: the frog has her broom out (snow.css).
  const asks = treeDay(now) > LAST_GREEN && !tree.later
  return <SmallTree tree={tree} news={hasNews(tree, now)} dry={dryness(now)} asks={asks} />
}

const NOTHING = emptyTree()
/** One of the layers of lights goes dim this often, and for this long, ms. */
const TWINKLE_MS = 7_000
const DIM_MS = 1_300

/** One layer of lights: every third bulb, as a soft spot of its color. */
const lights = (layer: number): string =>
  garland()
    .bulbs.filter(b => b.layer === layer)
    .map(b => {
      const color = BULB_COLORS[layer] ?? BULB_COLORS[0]
      return `radial-gradient(circle at ${(b.x * 100).toFixed(1)}% ${(b.y * 100).toFixed(1)}%, #fff 0 0.8px, ${color} 1.5px, ${color}66 2.6px, transparent 6px)`
    })
    .join(', ')

const LIGHTS = Array.from({ length: BULB_LAYERS }, (_, i) => lights(i))

interface SmallTreeProps {
  tree: Tree
  news: boolean
  dry: number
  asks: boolean
}

const SmallTree = memo(function SmallTree({ tree, news, dry, asks }: SmallTreeProps) {
  const t = useT()
  const frog = useStore(frogHere)
  const shine = useStore(treeShine)
  const anchor = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [painted, setPainted] = useState(false)

  // On the floor: the bottom of the page, or of the window while the page is shorter (as SnowCanvas).
  useLayoutEffect(() => {
    const el = anchor.current
    const page = el?.parentElement
    if (!el || !page) return
    let was = Number.NaN
    const place = () => {
      const top = el.getBoundingClientRect().top + window.scrollY
      const floor = Math.max(window.innerHeight, page.getBoundingClientRect().bottom + window.scrollY)
      const y = Math.round(floor - top)
      if (y === was || !button.current) return
      was = y
      button.current.style.top = `${y}px`
    }
    place()
    window.addEventListener('resize', place, { passive: true })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null
    observer?.observe(page)
    return () => {
      window.removeEventListener('resize', place)
      observer?.disconnect()
    }
  }, [])

  // What it shows of the tree, and nothing else of it: progress in a quest paints nothing.
  const look = JSON.stringify([tree.star > 0, dry, tree.hung.map(h => [h.id, h.x, h.y])])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `look` is what of the tree is painted
  useEffect(() => {
    let gone = false
    void Promise.all([picture('tree-small.webp'), picture('tree-toys-small.webp')]).then(([body, toys]) => {
      const el = canvas.current
      const ctx = el?.getContext('2d')
      if (gone || !el || !ctx) return
      const scale = Math.min(2, window.devicePixelRatio || 1)
      // Its canvas goes over the top of the button by the room of the star.
      el.height = Math.round(el.offsetHeight * scale)
      const height = Math.round(el.height / (1 + STAR_ROOM))
      el.width = Math.round(height * TREE_ASPECT)
      ctx.translate(0, el.height - height)
      paintTree(ctx, body, toys, tree, el.width, height, { dry })
      setPainted(true)
    }, noPicture)
    return () => {
      gone = true
    }
  }, [look])

  useEffect(() => {
    if (!news) return
    const root = document.documentElement
    root.dataset.treeNews = '1'
    root.style.setProperty('--tree-gift', `url("${besideApp('tree-toys-small.webp')}")`)
    return () => {
      delete root.dataset.treeNews
    }
  }, [news])

  useEffect(() => {
    if (!asks) return
    const root = document.documentElement
    root.dataset.treeAsks = '1'
    root.style.setProperty('--tree-broom', `url("${besideApp('tree-broom.webp')}")`)
    return () => {
      delete root.dataset.treeAsks
    }
  }, [asks])

  useMidnight(button)

  const lit = garlandLit(tree)
  // Lit for good, and now and then one layer goes dim and comes back. No endless animation: one of
  // those keeps the page's clock for them going (models/pace.ts) on a board where nothing else moves.
  useEffect(() => {
    if (!lit) return
    let n = 0
    let back: ReturnType<typeof setTimeout> | undefined
    const timer = setInterval(() => {
      // Nobody at the page, or a still scene: the lights rest with the snow (season-engine.ts hides its canvas).
      const snow = document.querySelector<HTMLCanvasElement>('.snow-canvas')
      if (document.hidden || reducedMotion.matches || !snow || snow.hidden) return
      const layer = button.current?.querySelectorAll('i')[n++ % BULB_LAYERS]
      layer?.classList.add('dim')
      back = setTimeout(() => layer?.classList.remove('dim'), DIM_MS)
    }, TWINKLE_MS)
    return () => {
      clearInterval(timer)
      clearTimeout(back)
    }
  }, [lit])
  return (
    <div ref={anchor} className="tree-corner">
      <button
        ref={button}
        type="button"
        className={classNames('tree-small', shine)}
        data-painted={painted || undefined}
        aria-label={t('tree.open')}
        title={t('tree.title')}
        onClick={e => openTree(e.currentTarget)}
      >
        <canvas ref={canvas} />
        {lit ? LIGHTS.map(image => <i key={image} style={{ backgroundImage: image }} />) : <b />}
        {tree.star > 0 && <em />}
        {news && !frog && <span className="tree-gift" />}
      </button>
    </div>
  )
})

/** Without its pictures the tree is not shown; the next change asks for them again. */
const noPicture = () => {}
