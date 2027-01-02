// The page's parts (#1451): what is opened rarely is a script of its own (server/page-parts.ts), so
// that the board shows without waiting for it. A part comes when the page is drawn and has nothing
// else to do (warmParts), or at the first opening of something in it, whichever is first. Nothing is
// drawn in its place meanwhile: the panel comes in as it always does, once it can be whole. One that
// does not come says so with a way out (components/SidePanels.tsx).
import { useEffect } from 'react'
import type { Translator } from '../../src/core/types.ts'
import { useLatest } from './hooks/useLatest.ts'
import { useT } from './i18n/I18nProvider.tsx'
import { bring, ownBuild, type PartMissing, partFiles, wholeLanguage, whyMissing } from './i18n/texts.ts'
import { unsent } from './models/unsent.ts'
import type { Board } from './state/BoardProvider.tsx'
import { Store, useStore } from './state/store.ts'

export type { PartMissing }

/** How long the note that something did not come stays: its button is the way out. */
const MISSING_MS = 15_000

/** Says that a part of the page or a language did not come, with a reload as the way out. */
export function sayMissing(why: PartMissing, t: Translator, toast: Board['toast']): void {
  // What is typed in a message box is kept as it is typed (models/drafts.ts): a reload loses none of it.
  // Files and the rest a page waits for (models/unsent.ts) it does lose, and the note says that.
  const updated = unsent() ? 'error.partUpdatedUnsent' : 'error.partUpdated'
  const action = { label: t('error.reload'), run: () => location.reload() }
  toast(t(why === 'updated' ? updated : 'error.partOffline'), true, { action, ms: MISSING_MS })
}

export class Part<M> {
  /** The part once it is here. */
  readonly module = new Store<M | null>(null)
  private coming: Promise<PartMissing | null> | null = null

  /** `files`: what it is made of, by address; `get` imports it. */
  constructor(
    private readonly files: readonly string[],
    private readonly get: () => Promise<M>,
  ) {}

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
    const texts = wholeLanguage(lang)
    try {
      // Imported only once its files are here (bring): a dropped line then never fails an import().
      await Promise.all(this.files.map(bring))
      const [module, why] = await Promise.all([this.get(), texts])
      if (!why) this.module.set(module)
      return why
    } catch (err) {
      return whyMissing(err)
    }
  }
}

/** Settings and the pages it opens. */
export const settingsPart = new Part(partFiles('settings'), () => import('./parts/settings.ts'))
/** The other side panels, and the owner's confirmation window, which shares its words with Team. */
export const panelsPart = new Part(partFiles('panels'), () => import('./parts/panels.ts'))
// Opening the holiday tree is independent of whether the snow is on.
export const treePart = new Part(partFiles('tree-window'), () => import('./parts/tree-window.ts'))
/** The winter, and the other seasons with the sky (#1460): never ahead, only where one is on (components/SeasonLayer.tsx). */
export const winterPart = new Part(partFiles('winter'), () => import('./parts/winter.ts'))
export const seasonsPart = new Part(partFiles('seasons'), () => import('./parts/seasons.ts'))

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
