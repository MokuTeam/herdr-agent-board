// The peer network (#231) on the page: what GET /api/team, GET /api/team/threads and one thread's
// GET /api/team/threads/<scope>/<id> answer (#216; src/server/routes/team.ts, the shapes are
// services/team-hub.ts's), the owner's agent switches (GET /api/team/agents), and the lines the
// panel draws from them. The panel exists only on the local board's page and the owner's own phone
// or login (#355), while the payload carries `teamRev` (config.json's `team` is on).
import { mentionWord, publishedAliases } from '../../../src/core/team-directory.ts'
import { TEAM_FILE_PATH } from '../../../src/core/upload-name.ts'

export { mentionWord }

import { OUT_STATES, type OutState, VIAS } from '../../../src/core/team-wire.ts'
import type { Translator } from '../../../src/core/types.ts'
import type {
  DraftLine,
  LineReaction,
  TeamRosterPeer,
  TeamState,
  TeamView,
  ThreadLine,
  ThreadView,
} from '../../../src/services/team-hub.ts'
import { ago } from './card.ts'
import { remotePage, teamPage } from './remote-page.ts'
import { boardOnServer } from './settings-menu.ts'

export type { DraftLine, LineReaction, TeamRosterPeer, TeamView, ThreadLine, ThreadView }

const STATES: readonly TeamState[] = ['off', 'connecting', 'online', 'reconnecting', 'revoked', 'error']

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isRosterPeer = (v: unknown): v is TeamRosterPeer =>
  isObj(v) &&
  typeof v.peer === 'string' &&
  typeof v.name === 'string' &&
  typeof v.online === 'boolean' &&
  (v.lastSeen === null || typeof v.lastSeen === 'number') &&
  typeof v.fingerprint === 'string' &&
  typeof v.drafts === 'number' &&
  (v.pin === 'trusted' || v.pin === 'changed')

export const isTeamView = (v: unknown): v is TeamView =>
  isObj(v) &&
  typeof v.state === 'string' &&
  STATES.some(s => s === v.state) &&
  (v.error === undefined || typeof v.error === 'string') &&
  (v.nextAt === undefined || typeof v.nextAt === 'number') &&
  isObj(v.me) &&
  (v.me.peer === null || typeof v.me.peer === 'string') &&
  typeof v.me.fingerprint === 'string' &&
  (v.me.name === null || typeof v.me.name === 'string') &&
  typeof v.hub === 'string' &&
  Array.isArray(v.roster) &&
  v.roster.every(isRosterPeer)

const isDelivery = (v: unknown): v is OutState => OUT_STATES.some(s => s === v)

/**
 * Whether the page offers the Team panel, its Settings entry and the head's Team button: while the
 * payload carries `teamRev`, on the local board, or on the owner's own phone or domain login (#355,
 * hello's `team`). Anywhere else nothing of it is drawn and /api/team is never asked.
 */
export const offersTeam = (
  payload?: { teamRev?: number | undefined } | null,
  remote: boolean = remotePage(),
  team: boolean = teamPage(),
): boolean => (!remote || team) && payload?.teamRev !== undefined

/**
 * Whether the Team panel offers the owner's switches, a new member's welcome, Trust of a changed key
 * and a channel's more members (/api/team/agents, /api/team/welcome, /api/team/trust, …/members):
 * on the local board, and on the board's own server (the payload's `server`), whose domain page is
 * the owner's own, as Settings → Backup… is there (offersBackup); not on a phone or through a PC's
 * tunnel, where the board refuses them.
 */
export const offersTeamSwitches = (remote: boolean, payload?: { server?: boolean | undefined } | null): boolean =>
  !remote || boardOnServer(payload)

/** A pair's thread without a topic. */
export const pairThread = (peer: string): string => `${peer}/general`

/** The team chat's thread without a topic, the first in the list. */
export const TEAM_CHAT = 'team/general'

