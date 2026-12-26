import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'
import type { Lang } from '../core/types.ts'
import { buildPage, mapLink, type PageBuild, type TextModules } from './page-parts.ts'

export interface WebBundle {
  /**
   * Last good bundle of the web entry, naming its source map (served beside it as app.js.map), with
   * the texts it asks for in the board's language (`texts`).
   */
  js(): string
  /** Which build of the entry that is: the page names it (app.js?v=<build>, core/pwa.ts), and so do its parts. */
  build(): string
  /** What every page loads later in the board's language, by address (part-settings.js?v=…); a season's part is none of it. */
  later(): string[]
  /** The source map of that bundle: devtools load it, the page does not. */
  map(): string
  /** Last good bundle of the script the page runs before it paints (`early`), empty without one. */
  early(): string
  /**
   * A file the page loads only when it needs it, by its served name: a viewer's script or its map,
   * or a copy from a package (`viewers`, `copies`), as its last good build has it. Undefined for
   * one that never built. A part of the page (an `import()` in the entry) and the texts it needs go
   * by their address, build and all (part-settings.js?v=…): a part runs with the very app.js it was
   * built with, so a page of another build gets none.
   */
  file(name: string): string | Buffer<ArrayBuffer> | undefined
  /** Hash of the bundle and every other file under web/ the page loads: changes whenever the page does. */
  version(): string
  /** Builds again; calls run one after another, so the newest files make the bundle that stays. */
  rebuild(): Promise<void>
}

interface Options {
  root: string
  entry: string
  /** A classic script the page loads before its styles (the viewer's light or dark), built apart from the entry. */
  early?: string
  /**
   * Modules the page imports only when it opens such a file (the quick look's viewers: served name
   * to entry), each bundled apart: the page's own script stays as small as it was, and a viewer
   * that does not build (its package not installed) leaves the page as it is.
   */
  viewers?: Record<string, string>
  /** Files served as their package has them (a viewer's worker): served name to module. */
  copies?: Record<string, string>
  /** The board's texts, which app.js carries in one language only; without them the entry is bundled as it is. */
  texts?: TextModules & {
    /** The board's language now. */
    lang(): Lang
  }
  log: (text: string) => void
}

/** What the board's page is built from in a copy of the plugin: the web board's own (app.ts), or one looked at before an update (entrypoints/page-check.ts). */
export const pageSources = (root: string) => ({
  root,
  entry: join(root, 'web', 'src', 'main.tsx'),
  early: join(root, 'web', 'src', 'theme.ts'),
  texts: {
    all: join(root, 'src', 'core', 'i18n', 'strings.ts'),
    page: join(root, 'web', 'src', 'i18n', 'texts.ts'),
  },
})

const stem = (file: string): string => basename(file, extname(file))

// What the page loads besides the bundle (the static route serves these types).
const ASSETS = new Set(['.html', '.css', '.svg', '.png', '.webmanifest'])

function assetFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...assetFiles(path))
    else if (ASSETS.has(extname(entry.name))) found.push(path)
  }
  return found.sort()
}

function hashOf(parts: (string | Buffer)[], webDir: string): string {
  const hash = createHash('sha1')
  for (const part of parts) hash.update(part)
  try {
    for (const path of assetFiles(webDir)) {
      try {
        hash.update(path).update(readFileSync(path))
      } catch {}
    }
  } catch {}
  return hash.digest('hex').slice(0, 12)
}

/**
 * One entry bundled in memory in one script: a module (a viewer), or (`iife`) a classic script whose
 * names stay inside it, nothing put on `window`. Its source map apart, or (`inline`) in it. Neither
 * draws a component of React's, whose name a stack would need (page-parts.ts): a module's names go
 * short, which takes a third off a library. Null when it did not build (logged).
 */
async function bundle(
  entry: string,
  format: 'esm' | 'iife',
  sourcemap: 'external' | 'inline',
  log: (text: string) => void,
): Promise<{ js: string; map: string } | null> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format,
    minify:
      format === 'esm'
        ? { whitespace: true, syntax: true, identifiers: true }
        : { whitespace: true, syntax: true, identifiers: false, keepNames: true },
    sourcemap,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const entries = result.outputs.filter(o => o.kind === 'entry-point')
  const output = entries.find(o => stem(o.path) === stem(entry)) ?? entries[0] ?? result.outputs[0]
  if (!result.success || !output) {
    log(`web bundle: ${result.logs[0]?.message ?? 'build failed'}`)
    return null
  }
  const map = result.outputs.find(o => o.kind === 'sourcemap')
  return { js: await output.text(), map: map ? await map.text() : '' }
}

