// The board's side of the new wake (#119): the sleeping sessions without ever waiting on it (call
// 10, safeguard 14), whether it answers now, and, with wake off, the sleepers its session file still
// has (call 28). The session file is only read here: the wake process is its one writer. Wake and
// sleep go to wake's API as they go to herdr-wake's (integrations/herdr-wake.ts), never to the
// separate plugin's router should it still hold the port.
import { readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { LocalFetch } from '../adapters/local-key.ts'
import { knobMs } from '../adapters/pacing.ts'
import {
  isToForget,
  peekAgySleepers,
  peekPiSleepers,
  peekWakeForget,
  peekWakeSessions,
} from '../adapters/wake-files.ts'
import { t } from '../core/lang.ts'
import { createHerdrWake, type SleepingSession, type SleepProvider } from './herdr-wake.ts'

/**
 * down: nothing listens (ECONNREFUSED), wake is off, or another program answers (the separate
 * herdr-wake plugin's router too); slow: it took the connection but did not answer in time.
 */
export type Reach = 'up' | 'down' | 'slow'

export interface BoardWake extends SleepProvider {
  /** Whether the board's wake answers now (GET /alive, 2 s); the separate plugin's router left on its port does not count. */
  reach(): Promise<Reach>
  /** What wake can hold (GET /alive, adapters/wake-api.ts WAKE_HOLD_LEVEL; 1 when it does not say), or null when it does not answer. */
  holdLevel(): Promise<number | null>
  /**
   * A sleeper moved to another profile (#250, `board move`): its entry in wake names `dir` from now
   * on (POST /profile). A wake started before `board move` existed has no such path: it says so.
   */
  moveProfile(session: string, dir: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * A session moved to another agent in its pane (#1117, `board switch`): wake holds the pane for
   * it (POST /hold), or lets go of it with `release`. A wake started before board switch existed
   * has no such path: `old` says so. `renew`: a hold the move has taken already, taken again (#1129);
   * refused for a session wake keeps no more (#1181).
   */
  hold(pane: string, session: string, release?: boolean, renew?: boolean): Promise<WakeCall>
  /** The move done (#1117): wake lets go of the pane and forgets the old session `from` (POST /moved). */
  moved(pane: string, from: string): Promise<WakeCall>
  readonly mode: 'new'
}

/**
 * wake's answer to /hold and /moved. released: whether a release let go of a hold (false: there was
 * none). old: a wake older than the path. timeout: sent, and not answered in time, so wake may have
 * done it.
 */
export type WakeCall = { ok: true; released?: boolean } | { ok: false; error: string; old?: true; timeout?: true }

/** The background question is asked again this long after the last one started. */
const ASK_EVERY_MS = 5000
/** How long wake has to answer. */
const ANSWER_MS = 2000
/** ANSWER_MS; BOARD_WAKE_ANSWER_MS in a test of a wake that stays slow, which needs the board to give up, not the 2 s. */
const answerMs = (): number => knobMs('BOARD_WAKE_ANSWER_MS', ANSWER_MS)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** The port of wake's url, for what the board says. */
const portOf = (url: string): string => {
  try {
    return new URL(url).port
  } catch {
    return url
  }
}
/** What a wake started before board switch (#1117) existed answers /hold and /moved with. */
const OLD_WAKE = 'wake started before board switch existed: restart it (Settings → Sleep and wake)'

/** A fetch that gave up waiting (AbortSignal.timeout), as opposed to one that could not connect. */
const isTimeout = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'name' in err && (err.name === 'TimeoutError' || err.name === 'AbortError')

/**
 * The sessions asleep in wake's session file, as GET /sleeping lists them, each marked fromFile;
 * the board checks their panes. One whose pane wake closed (#204) has none ('') and its folder and
 * workspace's label from the file. Then pi's, from `wake-pi.json` beside it (#178), with the pane
 * they slept in: the board checks whether it is still theirs.
 */
function fileSleepers(sessionsFile: string): SleepingSession[] {
  const dir = dirname(sessionsFile)
  let present: Set<string>
  try {
    present = new Set(readdirSync(dir))
  } catch {
    return []
  }
  const list: SleepingSession[] = []
  // A moved sleeper's old session wake has still to forget (#1172) is no sleeper of the board's either.
  const asked = present.has('wake-forget.json') ? peekWakeForget(join(dir, 'wake-forget.json')) : new Map()
  if (present.has(basename(sessionsFile))) {
    for (const [pane, s] of Object.entries(peekWakeSessions(sessionsFile))) {
      if (!s.slept_at || isToForget(asked, s.session, s.slept_at)) continue
      list.push({
        name: s.name || s.title || '',
        pane: s.freed ? '' : pane,
        session: s.session,
        workspace: s.freed?.workspaceLabel ?? '',
        ...((s.freed || s.cwd) && { cwd: s.cwd ?? '' }),
        slept_at: new Date(s.slept_at).toISOString(),
        exited: !!s.exited,
        ...(s.profileDir && { profile: { dir: s.profileDir, ...(s.profile && { id: s.profile }) } }),
        fromFile: true,
      })
    }
  }
  if (present.has('wake-pi.json')) {
    for (const s of Object.values(peekPiSleepers(join(dir, 'wake-pi.json'))))
      list.push({
        name: s.name,
        pane: s.pane,
        session: s.session,
        workspace: s.workspaceLabel ?? '',
        slept_at: new Date(s.slept_at).toISOString(),
        exited: false,
        agent: 'pi',
        cwd: s.cwd,
        fromFile: true,
      })
  }
  for (const agent of ['agy', 'codex'] as const) {
    const file = `wake-${agent}.json`
    if (!present.has(file)) continue
    for (const s of Object.values(peekAgySleepers(join(dir, file)))) {
      if (isToForget(asked, s.session, s.slept_at)) continue
      list.push({
        name: s.name,
        pane: s.pane,
        session: s.session,
        workspace: s.workspaceLabel ?? '',
        slept_at: new Date(s.slept_at).toISOString(),
        exited: false,
        agent,
        cwd: s.cwd,
        fromFile: true,
      })
    }
  }
  return list
}

/**
 * Call 10, safeguard 14: sleepers() gives the last list at once and asks again in the background
 * (every 5 s, 2 s timeout); while wake does not answer, or is off, the list is wake's session
 * file's (read only), each entry `fromFile: true`. The first call, with no answer yet, gives the
 * file's list too, so a one-shot command (`board list`) sees the sleepers.
 */
export function createBoardWake(o: {
  url: string
  sessionsFile: string
  fetch?: LocalFetch
  now?: () => number
}): BoardWake {
  const fetchFn = o.fetch ?? fetch
  const now = o.now ?? Date.now
  /** wake's last list, while its last answer was one. */
  let answer: SleepingSession[] | null = null
  let askedAt = Number.NEGATIVE_INFINITY
  let asking = false

  const ask = async (): Promise<void> => {
    asking = true
    askedAt = now()
    try {
      // pi's sleepers too (#178); a wake without them answers /sleeping as before.
      const res = await fetchFn(`${o.url}/sleeping?agents=all`, { signal: AbortSignal.timeout(answerMs()) })
      const list: unknown = res.ok ? await res.json() : null
      answer = Array.isArray(list) ? list.filter(isObject) : null
    } catch {
      answer = null
    } finally {
      asking = false
    }
  }
  // The answers' own wake and sleep (POST /wake, /sleep { target: pane }), as herdr-wake's, their
  // texts naming the board's wake.
  const api = createHerdrWake(o.url, fetchFn, now, 'wake')
  /**
   * The board's wake's answer to GET /alive (`{ pid, hold }`, never waiting on herdr, unlike its
   * /status), or how it did not; the separate plugin's router left on the port has no /alive and is
   * `down`.
   */
  async function alive(): Promise<Record<string, unknown> | 'down' | 'slow'> {
    try {
      const res = await fetchFn(`${o.url}/alive`, { signal: AbortSignal.timeout(answerMs()) })
      const body: unknown = res.ok ? await res.json() : await res.body?.cancel()
      return isObject(body) && typeof body.pid === 'number' ? body : 'down'
    } catch (err) {
      return isTimeout(err) ? 'slow' : 'down'
    }
  }
  async function reach(): Promise<Reach> {
    const a = await alive()
    return typeof a === 'string' ? a : 'up'
  }

  /**
   * POST `body` to wake's `path` (#1117): its answer, or why there is none; 404 is a wake older
   * than the path. Only to the board's wake, as sleep: the separate plugin's router left on the port
   * would answer 404 too, and that is no wake to restart.
   */
  async function call(path: string, body: Record<string, unknown>): Promise<WakeCall> {
    if ((await reach()) !== 'up') return { ok: false, error: t('err.wakeNoAnswer', { port: portOf(o.url) }) }
    try {
      const res = await fetchFn(`${o.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(answerMs()),
      })
      if (res.status === 404) {
        await res.body?.cancel()
        return { ok: false, error: OLD_WAKE, old: true }
      }
      const answer: unknown = await res.json()
      if (isObject(answer) && answer.ok === true)
        return { ok: true, ...(typeof answer.released === 'boolean' && { released: answer.released }) }
      return {
        ok: false,
        error: isObject(answer) && typeof answer.error === 'string' ? answer.error : `HTTP ${res.status}`,
      }
    } catch (err) {
      if (isTimeout(err)) return { ok: false, error: `wake did not answer ${path} in time`, timeout: true }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  return {
    mode: 'new',
    async sleepers() {
      if (!asking && now() - askedAt >= ASK_EVERY_MS) void ask()
      return answer ?? fileSleepers(o.sessionsFile)
    },
    forget() {
      askedAt = Number.NEGATIVE_INFINITY
    },
    wake: item => api.wake(item),
    // Only to the board's wake: the separate plugin's router, left on the port, would put it to
    // sleep in its own list, to be woken in the pane's profile.
    async sleep(item) {
      if ((await reach()) !== 'up') return { ok: false, error: t('err.wakeNoAnswer', { port: portOf(o.url) }) }
      return api.sleep(item)
    },
    reach,
    async holdLevel() {
      const a = await alive()
      return typeof a === 'string' ? null : typeof a.hold === 'number' ? a.hold : 1
    },
    async hold(pane, session, release, renew) {
      const answer = await call('/hold', {
        pane,
        session,
        ...(release && { release: true }),
        ...(renew && { renew: true }),
      })
      // A hold wake may have taken though its answer did not come: let go of it, as the move does not
      // go on. Not a renewal: that would let go of the hold the move still has.
      if (!release && !renew && !answer.ok && answer.timeout) await call('/hold', { pane, session, release: true })
      return answer
    },
    moved: (pane, from) => call('/moved', { pane, from }),
    async moveProfile(session, dir) {
      try {
        const res = await fetchFn(`${o.url}/profile`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session, dir }),
          signal: AbortSignal.timeout(answerMs()),
        })
        if (res.status === 404) {
          await res.body?.cancel()
          return { ok: false, error: 'wake started before board move existed: restart it (Settings → Sleep and wake)' }
        }
        const body: unknown = await res.json()
        if (isObject(body) && body.ok === true) return { ok: true }
        return {
          ok: false,
          error: isObject(body) && typeof body.error === 'string' ? body.error : `HTTP ${res.status}`,
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

// One per url and file for the whole process, as sharedHerdrWake: the list the model reads is the
// one the server and the scheduler forget after a wake or a sleep. `keyed`: the fetch that sends
// the board's local key, on the board's own server (adapters/local-key.ts); a PC's has none.
const shared = new Map<string, BoardWake>()

export function sharedBoardWake(url: string, sessionsFile: string, keyed?: LocalFetch): BoardWake {
  const key = JSON.stringify([url, sessionsFile, !!keyed])
  const known = shared.get(key)
  if (known) return known
  const created = createBoardWake({ url, sessionsFile, ...(keyed && { fetch: keyed }) })
  shared.set(key, created)
  return created
}

/** Call 28 with wake off: the old provider's list, completed by the file's sleepers (marked fromFile) it does not already have. */
export function withFileSleepers(provider: SleepProvider, sessionsFile: string): SleepProvider {
  return {
    async sleepers() {
      const list = await provider.sleepers()
      const listed = new Set(list.map(s => s.session))
      return [...list, ...fileSleepers(sessionsFile).filter(s => !listed.has(s.session))]
    },
    ...(provider.sleepersOk && { sleepersOk: () => provider.sleepersOk?.() ?? true }),
    forget: () => provider.forget(),
    wake: item => provider.wake(item),
    sleep: item => provider.sleep(item),
  }
}

const completed = new Map<string, { provider: SleepProvider; wrapped: SleepProvider }>()

/** withFileSleepers, one per old provider and file for the whole process. */
export function sharedFileSleepers(provider: SleepProvider, sessionsFile: string): SleepProvider {
  const known = completed.get(sessionsFile)
  if (known?.provider === provider) return known.wrapped
  const wrapped = withFileSleepers(provider, sessionsFile)
  completed.set(sessionsFile, { provider, wrapped })
  return wrapped
}
