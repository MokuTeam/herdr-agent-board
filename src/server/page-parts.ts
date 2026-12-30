// The page's own script and what it loads later (#1451). app.js holds what every page needs at once:
// the board, its cards, a card's chat, the threads. An `import()` in it (web/src/parts.ts) makes a
// part, a script of its own; what two parts share and app.js does not need is one more file.
//
// Every address names its build (app.js?v=…, part-settings.js?v=…), for a part imports app.js by its
// address: under another one the browser would run the whole page a second time. So the page asks
// for app.js by exactly this address (core/pwa.ts scriptByBuild), and a part is served by its full
// address or not at all (web-bundle.ts file).
//
// A part that only some pages have a use for (WHEN_ON) is one no page names ahead: a phone's page would
// have its service worker keep it all year. There it is kept once it was asked for.
//
// The texts are a third of what the page used to load, so app.js carries one language, and of it the
// texts its own code asks for and those the board names to it. The rest comes with the first part,
// another language when it is picked.
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Dictionary } from '../core/i18n/strings.ts'
import type { Lang } from '../core/types.ts'

export type Texts = Record<Lang, Dictionary>

/** The board's texts: the module that has them all, and what stands in for it in the page's script. */
export interface TextModules {
  /** Exports STRINGS (core/i18n/strings.ts). */
  all: string
  /** web/src/i18n/texts.ts */
  page: string
}

export interface PageBuild {
  js: string
  map: string
  /** The `v` of app.js's address. */
  build: string
  /** The parts and the texts by address, the parts' source maps by name. */
  files: Map<string, string>
  /** For each language: the line that gives app.js its texts and its parts' files, and the addresses every page loads later. */
  langs: Partial<Record<Lang, { line: string; later: string[] }>>
}

const DEFINE = { 'process.env.NODE_ENV': '"production"' }
/** The page's script names its map, served beside it: twice the script's size, for devtools only. */
export const mapLink = (name: string): string => `\n//# sourceMappingURL=${name}.map\n`

/** The texts as they are on disk now (a page rebuilt while the board runs shows the ones just written). */
async function readTexts(module: string): Promise<Texts> {
  const { outputs } = await Bun.build({ entrypoints: [module], target: 'browser', format: 'cjs' })
  const made: { exports: { STRINGS?: Texts } } = { exports: {} }
  new Function('module', 'exports', (await outputs[0]?.text()) ?? '')(made, made.exports)
  if (!made.exports.STRINGS) throw new Error(`no STRINGS in ${module}`)
  return made.exports.STRINGS
}

/**
 * The keys `js` asks for: the ones that stand in it as they are, and the ones that begin as one of
 * its templates does (`col.${column}`). It may take some too many, which costs a few bytes; a key put
 * together in any other way is missed, and its text comes with the rest.
 */
