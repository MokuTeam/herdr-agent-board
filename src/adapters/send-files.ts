// Validates local paths, packs files/directories into one tar, and uploads via `/api/upload` (#1035).
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, type Stats, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { sendTooBig } from '../core/agent-send.ts'
import { MAX_ENTRIES, safeTarPath, type TarEntry, writeTar } from '../core/tar.ts'
import { MAX_UPLOAD, safeName } from '../core/upload-name.ts'
import { readUpload } from './incoming.ts'

/** Resolves and checks that every path exists as a file or directory without reading bytes. */
export function statSendFiles(paths: readonly string[]): { items: { abs: string; st: Stats }[] } | { error: string } {
  const items: { abs: string; st: Stats }[] = []
  for (const p of paths) {
    const abs = resolve(p)
    try {
      const st = statSync(abs)
      if (st.isFile() || st.isDirectory()) {
        items.push({ abs, st })
        continue
      }
    } catch {}
    return { error: `${p}: no such file` }
  }
  return { items }
}

/** Packs files and directories into one tar archive up to `maxBytes` and `maxEntries`. */
export function packSendBundle(
  paths: readonly string[],
  opts: { maxBytes?: number; maxEntries?: number } = {},
): { bytes: Uint8Array } | { error: string } {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES
  const stated = statSendFiles(paths)
  if ('error' in stated) return stated
  try {
    const entries: TarEntry[] = []
    const used = new Set<string>()
    let rawBytes = 0
    const add = (abs: string, rel: string, st: Stats): string | null => {
      if (!safeTarPath(rel)) return `invalid path: ${rel}`
      if (entries.length >= maxEntries) return `more than ${maxEntries} entries`
      if (st.isFile()) {
        if (rawBytes + st.size > maxBytes) return sendTooBig(rawBytes + st.size)
        const data = new Uint8Array(readFileSync(abs))
        rawBytes += data.length
        if (rawBytes > maxBytes) return sendTooBig(rawBytes)
        entries.push({ kind: 'file', path: rel, mode: st.mode & 0o111 ? 0o755 : 0o644, data })
        return null
      }
      if (!st.isDirectory()) return `${abs}: unsupported file type`
      entries.push({ kind: 'folder', path: rel })
      for (const child of readdirSync(abs).sort()) {
        const cp = join(abs, child)
        const cst = lstatSync(cp)
        if (cst.isSymbolicLink()) return `${cp}: symlinks inside a directory are not sent`
        const err = add(cp, `${rel}/${child}`, cst)
        if (err) return err
      }
      return null
    }
    for (const { abs, st } of stated.items) {
      const base = safeName(basename(abs) || (st.isDirectory() ? 'dir' : 'file'))
      let top = base
      for (let i = 2; used.has(top); i++) top = safeName(`${i}-${base.slice(-110)}`)
      used.add(top)
      const err = add(abs, top, st)
      if (err) return { error: err }
    }
    const bytes = writeTar(entries)
    return bytes.length > maxBytes ? { error: sendTooBig(bytes.length) } : { bytes }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** Shared client for `POST /api/upload` (local board or node door). */
export async function postUpload(
  doFetch: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  name: string,
  body: Uint8Array,
  extra: Record<string, string> = {},
  ms = 60_000,
): Promise<{ ok: true; path: string; paths?: string[]; incoming?: true } | { ok: false; error: string }> {
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'x-board': '1',
        'x-filename': encodeURIComponent(name),
        'content-type': 'application/octet-stream',
        ...extra,
      },
      body: Buffer.concat([body]),
      signal: AbortSignal.timeout(ms),
    })
    const ans = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (res.ok && ans?.ok === true && typeof ans.path === 'string') {
      const paths =
        Array.isArray(ans.paths) && ans.paths.every((x): x is string => typeof x === 'string') ? ans.paths : undefined
      return {
        ok: true,
        path: ans.path,
        ...(paths && { paths }),
        ...(ans.incoming === true && { incoming: true as const }),
      }
    }
    return { ok: false, error: (typeof ans?.error === 'string' && ans.error) || `HTTP ${res.status}` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// Re-upload by digest on each attempt. A cached path alone cannot say whether a node
// still has the file or whether the session is now on another computer.
export async function pushAttachments(
  files: string[],
  fetchNode: Parameters<typeof postUpload>[0],
  url = '/api/upload',
): Promise<string[]> {
  const paths: string[] = []
  for (const file of files) {
    const bytes = readUpload(file)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const sent = await postUpload(fetchNode, url, basename(file), bytes, { 'x-sha256': sha })
    if (!sent.ok) throw new Error('attachment unavailable')
    paths.push(sent.path)
  }
  return paths
}
