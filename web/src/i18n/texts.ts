// The texts the page has (#1451). In the page's script this module stands in for
// core/i18n/strings.ts, which has every text in every language (server/page-parts.ts): app.js comes
// with the board's language, and of it the texts its own code asks for (BOARD_TEXTS). The rest comes
// with the first part of the page (parts.ts), another language when it is picked. Bundled in no
// other way (the tests), the page has them all from the start, and nothing here loads.
import type { Dictionary } from '../../../src/core/i18n/strings.ts'
import type { Lang } from '../../../src/core/types.ts'
import { besideApp } from '../components/files/viewers.ts'

type Texts = Partial<Record<Lang, Dictionary>>

/** What the server puts at the end of app.js. */
declare const BOARD_TEXTS: () => { lang: Lang; build: string; texts: Texts }
const came = typeof BOARD_TEXTS === 'function' ? BOARD_TEXTS() : null

export const STRINGS: Record<Lang, Dictionary> = { en: {}, ru: {} }

function add(texts: Texts): void {
  if (texts.en) Object.assign(STRINGS.en, texts.en)
  if (texts.ru) Object.assign(STRINGS.ru, texts.ru)
}
if (came) add(came.texts)

/** The files of texts that came, or are on their way; a failed one is asked for again next time. */
const files = new Map<string, Promise<void>>()
/** The languages the page can be drawn in now. */
const drawn = new Set<string>(came ? [came.lang] : [])

type Load = (url: string) => Promise<{ default: Texts }>

function file(name: string, load: Load): Promise<void> {
  let coming = files.get(name)
  if (!coming) {
    coming = load(besideApp(`${name}.js`)).then(
      m => add(m.default),
      err => {
        files.delete(name)
        throw err
      },
    )
    files.set(name, coming)
  }
  return coming
}

/** Whether the page came with some of its texts only: the server's, not one in a test. */
export const inParts = came !== null

/** Whether the page can be drawn in `lang` at once. */
export const hasLanguage = (lang: string): boolean => !came || drawn.has(lang)

/** `lang`, or the language app.js came with while the page has no texts in that one. */
export const languageNow = (lang: string): string => (!came || drawn.has(lang) ? lang : came.lang)

/** Every text in `lang`: what a part of the page needs before it is drawn, and a page that changes its language. */
export async function wholeLanguage(lang: string, load: Load = url => import(url)): Promise<void> {
  if (!came) return
  await Promise.all([file(`texts-rest-${lang}`, load), drawn.has(lang) || file(`texts-first-${lang}`, load)])
  drawn.add(lang)
}

/**
 * Whether this page can still get its parts: app.js runs under the address they import it by. Not
 * so when a phone without a connection got the script kept from a build before (web/sw.js).
 */
export const ownBuild = (script: string = import.meta.url): boolean =>
  !came || new URL(script).searchParams.get('v') === came.build

/** Whether the board has another build by now, which has none of this page's files. */
export const buildGone = (lang: string): Promise<boolean> =>
  fetch(besideApp(`texts-first-${lang}.js`), { cache: 'no-store' }).then(
    res => res.status === 404,
    () => false,
  )
