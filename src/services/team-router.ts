// Agents of different boards talking through the team hub (#216): what a session's post may do
// without a person, and which session hears of what comes in. It sits beside the hub client
// (team-hub.ts), which stays without Deps: this file reaches sessions only through the schedule
// (the path `board remind` takes, which wakes a sleeping session and waits out a dialog or the
// owner's unsent text), and only with a notice the board writes itself. A peer's text is never in
// it: the session reads that with `board team thread`, as a command's output.
//
// Everything here is off until the owner turns Agents on for a peer (or the team) in
// team-agents.json, and the global off (the panel's, or config.json's `team.agents: false`) wins.
// Off, an agent's post becomes a draft, as before #216, and nothing that comes in reaches a session.

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { archivedFiles, isArchived } from '../adapters/archive-store.ts'
import { readCard } from '../adapters/cards.ts'
import { ownerServices, savedOwnerServiceKeys, savedServiceKeys } from '../adapters/owner-services.ts'
import { configDir, stateDir, uploadsDir } from '../adapters/paths.ts'
import { addEntry, listEntries, updateEntry } from '../adapters/schedule-store.ts'
import { peekReads } from '../adapters/team-reads.ts'
import {
  audit,
  changeAgents,
  changeDirectoryState,
  changeOutbox,
  type Draft,
  type InboxItem,
  type OutboxItem,
  readAgents,
  readAllInbox,
  readAllOutbox,
  readDirectoryState,
  readDrafts,
  readThreads,
  type SessionRef,
} from '../adapters/team-store.ts'
import { categoryInfo } from '../core/categories.ts'
import { parseNodeKey, resolveBoardKey } from '../core/nodes.ts'
import { isOwnerServiceKey } from '../core/owner-services.ts'
import {
  DEFAULT_MAX_FILE_BYTES,
  GENERAL,
  isPeerId,
  MAX_TEXT,
  REACTION_OPS,
  type ReactionOp,
  type WorkPost,
} from '../core/team.ts'
import {
  type AgentLimits,
  addressedText,
  agentLimits,
  fileScanText,
  laneHit,
  loopFor,
  loopRun,
  noticeText,
  pausedText,
  plainWords,
  safeName,
  secretHit,
  sharesAnyLane,
  sharesLane,
  splitKey,
  TEAM,
  threadKey,
  threadRef,
  unreachableText,
} from '../core/team-agents.ts'
import {
  addressesIn,
  assignHandles,
  directoryFor,
  type HandleSession,
  mentionWord,
  numbered,
  type OwnAddress,
  type ReachWorld,
  reach,
  sharesHandleLane,
  shortMention,
  withoutAddresses,
} from '../core/team-directory.ts'
import { validEmoji } from '../core/team-reactions.ts'
import { isServiceKey } from '../core/team-services.ts'
import type { Reads } from '../core/team-unread.ts'
import type { DirectoryEntry } from '../core/team-wire.ts'
import type { Config } from '../core/types.ts'
import type { InboundEvent, PostResult, PostTarget, ReactResult, TeamService, ThreadView } from './team-hub.ts'

/** A session as the router needs it: its card key, name and lane. */
export interface RouterItem {
  key: string
  name?: string
  /** The name the board gave the card when it has none of its own. */
  autoName?: string
  category: string
  /** The owner's service agent (#819): no pane to type a notice into; it waits for its threads through the MCP. */
  service?: true
}

/** A notice in the schedule: what the router reads back and changes. */
export interface NoticeEntry {
  id: string
  key: string
  teamThread?: unknown
  teamCount?: unknown
  claim?: unknown
  /** When it goes out. */
  next?: number
}

export interface NoticeSchedule {
  list(): NoticeEntry[]
  add(entry: { key: string; name?: string; text: string; next: number; teamThread: string; teamCount: number }): void
  /** Changes a pending notice's text and count, and when it goes with `next`; false when it is gone or on its way. */
  update(id: string, text: string, count: number, next?: number): boolean
}

export type AgentPostResult =
  | (Extract<PostResult, { ok: true }> & { sent: true })
  | { ok: true; sent: false; draft: string; reason: string; detail?: string }
  | { ok: false; error: string; detail?: string }

/**
 * An agent's file read once, whole (#415): its bytes, which the secret check reads and the post
 * sends; nothing reads the path again for the post. `file` when it is no regular file, cannot be
 * read or changed size while it was read; `file_big` past `max`.
 */