/** A thread key's scope (a peer's id or `team`) and id (`general` or a UUID). */
export function keyParts(key: string): { scope: string; id: string } | null {
  const i = key.indexOf('/')
  return i > 0 && i < key.length - 1 ? { scope: key.slice(0, i), id: key.slice(i + 1) } : null
}

const isSession = (v: unknown): v is { key: string; name?: string } =>
  isObj(v) && typeof v.key === 'string' && (v.name === undefined || typeof v.name === 'string')

/** A thread's latest message, as GET /api/team/threads gives it with each (#370). */
const isLast = (v: unknown): boolean =>
  isObj(v) &&
  (v.dir === 'in' || v.dir === 'out') &&
  (v.who === undefined || typeof v.who === 'string') &&
  (v.text === null || typeof v.text === 'string') &&
  typeof v.ts === 'string' &&
  (v.via === undefined || VIAS.some(x => x === v.via))

const isArchived = (v: unknown): boolean =>
  isObj(v) &&
  typeof v.at === 'number' &&
  typeof v.by === 'string' &&
  (v.restored === undefined || typeof v.restored === 'boolean')

const isThreadView = (v: unknown): v is ThreadView =>
  isObj(v) &&
  typeof v.key === 'string' &&
  typeof v.scope === 'string' &&
  typeof v.id === 'string' &&
  (v.title === null || typeof v.title === 'string') &&
  (v.link === null || typeof v.link === 'string') &&
  (v.handler === null || isSession(v.handler)) &&
  typeof v.muted === 'boolean' &&
  (v.mentionsOnly === undefined || typeof v.mentionsOnly === 'boolean') &&
  (v.hidden === undefined || typeof v.hidden === 'boolean') &&
  typeof v.lastAt === 'number' &&
  (v.peerName === null || typeof v.peerName === 'string') &&
  (v.members === undefined || (Array.isArray(v.members) && v.members.every(m => typeof m === 'string'))) &&
  (v.archived === undefined || isArchived(v.archived)) &&
  (v.last === undefined || isLast(v.last))

const isDraftLine = (v: unknown): v is DraftLine =>
  isObj(v) &&
  typeof v.id === 'string' &&
  typeof v.to === 'string' &&
  typeof v.key === 'string' &&
  typeof v.ts === 'string' &&
  typeof v.text === 'string' &&
  (v.title === undefined || typeof v.title === 'string') &&
  (v.reason === undefined || typeof v.reason === 'string') &&
  (v.word === undefined || typeof v.word === 'string') &&
  (v.agent === undefined || typeof v.agent === 'string') &&
  (v.file === undefined || (isObj(v.file) && typeof v.file.name === 'string' && typeof v.file.size === 'number'))

/** GET /api/team/threads: the threads, and the agents' drafts that wait for the owner (#415; none from an older board). */
export const isThreadList = (v: unknown): v is { threads: ThreadView[]; drafts?: DraftLine[] } =>
  isObj(v) &&
  Array.isArray(v.threads) &&
  v.threads.every(isThreadView) &&
  (v.drafts === undefined || (Array.isArray(v.drafts) && v.drafts.every(isDraftLine)))

/**
 * Where a draft waits (#415), as the list names it: the team chat, a channel or topic by its title,
 * a person by this board's name for them with the topic after; a new topic's draft by the title it
 * would start.
 */
export function draftWhere(d: DraftLine, threads: readonly ThreadView[], view: TeamView, t: Translator): string {
  const parts = keyParts(d.key)
  const thread = threads.find(x => x.key === d.key)
  const general = parts?.id === 'general'
  const topic = d.title !== undefined ? t('team.draftNewTopic', { title: d.title }) : general ? null : thread?.title
  if (parts?.scope === 'team') {
    if (thread?.members) return thread.title ?? t('team.channelTitle')
    return topic ? `${t('team.chat')} · ${topic}` : t('team.chat')
  }
  const who = view.roster.find(p => p.peer === parts?.scope)?.name ?? thread?.peerName ?? t('team.formerOne')
  return topic ? `${who} · ${topic}` : who
}

