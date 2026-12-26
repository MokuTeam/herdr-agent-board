// The small New Year tree on the floor beside the frog (#1415): a still picture of what hangs on the
// big one, and the button that opens it (TreeWindow.tsx). It is painted once and again only when
// something was hung elsewhere; its lights are three layers over it, one of which CSS fades now and then.
import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { emptyTree, type Tree } from '../../../src/core/winter-tree.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { reducedMotion } from '../models/spring.ts'
import { dryness, garlandLit, hasNews, LAST_GREEN, treeDay } from '../models/tree.ts'
import { frameOf, heightOf, sizeOf, starOf } from '../models/tree-size.ts'
import { useSeasons } from '../state/SeasonProvider.tsx'
import { useStore } from '../state/store.ts'
import { frogHere, openTree, treeShine, treeWindow, useTreeStands } from '../state/tree.ts'
import { useTreeKnown, useWinter } from '../state/winter.ts'
import type { paint } from '../viewers/small-tree.ts'
import { classNames } from './class-names.ts'
import { besideApp, loadViewer } from './files/viewers.ts'
import { useMidnight } from './midnight.ts'

export function TreeCorner() {
  const { settings, now } = useSeasons()
  const on = useTreeStands(now) && settings.choice !== 'off'
  const winter = useWinter(on)
  // Not this page's to see (a guest's, a teammate's), or a board that does not know of it yet.
  const known = useTreeKnown()
  if (!on || !known) return null
  const tree = winter.tree ?? NOTHING
  // Past its time, and nobody has said what becomes of it: the frog has her broom out (snow.css).
  const asks = treeDay(now) > LAST_GREEN && !tree.later
  return <SmallTree tree={tree} news={hasNews(tree, now)} dry={dryness(now)} asks={asks} />
}

const NOTHING = emptyTree()
/** As many as there are colors of bulbs (models/tree.ts). */
const LAYERS = [0, 1, 2] as const
/** One of the layers of lights goes dim this often, and for this long, ms. */
const TWINKLE_MS = 7_000
const DIM_MS = 1_300

/** How much taller it stands with each ring: a little, there are cards above it. */
const TALLER = 0.0625
const GROW_MS = 1_100

/** The size's own shape, for snow.css. */
const shape = (size: number) => {
  const [tall, frame] = [heightOf(size), frameOf(size)]
  return {
    '--tall': 1 + size * TALLER,
    '--wide': frame.w / tall,
    '--over': `${(frame.h / tall) * 100}%`,
    '--star': `${(-22.7 * starOf(size)) / tall}%`,
  } as CSSProperties
}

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
  /** Painted, and these are the layers of its lights: their spots come with the picture (small-tree.ts). */
  const [lights, setLights] = useState<readonly string[] | null>(null)
  // It grows in its window; out here one sees it afterwards.
  const open = !!useStore(treeWindow)
  const grown = sizeOf(tree)
  const [size, setSize] = useState(grown)
  if (size !== grown && !open) setSize(grown)
  const was = useRef(size)
  useEffect(() => {
    const from = was.current
    was.current = size
    if (from >= size || reducedMotion.matches) return
    button.current?.animate?.(
      [{ transform: `scale(${(1 + from * TALLER) / (1 + size * TALLER)})` }, { transform: 'none' }],
      { duration: GROW_MS, easing: 'cubic-bezier(0.3, 1.45, 0.5, 1)' },
    )
  }, [size])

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
  const look = JSON.stringify([
    tree.star > 0,
    size,
    dry,
    tree.hung.map(h => [h.id, h.x, h.y, tree.made.find(m => m.id === h.id)?.how]),
  ])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `look` is what of the tree is painted
  useEffect(() => {
    let gone = false
    void loadViewer<{ paint: typeof paint }>('small-tree')
      .then(small => canvas.current && small.paint(canvas.current, tree, size, dry, () => gone))
      .then(done => done && setLights(done), noPicture)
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

  // The cards end above it: the board keeps so much room under them (--tree-room in snow.css).
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--tree-tall', ((1 + size * TALLER) * (frameOf(size).h / heightOf(size))).toFixed(3))
    return () => {
      root.style.removeProperty('--tree-tall')
    }
  }, [size])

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
      const layer = button.current?.querySelectorAll('i')[n++ % LAYERS.length]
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
        style={shape(size)}
        data-painted={!!lights || undefined}
        aria-label={t('tree.open')}
        title={t('tree.title')}
        onClick={e => openTree(e.currentTarget)}
      >
        <canvas ref={canvas} />
        {lit ? LAYERS.map(i => <i key={i} style={{ backgroundImage: lights?.[i] }} />) : <b />}
        {tree.star > 0 && <em />}
        {news && !frog && <span className="tree-gift" />}
      </button>
    </div>
  )
})

/** Without its pictures the tree is not shown; the next change asks for them again. */
const noPicture = () => {}
