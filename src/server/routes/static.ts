// The page: top-level files of web/ and its styles/ by name, app.js with its source map (and
// theme.js, the viewer's light or dark before the page paints) from the in-memory bundle of the
// React page (web-bundle.ts), its parts by their whole address (page-parts.ts), with the quick look's
// viewers and what they load (`dirs`: a package's folders, server/viewers.ts). Last in the table: any
// GET no other route took. `html` changes the page as it goes out: its script by its build, and the
// board for a phone's browser (core/pwa.ts).
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { json, type Route } from '../http.ts'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8',
  // What the PDF viewer's worker loads as a PDF needs it: decoders, character maps, fonts, colors.
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.icc': 'application/vnd.iccprofile',
}

// The page's scripts and styles come from here only (inline style attributes are used for colors).
const PAGE_CSP =
  "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"

// Text goes out compressed when the browser takes it: app.js is a megabyte, and a phone's link is
// slow. Each file's compressed copy is kept until the file changes, so a build is compressed once,
// by the first request that asks for it, not by every request.
const TEXT = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest', '.map', '.wasm'])
type Encoding = 'br' | 'gzip'
type Body = string | Buffer<ArrayBuffer>
// Brotli's quality 5: a tenth smaller than gzip in as little time; its best takes seconds.
const COMPRESS: Record<Encoding, (body: Body) => Buffer<ArrayBuffer>> = {
  br: body => brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
  gzip: body => gzipSync(body),
}

/** br, else gzip, as the request's Accept-Encoding takes them (`q=0` refuses one); none for neither. */
export function encodingFor(accept: string | null): Encoding | undefined {
  const taken = new Map<string, boolean>()
  for (const part of (accept ?? '').toLowerCase().split(',')) {
    const [name = '', ...params] = part.split(';').map(p => p.trim())
    const q = params.find(p => p.startsWith('q='))
    taken.set(name, !q || Number(q.slice(2)) > 0)
  }
  return (['br', 'gzip'] as const).find(e => taken.get(e) ?? taken.get('*'))
}

/**
 * Whether `If-None-Match` names the answer's tag: `*`, or one of its tags compared weakly (a `W/`
 * on either side does not count), as RFC 9110 has it for this header.
 */
export function matchesTag(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false
  const bare = (tag: string): string => tag.trim().replace(/^W\//, '')
  return ifNoneMatch.split(',').some(tag => tag.trim() === '*' || bare(tag) === bare(etag))
}

const same = (a: Body, b: Body): boolean => a === b || (typeof a !== 'string' && typeof b !== 'string' && a.equals(b))

/** The request's `?v=…`, by which a part of the page is asked for (page-parts.ts); a Host Bun cannot read leaves a bare path. */
const query = (req: Request): string => /\?[^#]*/.exec(req.url)?.[0] ?? ''

/** A file in one of `dirs` (served folder, two deep, to the folder it is in), or null. */
function inDirs(name: string, dirs: Record<string, string>): string | null {
  const m = /^([\w-]+\/[\w-]+)\/([\w-][\w.-]*)$/.exec(name)
  const dir = m && Object.hasOwn(dirs, m[1] as string) ? dirs[m[1] as string] : undefined
  return dir && m ? join(dir, m[2] as string) : null
}

/**
 * What the viewers add (server/viewers.ts): a package's folders by served name (`dirs`), and the
 * policy a worker script runs under (`policies`, by its name): a worker runs under its own
 * response's CSP, not the page's.
 */
export interface StaticExtras {
  dirs?: Record<string, string>
  policies?: Record<string, string>
}

export function staticRoute(
  web: string,
  bundle: {
    js(): string
    map(): string
    early(): string
    file?(name: string): string | Buffer<ArrayBuffer> | undefined
  },
  html?: (page: string) => string,
  { dirs = {}, policies = {} }: StaticExtras = {},
): Route {
  type Kept = { body: Body; hash: string } & Partial<Record<Encoding, Buffer<ArrayBuffer>>>
  const kept = new Map<string, Kept>()
  /** What is kept of the file `name` (its hash, its compressed copies) while it stays `body`. */
  function keptFor(name: string, body: Body): Kept {
    const before = kept.get(name)
    if (before && same(before.body, body)) return before
    const copies: Kept = { body, hash: createHash('sha1').update(body).digest('base64url').slice(0, 16) }
    kept.set(name, copies)
    return copies
  }
  /** `body` of the file `name` compressed, from what is kept while the file stays the same. */
  function compressed(name: string, body: Body, encoding: Encoding): Buffer<ArrayBuffer> {
    const copies = keptFor(name, body)
    copies[encoding] ??= COMPRESS[encoding](body)
    return copies[encoding]
  }

  return {
    method: 'GET',
    path: /^/,
    async handle(req, { path }) {
      const name = path === '/' ? 'index.html' : path.slice(1)
      const type = TYPES[extname(name)]
      // One folder deep at most, and only styles/: nothing else under web/ (web/src) is served.
      // Two deep only for a package's folder in `dirs`.
      const packaged = inDirs(name, dirs)
      if ((!packaged && !/^(styles\/)?[\w.-]+$/.test(name)) || !type) return json(404, { error: 'not found' })
      // A part of the page or its texts, by the address that names its build: never another file under it.
      const ofBuild = query(req) ? bundle.file?.(name + query(req)) : undefined
      const file =
        name === 'app.js'
          ? bundle.js()
          : name === 'app.js.map'
            ? bundle.map()
            : name === 'theme.js'
              ? bundle.early()
              : (ofBuild ?? bundle.file?.(name) ?? (await readFile(packaged ?? join(web, name)).catch(() => null)))
      if (!file) return json(404, { error: 'not found' })
      const body = html && name.endsWith('.html') ? html(file.toString()) : file
      const text = TEXT.has(extname(name))
      const encoding = text ? encodingFor(req.headers.get('accept-encoding')) : undefined
      // The tag of these bytes: the file's hash, and the encoding they go out in (the compressed
      // and the plain answer are different bytes). `no-cache` has the browser ask again on every
      // open (a phone's service worker too, through the browser's cache); while the build is the
      // same, the answer is a 304 with no body instead of the whole file again.
      const etag = `"${keptFor(name, body).hash}${encoding ? `-${encoding}` : ''}"`
      // A file of one build stays as it is: the browser asks for it once, so that a part the page has
      // fetched is there for its import() whatever becomes of the connection (web/src/parts.ts).
      const headers: Record<string, string> = {
        'cache-control': ofBuild ? 'private, max-age=31536000, immutable' : 'no-cache',
        etag,
        // Caches keep the compressed and the plain answer apart.
        ...(text ? { vary: 'accept-encoding' } : {}),
      }
      if (matchesTag(req.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers })
      return new Response(encoding ? compressed(name, body, encoding) : body, {
        headers: {
          'content-type': type,
          ...headers,
          'x-content-type-options': 'nosniff',
          ...(name.endsWith('.html') ? { 'content-security-policy': PAGE_CSP } : {}),
          ...(Object.hasOwn(policies, name) ? { 'content-security-policy': policies[name] as string } : {}),
          ...(encoding ? { 'content-encoding': encoding } : {}),
        },
      })
    },
  }
}