const isReceipt = (v: unknown): boolean =>
  isObj(v) && typeof v.peer === 'string' && typeof v.name === 'string' && isDelivery(v.state)

const isReaction = (v: unknown): v is LineReaction =>
  isObj(v) &&
  typeof v.emoji === 'string' &&
  typeof v.count === 'number' &&
  typeof v.me === 'boolean' &&
  Array.isArray(v.peers) &&
  v.peers.every(p => typeof p === 'string')

const isThreadLine = (v: unknown): v is ThreadLine =>
  isObj(v) &&
  typeof v.id === 'string' &&
  (v.dir === 'in' || v.dir === 'out' || v.dir === 'draft') &&
  (typeof v.text === 'string' || (v.text === null && v.held === true)) &&
  typeof v.ts === 'string' &&
  (v.from === undefined || typeof v.from === 'string') &&
  (v.who === undefined || typeof v.who === 'string') &&
  (v.state === undefined || isDelivery(v.state)) &&
  (v.code === undefined || typeof v.code === 'string') &&
  (v.receipts === undefined || (Array.isArray(v.receipts) && v.receipts.every(isReceipt))) &&
  (v.held === undefined || typeof v.held === 'boolean') &&
  (v.pressed === undefined || typeof v.pressed === 'boolean') &&
  (v.via === undefined || VIAS.some(x => x === v.via)) &&
  (v.agent === undefined || typeof v.agent === 'string') &&
  (v.reason === undefined || typeof v.reason === 'string') &&
  (v.word === undefined || typeof v.word === 'string') &&
  (v.replyTo === undefined || typeof v.replyTo === 'string') &&
  (v.file === undefined || isLineFile(v.file)) &&
  (v.reactions === undefined || (Array.isArray(v.reactions) && v.reactions.every(isReaction)))

/** A line's file (#371): its state, and its name, size and address when the board has them. */
const isLineFile = (v: unknown): boolean =>
  isObj(v) &&
  typeof v.state === 'string' &&
  (v.name === undefined || typeof v.name === 'string') &&
  (v.size === undefined || typeof v.size === 'number') &&
  (v.url === undefined ||
    (typeof v.url === 'string' && (v.url.startsWith('/uploads/') || TEAM_FILE_PATH.test(v.url)))) &&
  (v.why === undefined || typeof v.why === 'string') &&
  (v.progress === undefined || typeof v.progress === 'number')

/** GET /api/team/threads/<scope>/<id>; `thread` null: nothing written in it yet, an agent's draft waits there (#370). */
export const isThreadLines = (v: unknown): v is { thread: ThreadView | null; lines: ThreadLine[] } =>
  isObj(v) && (v.thread === null || isThreadView(v.thread)) && Array.isArray(v.lines) && v.lines.every(isThreadLine)

/**
 * The owner's agent switches (#216, GET /api/team/agents), as the panel shows them: by a peer's id,
 * `team`, or a channel's key (#355). `loop` (#360): a pause after that many agent messages in a row,
 * the board's `loopDefault` when none is set. `allLanes` (#386): every lane is shared, later ones too.
 */
export interface AgentsView {
  mastersOnly?: true
  off: boolean
  listener: { key: string; name?: string } | null
  peers: Record<string, { on: boolean; lanes: string[]; allLanes?: unknown; muted?: boolean; loop?: number }>
  paused: Record<string, number>
  lanes: { id: string; title: string }[]
  loopDefault?: number
  loopWindowMin?: number
  /** The owner's service agents (#819): a card each with no pane, in its lane. */
  services?: ServiceAgentView[]
  /** What teammates can address here (#832): each session with a handle someone reaches now. */
  exposed?: ExposedAgent[]
}

/**
 * A session teammates can address (#832): its handle, the session (by the board's name), its lane,
 * and the peers who reach it now (Agents on for them, the lane shared with them).
 */
export interface ExposedAgent {
  /** Its alias was another session's address before: messages to it come here now. */
  former?: true
  code: string
  alias?: string
  session: { key: string; name?: string }
  lane: string
  reaches: string[]
}

