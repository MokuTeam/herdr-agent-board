// Texts in the board's language. The server says which one (config `language`); the toolbar
// switches it, and the page shows the pick at once, or as soon as its texts are here (texts.ts):
// until then it stays in the language it has.
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { translator } from '../../../src/core/i18n/translator.ts'
import { useLanguage as speakCore } from '../../../src/core/lang.ts'
import type { Translator } from '../../../src/core/types.ts'
import { useLatest } from '../hooks/useLatest.ts'
import { type Asked, serverLanguage } from '../models/language.ts'
import { hasLanguage, inParts, languageNow, type PartMissing, wholeLanguage } from './texts.ts'

export interface I18n {
  t: Translator
  /** The user's pick on this page: shown once the page has its texts. */
  choose(lang: string): void
  /** The language of a board from the server, unless the user just picked another. */
  follow(lang: string): void
  /** The language the user picked last, though still on its way here; else the one on show. */
  picked: string
  /** Why the language asked for last is not on show: it did not come. Null while nothing is amiss. */
  missing: PartMissing | null
}

const I18nContext = createContext<I18n | null>(null)

export function I18nProvider({ lang: initial, children }: { lang: string; children: ReactNode }) {
  const [lang, setLang] = useState(() => languageNow(initial))
  const [picked, setPicked] = useState(lang)
  const [missing, setMissing] = useState<PartMissing | null>(null)
  const asked = useRef<Asked>(null)
  const shown = useLatest(lang)
  /** The language asked for last, by the user or a board. */
  const next = useRef(lang)
  const t = useMemo(() => translator(lang), [lang])

  const turn = useCallback(
    async (to: string) => {
      next.current = to
      // The one on show needs nothing more, whatever else was on its way. One that is here already is
      // on show at once, with no await before it.
      const why = to === shown.current || hasLanguage(to) ? null : await wholeLanguage(to)
      if (next.current !== to) return
      // One that did not come is asked for again with the next board (follow), or picked again.
      if (why) next.current = shown.current
      else setLang(to)
      setPicked(next.current)
      setMissing(why)
    },
    [shown],
  )
  const choose = useCallback(
    (to: string) => {
      asked.current = { lang: to, at: Date.now() }
      setPicked(to)
      setMissing(null)
      void turn(to)
    },
    [turn],
  )
  const follow = useCallback(
    (boardLang: string) => {
      const to = serverLanguage(boardLang, next.current, asked.current, Date.now())
      if (to) void turn(to)
    },
    [turn],
  )

  // What src/core says on its own (a field refused before it is sent) went by the browser's language,
  // which this page may have no texts in.
  useLayoutEffect(() => {
    if (inParts) speakCore(t.lang)
  }, [t])
  useEffect(() => {
    document.documentElement.lang = t.lang
  }, [t])

  const value = useMemo<I18n>(() => ({ t, choose, follow, picked, missing }), [t, choose, follow, picked, missing])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useLanguage(): I18n {
  const value = useContext(I18nContext)
  if (!value) throw new Error('useLanguage outside I18nProvider')
  return value
}

export function useT(): Translator {
  return useLanguage().t
}

export function useOptionalT(): Translator | null {
  return useContext(I18nContext)?.t ?? null
}
