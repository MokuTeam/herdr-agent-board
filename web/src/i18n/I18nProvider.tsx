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
import { type Asked, serverLanguage } from '../models/language.ts'
import { hasLanguage, inParts, languageNow, wholeLanguage } from './texts.ts'

export interface I18n {
  t: Translator
  /** The user's pick on this page. */
  choose(lang: string): void
  /** The language of a board from the server, unless the user just picked another. */
  follow(lang: string): void
}

const I18nContext = createContext<I18n | null>(null)

export function I18nProvider({ lang: initial, children }: { lang: string; children: ReactNode }) {
  const [lang, setLang] = useState(() => languageNow(initial))
  const asked = useRef<Asked>(null)
  const next = useRef(lang)
  const t = useMemo(() => translator(lang), [lang])
  const turn = useCallback((to: string) => {
    next.current = to
    if (hasLanguage(to)) return setLang(to)
    // One that does not come is asked for again with the next board (follow).
    wholeLanguage(to).then(
      () => next.current === to && setLang(to),
      () => {},
    )
  }, [])

  // What src/core says on its own (a field refused before it is sent) went by the browser's language,
  // which this page may have no texts in.
  useLayoutEffect(() => {
    if (inParts) speakCore(t.lang)
  }, [t])
  useEffect(() => {
    document.documentElement.lang = t.lang
  }, [t])

  const value = useMemo<I18n>(
    () => ({
      t,
      choose(to) {
        asked.current = { lang: to, at: Date.now() }
        turn(to)
      },
      follow(boardLang) {
        const to = serverLanguage(boardLang, t.lang, asked.current, Date.now())
        if (to) turn(to)
      },
    }),
    [t, turn],
  )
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