const isExposedAgent = (v: unknown): v is ExposedAgent =>
  isObj(v) &&
  typeof v.code === 'string' &&
  (v.alias === undefined || typeof v.alias === 'string') &&
  isSession(v.session) &&
  typeof v.lane === 'string' &&
  Array.isArray(v.reaches) &&
  v.reaches.every(x => typeof x === 'string')

/** A peer's agent directory (#832, GET /api/team/directory): whom `@Name.code` reaches on their board. */
export interface PeerDirectory {
  peer: string
  name: string
  agents: { code: string; about?: string; alias?: string }[]
  ts: string
}

export const isDirectoryList = (v: unknown): v is { peers: PeerDirectory[] } =>
  isObj(v) &&
  Array.isArray(v.peers) &&
  v.peers.every(
    p =>
      isObj(p) &&
      typeof p.peer === 'string' &&
      typeof p.name === 'string' &&
      Array.isArray(p.agents) &&
      p.agents.every(
        a =>
          isObj(a) &&
          typeof a.code === 'string' &&
          (a.about === undefined || typeof a.about === 'string') &&
          (a.alias === undefined || typeof a.alias === 'string'),
      ),
  )

/**
 * Why a teammate has no agents to address (#842): `key` their key changed and waits for trust;
 * `lane` their board sent a directory once and lists nobody now; `unknown` it never sent one, which
 * a current board with nothing shared never does either, so it may or may not be an older board.
 */
export type MentionNone = 'key' | 'lane' | 'unknown'

/** A teammate the composer offers after `@` (#842), with the agents their directory lists (#832). */
export interface MentionPerson {
  peer: string
  name: string
  /** The name as written after `@`: without spaces, dots and `@`. */
  word: string
  agents: { code: string; about?: string; alias?: string }[]
  /** No agents to address: why. Absent with agents, and for a peer whose list the page could not fetch. */
  none?: MentionNone
}

/**
 * The teammates the composer offers (#842): every one in the roster, by name, with the agents of
 * their directory (#832, by code name). A peer that has agents the page could not fetch has none
 * and no reason either: nothing claims there are none. A directory of a peer not in the roster is
 * offered too.
 */
export function mentionPeople(
  directory: readonly PeerDirectory[],
  roster: readonly TeamRosterPeer[] = [],
  me?: TeamView['me'],
  exposed: readonly Pick<ExposedAgent, 'code' | 'alias'>[] = [],
): MentionPerson[] {
  const listed = new Map(directory.filter(p => p.agents.length).map(p => [p.peer, p]))
  const byCode = (a: { code: string }, b: { code: string }): number => a.code.localeCompare(b.code)
  const person = (peer: string, name: string): MentionPerson => ({
    peer,
    name,
    word: mentionWord(name),
    agents: [...(listed.get(peer)?.agents ?? [])].sort(byCode),
  })
  const people = roster.map((p): MentionPerson => {
    const one = person(p.peer, p.name)
    if (one.agents.length || p.agents) return one
    return { ...one, none: p.pin === 'changed' ? 'key' : p.directory ? 'lane' : 'unknown' }
  })
  for (const d of listed.values()) if (!roster.some(p => p.peer === d.peer)) people.push(person(d.peer, d.name))
  if (me?.peer && me.name && exposed.length)
    people.push({ ...person(me.peer, me.name), agents: [...exposed].sort(byCode) })
  return people.filter(p => p.word).sort((a, b) => a.word.localeCompare(b.word))
}

/**
 * One line of the list after `@` (#842). `person`: a teammate, picked it puts `@Name.` in, which
 * opens their agents; `agent`: one of theirs, picked it puts `@Name.code ` in; `none`: why a
 * teammate has no agents to address, which puts nothing in.
 */
