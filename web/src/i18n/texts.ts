// The texts the page has (#1451). In the page's script this module stands in for
// core/i18n/strings.ts, which has every text in every language (server/page-parts.ts): app.js comes
// with the board's language, and of it the texts its own code asks for (BOARD_PAGE). The rest comes
// with the first part of the page (parts.ts), another language when it is picked. Bundled in no
// other way (the tests), the page has them all from the start, and nothing here loads.
import type { Dictionary } from '../../../src/core/i18n/strings.ts'
import type { Lang } from '../../../src/core/types.ts'

type Texts = Partial<Record<Lang, Dictionary>>

/** What the server puts at the end of app.js; `parts`: the files each part is made of, by address. */
declare const BOARD_PAGE: () => { lang: Lang; build: string; texts: Texts; parts: Record<string, string[]> }
const came = typeof BOARD_PAGE === 'function' ? BOARD_PAGE() : null

export const STRINGS: Record<Lang, Dictionary> = { en: {}, ru: {} }

function add(texts: Texts): void {
  if (texts.en) Object.assign(STRINGS.en, texts.en)
  if (texts.ru) Object.assign(STRINGS.ru, texts.ru)
}
if (came) add(came.texts)

/** Whether the page came with some of its texts only: the server's, not one in a test. */
export const inParts = came !== null

/** Why a file of the page did not come: the board has another build by now, or it could not be reached. */
export type PartMissing = 'updated' | 'offline'

class Gone extends Error {}
export const whyMissing = (err: unknown): PartMissing => (err instanceof Gone ? 'updated' : 'offline')

/**
 * A file of this page's build, whole, by the address the server gave it; a board of another build has
 * none of them. By fetch(), which asks anew each time: a browser may keep a failed import() for as
 * long as the page is open.
 */
export async function bring(address: string): Promise<string> {
  const res = await fetch(new URL(address, import.meta.url))
  if (res.status === 404) throw new Gone(address)
  if (!res.ok) throw new Error(`${address}: ${res.status}`)
  return res.text()
}

/** The files of texts that came, or are on their way; a failed one is asked for again next time. */
const files = new Map<string, Promise<void>>()
/** The languages the page has every text in. The one app.js came with is not one of them yet. */
const whole = new Set<string>()

function file(address: string): Promise<void> {
  let coming = files.get(address)
  if (!coming) {
    coming = bring(address).then(text => add(JSON.parse(text)))
    coming.catch(() => files.delete(address))
    files.set(address, coming)
  }
  return coming
}

/** Whether the page has every text in `lang`, those of its parts too. */
export const hasLanguage = (lang: string): boolean => !came || whole.has(lang)

/** `lang`, or the language app.js came with while the page has not all its texts in that one. */
export const languageNow = (lang: string): string => (!came || whole.has(lang) ? lang : came.lang)

/** Every text in `lang`: what a part of the page needs before it is drawn, and a page that changes its language. */
export async function wholeLanguage(lang: string): Promise<PartMissing | null> {
  if (!came || whole.has(lang)) return null
  const sets = lang === came.lang ? ['rest'] : ['first', 'rest']
  try {
    await Promise.all(sets.map(set => file(`texts-${set}-${lang}.json?v=${came.build}`)))
    whole.add(lang)
    return null
  } catch (err) {
    return whyMissing(err)
  }
}

/** The files the part `name` is made of; none where the page is bundled whole. */
export const partFiles = (name: string): readonly string[] => came?.parts[name] ?? []

/**
 * Whether this page can still get its parts: app.js runs under the address they import it by. Not
 * so when a phone without a connection got the script kept from a build before (web/sw.js).
 */
export const ownBuild = (script: string = import.meta.url): boolean =>
  !came || new URL(script).searchParams.get('v') === came.build