// Bun.build throws an AggregateError of the build messages when it fails, each with its place in the code.
function buildMessage(err: unknown, root: string): string {
  const first = err instanceof AggregateError ? err.errors[0] : err
  const at = first instanceof BuildMessage ? first.position : null
  const place = at?.file ? ` (${relative(root, at.file)}:${at.line})` : ''
  return (first instanceof Error ? first.message : String(first)) + place
}

/** Bundles the web entry in memory with Bun.build; a failed build keeps the previous bundle. */
export async function createWebBundle(opts: Options): Promise<WebBundle> {
  const webDir = join(opts.root, 'web')
  let page: PageBuild = { js: '', map: '', build: '', files: new Map(), langs: {} }
  // app.js in the language it was last asked for: the same text again, for the route to tell it by.
  let served = { from: page, lang: undefined as Lang | undefined, js: '' }
  let early = ''
  let version = ''
  // The viewers' scripts and maps, and the copies (as their bytes), by their served names.
  let files = new Map<string, string | Buffer<ArrayBuffer>>()

  /**
   * The viewers and the copies as they are now. One that fails is logged and keeps its last good
   * build, as the page's own script does; the others are built as they are.
   */
  async function buildFiles(): Promise<Map<string, string | Buffer<ArrayBuffer>>> {
    const next = new Map<string, string | Buffer<ArrayBuffer>>()
    const keep = (...names: string[]) => {
      for (const name of names) {
        const before = files.get(name)
        if (before !== undefined) next.set(name, before)
      }
    }
    for (const [name, entry] of Object.entries(opts.viewers ?? {})) {
      try {
        const viewer = await bundle(entry, 'esm', 'external', text => opts.log(`${text} (${name})`))
        if (!viewer) {
          keep(name, `${name}.map`)
          continue
        }
        next.set(name, viewer.js + mapLink(name))
        next.set(`${name}.map`, viewer.map)
      } catch (err) {
        opts.log(`web bundle: ${buildMessage(err, opts.root)} (${name})`)
        keep(name, `${name}.map`)
      }
    }
    for (const [name, module] of Object.entries(opts.copies ?? {})) {
      try {
        next.set(name, readFileSync(Bun.resolveSync(module, opts.root)))
      } catch (err) {
        opts.log(`web bundle: ${buildMessage(err, opts.root)} (${name})`)
        keep(name)
      }
    }
    return next
  }

  const hashNow = (): string => hashOf([page.js, ...page.files.values(), early, ...files.values()], webDir)

  async function build(): Promise<void> {
    try {
      const main = await buildPage(opts.entry, opts.root, opts.texts, opts.log)
      if (main === null) return
      // A few kilobytes: its map stays in it.
      const before = opts.early ? await bundle(opts.early, 'iife', 'inline', opts.log) : { js: '' }
      if (before === null) return
      page = main
      early = before.js
    } catch (err) {
      opts.log(`web bundle: ${buildMessage(err, opts.root)}`)
      return
    }
    files = await buildFiles()
    version = hashNow()
  }

  // Style, page and icon changes also move the version even when the script did not build.
  async function buildAndHash(): Promise<void> {
    const before = page
    await build()
    if (page === before) version = hashNow()
  }

  await build()

  // One build at a time: an older one finishing last would put back an older bundle.
  let queue = Promise.resolve()
  return {
    js() {
      const lang = opts.texts?.lang()
      if (served.from !== page || served.lang !== lang || !served.js)
        served = { from: page, lang, js: page.js + ((lang && page.langs[lang]?.line) ?? '') + mapLink('app.js') }
      return served.js
    },
    build: () => page.build,
    later: () => (opts.texts && page.langs[opts.texts.lang()]?.later) ?? [],
    map: () => page.map,
    early: () => early,
    file: name => page.files.get(name) ?? files.get(name),
    version: () => version,
    rebuild() {
      queue = queue.then(buildAndHash)
      return queue
    },
  }
}
