// NetSuite session sharing put together (#1343): the jobs MokuTab polls, the owner's and the taker's
// side, and the Team transport between them. Off until the board declares `ns` (the last pull request
// turns it on with the passkey and the page). Off means no new grant and no new take: what is lent or
// borrowed already ends as usual, by its term, a revoke or a return.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readNsShareSettings } from '../adapters/ns-share-settings.ts'
import { type NsState, nsBorrowBans, readNsState } from '../adapters/ns-share-store.ts'
import { nsShareFile } from '../adapters/paths.ts'
import type { NsStore, NsWhere } from '../core/ns-sessions.ts'
import { type NsMsg, nsReleased } from '../core/ns-share.ts'
import { createNsJobs } from './ns-jobs.ts'
import { createNsOwner } from './ns-owner.ts'
import { createNsTaker } from './ns-taker.ts'
import type { TeamService } from './team-hub.ts'

/** What a profile's MokuTab said it can do is believed this long after its last poll, including idle profiles. */
export const NS_CAPS_MS = 90_000
/** How often terms, dead sessions and what is over are looked at. */
export const NS_TICK_MS = 60_000

export interface NsShareDeps {
  store: NsStore
  /** The Team service, made after this: asked for when needed. */
  team(): Pick<TeamService, 'nsMe' | 'nsPeers' | 'sendNs' | 'putNsBlob' | 'getNsBlob'> | null
  /** Team and "Confirm with a passkey" are on: what a new grant or take needs. */
  enabled(): boolean
  /** Whether this board takes part at all (not a node); else nothing runs, whatever is on disk. */
  usable?: () => boolean
  now?: () => number
  log(line: string): void
}

/** Something lent, borrowed or under way, which has to end as usual with sharing off too. */
const open = (s: NsState, t: number): boolean =>
  Object.values(s.grants).some(g => g.status === 'open' && g.expiresAt > t) ||
  Object.values(s.leases).some(l => !nsReleased(l)) ||
  Object.values(s.borrows).some(b => b.clearedAt === null) ||
  Object.values(s.offers).some(o => o.awaiting !== null)

const id = (): string => randomBytes(16).toString('base64url')

export function createNsShare(d: NsShareDeps) {
  const now = d.now ?? Date.now
  const later = (fn: () => void, ms: number) => setTimeout(fn, ms)
  const cancel = (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)
  const jobs = createNsJobs({ now, setTimeout: later, clearTimeout: cancel, randomId: id })
  const me = () => d.team()?.nsMe() ?? null
  const peers = () => d.team()?.nsPeers() ?? []
  const send = async (to: { peer: string }, msg: NsMsg): Promise<boolean> =>
    (await d.team()?.sendNs(to.peer, msg)) ?? false

  /** The last caps of each profile, and when. */
  const seen = new Map<string, { caps: readonly string[]; at: number }>()
  const keyOf = (w: NsWhere): string => `${w.machine}\0${w.profile}`
  const capsOf = (w: NsWhere): readonly string[] => {
    const s = seen.get(keyOf(w))
    return s && now() - s.at <= NS_CAPS_MS ? s.caps : []
  }

  const usable = d.usable ?? (() => true)
  /** New grants and takes: the owner's own switch, off until turned on, and what it needs. */
  const on = (): boolean => usable() && d.enabled() && readNsShareSettings()?.enabled === true
  /** Messages, erase jobs and the pages of MokuTab: while on, or while something is still to end. */
  const live = (): boolean => {
    if (on()) return true
    if (!usable()) return false
    try {
      return open(readNsState(), now())
    } catch {
      // A state that does not read may hold anything: said, not hidden.
      return true
    }
  }

  const owner = createNsOwner({
    open: on,
    store: d.store,
    jobs,
    me: () => me(),
    peers,
    send,
    putBlob: async (to, blob, hash, ttlS) => (await d.team()?.putNsBlob(blob, hash, to.peer, ttlS)) ?? null,
    now,
    randomId: id,
    log: d.log,
  })
  const taker = createNsTaker({
    jobs,
    me: () => me(),
    peers,
    send,
    getBlob: async (blob, hash) => (await d.team()?.getNsBlob(blob, hash)) ?? null,
    capsOf,
    now,
    randomId: id,
    setTimeout: later,
    clearTimeout: cancel,
    log: d.log,
  })

  let timer: ReturnType<typeof setInterval> | undefined
  const tick = (): void => {
    // With nothing ever shared there is nothing to look at, and nothing is written.
    if (!usable() || !existsSync(nsShareFile())) return
    void owner.tick().catch(e => d.log(`ns: ${e instanceof Error ? e.message : String(e)}`))
    try {
      taker.tick()
    } catch (e) {
      d.log(`ns: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const failed = (e: unknown) => d.log(`ns: ${e instanceof Error ? e.message : String(e)}`)

  return {
    jobs,
    owner,
    taker,
    on,
    enabled: live,
    /** What turning it on needs is there; says nothing of the owner's own switch. */
    available: (): boolean => usable() && d.enabled(),
    capsOf,
    /** The profiles a take can go to: their MokuTab polled lately and can import and erase. */
    profiles: (): NsWhere[] =>
      [...seen].flatMap(([key, v]) => {
        const [machine = '', profile = ''] = key.split('\0')
        const can = now() - v.at <= NS_CAPS_MS && v.caps.includes('erase') && v.caps.includes('import')
        return can ? [{ machine, profile }] : []
      }),
    /** A poll of a profile's MokuTab, with what it says it can do. */
    seen(where: NsWhere, caps: readonly string[]): void {
      seen.set(keyOf(where), { caps, at: now() })
    },
    /** The publish ban of what this board borrowed (4.4); it holds while off too. */
    borrowed: (account: string, user: string | null): boolean => nsBorrowBans(account, user, now()),
    /** A message of a trusted peer: each side takes what is its own. */
    onMessage(from: string, msg: NsMsg): void {
      // A grant is new business; the rest ends what there is.
      if (!usable() || (!on() && (msg.t === 'grant' || !existsSync(nsShareFile())))) return
      void owner.onMessage(from, msg).catch(failed)
      void taker.onMessage(from, msg).catch(failed)
    },
    onOnline(from: string): void {
      // Not gated on `live`: a return of B's is said again after its borrow is closed.
      if (!usable() || !existsSync(nsShareFile())) return
      void owner.peerOnline(from).catch(failed)
      void taker.peerOnline(from).catch(failed)
    },
    start(): void {
      timer ??= setInterval(tick, NS_TICK_MS)
    },
    stop(): void {
      clearInterval(timer)
      timer = undefined
      jobs.stop()
    },
  }
}

export type NsShare = ReturnType<typeof createNsShare>