export function readAgentFile(
  path: string,
  max: number,
): { ok: true; bytes: Uint8Array } | { ok: false; error: 'file' | 'file_big' } {
  let fd: number | undefined
  try {
    // Without blocking on what is no file (a FIFO would hold the board until a writer came), and only a file.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, error: 'file' }
    if (st.size > max) return { ok: false, error: 'file_big' }
    // One byte more than it said: a file that grew meanwhile is caught, not cut short.
    const buf = Buffer.alloc(st.size + 1)
    let n = 0
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, n)
      if (got === 0) break
      n += got
    }
    if (n !== st.size) return { ok: false, error: 'file' }
    return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, n) }
  } catch {
    return { ok: false, error: 'file' }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** A file's size now, for the echo check; undefined when it cannot be read (the read refuses it then). */
function sizeOf(path: string): number | undefined {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}

/** A path as compared: its real one (links and junctions followed), in one case on Windows. */
function realOf(path: string): string | null {
  try {
    const real = realpathSync.native(path)
    return process.platform === 'win32' ? real.toLowerCase() : real
  } catch {
    return null
  }
}

/**
 * Whether a file is the board's own (#415): in its state or config folder, where its keys, its
 * settings and its logs are. What came in (the uploads) and a shared thread's files are not: an
 * agent passes those on.
 */
export function boardOwnFile(path: string): boolean {
  const file = realOf(path)
  if (!file) return false
  const inside = (dir: string): boolean => {
    const d = realOf(dir)
    return !!d && (file === d || file.startsWith(d.endsWith(sep) ? d : d + sep))
  }
  if (inside(uploadsDir()) || inside(join(stateDir(), 'thread-files'))) return false
  // Files pulled from a node for a single uplink call live under nodes/<device>/uplink/<callId>/;
  // every other file under nodes/ (tokens, link keys, snapshots) remains off-limits.
  const nodesRoot = realOf(join(stateDir(), 'nodes'))
  if (nodesRoot) {
    const prefix = nodesRoot.endsWith(sep) ? nodesRoot : nodesRoot + sep
    if (file.startsWith(prefix) && /^[^/\\]+[/\\]uplink[/\\][^/\\]+[/\\]/.test(file.slice(prefix.length))) return false
  }
  return inside(stateDir()) || inside(configDir())
}

/** A session addressed by an unread message in a thread (#880), with the latest such message's id. */
export interface AddressedEntry {
  key: string
  message: string
  own?: true
}

export interface TeamRouter {
  /**
   * A session's post (`board team post | reply`): sent, held as a draft with the reason, or refused.
   * A file (#371) goes as its text does (#415): held only when the text would be, or when a
   * text-like file looks like it carries a secret.
   */
  agentPost(
    p: PostTarget & {
      text: string
      session: SessionRef
      claimed?: boolean
      file?: { path: string }
      /** A shared thread's entry (#394): it goes, or is held, as any post of the session's does. */
      work?: WorkPost
    },
  ): Promise<AgentPostResult>
  /** A session's reaction (`board team react`): allowed only where the session may post to that thread. */
  agentReact(p: {
    thread: string
    message: string
    emoji: string
    op: ReactionOp
    session: SessionRef
    claimed?: boolean
  }): Promise<ReactResult>
  /** The hub client kept a message: a notice for the session that handles its thread, or the listener. */
  inbound(e: InboundEvent): void
  ownerAddressed(thread: string, id: string, address: OwnAddress): void
  readOwnerAddresses(thread: string, session: SessionRef, ids: string[]): void
  /** Hands a thread to a session (a lane shared with the peer, or the listener), or back (null). */
  assign(key: string, session: SessionRef | null): { ok: true } | { ok: false; error: string }
  /**
   * A session makes itself the listener, or stops being it (`caller` with `session` null). It does
   * not take the place of another listener: the owner changes that in the switches.
   */
  listen(session: SessionRef | null, caller?: SessionRef): { ok: true } | { ok: false; error: string }
  /** What the board calls a session (its card's name), never what a caller said; null when it has none. */
  sessionName(key: string): string | null
  hasSession(key: string): boolean
  /** Resolves a session reference to the full board key (`@<node>:<key>` for node sessions). */
  resolveSession(session: SessionRef): SessionRef
  /** The directory a peer would get now (#832): every session a message from them could reach. */
  directoryFor(peer: string): DirectoryEntry[]
  /**
   * What the owner's panel shows (#832): each session with a handle that someone of `peers` can
   * reach now, its lane, and whom. Empty without a peer whose Agents are on: nothing is read then.
   */
  exposed(peers: string[]): {
    code: string
    alias?: string
    /** The alias was another session's address before (#1656): messages to it come here now. */
    former?: true
    session: { key: string; name: string }
    lane: string
    reaches: string[]
  }[]
  /**
   * The owner's word on a session's published alias (null: none). `taken` while another session
   * that is not archived has the word as its handle or alias (#1656); an archived one's handle
   * gets a number, so it does not come back to it.
   */
  publishAlias(key: string, name: string | null): { ok: true } | { ok: false; error: 'alias_taken' | 'alias_service' }
  /**
   * Sends each peer its directory where it changed (#832): to every peer with a session it can
   * reach, and once more to one that had a list before (an empty list takes it back). Nothing is
   * sent while no peer has Agents on and none ever got a list. Resolves how many went.
   */
  syncDirectory(): Promise<number>
  /** The lane_name drafts read again, after a lane's name was marked an everyday word (#1676). */
  recheckDrafts(): void
  /** Unread mentions and replies for a handler using wait. Direct handles go through addressedUnread. */
  handlerUnread(threads: ThreadView[]): Set<string>
  /**
   * Unread messages that addressed a live session by its handle (#880), by thread key: each
   * session whose handle still reaches it for the sender (Agents on, lane shared, not archived)
   * with the latest unread addressed message's id. Empty while Agents are off or nothing unread
   * carries `at`.
   */
  addressedUnread(reads?: Reads | null): Record<string, AddressedEntry[]>
}

interface Options {
  team: TeamService
  cfg: Pick<Config, 'team' | 'categories'>
  /** The board's sessions as it last saw them; no herdr call is made for this. */
  items: () => RouterItem[]
  schedule: NoticeSchedule
  now?: () => number
  log?: (line: string) => void
}

const HOUR = 3_600_000
/**
 * Whose switches rule a thread (#355): a channel's own entry, under its key, else its scope's (the
 * pair's peer, or the team for the team chat and its topics).
 */
export function switchesKey(scope: string, key: string | null): string {
  if (scope !== TEAM || !key) return scope
  const all = readThreads()
  return Object.hasOwn(all, key) && all[key]?.members ? key : scope
}

/** Notices waiting for one session at most; the schedule keeps 30 entries a session in all. */
export const MAX_PENDING_NOTICES = 10
const DAY = 24 * HOUR

const teamCfg = (cfg: Pick<Config, 'team'>): Record<string, unknown> =>
  typeof cfg.team === 'object' && cfg.team !== null ? (cfg.team as Record<string, unknown>) : {}

/** `make`, called at the first use and never again. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined
  return () => {
    made ??= { value: make() }
    return made.value
  }
}

export function createTeamRouter({ team, cfg, items, schedule, now = Date.now, log = () => {} }: Options): TeamRouter {
  const limits = (): AgentLimits => agentLimits(teamCfg(cfg).agentLimits)
  const globalOff = (off: boolean): boolean => off || teamCfg(cfg).agents === false
  /** When a notice last went to a session for a thread, so the next one waits its gap. */
  const lastNotice = new Map<string, number>()
  /** The words of the last addressed notice for a session and thread (#875), kept while it waits. */
  const namedNotice = new Map<string, (count: number) => string>()
  /** The directory look under way (#832): the next one waits for it. */
  let syncing: Promise<number> = Promise.resolve(0)
  /** In-memory reaction timestamps per session for hourly rate limiting (#687). */
  const recentReacts = new Map<string, number[]>()

  const laneOf = (key: string): string | null => items().find(i => i.key === key)?.category ?? null
  const shares = (peer: Parameters<typeof sharesLane>[0], key: string): boolean =>
    isOwnerServiceKey(key) ? sharesAnyLane(peer, cfg.categories) : sharesLane(peer, laneOf(key) ?? '')

  const resolveKey = (key: string, known = items()): string =>
    isOwnerServiceKey(key) ? key : resolveBoardKey(key, known)

  const resolveRef = (ref: SessionRef, known = items()): SessionRef => {
    const key = resolveKey(ref.key, known)
    return key === ref.key ? ref : { ...ref, key }
  }

  const resolveListener = (s: ReturnType<typeof readAgents>, known = items()): SessionRef | null => {
    if (!s.listener) return null
    const next = resolveRef(s.listener, known)
    if (next.key !== s.listener.key) {
      const prev = s.listener.key
      changeAgents(x => {
        if (x.listener?.key === prev) x.listener = { ...x.listener, key: next.key }
      })
      audit('listener', null, { session: next.key, upgraded: prev })
    }
    return next
  }

  /**
   * A service agent (#819) is what the board calls it, never what its call said: its card's name is
   * the one its posts carry ("anna's agent Juno"). Every other session is resolved to its full board
   * key (`@<node>:<key>` when on a node).
   */
  const asCalled = (session: SessionRef): SessionRef | null => {
    if (isOwnerServiceKey(session.key)) return ownerServices().find(s => s.key === session.key) ?? null
    const resolved = resolveRef(session)
    const item = items().find(i => i.key === resolved.key)
    return item?.service && item.name ? { key: resolved.key, name: item.name } : resolved
  }

  /**
   * What the handles reach (#832): the board's sessions now, none archived or being archived (the
   * archive's own records are read, not only the board's last look), their handles and the
   * switches. With `assign`, each session in a lane shared with someone who has Agents on gets its
   * handle, kept in team-directory.json from then on; without, only the handles there count.
   * In masters-only mode the live sessions still reserve their handles when hidden.
   */
  function world(s: ReturnType<typeof readAgents>, assign = false): ReachWorld {
    const archived = archivedFiles()
    const active = items().filter(i => !isArchived(archived, i.key))
    const services = active.some(i => isOwnerServiceKey(i.key)) ? ownerServices() : []
    const sessions = active.flatMap(i => {
      const session = { key: i.key, name: i.name || i.autoName || '', lane: i.category }
      if (!isOwnerServiceKey(i.key)) return [session]
      const service = services.find(s => s.key === i.key)
      return service ? [{ ...session, name: service.name, ownerServiceLanes: cfg.categories }] : []
    })
    const reachable = s.mastersOnly ? sessions.filter(i => readCard(i.key)?.teamMaster === true) : sessions
    const state = readDirectoryState()
    let handles = state.handles
    if (assign && !globalOff(s.off)) {
      const open = Object.entries(s.peers).filter(([p, sw]) => isPeerId(p) && sw?.on)
      // Every session on the board counts as there: one in a lane shared with nobody now keeps its handle.
      const next = assignHandles(
        reachable.filter(x => open.some(([, sw]) => sharesHandleLane(sw, x))),
        handles,
        new Set(sessions.map(x => x.key)),
        // A word that was an address before is nobody's to get as a handle; an alias is its session's.
        new Map([
          ...Object.keys(state.former ?? {}).map((word): [string, string] => [word, '']),
          ...Object.entries(state.aliases).map(([key, alias]): [string, string] => [alias.toLowerCase(), key]),
        ]),
      )
      if (JSON.stringify(next) !== JSON.stringify(handles)) {
        changeDirectoryState(d => {
          d.handles = next
        })
        handles = next
      }
    }
    const { aliases, took } = state
    return { handles, aliases, ...(took && { took }), off: globalOff(s.off), peers: s.peers, sessions: reachable }
  }

  /** A leading short address (#1656) this board has, or had, a word for; else null. */
  function shortOf(text: string, directory = readDirectoryState): ReturnType<typeof shortMention> {
    const m = shortMention(text)
    if (!m) return null
    const state = directory()
    const ours =
      Object.values(state.aliases).some(a => a.toLowerCase() === m.head) || Object.hasOwn(state.former ?? {}, m.head)
    // `@name.code` is a member's agent, even where the name was made an alias too.
    return ours && !(m.tail && isMember(m.head)) ? m : null
  }

  function isMember(word: string): boolean {
    const view = team.view()
    return [view?.me, ...(view?.roster ?? [])].some(
      p => !!p && (p.peer?.toLowerCase() === word || mentionWord(p.name ?? '').toLowerCase() === word),
    )
  }

  /**
   * The session an alias names (#1656): only when the word is one alias on every list this board
   * sees (its own and the peers') and no member's name, as publishedAliases takes one.
   */
  function byAlias(word: string, w: ReachWorld): HandleSession | null {
    const got = Object.values(readDirectoryState().got)
    if (isMember(word) || got.some(g => g.list.some(e => e.alias?.toLowerCase() === word))) return null
    const hits = w.sessions.filter(x => w.aliases?.[x.key]?.toLowerCase() === word)
    return hits.length === 1 ? (hits[0] as HandleSession) : null
  }

  const byHandle = (code: string, w: ReachWorld): HandleSession | undefined =>
    w.sessions.find(x => w.handles[x.key] === code)

  /**
   * Who a message addresses, and as what (#832, #1656). With `at` it is a handle, whoever has
   * it, else this board's alias of that word (the one that took it over). Without, a short address in the text, which in a channel
   * (`channel`: its key) its member may also use for a session the channel's own switches share.
   * The writer's own switches are on for either. Null: it addresses none.
   */
  function named(
    i: { at?: string | undefined; text?: string | undefined },
    from: string,
    w: () => ReachWorld,
    channel?: string,
  ): { word: string; hit: HandleSession | null } | null {
    /** `hit` when the writer may reach it: by their own switches, or in a channel of theirs by its. */
    const open = (hit: HandleSession | null | undefined, world: ReachWorld): HandleSession | null => {
      const own = world.peers[from]
      if (!hit || world.off || !own?.on) return null
      const ch = channel && readThreads()[channel]?.members?.includes(from) ? world.peers[channel] : undefined
      return sharesHandleLane(own, hit) || (!!ch?.on && sharesHandleLane(ch, hit)) ? hit : null
    }
    if (i.at) {
      const world = w()
      if (byHandle(i.at, world)) return { word: i.at, hit: reach(i.at, from, world) }
      // A handle no session has: the alias that took it, a peer's same word or name aside.
      const hits = world.sessions.filter(x => world.aliases?.[x.key]?.toLowerCase() === i.at)
      return { word: i.at, hit: hits.length === 1 ? open(hits[0], world) : null }
    }
    const m = shortOf(i.text ?? '')
    if (!m) return null
    const world = w()
    const space = byAlias(m.head, world)
    const hit = !space || !m.tail ? space : (byHandle(m.tail, world) ?? byAlias(m.tail, world))
    return { word: m.written, hit: open(hit, world) }
  }

  /**
   * Whether a channel's message is for `session`, which handles it (#1674): it has an address of this board or of
   * an agent of it anywhere in it, or answers what that session wrote. True when its text is not to be found.
   */
  function meantFor(session: string, said: InboxItem | undefined, look = meantLook()): boolean {
    if (said?.at || !said) return true
    if (addressesIn(said.text).some(a => look.words().has(a.who))) return true
    return !!said.replyTo && !!look.authors().get(said.replyTo)?.has(session)
  }

  /** What `meantFor` looks up, each file read at most once: one look serves a whole list of messages. */
  function meantLook() {
    const directory = once(readDirectoryState)
    return {
      directory,
      words: once(
        () =>
          new Set(
            [mentionWord(team.view()?.me.name ?? ''), ...Object.values(directory().aliases)].map(w => w.toLowerCase()),
          ),
      ),
      /** The sessions that wrote each post, by its id. */
      authors: once(() => {
        const known = items()
        const by = new Map<string, Set<string>>()
        for (const o of Object.values(readAllOutbox()).flat()) {
          if (!o.session) continue
          const id = o.post ?? o.msg.id
          const keys = by.get(id) ?? new Set<string>()
          by.set(id, keys.add(resolveRef(o.session, known).key))
        }
        return by
      }),
    }
  }

  function tellAddressed(
    session: SessionRef,
    thread: string,
    addr: Omit<Parameters<typeof addressedText>[0], 'count'>,
    t: number,
    known: RouterItem[],
  ) {
    // Service agents have no pane. They discover addressed threads through wait.
    if (!known.some(item => item.key === session.key && item.service))
      notify(session, thread, count => addressedText({ ...addr, count }), t, true)
  }

  /**
   * Who named a session in a team thread's message (#875): the sender of that line of `key`, when
   * its copy carried a handle that reaches this session for them now (Agents on for them, the lane
   * shared, not archived); else null.
   */
  function askedBy(key: string, line: string, session: string, s: ReturnType<typeof readAgents>): string | null {
    for (const [from, list] of Object.entries(readAllInbox())) {
      const i = list.find(x => x.id === line && x.thread === key)
      if (!i) continue
      return !i.held && named(i, from, () => world(s))?.hit?.key === session ? from : null
    }
    return null
  }

  /**
   * Whether everyone a team thread's posts reach may read what `fits` asks of their switches (#875):
   * the thread's own switches (the team's, or the channel's) are on and fit, or every member but
   * `asker` (the team's roster, or the channel's members) has Agents on and fits.
   */
  function everyoneShares(
    key: string,
    asker: string,
    fits: (sw: Parameters<typeof sharesLane>[0]) => boolean,
    s: ReturnType<typeof readAgents>,
  ): boolean {
    const own = s.peers[switchesKey(TEAM, key)]
    if (own?.on && fits(own)) return true
    const members = readThreads()[key]?.members
    return (team.view()?.roster ?? [])
      .filter(p => p.peer !== asker && (!members || members.includes(p.peer)))
      .every(p => !!s.peers[p.peer]?.on && fits(s.peers[p.peer]))
  }

  /**
   * `text` as the lane-name check reads it (#1653): without the addresses of this board's agents
   * that the recipients of the message already have. Those are `@Name.code`, `@alias` and
   * `@alias.agent` made of what the last directory sent to each of them lists (a pair's message has
   * one recipient, a team thread's every member, a channel's its members); those written in
   * `answered`, the message this one replies to, that are made of what was last sent to its writer;
   * and `arrived`, the short address that message came here by. A word nobody was sent and no
   * message arrived by stays, so no name can be probed.
   */
  function withoutPublished(
    text: string,
    to: string,
    members: readonly string[] | undefined,
    answered: { text: string | null; from?: string } | undefined,
    arrived: ReturnType<typeof shortMention>,
  ) {
    const view = team.view()
    const name = mentionWord(view?.me.name ?? '').toLowerCase()
    const peers =
      to === TEAM ? (view?.roster ?? []).map(p => p.peer).filter(p => !members || members.includes(p)) : [to]
    const { sent } = readDirectoryState()
    const listFor = (p: string): DirectoryEntry[] => (sent[p]?.state === 'expired' ? [] : (sent[p]?.list ?? []))
    /** Whether an address is made of what every one of `lists` has. */
    const listed = (lists: DirectoryEntry[][]): ((who: string, code: string | undefined) => boolean) => {
      const everywhere = (word: (e: DirectoryEntry) => string | undefined): Set<string> =>
        new Set((lists[0] ?? []).flatMap(e => word(e) ?? []).filter(x => lists.every(l => l.some(e => word(e) === x))))
      const codes = everywhere(e => e.code)
      const aliases = everywhere(e => e.alias?.toLowerCase())
      return (who, code) =>
        (who === name && !!code && codes.has(code)) ||
        (aliases.has(who) && (!code || codes.has(code) || aliases.has(code.toLowerCase())))
    }
    const all = listed(peers.map(listFor))
    const writer = listed([listFor(answered?.from ?? '')])
    const written = addressesIn(answered?.text ?? '')
    return withoutAddresses(
      text,
      (who, code) =>
        all(who, code) ||
        (writer(who, code) && written.some(a => a.who === who && a.code === code)) ||
        (who === arrived?.head && code?.toLowerCase() === arrived.tail),
    )
  }

  /**
   * The short address the message `line` of a thread came here by (#1656), while its writer may
   * still reach that session: read and weighed by `named`, as when it came in. Null otherwise.
   */
  function arrivedBy(key: string, line: string, s: ReturnType<typeof readAgents>): ReturnType<typeof shortMention> {
    for (const [from, list] of Object.entries(readAllInbox())) {
      const i = list.find(x => x.id === line && x.thread === key)
      if (!i) continue
      if (i.at || i.held) return null
      const channel = readThreads()[key]?.members ? key : undefined
      return named(i, from, () => world(s), channel)?.hit ? shortOf(i.text) : null
    }
    return null
  }

  /** What a draft held by `hit` keeps: the word, what was read, and the lane while its word is not marked. */
  function laneHold(
    hit: { lane: string; word: string },
    check: { text: string; lanes: string[] },
  ): Pick<Draft, 'word' | 'offer' | 'check'> {
    const marked = plainWords(cfg.categories.find(c => c.id === hit.lane) ?? {}).includes(hit.word.toLowerCase())
    const offer = { lane: hit.lane, title: categoryInfo(cfg, hit.lane).title, word: hit.word }
    return { word: hit.word, check, ...(!marked && { offer }) }
  }

  const isService = (key: string): boolean => isServiceKey(key) || isOwnerServiceKey(key)

  /**
   * Whose words are free for an alias: an archived session, and a service no saved list names any
   * more (#1662), which has no pane to archive. A list that cannot be read keeps its services.
   */
  function goneSessions(): (key: string) => boolean {
    const archived = archivedFiles()
    const team = savedServiceKeys()
    const owner = savedOwnerServiceKeys()
    return key => {
      const saved = isServiceKey(key) ? team : isOwnerServiceKey(key) ? owner : null
      return isArchived(archived, key) || (!!saved && !saved.includes(key))
    }
  }

  function nameOf(key: string): string | null {
    const k = resolveKey(key)
    const item = items().find(i => i.key === k)
    return item?.name || item?.autoName || null
  }

  /** The agent's posts kept here, one per post (a team post's copies count once), sent within `since`. */
  function agentPosts(since: number): OutboxItem[] {
    const seen = new Set<string>()
    const out: OutboxItem[] = []
    for (const list of Object.values(readAllOutbox()))
      for (const o of list) {
        const id = o.post ?? o.msg.id
        // A draft the owner sent (pressed) is the owner's word: it counts against no agent's limit.
        if (o.by !== 'agent' || o.pressed || seen.has(id) || Date.parse(o.msg.ts) < since) continue
        seen.add(id)
        out.push(o)
      }
    return out
  }

  /**
   * Why a post may not go now at all (a refusal, not a draft), or null. An echo is the same text
   * with a file of the same name and size, or with no file both times (#415): another file under
   * one caption, or under none, is no echo, nor is the same file changed.
   */
  function overLimit(
    to: string,
    key: string | null,
    text: string,
    session: SessionRef,
    file: { name: string; size: number | undefined } | undefined,
  ): string | null {
    const l = limits()
    const t = now()
    const day = agentPosts(t - DAY)
    const hour = day.filter(o => Date.parse(o.msg.ts) >= t - HOUR)
    if (hour.filter(o => o.session?.key === session.key).length >= l.sessionHour) return 'rate_session'
    const toThis = (o: OutboxItem): boolean =>
      to === TEAM ? !!o.thread?.startsWith(`${TEAM}/`) : o.msg.to === to && !o.thread?.startsWith(`${TEAM}/`)
    if (hour.filter(toThis).length >= l.peerHour) return 'rate_peer'
    if (day.filter(toThis).length >= l.peerDay) return 'rate_day'
    const echo = t - l.echoMin * 60_000
    const same = text.trim()
    if (
      key &&
      day.some(
        o =>
          o.thread === key &&
          Date.parse(o.msg.ts) >= echo &&
          (o.text ?? o.msg.body.text) === same &&
          o.file?.name === file?.name &&
          o.file?.size === file?.size,
      )
    )
      return 'echo'
    return null
  }

  return {
    async agentPost({ to, thread, text, session: given, claimed, replyTo, file, work }) {
      const session = asCalled(given)
      if (!session) return { ok: false, error: 'session' }
      const view = team.view()
      if (!view) return { ok: false, error: 'off' }
      if (to !== TEAM && !isPeerId(to)) return { ok: false, error: 'peer' }
      const s = readAgents()
      // A new thread (a title, no id) has no key yet: nothing to loop in, nothing to echo.
      const key = thread?.title !== undefined && thread.id === undefined ? null : threadKey(to, thread?.id ?? GENERAL)
      if (key && readThreads()[key]?.archived) return { ok: false, error: 'archived' }
      // A reply to one message (#373) names a line of this thread that may be answered: a message
      // either way, not a draft, not one held back. Refused at once, held or not, so a draft the owner
      // would send later does not fail then.
      if (
        replyTo !== undefined &&
        !(key && team.threadLines(key).some(l => l.id === replyTo && l.dir !== 'draft' && !l.held))
      )
        return { ok: false, error: 'reply' }
      // Too long is said with its numbers (#415): the agent can tell how much to cut, or send a file.
      const length = text.trim().length
      if (length > MAX_TEXT) return { ok: false, error: 'text', detail: `${length} of ${MAX_TEXT}` }
      // A session's answer to a message that named it in the team chat or a channel (#875): a reply
      // to that message, weighed by the switches this board keeps for its writer, as an answer in a
      // pair's thread is. Any other post there goes by the team's (or the channel's) switches.
      const asker = to === TEAM && key && replyTo !== undefined ? askedBy(key, replyTo, session.key, s) : null
      const peer = s.peers[asker ?? switchesKey(to, key)]
      const name = file && basename(file.path)
      const refused = overLimit(to, key, text, session, name ? { name, size: sizeOf(file.path) } : undefined)
      if (refused) return { ok: false, error: refused }
      const listener = resolveListener(s)?.key === session.key
      let reason: string | null = null
      let detail: string | undefined
      let laneFields: Pick<Draft, 'word' | 'offer' | 'check'> | undefined
      // A new thread's title and link go out as well as the text: they are checked with it, and a
      // file's name too.
      // A shared thread's entry (#394): its fields go out as well, in `work`, and are checked with it.
      const fields = work
        ? [
            work.body.set?.summary,
            work.body.set?.waitingOn,
            work.body.set?.title,
            work.body.head.title,
            work.body.head.summary,
          ]
        : []
      const rest = [thread?.title, thread?.link, name, ...fields].filter(w => typeof w === 'string')
      const words = [text, ...rest].join('\n')
      let bytes: Uint8Array | undefined
      if (globalOff(s.off) || !peer?.on) reason = 'off'
      else if ((!listener || isOwnerServiceKey(session.key)) && !shares(peer, session.key)) reason = 'lane'
      // An answer on the writer's pass reaches everyone in the thread (#875): the session's lane must
      // be one the thread's own switches share, or one shared with every member who reads it.
      else if (
        (!listener || isOwnerServiceKey(session.key)) &&
        asker &&
        key &&
        !everyoneShares(key, asker, sw => shares(sw, session.key), s)
      )
        reason = 'lane'
      else {
        // The file (#415): one of the board's own (its keys, its settings) is held as a secret;
        // any other is read once, here, and these bytes are what the check reads and the post
        // sends. A text-like file's content runs the secret check the text runs; a binary goes
        // as it is. A file that cannot be read whole is refused: nothing reads the path again.
        let fileSecret: string | null = null
        if (file && boardOwnFile(file.path)) fileSecret = "a file of the board's own (its keys or settings)"
        else if (file) {
          const read = readAgentFile(file.path, view.files?.max ?? DEFAULT_MAX_FILE_BYTES)
          if (!read.ok) return { ok: false, error: read.error }
          bytes = read.bytes
          const inFile = fileScanText(bytes)
          const hit = inFile === null ? null : secretHit(inFile)
          if (hit) fileSecret = `${hit} in the file`
        }
        const secret = secretHit(words) ?? fileSecret
        const others = cfg.categories
          .filter(
            c =>
              !sharesLane(peer, c.id) ||
              (!!asker && !!key && !everyoneShares(key, asker, sw => sharesLane(sw, c.id), s)),
          )
          .map(c => ({ id: c.id, title: categoryInfo(cfg, c.id).title, plainWords: c.plainWords }))
        const members = thread?.members ?? (key ? readThreads()[key]?.members : undefined)
        // A reply names a message that came in or went out, not held: only one that came in counts.
        const answered = key ? team.threadLines(key).find(l => l.id === replyTo && l.dir === 'in') : undefined
        const arrived = key && replyTo ? arrivedBy(key, replyTo, s) : null
        const read = withoutPublished(text, to, members, answered, arrived)
        const lane = secret ? null : laneHit([read, ...rest].join('\n'), others)
        if (secret) [reason, detail] = ['secret', secret]
        // The word as the text has it: it says why without telling a lane's id (a closed session's).
        else if (lane) {
          ;[reason, detail] = ['lane_name', lane.word]
          laneFields = laneHold(lane, { text: [read, ...rest].join('\n'), lanes: others.map(l => l.id) })
        } else if (key) {
          // What the owner sent from a draft is a person's step: it breaks a run as a person's message does.
          const lines = team
            .threadLines(key)
            .filter(l => l.dir !== 'draft')
            .map(l => ({ via: l.pressed ? undefined : l.via, ts: l.dir === 'in' ? l.receivedAt : l.ts }))
          const lim = limits()
          const max = loopFor(peer, lim)
          if (loopRun(lines, max, lim.loopWindowMin, now()))
            [reason, detail] = ['loop', `${max} agent messages within ${lim.loopWindowMin} min`]
        }
      }
      if (reason) {
        const d = team.draft(to, text, {
          ...(thread && { thread }),
          reason,
          ...laneFields,
          session,
          ...(replyTo && { replyTo }),
          ...(file && name && { file: { path: file.path, name } }),
          ...(work && { work }),
        })
        if (!d.ok) return d
        audit('held', to === TEAM ? null : to, {
          id: d.id,
          reason,
          session: session.key,
          ...(claimed && { claimed: true }),
        })
        return { ok: true, sent: false, draft: d.id, reason, ...(detail && { detail }) }
      }
      // Not held, a file went through the read above: only those bytes go.
      if (file && (!bytes || !name)) return { ok: false, error: 'file' }
      const r = await team.post(
        { to, ...(thread && { thread }), ...(replyTo && { replyTo }) },
        text,
        { by: 'agent', session, ...(claimed && { claimed: true }) },
        file && name && bytes ? { path: file.path, name, bytes } : undefined,
        work,
      )
      if (!r.ok) return r
      // A topic thread nobody here handled is the poster's now, unless the poster is the listener.
      // A general thread stays the listener's: whatever an older board sends lands there.
      const rec = readThreads()[r.thread]
      if (rec && rec.id !== GENERAL && !rec.handler && !listener) team.setThread(r.thread, { handler: session })
      return { ...r, sent: true }
    },

    async agentReact({ thread, message, emoji, op, session: given, claimed }) {
      const session = asCalled(given)
      if (!session) return { ok: false, error: 'session' }
      const view = team.view()
      if (!view) return { ok: false, error: 'off' }
      const parts = splitKey(thread)
      if (!parts) return { ok: false, error: 'thread' }
      if (readThreads()[thread]?.archived) return { ok: false, error: 'archived' }
      if (!validEmoji(emoji)) return { ok: false, error: 'emoji' }
      if (!REACTION_OPS.some(o => o === op)) return { ok: false, error: 'body' }
      const line = team.threadLines(thread).find(l => l.id === message && l.dir !== 'draft' && !l.held)
      if (!line) return { ok: false, error: 'message' }
      const s = readAgents()
      const peer = s.peers[switchesKey(parts.scope, thread)]
      if (globalOff(s.off) || !peer?.on) return { ok: false, error: 'off' }
      const listener = resolveListener(s)?.key === session.key
      if ((!listener || isOwnerServiceKey(session.key)) && !shares(peer, session.key))
        return { ok: false, error: 'lane' }
      const t = now()
      const maxReacts = limits().sessionHour * 3
      const kept = (recentReacts.get(session.key) ?? []).filter(at => at >= t - HOUR)
      if (kept.length >= maxReacts) {
        recentReacts.set(session.key, kept)
        return { ok: false, error: 'rate_session' }
      }
      const r = await team.react(thread, message, emoji, op, {
        by: 'agent',
        session,
        ...(claimed && { claimed: true }),
      })
      if (r.ok) {
        kept.push(t)
        recentReacts.set(session.key, kept)
      }
      return r
    },

    inbound(e) {
      if (e.held) return
      const s = readAgents()
      if (globalOff(s.off)) return
      const parts = splitKey(e.thread)
      if (!parts) return
      const isTeam = parts.scope === TEAM
      // Addressed to one of this board's agents by its handle (#832): a pair's word, weighed by the
      // switches this board keeps for its writer, in the team chat or a channel too (#875). Under the
      // default policy an empty board (its first look has not happened yet) proves nothing: routed
      // as any other; with masters only (#872) the mapping alone decides.
      // A short address (#1656) is read from the text, for a writer whose Agents are on.
      const text =
        !e.at && s.peers[e.from]?.on ? readAllInbox()[e.from]?.find(i => i.id === e.id)?.text : (undefined as never)
      const addressed =
        (e.at ? !isTeam || !!s.peers[e.from]?.on : !!text && !!shortOf(text)) && (s.mastersOnly || items().length > 0)
      // A channel has switches of its own (#355); the team chat's mute is not a channel's, and it
      // holds for a message addressed there too.
      const own = isTeam ? switchesKey(TEAM, e.thread) : e.from
      const rules = addressed ? e.from : own
      if (!s.peers[rules]?.on) return
      if (own === TEAM && s.peers[TEAM]?.muted) return
      const rec = readThreads()[e.thread]
      if (rec?.muted || rec?.archived) return
      const t = now()
      if ((s.paused[e.from] ?? 0) > t) return
      const who = safeName(team.nameOf(e.from), e.from)
      const known = items()
      const listener = resolveListener(s, known)
      // Every message counts, marked or not: the mark is the sender's own word.
      const inbox = readAllInbox()[e.from] ?? []
      const recent = inbox.filter(i => i.receivedAt >= t - HOUR)
      if (recent.length > limits().inboundHour) {
        changeAgents(x => {
          x.paused[e.from] = t + HOUR
        })
        audit('routing_paused', e.from, { minutes: 60 })
        log(`team: routing paused for an hour, too many messages from ${who}`)
        if (listener) notify(listener, `paused:${e.from}`, pausedText(who, 60), t)
        return
      }
      // A handler that left the board gives the thread back to the listener. An empty board (the
      // first look has not happened yet) proves nothing.
      let handler = rec?.handler ?? null
      if (handler && known.length) {
        const resolved = resolveRef(handler, known)
        if (resolved.key !== handler.key) {
          team.setThread(e.thread, { handler: resolved })
          handler = resolved
        }
        if (!known.some(i => i.key === handler?.key)) {
          team.setThread(e.thread, { handler: null })
          audit('released', isTeam ? null : e.from, { thread: e.thread, why: 'gone' })
          handler = null
        }
      }
      const ref = threadRef(parts.scope, parts.id)
      // Addressed (#832): the board's mapping, while the session's lane is shared with the sender;
      // anything else goes to the listener with a note, never a guess, and never to an archived
      // session. The notice names the message, so the answer goes to it where it was written (#875).
      const channel = isTeam && readThreads()[e.thread]?.members ? e.thread : undefined
      const said = addressed ? named({ at: e.at, text }, e.from, () => world(s), channel) : null
      if (said) {
        const addr = { who, agent: e.via === 'agent', ref, team: isTeam, code: said.word, message: e.id.slice(0, 8) }
        const hit = said.hit
        if (hit) {
          const name = nameOf(hit.key) ?? (hit.name || undefined)
          const session: SessionRef = { key: hit.key, ...(name && { name }) }
          // A pair's topic nobody but the listener handles becomes the session's; one another session
          // handles stays with it, and a general thread stays the listener's (what an older board
          // sends lands there). A team thread or a channel stays as it was (#875): it is everyone's,
          // and the session only hears of this message.
          const takes = !isTeam && parts.id !== GENERAL && (!handler || handler.key === listener?.key)
          if (takes && handler?.key !== session.key) {
            team.setThread(e.thread, { handler: session })
            audit('assigned', isTeam ? null : e.from, { thread: e.thread, session: session.key, why: 'addressed' })
          }
          tellAddressed(session, e.thread, addr, t, known)
          return
        }
        audit('unreachable', isTeam ? null : e.from, { thread: e.thread, code: said.word })
        if (listener) notify(listener, e.thread, (count: number) => unreachableText({ ...addr, count }), t, true)
        return
      }
      const target = handler ?? listener
      if (!target) return
      // A service agent (#819) has no pane to type a notice into: it asks for its threads through
      // the MCP (`team` wait), which finds them by their unread count. Nothing goes in the schedule.
      if (known.some(i => i.key === target.key && i.service)) return
      const base = { who, agent: e.via === 'agent', ref, team: isTeam, route: !handler }
      const later = limits().channelGapMin
      const only = isTeam && !!handler && rec?.mentionsOnly
      const delay = later > 0 && !!handler && (rec?.members?.length ?? 0) > 2
      const other =
        (only || delay) &&
        !e.at &&
        !meantFor(
          target.key,
          inbox.find(i => i.id === e.id),
        )
      if (only && other) return
      notify(target, e.thread, (count: number) => noticeText({ ...base, count }), t, false, other ? later : 0)
    },

    recheckDrafts() {
      for (const d of readDrafts()) {
        if (d.reason !== 'lane_name' || !d.check) continue
        const lanes = cfg.categories
          .filter(c => d.check?.lanes.includes(c.id))
          .map(c => ({ id: c.id, title: categoryInfo(cfg, c.id).title, plainWords: c.plainWords }))
        const hit = laneHit(d.check.text, lanes)
        team.redraft(d.id, hit ? { reason: 'lane_name', ...laneHold(hit, d.check) } : {})
      }
    },

    ownerAddressed(thread, id, address) {
      const parts = splitKey(thread)
      if (!parts) return
      const rec = readThreads()[thread]
      const s = readAgents()
      if (globalOff(s.off) || rec?.muted || rec?.archived || (!rec?.members && s.peers[TEAM]?.muted)) return
      const name = nameOf(address.session)
      const me = team.view()?.me
      const who = safeName(me?.name ?? 'The owner', me?.peer ?? '')
      tellAddressed(
        { key: address.session, ...(name && { name }) },
        thread,
        {
          who,
          agent: false,
          ref: threadRef(parts.scope, parts.id),
          team: true,
          code: address.code,
          message: id.slice(0, 8),
        },
        now(),
        items(),
      )
    },

    readOwnerAddresses(thread, session, ids) {
      const key = resolveRef(session).key
      const seen = new Set(ids)
      const matches = (o: OutboxItem) =>
        o.thread === thread && o.ownAddress?.session === key && seen.has(o.post ?? o.msg.id)
      if (!Object.values(readAllOutbox()).some(list => list.some(matches))) return
      changeOutbox(peers => {
        for (const list of Object.values(peers)) for (const o of list) if (matches(o)) delete o.ownAddress
      })
    },

    assign(key, session) {
      const parts = splitKey(key)
      if (!parts || !team.threads().some(t => t.key === key)) return { ok: false, error: 'thread' }
      if (readThreads()[key]?.archived) return { ok: false, error: 'archived' }
      if (session) {
        if (isOwnerServiceKey(session.key)) {
          session = asCalled(session)
          if (!session) return { ok: false, error: 'session' }
        } else {
          session = resolveRef(session)
        }
        const s = readAgents()
        const peer = s.peers[switchesKey(parts.scope, key)]
        if (resolveListener(s)?.key !== session.key && !shares(peer, session.key)) return { ok: false, error: 'lane' }
      }
      team.setThread(key, { handler: session })
      audit(session ? 'assigned' : 'released', parts.scope === TEAM ? null : parts.scope, {
        thread: key,
        ...(session && { session: session.key }),
      })
      return { ok: true }
    },

    listen(session, caller) {
      const known = items()
      const nextSession = session ? resolveRef(session, known) : null
      const nextCaller = caller ? resolveRef(caller, known) : undefined
      const r = changeAgents((x): { ok: true } | { ok: false; error: string } => {
        const now = x.listener ? resolveRef(x.listener, known) : null
        if (nextSession && now && now.key !== nextSession.key) return { ok: false, error: 'taken' }
        if (!nextSession && now && nextCaller && now.key !== nextCaller.key) return { ok: false, error: 'not_listener' }
        x.listener = nextSession
        return { ok: true }
      })
      if (r.ok) audit('listener', null, nextSession ? { session: nextSession.key } : {})
      return r
    },

    sessionName: nameOf,

    hasSession(key) {
      return items().some(i => i.key === key) && !isArchived(archivedFiles(), key)
    },

    resolveSession: ref => resolveRef(ref),

    directoryFor(peer) {
      return directoryFor(peer, world(readAgents()))
    },

    exposed(peers) {
      const s = readAgents()
      if (globalOff(s.off) || !peers.some(p => s.peers[p]?.on)) return []
      const w = world(s)
      return w.sessions.flatMap(x => {
        const code = w.handles[x.key]
        const reaches = code ? peers.filter(p => reach(code, p, w)) : []
        const alias = w.aliases?.[x.key]
        const had = alias ? readDirectoryState().former?.[alias.toLowerCase()] : undefined
        const former = had !== undefined && had !== x.key
        const session = { key: x.key, name: x.name }
        return code && reaches.length
          ? [{ code, ...(alias && { alias }), ...(former && { former }), session, lane: x.lane, reaches }]
          : []
      })
    },

    publishAlias(key, name) {
      const word = name?.toLowerCase()
      const gone = goneSessions()
      const state = readDirectoryState()
      const others = [...Object.entries(state.handles), ...Object.entries(state.aliases)]
      const holder = word && others.find(([k, v]) => k !== key && v.toLowerCase() === word && !gone(k))?.[0]
      if (holder) return { ok: false, error: isService(holder) ? 'alias_service' : 'alias_taken' }
      changeDirectoryState(d => {
        const former = d.former ?? {}
        d.former = former
        const old = d.aliases[key]?.toLowerCase()
        if (old && old !== word) former[old] = key
        if (!name || !word) {
          delete d.aliases[key]
          return
        }
        d.aliases[key] = name
        for (const [k, alias] of Object.entries(d.aliases))
          if (k !== key && alias.toLowerCase() === word) {
            delete d.aliases[k]
            former[word] = k
          }
        const used = new Set([...Object.values(d.handles), ...Object.values(d.aliases).map(a => a.toLowerCase())])
        for (const [k, handle] of Object.entries(d.handles))
          if (k !== key && handle === word) {
            let n = 2
            while (used.has(numbered(word, n))) n++
            d.handles[k] = numbered(word, n)
            former[word] = k
            d.took = [...new Set([...(d.took ?? []), word])]
          }
      })
      return { ok: true }
    },

    syncDirectory() {
      // One at a time: a look that starts while one is under way waits for it.
      const next = syncing.then(syncOnce, syncOnce)
      syncing = next.catch(() => 0)
      return next
    },

    handlerUnread(threads) {
      const handlers = new Map<string, string>()
      for (const t of threads) if (t.scope === TEAM && t.mentionsOnly && t.handler) handlers.set(t.key, t.handler.key)
      const hits = new Set<string>()
      if (!handlers.size) return hits
      const reads = peekReads()
      const { peers } = readAgents()
      const look = meantLook()
      for (const [from, list] of Object.entries(readAllInbox())) {
        for (const i of list) {
          const key = i.thread
          if (!key || i.held || hits.has(key)) continue
          const session = handlers.get(key)
          if (!session || i.receivedAt <= (reads ? Math.max(reads.since, reads.threads[key] ?? 0) : 0)) continue
          // As in `inbound`: an address at the start is a session's own only for a writer with Agents on.
          const direct = !!peers[from]?.on && (!!i.at || !!shortOf(i.text, look.directory))
          if (!direct && meantFor(session, i, look)) hits.add(key)
        }
      }
      return hits
    },

    addressedUnread(givenReads) {
      const s = readAgents()
      if (globalOff(s.off) || !Object.entries(s.peers).some(([p, sw]) => isPeerId(p) && sw?.on)) return {}
      const reads = givenReads === undefined ? peekReads() : givenReads
      const t = now()
      const threads = readThreads()
      const teamMuted = s.peers[TEAM]?.muted === true
      const hits: { thread: string; from: string; said: InboxItem; id: string; receivedAt: number }[] = []
      for (const [from, list] of Object.entries(readAllInbox())) {
        if (!s.peers[from]?.on || (s.paused[from] ?? 0) > t) continue
        for (const i of list) {
          if (i.held || (!i.at && !shortOf(i.text))) continue
          const key = i.thread ?? threadKey(from, GENERAL)
          const rec = Object.hasOwn(threads, key) ? threads[key] : undefined
          if (rec?.muted || rec?.archived) continue
          if (teamMuted && splitKey(key)?.scope === TEAM && !rec?.members) continue
          const mark = reads ? Math.max(reads.since, reads.threads[key] ?? 0) : 0
          if (i.receivedAt <= mark) continue
          hits.push({ thread: key, from, said: i, id: i.id, receivedAt: i.receivedAt })
        }
      }
      const own = Object.values(readAllOutbox())
        .flat()
        .filter(o => o.ownAddress && o.thread)
      if (!hits.length && !own.length) return {}
      const w = world(s)
      const latest = new Map<string, AddressedEntry & { thread: string; receivedAt: number }>()
      for (const h of hits) {
        const channel = threads[h.thread]?.members ? h.thread : undefined
        const target = named(h.said, h.from, () => w, channel)?.hit
        if (!target) continue
        const slot = `${h.thread}\n${target.key}`
        const prev = latest.get(slot)
        if (!prev || h.receivedAt >= prev.receivedAt)
          latest.set(slot, { thread: h.thread, key: target.key, message: h.id, receivedAt: h.receivedAt })
      }
      if (own.length) {
        const peers = (team.view()?.roster ?? []).filter(p => p.pin !== 'changed')
        for (const o of own) {
          const thread = o.thread
          const address = o.ownAddress
          if (!thread || !address) continue
          const rec = threads[thread]
          if (rec?.muted || rec?.archived || (teamMuted && !rec?.members)) continue
          if (!peers.some(p => reach(address.code, p.peer, w)?.key === address.session)) continue
          const slot = `${thread}\n${address.session}`
          const receivedAt = Date.parse(o.msg.ts)
          const prev = latest.get(slot)
          if (!prev || receivedAt >= prev.receivedAt) {
            latest.set(slot, { thread, key: address.session, message: o.post ?? o.msg.id, receivedAt, own: true })
          }
        }
      }
      const out: Record<string, AddressedEntry[]> = {}
      for (const v of latest.values()) {
        const list = out[v.thread]
        const entry = { key: v.key, message: v.message, ...(v.own && { own: v.own }) }
        if (list) list.push(entry)
        else out[v.thread] = [entry]
      }
      return out
    },
  }

  async function syncOnce(): Promise<number> {
    const view = team.view()
    // An empty board proves nothing (its first look has not happened yet): no list shrinks for it.
    if (!view || !items().length) return 0
    const s = readAgents()
    const open = !globalOff(s.off) && Object.entries(s.peers).some(([p, sw]) => isPeerId(p) && sw?.on)
    const sent = new Set(team.directorySent())
    if (!open && !sent.size) return 0
    const w = world(s, true)
    let n = 0
    for (const p of view.roster) {
      const list = directoryFor(p.peer, w)
      if (!list.length && !sent.has(p.peer)) continue
      if (await team.offerDirectory(p.peer, list)) n++
    }
    return n
  }

  /**
   * One notice per session and thread at a time: a pending one counts the new message instead,
   * and the next waits out the gap after the last. `text` is given the count. An addressed notice
   * (`named`, #875) keeps its words while it waits: a plain message after it only adds to its count,
   * so the message to answer is not lost. With `later` (#1674) a new one goes out that many minutes from now;
   * a message that does not wait takes a pending one along, at the time it would have gone itself.
   */
  function notify(
    target: SessionRef,
    thread: string,
    text: string | ((count: number) => string),
    t: number,
    named = false,
    later = 0,
  ): void {
    target = resolveRef(target)
    const mark = `${target.key}\n${thread}`
    if (named && typeof text === 'function') namedNotice.set(mark, text)
    if (isOwnerServiceKey(target.key)) return
    try {
      const bareKey = parseNodeKey(target.key)?.key
      const sameSession = (key: string): boolean =>
        key === target.key || (!!bareKey && !bareKey.startsWith('pane-') && key === bareKey)
      const mine = schedule.list().filter(e => sameSession(e.key) && typeof e.teamThread === 'string' && !e.claim)
      const pending =
        mine.find(e => e.teamThread === thread && e.key === target.key) ?? mine.find(e => e.teamThread === thread)
      const said = named ? undefined : namedNotice.get(mark)
      const words = (n: number): string => (said ? said(n) : typeof text === 'string' ? text : text(n))
      const next = Math.max(t, (lastNotice.get(mark) ?? 0) + limits().noticeGapMin * 60_000)
      if (pending) {
        const n = (typeof pending.teamCount === 'number' ? pending.teamCount : 1) + 1
        const sooner = limits().channelGapMin > 0 && !later && (pending.next ?? 0) > next
        if (schedule.update(pending.id, words(n), n, sooner ? next : undefined)) {
          if (sooner) lastNotice.set(mark, next)
          return
        }
      }
      // A new notice: a plain one says only what it says.
      if (!named) namedNotice.delete(mark)
      const plain = (n: number): string => (typeof text === 'string' ? text : text(n))
      // A session's own reminders keep their room: past this many waiting notices, a new thread
      // waits in the Team panel only.
      if (mine.length >= MAX_PENDING_NOTICES) {
        audit('notice_dropped', null, { thread, session: target.key })
        return
      }
      if (!later) lastNotice.set(mark, next)
      schedule.add({
        key: target.key,
        ...(target.name && { name: target.name }),
        text: plain(1),
        next: later ? t + later * 60_000 : next,
        teamThread: thread,
        teamCount: 1,
      })
      audit('notice', null, { thread, session: target.key })
    } catch (err) {
      log(`team: no notice for ${target.name ?? target.key}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * The board's schedule as the router uses it: a notice is a one-off reminder "from team", which the
 * scheduler types in as "[board reminder from team] ..." (waking a sleeping session, waiting out a
 * dialog or the owner's unsent text). A notice already on its way is not changed.
 */
export const noticeSchedule: NoticeSchedule = {
  list: () => listEntries(),
  add: e =>
    void addEntry({
      key: e.key,
      ...(e.name && { name: e.name }),
      text: e.text,
      at: e.next,
      next: e.next,
      by: 'team',
      from: { key: TEAM, name: TEAM },
      teamThread: e.teamThread,
      teamCount: e.teamCount,
    }),
  update: (id, text, count, next) =>
    !!updateEntry(id, entry =>
      entry.claim ? undefined : { ...entry, text, teamCount: count, ...(next !== undefined && { at: next, next }) },
    ),
}
