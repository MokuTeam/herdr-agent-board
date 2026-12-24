// One text of a table, with its plural form and its values put in. Apart from the board's own table
// (translator.ts), for a script that brings its own words along (viewers/tree.ts).
import type { Lang, Vars } from '../types.ts'
import type { Entry } from './strings.ts'

const PLURAL: Record<Lang, (n: number) => number> = {
  en: n => (n === 1 ? 0 : 1),
  ru: n => {
    const m10 = n % 10
    const m100 = n % 100
    return m10 === 1 && m100 !== 11 ? 0 : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 1 : 2
  },
}

/** `text` in the form its `{n}` takes in `lang`, with `vars` in their places. */
export function fill(text: Entry, lang: Lang, vars: Vars = {}): string {
  const one = Array.isArray(text) ? (text[PLURAL[lang](Number(vars.n) || 0)] ?? text.at(-1) ?? '') : text
  return one.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))
}
