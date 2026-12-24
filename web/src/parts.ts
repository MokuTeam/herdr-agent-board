// The page's parts (#1451): what is opened rarely is a script of its own (server/page-parts.ts), so
// that the board shows without waiting for it. A part comes when the page is drawn and has nothing
// else to do (warmParts), or at the first opening of something in it, whichever is first. Nothing is
// drawn in its place meanwhile: the panel comes in as it always does, once it can be whole. One that
// does not come says so with a way out (components/SidePanels.tsx).
import { useEffect } from 'react'
import { useLatest } from './hooks/useLatest.ts'
import { useT } from './i18n/I18nProvider.tsx'
import { buildGone, ownBuild, wholeLanguage } from './i18n/texts.ts'
import { Store, useStore } from './state/store.ts'

/** Why a part did not come: the board has another build by now, or it could not be reached. */
export type PartMissing = 'updated' | 'offline'

export class Part<M> {
  /** The part once it is here. */
  readonly module = new Store<M | null>(null)
  private coming: Promise<PartMissing | null> | null = null

  constructor(private readonly get: () => Promise<M>) {}

  /** Loads the part with its texts in `lang`, once; null when it is here. A failed one is tried again next time. */
  load(lang: string): Promise<PartMissing | null> {
    this.coming ??= this.fetch(lang).then(missing => {
      if (missing) this.coming = null
      return missing
    })
    return this.coming
  }

  private async fetch(lang: string): Promise<PartMissing | null> {
    if (!ownBuild()) return 'updated'
    try {
      const [module] = await Promise.all([this.get(), wholeLanguage(lang)])
      this.module.set(module)
      return null
    } catch {
      return (await buildGone(lang)) ? 'updated' : 'offline'
    }
  }
}

/** Settings and the pages it opens. */
export const settingsPart = new Part(() => import('./parts/settings.ts'))
/** The other side panels, and the owner's confirmation window, which shares its words with Team. */
export const panelsPart = new Part(() => import('./parts/panels.ts'))

/** The part while the page has it; `wanted` loads it, and `onMissing` hears when it did not come. */
export function usePart<M>(part: Part<M>, wanted: boolean, onMissing: (why: PartMissing) => void): M | null {
  const { lang } = useT()
  const module = useStore(part.module)
  const missing = useLatest(onMissing)
  const waits = wanted && !module
  useEffect(() => {
    if (!waits) return
    let over = false
    void part.load(lang).then(why => {
      if (why && !over) missing.current(why)
    })
    return () => {
      over = true
    }
  }, [part, waits, lang, missing])
  return module
}

/** How long a browser that does not say when it is idle (Safari) is left alone first. */
const QUIET_MS = 1500

/**
 * The parts, one after another, once the page has nothing else to do; not on a connection that asks
 * to spare it. One that does not come now is asked for when it is opened. Returns what calls it off.
 */
export function warmParts(lang: string, parts: readonly Part<unknown>[] = [panelsPart, settingsPart]): () => void {
  if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return () => {}
  let over = false
  const run = async () => {
    for (const part of parts) if (!over) await part.load(lang)
  }
  if (typeof requestIdleCallback !== 'function') {
    const timer = setTimeout(run, QUIET_MS)
    return () => {
      over = true
      clearTimeout(timer)
    }
  }
  const idle = requestIdleCallback(() => void run(), { timeout: 2 * QUIET_MS })
  return () => {
    over = true
    cancelIdleCallback(idle)
  }
}
