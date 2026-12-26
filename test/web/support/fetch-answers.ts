// The board's answers to the page's fetches in a test, as test/web/profiles-panel.test.tsx has
// them: the replies given in turn, every call kept, and what each POST sent read back. A test file
// that uses them puts fetch back after each test: `afterEach(restoreFetch)`.
import { spyOn } from 'bun:test'

export type Call = { url: string; init: RequestInit | undefined }

/** One answer: its status, its JSON body and its headers, if any; an Error: no connection (fetch rejects with it). */
export type Answer = [status: number, body: unknown, headers?: Record<string, string>] | Error

let restore: (() => void) | undefined

/** The page's own fetch again. */
export function restoreFetch(): void {
  restore?.()
  restore = undefined
}

/** The server's answers to the page's fetches, in turn (then 200 `{ ok: true }`); the calls kept. */
export function answers(...replies: Answer[]): Call[] {
  return answering(replies, () => null)
}

/**
 * As `answers`, and the folder field's POST /api/fs/dirs answered by a machine with the folders in
 * `there`: one named there, however it is typed (case, separators, a trailing one), is a folder, as
 * the server resolves it (its value); any other is not there. Those calls are not kept.
 */
export function answersWithFolders(there: Record<string, string>, ...replies: Answer[]): Call[] {
  const key = (path: unknown) =>
    String(path)
      .replace(/[\\/]+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase()
  const known = new Map(Object.entries(there).map(([typed, path]) => [key(typed), path]))
  return answering(replies, (url, init) => {
    if (url !== '/api/fs/dirs') return null
    const path = known.get(key((JSON.parse(String(init?.body ?? '{}')) as { path?: unknown }).path))
    const sep = path?.includes('\\') ? '\\' : '/'
    return path ? { path, exists: true, dir: true, entries: [], sep } : { exists: false }
  })
}

/** The fake fetch: `own` answers a call itself (any JSON but null) and does not keep it; the rest in turn. */
function answering(replies: Answer[], own: (url: string, init: RequestInit | undefined) => unknown): Call[] {
  restoreFetch()
  const calls: Call[] = []
  const fake = async (url: string | URL | Request, init?: RequestInit) => {
    const mine = own(String(url), init)
    if (mine !== null) return new Response(JSON.stringify(mine))
    calls.push({ url: String(url), init })
    const reply = replies.shift() ?? [200, { ok: true }]
    if (reply instanceof Error) throw reply
    const [status, body, headers] = reply
    return new Response(JSON.stringify(body), { status, ...(headers && { headers }) })
  }
  const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fake, { preconnect: fetch.preconnect }))
  restore = () => spy.mockRestore()
  return calls
}

/** What went to the board: the path, the method, the X-Board header and the body (none for a GET). */
export const sent = (calls: Call[]) =>
  calls.map(c => [
    c.url,
    c.init?.method,
    (c.init?.headers as Record<string, string> | undefined)?.['x-board'],
    c.init?.body === undefined ? undefined : JSON.parse(String(c.init.body)),
  ])
