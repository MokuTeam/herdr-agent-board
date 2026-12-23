// What the board asks MokuTab to do for NetSuite session sharing (#1343, design 6.2): `whoami`, who is
// signed in to an account in a profile, and `logout`, sign out and show the old cookies are refused.
// A profile polls its jobs every 5 s and posts each result once. In memory only: a restart loses the
// jobs, and a lost job counts as no answer. MokuTab takes `deadline_ms` as the time from receipt.
import { isNsFp, type NsWhere, nsAccount, nsUser } from '../core/ns-sessions.ts'
import { isNsId } from '../core/ns-share.ts'

export interface NsWhoami {
  user: string
  fp: string
}
export interface NsErased {
  erased: 'yes' | 'no' | 'unknown' | 'not_written'
  takeIds: string[]
}
export interface NsLogout {
  logout: 'confirmed' | 'failed' | 'unknown'
}

export type NsJob =
  | { id: string; type: 'whoami'; account: string; deadline_ms: number }
  | { id: string; type: 'erase'; account: string; grant_id: string; deadline_ms: number }
  | { id: string; type: 'logout'; account: string; user: string; fp: string; gen: number; deadline_ms: number }

/** How long MokuTab has for a `whoami` before the take is refused. */
export const NS_WHOAMI_MS = 10_000
/** A sign-out waits for a closed Chrome: the job is offered until answered, this is what MokuTab is told. */
export const NS_LOGOUT_MS = 60_000
/** The words of `X-NS-Store-Caps` a job needs. */
const CAP: Record<NsJob['type'], string> = { whoami: 'whoami', logout: 'logout-confirm', erase: 'erase' }

export interface NsJobsDeps {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  randomId(): string
}

interface Waiting {
  where: NsWhere
  job: NsJob
  /** When a `whoami` is given up; 0 for a logout, which waits. */
  until: number
  timer: unknown
  done(body: Record<string, unknown> | null): void
}

const same = (a: NsWhere, b: NsWhere): boolean => a.machine === b.machine && a.profile === b.profile

export function createNsJobs(d: NsJobsDeps) {
  const waiting = new Map<string, Waiting>()

  const add = (where: NsWhere, job: NsJob, until: number, done: Waiting['done']): void => {
    const w: Waiting = { where, job, until, timer: undefined, done }
    if (until)
      w.timer = d.setTimeout(() => {
        waiting.delete(job.id)
        done(null)
      }, until - d.now())
    waiting.set(job.id, w)
  }

  return {
    /** Who the profile's browser is signed in to `account` as; null on no answer, an error or an unknown user. */
    whoami(where: NsWhere, account: string): Promise<NsWhoami | null> {
      return new Promise(resolve => {
        const job: NsJob = { id: d.randomId(), type: 'whoami', account, deadline_ms: NS_WHOAMI_MS }
        add(where, job, d.now() + NS_WHOAMI_MS, body => {
          const user = nsUser(body?.user)
          const fp = body?.fp
          resolve(
            body && !body.error && nsAccount(body.account) === account && user && isNsFp(fp) ? { user, fp } : null,
          )
        })
      })
    },

    /** A sign-out with the check of the old copy; it waits until the profile takes and answers it. */
    logout(where: NsWhere, what: { account: string; user: string; fp: string; gen: number }): Promise<NsLogout> {
      return new Promise(resolve => {
        const job: NsJob = { id: d.randomId(), type: 'logout', ...what, deadline_ms: NS_LOGOUT_MS }
        add(where, job, 0, body => {
          const r = body?.logout
          resolve({ logout: r === 'confirmed' || r === 'failed' ? r : 'unknown' })
        })
      })
    },

    /**
     * Erase the account's cookies in a profile (2.5). It waits, as a logout does, until the profile
     * answers. `yes` only with the take ids MokuTab's note lists: without them nothing is closed.
     * Null when the board stops first: nothing was asked of anyone, so nothing is reported.
     */
    erase(where: NsWhere, account: string, grantId: string): Promise<NsErased | null> {
      return new Promise(resolve => {
        const job: NsJob = {
          id: d.randomId(),
          type: 'erase',
          account,
          grant_id: grantId,
          deadline_ms: NS_LOGOUT_MS,
        }
        add(where, job, 0, body => {
          if (!body) return resolve(null)
          // An answer about another grant's session says nothing of this one.
          if (typeof body?.grant_id === 'string' && body.grant_id !== grantId)
            return resolve({ erased: 'unknown', takeIds: [] })
          const e = body?.erased
          if (e === 'not_written') return resolve({ erased: e, takeIds: [] })
          const ids = body?.take_ids
          const takeIds = Array.isArray(ids) && ids.every(isNsId) ? (ids as string[]) : []
          resolve({ erased: e === 'yes' && takeIds.length ? 'yes' : e === 'no' ? 'no' : 'unknown', takeIds })
        })
      })
    },

    /** The jobs of a profile whose MokuTab says it can do them. */
    pending(where: NsWhere, caps: readonly string[]): NsJob[] {
      return [...waiting.values()].filter(w => same(w.where, where) && caps.includes(CAP[w.job.type])).map(w => w.job)
    },

    /** The grant of an erase job still waited for. */
    grantOf(id: unknown): string | null {
      const job = typeof id === 'string' ? waiting.get(id)?.job : undefined
      return job?.type === 'erase' ? job.grant_id : null
    },

    /** A result for a job of this profile; false when there is none such (answered, expired, another's). */
    result(where: NsWhere, body: Record<string, unknown>): boolean {
      const id = typeof body.id === 'string' ? body.id : ''
      const w = waiting.get(id)
      if (!w || !same(w.where, where) || body.type !== w.job.type) return false
      waiting.delete(id)
      if (w.timer !== undefined) d.clearTimeout(w.timer)
      w.done(body)
      return true
    },

    /** The board stops: nothing is waited for. */
    stop(): void {
      for (const w of waiting.values()) {
        if (w.timer !== undefined) d.clearTimeout(w.timer)
        w.done(null)
      }
      waiting.clear()
    },
  }
}

export type NsJobs = ReturnType<typeof createNsJobs>