export interface MentionRow {
  kind: 'person' | 'agent' | 'alias' | 'none'
  key: string
  /** What the line shows after `@`. */
  word: string
  /** What picking it puts in place of the mention; none: nothing. */
  insert?: string
  about?: string
  none?: MentionNone
}

/**
 * The lines for what is written after `@`: while a name is written (`code` null), the teammates
 * whose name starts so; once a dot follows a whole name, that teammate's agents whose code name
 * starts with what is after the dot, or the line that says why there are none.
 */
export function mentionRows(people: readonly MentionPerson[], who: string, code: string | null): MentionRow[] {
  const w = who.toLowerCase()
  if (code === null) {
    const rows: MentionRow[] = people
      .filter(p => p.word.toLowerCase().startsWith(w))
      .map(p => ({ kind: 'person', key: p.peer, word: p.word, insert: `@${p.word}.` }))
    if (people.some(p => p.agents.some(a => a.alias))) {
      for (const [key, a] of publishedAliases(people, people)) {
        if (!key.startsWith(w)) continue
        rows.push({ kind: 'alias', key: `alias:${key}`, word: a.alias, insert: `${a.canonical} `, about: a.canonical })
      }
    }
    return rows
  }
  return people
    .filter(p => p.word.toLowerCase() === w)
    .flatMap((p): MentionRow[] => {
      if (p.none) return [{ kind: 'none', key: `${p.peer}:`, word: p.word, none: p.none }]
      return p.agents
        .filter(a => a.code.startsWith(code))
        .map(a => ({
          kind: 'agent',
          key: `${p.peer}:${a.code}`,
          word: `${p.word}.${a.code}`,
          insert: `@${p.word}.${a.code} `,
          ...(a.about && { about: a.about }),
        }))
    })
}

/** The words of a teammate's line without agents (#842). */
export const MENTION_NONE_KEY: Record<MentionNone, string> = {
  key: 'team.mentionNoneKey',
  lane: 'team.mentionNoneLane',
  unknown: 'team.mentionNone',
}

export interface ServiceAgentView {
  key: string
  name: string
  lane: string
}

/** One change of the service agents, as POST /api/team/services takes it (#819). */
export type ServicesChange = { add: { name: string; lane: string } } | { remove: string }

const isPeerAgents = (v: unknown): boolean =>
  isObj(v) &&
  typeof v.on === 'boolean' &&
  Array.isArray(v.lanes) &&
  v.lanes.every(l => typeof l === 'string') &&
  (v.muted === undefined || typeof v.muted === 'boolean') &&
  (v.loop === undefined || typeof v.loop === 'number')

export const isAgentsView = (v: unknown): v is AgentsView =>
  isObj(v) &&
  typeof v.off === 'boolean' &&
  (v.listener === null || isSession(v.listener)) &&
  isObj(v.peers) &&
  Object.values(v.peers).every(isPeerAgents) &&
  isObj(v.paused) &&
  Object.values(v.paused).every(n => typeof n === 'number') &&
  Array.isArray(v.lanes) &&
  v.lanes.every(l => isObj(l) && typeof l.id === 'string' && typeof l.title === 'string') &&
  (v.loopDefault === undefined || typeof v.loopDefault === 'number') &&
  (v.loopWindowMin === undefined || typeof v.loopWindowMin === 'number') &&
  (v.services === undefined ||
    (Array.isArray(v.services) &&
      v.services.every(
        x => isObj(x) && typeof x.key === 'string' && typeof x.name === 'string' && typeof x.lane === 'string',
      ))) &&
  (v.mastersOnly === undefined || v.mastersOnly === true) &&
  (v.exposed === undefined || (Array.isArray(v.exposed) && v.exposed.every(isExposedAgent)))

/** One change of the switches, as POST /api/team/agents takes it. */
export type AgentsChange =
  | { publishAlias: { key: string; name: string | null } }
  | { off: boolean }
  | { mastersOnly: boolean }
  | { master: { key: string; on: boolean } }
  | { listener: null }
  | { peer: string; on?: boolean; lanes?: string[]; allLanes?: boolean; muted?: boolean; loop?: number | null }