export function keysIn(js: string, keys: readonly string[]): Set<string> {
  const whole = new Set(js.match(/[\w-]+(?:\.[\w-]+)*/g))
  const heads = new Set(Array.from(js.matchAll(/([\w-]+\.[\w.-]*)\$\{/g), m => m[1] ?? ''))
  return new Set(keys.filter(k => whole.has(k) || [...heads].some(head => k.startsWith(head))))
}

/**
 * The texts the board names to the page by their key, which app.js's own code does not have: why a
 * session stays out of the archive, off the archive's log (services/archive.ts, models/archive-view.ts).
 * Everything else the board says comes in words.
 */
const SENT = ['archive.why.', 'archive.err.noTranscript']

/** `keys` in `lang`, and in English the ones it has no text for (translator.ts falls back to it). */
function textsOf(texts: Texts, lang: Lang, keys: readonly string[]): Partial<Texts> {
  const own = keys.filter(k => k in texts[lang])
  const none = keys.filter(k => !(k in texts[lang]) && k in texts.en)
  const pick = (from: Lang, list: string[]) => Object.fromEntries(list.map(k => [k, texts[from][k] ?? '']))
  return { [lang]: pick(lang, own), ...(none.length && { en: pick('en', none) }) }
}

/** react-dom's inner names go short, once per run: they are in no component stack, and a third of its size. */
const shortened = new Map<string, Promise<string>>()
async function reactDom(root: string): Promise<{ path: string; js: string } | null> {
  let path: string
  try {
    const cjs = join(dirname(Bun.resolveSync('react-dom/client', root)), 'cjs')
    path = realpathSync(join(cjs, 'react-dom-client.production.js'))
  } catch {
    return null // an entry without React (the tests), or a React laid out another way: bundled as it is
  }
  let js = shortened.get(path)
  if (!js) {
    js = Bun.build({
      entrypoints: [path],
      target: 'browser',
      format: 'cjs',
      external: ['react', 'react-dom', 'scheduler'],
      minify: true,
      define: DEFINE,
    }).then(r => r.outputs[0]?.text() ?? '')
    shortened.set(path, js)
  }
  return { path, js: await js }
}

/**
 * Goes into every address (`mark` in buildPage). A browser keeps a part for a year by its address alone
 * (routes/static.ts), and a board that updates itself may build the new web/ by its old copy of this
 * file before it starts again. Raise it with any change here that makes other files of the same sources:
 * how a shared file is called, what a part imports, which texts come first.
 */
const RULE = 1

/** Loaded only for active seasons or boards with groups. Never prefetch these with the shell. */
const WHEN_ON = ['winter', 'seasons', 'lane-choices', 'paste-picture']

/** part-settings.js?v=… is the part "settings". */
const partName = (address: string): string => address.replace(/^part-|\.js\?.*$/g, '')

/** A part's own file and the ones it imports, those of its imports too; app.js, which the page runs, is none of them. */
function filesOf(address: string, parts: readonly string[], files: ReadonlyMap<string, string>): string[] {
  const own = new Set([address])
  for (const one of own) for (const other of parts) if (files.get(one)?.includes(`"./${other}"`)) own.add(other)
  return [...own]
}

/** The page's entry bundled in memory, its parts apart. Null when it did not build (logged). `rule`: for a test. */
export async function buildPage(
  entry: string,
  root: string,
  modules: TextModules | undefined,
  log: (text: string) => void,
  rule = RULE,
): Promise<PageBuild | null> {
  const texts = modules && (await readTexts(modules.all))
  // In every address beside the code's own hash: a new text makes a new build too, and so does a new rule.
  const madeOf = createHash('sha1').update(JSON.stringify([rule, texts]))
  const mark = `-${madeOf.digest('hex').slice(0, 8)}`
  const react = await reactDom(root)
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    splitting: true,
    naming: { entry: `app.js?v=[hash]${mark}`, chunk: `part-[name].js?v=[hash]${mark}` },
    // Spaces and syntax only, and the names kept (syntax alone drops a function expression's,
    // memo(function Card…)): the component stacks a phone sends to the board's log
    // (ErrorBoundary.tsx) still say which component failed. Identifiers stay as they are: renamed,
    // they lose the names even with keepNames.
    minify: { whitespace: true, syntax: true, identifiers: false, keepNames: true },
    sourcemap: 'external',
    // React's production build: without it the page gets the development one (slower, larger,
    // and with its warnings in the console).
    define: DEFINE,
    plugins: [
      {
        name: 'page',
        setup(build) {
          if (modules)
            build.onResolve({ filter: /strings\.ts$/ }, args =>
              resolve(dirname(args.importer), args.path) === resolve(modules.all) ? { path: modules.page } : undefined,
            )
          if (react)
            build.onLoad({ filter: /react-dom-client\.production\.js$/ }, args =>
              args.path === react.path ? { contents: react.js, loader: 'js' } : undefined,
            )
        },
      },
    ],
  })
  const main = result.outputs.find(o => o.kind === 'entry-point')
  if (!result.success || !main) {
    log(`web bundle: ${result.logs[0]?.message ?? 'build failed'}`)
    return null
  }
  // By its path: an output's own `sourcemap` is another's when there are several.
  const mapOf = async (path: string) => (await result.outputs.find(o => o.path === `${path}.map`)?.text()) ?? ''
  const script = await main.text()
  const build = main.path.split('?v=')[1] ?? ''
  const chunks = new Map<string, string>()
  for (const o of result.outputs) if (o.kind === 'chunk') chunks.set(o.path.replace(/^\.\//, ''), await o.text())
  const made = [...chunks.keys()]
  const scripts = [script, ...chunks.values()]
  const asked = made.filter(address => scripts.some(code => code.includes(`import("./${address}")`)))
  // Bun calls every file that parts share after the entry, main, and two under one name would push each
  // other out of a phone's cache (web/sw.js): each gets a name of its own, by the parts that share it. As
  // long as main, for a part is one line of code and its source map counts the columns.
  const names = new Map(made.map(address => [address, address]))
  for (const address of made) {
    if (asked.includes(address)) continue
    const users = asked.filter(part => filesOf(part, made, chunks).includes(address)).map(partName)
    const mark = Bun.hash(users.sort().join()).toString(36).slice(-4)
    names.set(address, `part-${mark}${address.slice(address.indexOf('.js?'))}`)
  }
  // In app.js too: it has a list of what each part imports, to preload it.
  const renamed = (code: string) => {
    let text = code
    for (const [from, to] of names) text = text.replaceAll(`"./${from}"`, `"./${to}"`)
    return text
  }
  const js = renamed(script)
  const files = new Map<string, string>()
  for (const [was, code] of chunks) {
    const address = names.get(was) ?? was
    const name = address.replace(/\?.*$/, '')
    if (files.has(`${name}.map`)) log(`web bundle: two parts are called ${name}`)
    files.set(address, renamed(code) + mapLink(name))
    files.set(`${name}.map`, await mapOf(`./${was}`))
  }
  const parts = [...names.values()]
  const langs: PageBuild['langs'] = {}
  if (texts) {
    const keys = [...new Set([...Object.keys(texts.en), ...Object.keys(texts.ru)])]
    const first = keysIn(js, keys)
    for (const k of keys) if (SENT.some(head => k.startsWith(head))) first.add(k)
    const partsOf = Object.fromEntries(asked.map(address => [partName(address), filesOf(address, parts, files)]))
    const always = Object.entries(partsOf).filter(([name]) => !WHEN_ON.includes(name))
    const later = [...new Set(always.flatMap(([, own]) => own))]
    for (const lang of Object.keys(texts) as Lang[]) {
      const now = textsOf(texts, lang, [...first])
      const rest = textsOf(
        texts,
        lang,
        keys.filter(k => !first.has(k)),
      )
      const file = (when: string) => `texts-${when}-${lang}.json?v=${build}`
      files.set(file('first'), JSON.stringify(now))
      files.set(file('rest'), JSON.stringify(rest))
      // A function, so that app.js finds it from its first line though it stands after the last one:
      // the source map keeps its lines.
      const line = `\nfunction BOARD_PAGE(){return ${JSON.stringify({ lang, build, texts: now, parts: partsOf })}}`
      langs[lang] = { line, later: [...later, file('rest')] }
    }
  }
  return { js, map: await mapOf(main.path), build, files, langs }
}
