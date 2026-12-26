// The window with the big New Year tree (#1415). Here is only the window: it grows out of the small
// tree and folds back into it, dims the board and takes the focus, as the picture look does. What is
// in it, the tree, its box, the quests, is a script of its own (viewers/tree.ts) that the page asks
// for when somebody opens this for the first time.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { emptyTree } from '../../../src/core/winter-tree.ts'
import { useLatest } from '../hooks/useLatest.ts'
import { useModalFocus } from '../hooks/useModalFocus.ts'
import { measureFrom } from '../hooks/useQuickLook.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { FROM_BELOW, type GrowFrom, paintWindow } from '../models/grow.ts'
import { forecastKey } from '../models/seasons.ts'
import { reducedMotion, Spring } from '../models/spring.ts'
import { useSeasons } from '../state/SeasonProvider.tsx'
import { useStore } from '../state/store.ts'
import { closeTree, slowSnow, type TreeWindowState, treeGone, treeShine, treeTask, treeWindow } from '../state/tree.ts'
import { changeWinter, lastLetter, peekWinter, readWinter, watchWinter } from '../state/winter.ts'
import type { mount as treeMount } from '../viewers/tree.ts'
import { FrogFigure } from './FrogFigure.tsx'
import { FileIcon } from './files/FileChip.tsx'
import { besideApp, loadViewer } from './files/viewers.ts'
import { ringBells } from './SleighBells.tsx'
import { picture } from './tree-paint.ts'

type TreeView = ReturnType<typeof treeMount>

/** The window while it is open or folding away; nothing at all otherwise. */
export function TreeWindow() {
  const state = useStore(treeWindow)
  return state && createPortal(<OpenWindow state={state} />, document.body)
}

function OpenWindow({ state }: { state: TreeWindowState }) {
  const t = useT()
  const { lang } = t
  const [refs] = useState(() => ({
    layer: { current: null as HTMLDivElement | null },
    win: { current: null as HTMLElement | null },
    scrim: { current: null as HTMLDivElement | null },
  }))
  const body = useRef<HTMLDivElement>(null)
  const frog = useRef<HTMLDivElement>(null)
  const view = useRef<TreeView | null>(null)
  const from = useRef<GrowFrom>(FROM_BELOW)
  const [at, setAt] = useState<'loading' | 'shown' | 'failed'>('loading')
  const [tries, setTries] = useState(0)
  const task = useStore(treeTask)
  const focus = useModalFocus(refs.layer, refs.win)
  const { settings, forecasts } = useSeasons()
  const weather = settings.weather ? forecasts.get(forecastKey(settings.home)) : null
  const latest = useLatest({ focus, state, weather })

  const [motion] = useState(
    () =>
      new Spring({
        value: 0,
        damping: 1,
        response: 0.36,
        precision: 0.002,
        onUpdate: v => paintWindow(refs.win.current, refs.scrim.current, v, from.current),
        onRest: v => {
          if (v !== 0) return
          latest.current.focus.close()
          treeGone()
        },
      }),
  )

  useLayoutEffect(() => {
    const win = refs.win.current
    if (!win) return
    from.current = measureFrom(win, state.from)
    if (state.closing) {
      motion.to(0, { damping: 1, response: 0.28 })
      return
    }
    if (motion.value <= 0.001) paintWindow(win, refs.scrim.current, 0, from.current)
    motion.to(1, { damping: 1, response: 0.36 })
    latest.current.focus.open(state.from ?? document.activeElement)
  }, [state, motion, refs, latest])

  useEffect(
    () => () => {
      motion.stop()
      // Gone with the page while it was open (the login ended): nothing waits for the next one.
      treeWindow.set(null)
    },
    [motion],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` asks for the script again; a new language starts it anew
  useEffect(() => {
    let over = false
    setAt('loading')
    void readWinter()
    loadViewer<{ mount: typeof treeMount }>('tree').then(
      ({ mount }) => {
        if (over || !body.current) return
        setAt('shown')
        view.current = mount(body.current, {
          lang,
          picture,
          asset: besideApp,
          tree: () => peekWinter().tree ?? emptyTree(),
          change: changeWinter,
          watch: watchWinter,
          refresh: () => void readWinter(),
          frog: () => {
            const one = frog.current?.querySelector('svg')?.cloneNode(true) as SVGSVGElement | undefined
            // Off her machine (tree.css), dressed for the occasion, and as large as the picture allows.
            one?.querySelector<SVGElement>('.snow-frog-beanie')?.style.removeProperty('display')
            one?.setAttribute('viewBox', '34 -5 32 49')
            one?.removeAttribute('width')
            one?.removeAttribute('height')
            return one ?? null
          },
          task: next => treeTask.set(next),
          shine(at) {
            if (at === 'lit') return ringBells()
            treeShine.set('dark')
            slowSnow()
          },
          close: closeTree,
          still: () => reducedMotion.matches,
          letter: () => lastLetter.get(),
          weather() {
            const { weather } = latest.current
            const wet = ['snow', 'rain', 'storm'].includes(weather?.sky ?? '')
            return weather ? { t: weather.temperature, wet } : null
          },
        })
      },
      () => {
        if (!over) setAt('failed')
      },
    )
    return () => {
      over = true
      view.current?.destroy()
      view.current = null
      treeTask.set(null)
    }
  }, [tries, lang])

  // Before the page's own keys, as in the picture look; a quest may want Esc for itself first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { state, focus } = latest.current
      if (state.closing || !focus.isTop()) return
      if (view.current?.key(e)) {
        e.preventDefault()
        e.stopImmediatePropagation()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        closeTree()
      }
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [latest])

  return (
    <div className="ql tree-look" ref={refs.layer}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the dimmed board around it closes it with a click; Esc does with keys */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: as above */}
      <div className="ql-scrim" ref={refs.scrim} onClick={closeTree} />
      <section
        className="ql-win tree-win"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tree-look-name"
        tabIndex={-1}
        ref={refs.win}
      >
        <header className="ql-head">
          {task && (
            <button
              type="button"
              className="icon-button tree-back"
              title={t('tree.back')}
              aria-label={t('tree.back')}
              onClick={task.back}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M12 4.5 6.5 10l5.5 5.5" />
              </svg>
            </button>
          )}
          <div className="ql-titles">
            <h3 id="tree-look-name">{task?.title ?? t('tree.title')}</h3>
          </div>
          <button
            type="button"
            className="icon-button ql-close"
            title={t('sheet.close')}
            aria-label={t('sheet.close')}
            onClick={closeTree}
          >
            <FileIcon name="close" />
          </button>
        </header>
        <div className="ql-body tree-body">
          {at === 'loading' && <p className="tree-wait">{t('tree.loading')}</p>}
          {at === 'failed' && (
            <div className="tree-wait" role="alert">
              <p>{t('tree.failed')}</p>
              <button type="button" className="button" onClick={() => setTries(n => n + 1)}>
                {t('tree.retry')}
              </button>
            </div>
          )}
          <div className="tree-room" ref={body} />
        </div>
        <div ref={frog} hidden>
          <FrogFigure />
        </div>
      </section>
    </div>
  )
}