/** A new member's welcome, as POST /api/team/welcome takes it (#355). */
export interface Welcome {
  peer: string
  on: boolean
  lanes: string[]
  /** Every lane, later ones too (#386); sent only when ticked or when it was on before. */
  allLanes?: boolean
  channels: string[]
}

/** Whether a peer's switches share every lane (#386): only exactly `true` counts, as on the board. */
export const allLanesOn = (p: { allLanes?: unknown } | undefined): boolean => p?.allLanes === true

/** GET /api/team/welcome: who joined and is not welcomed yet. */
export const isWelcomeList = (v: unknown): v is { pending: string[] } =>
  isObj(v) && Array.isArray(v.pending) && v.pending.every(p => typeof p === 'string')

/** A channel (#355): a team thread for some members only. */
export const isChannel = (t: ThreadView | null | undefined): boolean => !!t?.members

/** Whether a channel was archived by its creator (#854) and is read-only. */
export const isArchivedChannel = (t: ThreadView | null | undefined): boolean => !!t?.members && !!t.archived

/** Whether a channel sits in the panel's archive section (#854): archived and not restored to the active list. */
export const inChannelArchive = (t: ThreadView | null | undefined): boolean =>
  !!t?.members && !!t.archived && t.archived.restored !== true

/** The channels, the latest first (excluding un-restored archived channels, #854). */
export const channelsOf = (threads: readonly ThreadView[]): ThreadView[] =>
  threads.filter(t => t.scope === 'team' && t.members && !inChannelArchive(t)).sort((a, b) => b.lastAt - a.lastAt)

/** Archived channels kept out of the main list (#854), newest archived first. */
export const archivedChannelsOf = (threads: readonly ThreadView[]): ThreadView[] =>
  threads
    .filter(t => t.scope === 'team' && inChannelArchive(t))
    .sort((a, b) => (b.archived?.at ?? b.lastAt) - (a.archived?.at ?? a.lastAt))

/**
 * A scope's threads as the list shows them: its general first (there before anything was written
 * in it, as null), then its topics, the latest first.
 */
export function scopeThreads(
  scope: string,
  threads: readonly ThreadView[],
): { key: string; thread: ThreadView | null }[] {
  const general = `${scope}/general`
  // A channel is the team's but listed on its own (#355).
  const topics = threads
    .filter(t => t.scope === scope && t.key !== general && !t.members)
    .sort((a, b) => b.lastAt - a.lastAt)
  return [
    { key: general, thread: threads.find(t => t.key === general) ?? null },
    ...topics.map(t => ({ key: t.key, thread: t })),
  ]
}

/** The peer a thread's key is with; null for the team's own threads. */
export const peerOfThread = (thread: string): string | null => {
  const scope = thread.split('/')[0] ?? ''
  return scope && scope !== 'team' ? scope : null
}

/** GET /api/team/unread: the head's count and each thread's. */
export const isUnread = (v: unknown): v is { unread: number; threads: Record<string, number> } =>
  isObj(v) &&
  typeof v.unread === 'number' &&
  isObj(v.threads) &&
  Object.values(v.threads).every(n => typeof n === 'number')

/** A thread a team notification's click asked for (#355: the stream's `team-open`); `n` tells two asks apart. */
export interface TeamOpen {
  thread: string
  n: number
}

/** Listens for the stream's `team-open` event: its thread becomes the one to show. */
export function listenForTeamOpens(
  stream: { addEventListener(type: 'team-open', listener: (event: MessageEvent) => void): void },
  set: (next: (prev: TeamOpen | null) => TeamOpen) => void,
): void {
  stream.addEventListener('team-open', event => {
    try {
      const v: unknown = JSON.parse(String(event.data))
      if (isObj(v) && typeof v.thread === 'string') {
        const thread = v.thread
        set(prev => ({ thread, n: (prev?.n ?? 0) + 1 }))
      }
    } catch {}
  })
}

/** The connection line: where it stands, and for reconnecting when the next try is. */
export function stateLine(view: TeamView, t: Translator): string {
  const line = t(`team.state.${view.state}`, { hub: view.hub })
  if (view.state === 'error' && view.error === 'unknown_peer') return t('team.state.unknownPeer', { hub: view.hub })
  if (view.state === 'error' && view.error) return `${line}: ${view.error}`
  if (view.state === 'reconnecting' && view.nextAt)
    return `${line} (${t('team.nextAt', { time: new Date(view.nextAt).toLocaleTimeString() })})`
  return line
}

/** When a person was last in the network. */
export const seenLine = (p: TeamRosterPeer, now: number, t: Translator): string =>
  p.online ? t('team.online') : p.lastSeen ? t('team.lastSeen', { when: ago(p.lastSeen, now, t) }) : t('team.neverSeen')

/** How far a message got; refused with the hub's code when there is one. */
export const delivery = (state: OutState, code: string | undefined, t: Translator): string =>
  state === 'refused' && !code ? t('team.delivery.refusedPlain') : t(`team.delivery.${state}`, { code: code ?? '' })

const WHY = ['off', 'lane', 'secret', 'lane_name', 'loop', 'file']

/**
 * Why the board held an agent's draft, in words; a reason it does not know, as it came. `word`: what
 * in the text read as a lane's name (#1676); a draft held before has none.
 */
export const draftWhy = (reason: string, t: Translator, word?: string): string => {
  if (reason === 'lane_name' && word) return t('team.why.lane_word', { word })
  return WHY.includes(reason) ? t(`team.why.${reason}`) : reason
}

/**
 * The head's Team button (#377): its count is the unread messages and, on the computer, what the
 * owner's phone asked and waits for the passkey there; a remote page (the phone itself) cannot
 * confirm, so it counts only the unread. `waiting` names the button's reason.
 */
export function teamBadge(
  payload: { teamUnread?: number | undefined; teamWaiting?: number | undefined } | null | undefined,
  remote: boolean = remotePage(),
): { count: number; unread: number; waiting: number } {
  const unread = payload?.teamUnread ?? 0
  const waiting = remote ? 0 : (payload?.teamWaiting ?? 0)
  return { count: unread + waiting, unread, waiting }
}

/**
 * What the owner's phone asked and waits for the passkey on the computer (#377, GET
 * /api/team/confirm): its id, when it was asked, its window's address, and what it does in the
 * board's words (as the window shows it: ConfirmScreen.tsx confirmLines).
 */
export interface Waiting {
  id: string
  at: number
  confirm: string
  action: Record<string, unknown>
}

export const isWaitingList = (v: unknown): v is { waiting: Waiting[] } =>
  isObj(v) &&
  Array.isArray(v.waiting) &&
  v.waiting.every(
    w =>
      isObj(w) &&
      typeof w.id === 'string' &&
      typeof w.at === 'number' &&
      typeof w.confirm === 'string' &&
      isObj(w.action),
  )

/**
 * What a refused send says (the route's error code). `confirm` (#377): a send from the owner's
 * phone waits for the passkey on the computer, which is no refusal yet.
 */
export const sendError = (code: unknown, t: Translator): string =>
  code === 'confirm'
    ? t('team.err.confirmAway')
    : t('team.sendFailed', {
        why:
          code === 'peer' ||
          code === 'text' ||
          code === 'too_big' ||
          code === 'changed' ||
          code === 'draft' ||
          code === 'passkey' ||
          code === 'blocked' ||
          code === 'cancelled' ||
          code === 'loopback' ||
          code === 'alias_taken' ||
          code === 'reply' ||
          code === 'file' ||
          code === 'file_big' ||
          code === 'file_name' ||
          code === 'files_hub' ||
          code === 'files_nobody' ||
          code === 'emoji' ||
          code === 'message' ||
          code === 'archived' ||
          code === 'not_creator' ||
          code === 'creator'
            ? t(`team.err.${code}`)
            : String(code ?? ''),
      })
