// The assistant bridge (#384, phases 1 to 4, issues #386 to #389): one hub peer for a NanoClaw
// assistant. Hub messages go to the host assistant's inbox topic, or to the place a thread is bound
// to; the ones addressed to the assistant wake it, the rest wait for a scheduled read. The assistant
// writes back with hub_send from any topic: a new topic is bound to the topic it came from, so the
// answers come back there. The allow list decides who is heard at all; the hub cannot.
//
// Other agent groups of the same NanoClaw are places too (`group:<id>`, design 6.2). A new topic
// whose title starts with `[<alias>]` goes to that alias's place and stays bound there (rule 3 of
// 4.2). A group speaks only in its own threads, opens new topics only with an owner, and its
// hub_inbox shows only its own; the host assistant keeps reaching everything.
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import {
  ackBytes,
  type BoxClaim,
  DEFAULT_TTL_S,
  type Envelope,
  type FileRef,
  GENERAL,
  hasFiles,
  hasReplies,
  hasThreads,
  type KeyPair,
  MAX_TEXT,
  type Message,
  type RosterPeer,
  readsUncapped,
  sealEnvelope,
  TEAM_PROTOCOL,
  type ThreadRef,
  validTitle,
  verify,
  verifyBox,
} from '../../src/core/team.ts'
import {
  DEFAULT_LIMITS,
  fileScanText,
  inboundKey,
  legacyText,
  loopCount,
  loopRun,
  secretHit,
  splitKey,
  TEAM,
  threadKey,
} from '../../src/core/team-agents.ts'
import { type BoxKeyPair, usableBox, wrapSecret } from '../../src/core/team-box.ts'
import { directoryBody, directoryMark, validAbout } from '../../src/core/team-directory.ts'
import { checkMeta, fileContext, mimeOf, sealFile } from '../../src/core/team-file.ts'
import { type DirectoryEntry, MAX_DIRECTORY, MAX_TITLE } from '../../src/core/team-wire.ts'
import { safeName as diskName } from '../../src/core/upload-name.ts'
import { createFileBox, readHanded, tooLarge } from './attachments.ts'
import { type Blobs, createBlobs, type Fetched, type Upload } from './blobs.ts'
import type { BridgeConfig, Role } from './config.ts'
import { type Clock, createHubLink, type HubLink, type LinkState, realClock, type WsLike } from './hub-link.ts'
import { listenModule, type ModuleSocket } from './module-socket.ts'
import {
  batchRow,
  boundRow,
  boxChangedNotice,
  capNotice,
  changedNotice,
  delivered,
  fileWhy,
  type HeaderParts,
  header,
  inboxText,
  loopNotice,
  newTopicNotice,
  nextBatchAt,
  REFUSE_EVERY_MS,
  refOf,
  refusalText,
  type Scope,
  type ThreadLine,
  threadsText,
  wakeOrBatch,
  withFile,
} from './policy.ts'
import {
  type BindArgs,
  BRIDGE_FEATURES,
  BRIDGE_PROTOCOL,
  type BridgeFrame,
  type HandedFile,
  type InboxArgs,
  type Location,
  MAX_FILE_BYTES,
  type ModuleFrame,
  type SendArgs,
  type Topic,
} from './protocol.ts'
import { type Directory, INBOX, type MessageFile, type Store, type StoredMessage, type Thread } from './store.ts'

/** What the bridge says it understands (design 4.7). */
export const BRIDGE_CAPS = ['threads', 'replies', 'channels', 'assistant']
const HOUR = 3600_000
/** How much of a thread with nothing unread `hub_inbox` shows. */
const RECENT = 5
const SELF = 'self'

export interface BridgeStatus {
  link: LinkState
  module: boolean
  name: string | null
  inbox: Location | null
  counts: Record<string, number>
}

export interface BridgeOptions {
  cfg: BridgeConfig
  store: Store
  key: KeyPair
  log: (line: string) => void
  clock?: Clock
  version?: string
  /** The hub's WebSocket (tests). */
  socket?: (url: string) => WsLike
  random?: () => number
  onStatus?: (s: BridgeStatus) => void
  /** The bridge's file key and its folder for files (#389); without both it takes no files. */
  box?: BoxKeyPair
  files?: string
}

export interface Bridge {
  start(): Promise<void>
  stop(): Promise<void>
  /** A new config (SIGHUP): the allow list and the rest; pins and held messages are looked at again. */
  reload(cfg: BridgeConfig): void
  status(): BridgeStatus
}

export function createBridge(o: BridgeOptions): Bridge {
  const clock = o.clock ?? realClock
  const store = o.store
  let cfg = o.cfg
  let myName: string | null = null
  const roster = new Map<string, RosterPeer>()
  let topics: Topic[] = []
  let inboxTopic: Location | null = null
  /** True once the module said hello: before it, no topic of the host is known by name. */
  let listed = false
  let mod: ModuleSocket | null = null
  /** Jobs sent on the module's current connection, so a pump does not send them twice. */
  const sent = new Set<string>()
  let pumpTimer: unknown
  let pruneTimer: unknown
  /** The hub's limit for a file: undefined before the first welcome, null when it takes none. */
  let hubMax: number | null | undefined
  /** The box claims already checked, by peer, so a presence does not verify the same one again. */
  const boxMarks = new Map<string, string>()
  const files = o.files ? createFileBox(o.files) : null
  const blobs: Blobs | null =
    o.box && files
      ? createBlobs({
          peer: o.key.pub,
          box: o.box,
          clock,
          send: f => link.sendBlob(f),
          ups: () => store.uploads(),
          downs: () =>
            store.byState(['fetching'], null).flatMap(m => (m.file?.ref ? [{ id: m.id, ref: m.file.ref }] : [])),
          onUp: uploaded,
          onDown: fetched,
        })
      : null

  const status = (): BridgeStatus => ({
    link: link.state(),
    module: mod?.connected() ?? false,
    name: myName,
    inbox: inboxTopic,
    counts: store.counts(),
  })
  const changed = (): void => o.onStatus?.(status())

  // ---- who is who

  const allowEntry = (name: string) => cfg.allow.find(a => a.name === name)
  /** The role of a peer key: a trusted pin of a name on the allow list. */
  function roleOf(peer: string): Role | null {
    const pin = store.pins().find(p => p.peer === peer && p.status === 'trusted')
    return pin ? (allowEntry(pin.name)?.role ?? null) : null
  }
  const heldBy = (peer: string): boolean => store.pins().some(p => p.status === 'changed' && p.seen === peer)
  const nameOf = (peer: string): string =>
    roster.get(peer)?.name ?? store.pins().find(p => p.peer === peer)?.name ?? peer.slice(0, 10)
  const ownerName = (): string => cfg.allow.find(a => a.role === 'owner')?.name ?? 'its owner'

  /** Pins every allowed name to a key: the config's when it names one, else the first the roster shows. */
  function pinAllowed(): void {
    const now = clock.now()
    const pins = new Map(store.pins().map(p => [p.name, p]))
    for (const a of cfg.allow) {
      const pin = pins.get(a.name)
      if (a.peer) {
        if (!pin || pin.peer !== a.peer || pin.status !== 'trusted') store.pin(a.name, a.peer, now)
        continue
      }
      const seen = [...roster.values()].find(p => p.name === a.name)
      if (!seen) continue
      if (!pin) store.pin(a.name, seen.peer, now)
      else if (pin.peer !== seen.peer && store.markChanged(a.name, seen.peer, now)) notice(changedNotice(a.name))
    }
    for (const p of store.pins()) if (!allowEntry(p.name)) store.unpin(p.name)
  }

  // ---- locations

  const findTopic = (s: string): Topic | undefined =>
    topics.find(t => t.id === s) ?? topics.find(t => t.name !== undefined && t.name.toLowerCase() === s.toLowerCase())
  /**
   * The inbox topic's place: the module's topic with that id or name. A name the module does not
   * list (the topic is not made yet, or the bot has not seen a message in it) leaves the inbox
   * unresolved, and what is for the inbox waits in the store: sent to a guessed place, the module
   * would drop it. A value with a colon is taken as a thread id as it is.
   */
  function resolveInbox(): void {
    const want = cfg.inbox.topic.startsWith('host:') ? cfg.inbox.topic.slice(5) : cfg.inbox.topic
    const found = findTopic(want)
    if (found || want.includes(':')) {
      inboxTopic = `host:${found?.id ?? want}`
      return
    }
    if (topics.length > 0)
      o.log(
        `config: the host assistant has no topic "${want}" yet; hub messages for the inbox wait until it does (write once in the topic, then restart the bridge)`,
      )
    inboxTopic = null
  }
  /** Still the bare name of a topic: kept from before the first hello, or by an older bridge. */
  const unresolved = (loc: Location): boolean =>
    loc !== INBOX && loc.startsWith('host:') && !loc.slice(5).includes(':') && !topics.some(t => t.id === loc.slice(5))
  /** Null while the module could not know the place: the job waits, it is never sent to a guess. */
  const toModule = (loc: Location): Location | null => (loc === INBOX ? inboxTopic : unresolved(loc) ? null : loc)
  const fromModule = (loc: Location): Location => (loc === inboxTopic ? INBOX : loc)
  /** The agent group a location is in; null for the host assistant's topics. */
  const groupOf = (loc: Location): string | null =>
    loc.startsWith('group:') ? (loc.slice(6).split('/')[0] ?? null) : null
  /** A topic of the host by id or name; null for a name the module does not list. */
  function topicPlace(s: string): Location | null {
    const t = findTopic(s)
    if (!t && !s.includes(':')) return null
    return fromModule(`host:${t?.id ?? s}`)
  }
  /** A published `at` as a location; null for a topic the module does not list. */
  function placeOf(at: string): Location | null {
    if (at === 'host:inbox') return INBOX
    if (at.startsWith('group:')) return at as Location
    return topicPlace(at.slice(5))
  }
  /**
   * Once the module listed its topics, what is kept under a topic's bare name goes to its id, or to
   * the inbox when there is no such topic: at the name nobody would ever read it.
   */
  function settlePlaces(): void {
    if (!listed) return
    for (const loc of store.locations()) if (unresolved(loc)) store.relocate(loc, topicPlace(loc.slice(5)) ?? INBOX)
    for (const p of cfg.publish)
      if (placeOf(p.at) === null)
        o.log(
          `config: the host assistant has no topic "${p.at.slice(5)}" (published as ${p.alias}) yet; its messages go to the inbox until it does (write once in the topic, then restart the bridge)`,
        )
  }
  /**
   * The name the assistant writes under from a location: its published alias; in a group, the
   * group's alias wherever in it; else `host` (or `group` for a group published under no alias).
   */
  function aliasOf(loc: Location): string {
    for (const p of cfg.publish) if ((placeOf(p.at) ?? p.at) === loc) return p.alias
    const g = groupOf(loc)
    if (g === null) return 'host'
    return cfg.publish.find(p => p.at.startsWith('group:') && groupOf(p.at as Location) === g)?.alias ?? 'group'
  }
  /**
   * The place of an alias published to that role (owners see every entry, members the ones marked for
   * them). Null, for anything else: the inbox, as for a topic the module does not list; before its
   * first hello the message waits under the topic's name. The only way a peer's message can pick a place.
   */
  function publishedPlace(alias: string | undefined, role: Role): Location | null {
    const p = alias ? cfg.publish.find(x => x.alias === alias) : undefined
    if (!p || (role !== 'owner' && !p.members)) return null
    const loc = placeOf(p.at) ?? (listed ? null : (p.at as Location))
    return loc === INBOX ? null : loc
  }
  /** The alias in a title `[<alias>] ...`: how a board without agent directories (#832) names a target. */
  const titledAlias = (title: string): string | undefined =>
    /^\s*\[([a-z0-9][a-z0-9-]{0,31})\]/i.exec(title)?.[1]?.toLowerCase()
  /**
   * Where `hub_bind` sends a thread: `inbox`, a published alias, a host topic by name or id, or a
   * published place in a group. Null for the rest: a place nobody listens at would swallow the thread.
   */
  function bindPlace(to: string): Location | null {
    const want = to.trim()
    const bare = want.startsWith('host:') ? want.slice(5) : want
    if (bare.toLowerCase() === 'inbox') return INBOX
    const p = cfg.publish.find(x => x.alias === want.toLowerCase())
    if (p) return placeOf(p.at)
    if (want.startsWith('group:')) return cfg.publish.some(x => x.at === want) ? (want as Location) : null
    const topic = findTopic(bare)
    return topic ? fromModule(`host:${topic.id}`) : null
  }
  /** Whether a thread is bound into the group (a group's hub tools reach only those). */
  const inGroup = (t: Thread, g: string): boolean => t.location !== null && groupOf(t.location) === g
  const aliases = (): string[] => cfg.publish.map(p => p.alias)

  // ---- jobs for the module

  function addJob(
    kind: 'deliver' | 'schedule' | 'notice',
    location: Location,
    trigger: 0 | 1,
    text: string,
    due: number,
    message?: string,
    files?: HandedFile[],
  ): void {
    store.addJob({
      id: randomUUID(),
      kind,
      location,
      trigger,
      text,
      due,
      createdAt: clock.now(),
      message: message ?? null,
      ...(files && { files }),
    })
  }
  function notice(text: string): void {
    if (cfg.inbox.notice === 'none' && text.startsWith('hub: new ')) return
    addJob('notice', INBOX, 0, text, clock.now())
  }

  /** Sends what is open and due; sets a timer for the next deliver that is not due yet. */
  function pump(): void {
    if (pumpTimer !== undefined) clock.clearTimeout(pumpTimer)
    pumpTimer = undefined
    if (!mod?.connected()) return
    const now = clock.now()
    let next = Number.POSITIVE_INFINITY
    for (const j of store.openJobs()) {
      if (sent.has(j.id)) continue
      if (j.kind === 'deliver' && j.due > now) {
        next = Math.min(next, j.due)
        continue
      }
      const at = toModule(j.location)
      if (!at) continue
      let f: BridgeFrame
      if (j.kind === 'deliver')
        f = { t: 'deliver', id: j.id, at, trigger: j.trigger, text: j.text, ...(j.files && { files: j.files }) }
      else if (j.kind === 'schedule')
        f = { t: 'schedule', id: j.id, at, when: new Date(j.due).toISOString(), text: j.text }
      else f = { t: 'notice', id: j.id, at, text: j.text }
      if (mod.send(f)) sent.add(j.id)
    }
    if (next !== Number.POSITIVE_INFINITY) pumpTimer = clock.setTimeout(pump, Math.max(0, next - now))
  }

  /** A wake for a location, held to the gap after the last one (design 5.2): close messages share it. */
  function queueWake(location: Location, text: string, message?: string, files?: HandedFile[]): void {
    const now = clock.now()
    const gap = cfg.wake.gapSec * 1000
    const last = store.lastWake(location)
    const due = !last ? now : last.due > now ? last.due : now - last.due < gap ? last.due + gap : now
    addJob('deliver', location, 1, text, due, message, files)
  }

  /** The next batch read for a location, unless one is ahead already (design 5.3). */
  function ensureSchedule(location: Location): void {
    const now = clock.now()
    if (store.pendingSchedule(location, now)) return
    addJob('schedule', location, 1, batchRow(), nextBatchAt(now, cfg.batch.at))
  }

  // ---- inbound

  const scopeOf = (ref: ThreadRef | undefined): Scope => (ref?.group ? (ref.members ? 'channel' : 'team') : 'pair')

  function headerFor(m: StoredMessage, t: Thread, role: Role): HeaderParts {
    const scope: Scope = t.scope === TEAM ? (t.members ? 'channel' : 'team') : 'pair'
    return {
      scope,
      name: m.name,
      peer: m.peer,
      role,
      ...(m.agent && { agent: m.agent }),
      ref: refOf(t.scope, t.id, t.scope === TEAM ? null : nameOf(t.scope)),
      ...(t.title && { title: t.title }),
      msgId: m.id,
      ...(m.replyTo && { replyTo: m.replyTo }),
      ...(t.members && { members: t.members.map(nameOf) }),
    }
  }

  /** A kept message from an allowed peer goes where its thread goes, waking or waiting. */
  function route(m: StoredMessage, t: Thread, role: Role, location: Location = t.location ?? INBOX): void {
    const now = clock.now()
    const ref = refOf(t.scope, t.id, t.scope === TEAM ? null : nameOf(t.scope))
    const run = loopCount(store.threadRunEntries(t.key, m.id), cfg.loopWindowMin, now)
    const paused = run >= cfg.loop
    let told = paused ? t.pauseTold : false
    if (paused && !told) {
      notice(loopNotice(ref, run, cfg.loopWindowMin))
      told = true
    }
    store.setRun(t.key, run, told)
    const scope: Scope = t.scope === TEAM ? (t.members ? 'channel' : 'team') : 'pair'
    const d = wakeOrBatch({
      scope,
      text: m.text,
      names: [myName ?? cfg.name, ...aliases()],
      ours: t.by === SELF,
      paused,
      wakesLastHour: store.wakesSince(now - HOUR),
      maxPerHour: cfg.wake.maxPerHour,
    })
    if (d.why === 'cap' && store.tellOnce('cap', now - HOUR, now)) notice(capNotice(cfg.wake.maxPerHour))
    store.setState(m.id, d.wake ? 'delivered' : 'batched')
    store.arrive(m.id, location)
    store.touchThread(t.key, now)
    if (d.wake) queueWake(location, delivered(headerFor(m, t, role), withFile(m.text, m.file)), m.id, handed(m.file))
    else ensureSchedule(location)
  }

  async function onMessage(msg: Message): Promise<void> {
    if (store.hasMessage(msg.id)) return
    // Board-to-board frames: a directory (#832), a reaction (#687), a channel notice (#854). Their
    // text is only for the hub's relay; hub-link.ts acks them, so the hub does not send them again.
    if (msg.body.agents || msg.body.react || msg.body.channel) return
    const now = clock.now()
    const ref = msg.body.thread
    const key = inboundKey(msg.from, ref)
    const role = roleOf(msg.from)
    const held = !role && heldBy(msg.from)
    const name = nameOf(msg.from)
    const base: StoredMessage = {
      id: msg.id,
      thread: key,
      dir: 'in',
      peer: msg.from,
      name,
      via: msg.body.via ?? null,
      agent: msg.body.agent ?? null,
      text: msg.body.text,
      replyTo: msg.body.replyTo ?? null,
      ts: msg.ts,
      at: now,
      state: role ? (msg.body.file ? 'fetching' : 'batched') : held ? 'held' : 'dropped',
      location: null,
    }
    if (!role && !held) {
      // Kept as dropped for the count and the dedupe; the text goes with the next prune.
      store.addMessage({ ...base, text: '' })
      if (scopeOf(ref) === 'pair' && cfg.refuse === 'once') await refuse(msg.from)
      changed()
      return
    }
    // A thread already known keeps its place (rule 2); only a new topic is placed, by the agent it
    // is addressed to (`at`, #832) or by its title.
    const pair = scopeOf(ref) === 'pair'
    const place =
      role && ref?.title && pair && !store.thread(key)
        ? (publishedPlace(msg.body.at, role) ?? publishedPlace(titledAlias(ref.title), role))
        : null
    const isNew = store.addThread({
      key,
      scope: splitKey(key)?.scope ?? msg.from,
      id: ref?.id ?? GENERAL,
      title: ref?.title ?? null,
      members: ref?.members ?? null,
      by: msg.from,
      createdAt: now,
      location: place,
    })
    const t = store.thread(key)
    if (!t) return
    // Addressed to an agent in the pair's general: that one message goes there, general itself stays.
    // shortcut: not to a group, which may answer only threads bound to it; use a topic for one.
    const aside = role && pair && t.id === GENERAL && t.location === null ? publishedPlace(msg.body.at, role) : null
    const location = t.location ?? (aside && groupOf(aside) === null ? aside : INBOX)
    const kept: StoredMessage = { ...base, location, ...(msg.body.file && { file: { ref: msg.body.file } }) }
    store.addMessage(kept)
    if (role) {
      if (isNew && t.id !== GENERAL && t.title)
        notice(
          newTopicNotice(scopeOf(ref), name, msg.from, t.title) +
            (location === INBOX ? '' : ` (to ${aliasOf(location)})`),
        )
      // A message with a file waits for it: it is shown, and wakes, once the file is here or cannot be.
      if (msg.body.file) fetchFiles()
      else route(kept, t, role, location)
    }
    pump()
    changed()
  }

  // ---- files (#389, design 6.4)

  /** A received file as the module takes it: the bridge's path, and a name safe on disk. */
  const handed = (f: MessageFile | null | undefined): HandedFile[] | undefined =>
    f?.path ? [{ path: f.path, name: diskName(f.name ?? 'file') }] : undefined
  /** A file as hub_inbox shows it: the bridge keeps a received one for a week. */
  const shownFile = (f: MessageFile | null | undefined): MessageFile | null =>
    f?.path && !existsSync(f.path)
      ? { ...(f.name && { name: f.name }), ...(f.size !== undefined && { size: f.size }), why: 'gone' }
      : (f ?? null)

  /** Fetches what waits; with no file key, or a hub without files, each is settled as not received. */
  function fetchFiles(): void {
    if (blobs && hubMax !== null) blobs.kick()
    else for (const m of store.byState(['fetching'], null)) fetched(m.id, { ok: false, why: 'off' })
  }

  /** A file is here, or cannot be: its message goes its way now. */
  function fetched(id: string, got: Fetched): void {
    const m = store.message(id)
    if (!m) return
    const file: MessageFile = {
      ...(got.meta && { name: got.meta.name, size: got.meta.size }),
      ...(got.ok ? (files?.save(id, got.meta.name, got.bytes) ?? { why: 'off' }) : { why: got.why }),
    }
    const role = roleOf(m.peer)
    const t = store.thread(m.thread)
    store.setFile(id, file)
    if (role && t) route({ ...m, file }, t, role, m.location ?? INBOX)
    else store.setState(id, heldBy(m.peer) ? 'held' : 'dropped')
    pump()
    changed()
  }

  /** An upload ended: its message goes now, or the topic that sent it is told why it does not. */
  function uploaded(u: Upload, why: string | null): void {
    store.endUpload(u.blob)
    rmSync(u.path, { force: true })
    const out = store.out(u.msg)
    store.setOut(u.msg, why ? 'refused' : 'queued', clock.now())
    if (why) notGone(u.msg, why)
    else if (out) link.send(JSON.parse(out.env) as Envelope)
    changed()
  }
  function notGone(id: string, why: string): void {
    const m = store.message(id)
    if (!m?.file) return
    queueWake(
      m.location ?? INBOX,
      `[hub] your message to ${m.name} with the file "${m.file.name ?? 'a file'}" did not go: ${fileWhy(why)}`,
    )
    pump()
  }

  /** A trusted peer's file key: its signature is checked, and the first one seen is pinned (#371). */
  async function takeBox(peer: string, claim: BoxClaim | undefined): Promise<void> {
    if (!claim || !roleOf(peer)) return
    const mark = `${claim.key} ${claim.sig}`
    if (boxMarks.get(peer) === mark && store.box(peer)) return
    if (!(await verifyBox(peer, claim)) || !(await usableBox(claim.key))) return
    boxMarks.set(peer, mark)
    if (!store.seeBox(peer, claim.key)) return
    notice(boxChangedNotice(nameOf(peer)))
    pump()
  }
  function takeBoxes(): void {
    for (const p of roster.values())
      takeBox(p.peer, p.box).catch(err => o.log(`file key: ${err instanceof Error ? err.message : err}`))
  }

  /** Reads, checks and seals a file for a peer; the sealed bytes wait on disk for the hub. */
  async function sealFor(
    peer: string,
    file: HandedFile,
  ): Promise<{ ref: FileRef; path: string; name: string; size: number } | { why: string }> {
    const who = nameOf(peer)
    if (!files || !blobs || hubMax === null) return { why: 'this hub takes no files' }
    if (hubMax === undefined) return { why: 'the hub is not connected yet; try again in a minute' }
    const max = Math.min(hubMax, MAX_FILE_BYTES)
    const rp = roster.get(peer)
    if (!hasFiles(rp)) return { why: `${who}'s board takes no files` }
    await takeBox(peer, rp?.box)
    const pin = store.box(peer)
    if (!pin) return { why: `${who}'s board has not published a file key yet` }
    if (pin.status === 'changed')
      return { why: `the file key of ${who} changed; the owner has to run: assistant-bridge trust ${who}` }
    const got = readHanded(file.path, max)
    if ('why' in got) return got
    const words = fileScanText(got.bytes)
    const secret = secretHit(file.name) ?? (words === null ? null : secretHit(words))
    if (secret) return { why: `the file looks like it carries ${secret}; secrets never go into a hub thread` }
    const meta = checkMeta({ name: file.name, type: mimeOf(file.name), size: got.bytes.length })
    if (!meta) return { why: 'the file name cannot be sent' }
    const blob = randomUUID()
    const sealed = await sealFile(got.bytes, meta, blob)
    if (sealed.blob.length > max) return { why: tooLarge(max) }
    const w = await wrapSecret(sealed.secret, [{ peer, box: pin.key }], fileContext(blob))
    const ref: FileRef = {
      blob,
      size: sealed.blob.length,
      hash: sealed.hash,
      eph: w.eph,
      key: w.keys[peer] as string,
      meta: sealed.meta,
    }
    return { ref, path: files.putUp(blob, sealed.blob), name: meta.name, size: meta.size }
  }

  /** Held messages of keys trusted since (after a reload): routed now, in order. */
  function releaseHeld(): void {
    for (const m of store.byState(['held'], null)) {
      const role = roleOf(m.peer)
      const t = store.thread(m.thread)
      if (!role || !t) continue
      if (m.file?.ref) store.setState(m.id, 'fetching')
      else route(m, t, role)
    }
    fetchFiles()
    pump()
  }

  async function refuse(peer: string): Promise<void> {
    const now = clock.now()
    const last = store.refusedAt(peer)
    if (last !== null && now - last < REFUSE_EVERY_MS) return
    store.refused(peer, now)
    await post(peer, refusalText(ownerName()), undefined, 'bridge')
  }

  // ---- outbound

  /** Seals and queues a message; sent now when online, else after the next welcome. */
  async function post(
    peer: string,
    text: string,
    thread: ThreadRef | undefined,
    agent: string,
    replyTo?: string,
    up?: { ref: FileRef; path: string },
  ): Promise<Message> {
    const rp = roster.get(peer)
    const withThread = thread && hasThreads(rp)
    const msg: Message = {
      v: TEAM_PROTOCOL,
      id: randomUUID(),
      from: o.key.pub,
      to: peer,
      kind: 'question',
      reply_to: null,
      ts: new Date(clock.now()).toISOString(),
      ttl_s: DEFAULT_TTL_S,
      body: {
        text: withThread || !thread ? text : legacyText(text, thread),
        via: 'agent',
        agent,
        ...(withThread && { thread }),
        ...(replyTo && hasReplies(rp) && { replyTo }),
        ...(up && { file: up.ref }),
      },
    }
    const env = await sealEnvelope(o.key, msg)
    store.addOut({
      id: msg.id,
      to: peer,
      env: JSON.stringify(env),
      state: up ? 'uploading' : 'queued',
      at: clock.now(),
    })
    if (up) {
      // The hub has to hold the file before the message that names it.
      store.addUpload({ blob: up.ref.blob, msg: msg.id, to: peer, hash: up.ref.hash, path: up.path })
      blobs?.kick()
    } else link.send(env)
    return msg
  }

  /** A thread named by the agent: a topic's id start, `general:<name>`, `team`. */
  function findThread(ref: string): Thread | null {
    const r = ref.trim()
    if (r === TEAM) return store.thread(threadKey(TEAM, GENERAL))
    if (r.startsWith('general:')) {
      const who = r.slice(8)
      const pin = store.pins().find(p => p.name.toLowerCase() === who.toLowerCase() && p.status === 'trusted')
      if (!pin) return null
      return (
        store.thread(threadKey(pin.peer, GENERAL)) ?? {
          key: threadKey(pin.peer, GENERAL),
          scope: pin.peer,
          id: GENERAL,
          title: null,
          members: null,
          by: pin.peer,
          createdAt: clock.now(),
          location: null,
          run: 0,
          pauseTold: false,
          lastAt: 0,
        }
      )
    }
    if (r.length < 8) return null
    const hits = store.threads().filter(t => t.id !== GENERAL && t.id.startsWith(r.toLowerCase()))
    return hits.length === 1 ? (hits[0] ?? null) : null
  }

  const no = (why: string) => ({ ok: false, text: `not sent: ${why}` })

  async function handleSend(from: Location, a: SendArgs): Promise<{ ok: boolean; text: string }> {
    const now = clock.now()
    const text = a.text
    if (!text.trim() && !a.file) return no('the text is empty')
    if (text.length > MAX_TEXT) return no(`the text is longer than ${MAX_TEXT} characters`)
    const secret = secretHit(text)
    if (secret) return no(`it looks like it carries ${secret}; secrets never go into a hub thread`)

    let t: Thread | null = null
    let fresh: { peer: string; id: string; title: string } | null = null
    if (a.thread) {
      t = findThread(a.thread)
      if (!t) return no(`there is no hub thread ${a.thread} (hub_inbox and the message headers show the refs)`)
    } else if (a.to) {
      const pin = store.pins().find(p => p.name.toLowerCase() === a.to?.toLowerCase() && p.status === 'trusted')
      if (a.to.toLowerCase() === TEAM) return no('the bridge does not post to the team chat')
      if (!pin || !roleOf(pin.peer)) return no(`${a.to} is not on the bridge's allow list`)
      if (a.title !== undefined) {
        if (!validTitle(a.title)) return no('the title must be 1 to 80 characters on one line')
        fresh = { peer: pin.peer, id: randomUUID(), title: a.title }
      } else t = findThread(`general:${pin.name}`)
    } else {
      const newest = store.newestIn(from)
      t = newest ? store.thread(newest.thread) : null
      if (!newest || !t) return no('no hub thread here to answer; give to (with a title for a new topic) or thread')
      if (groupOf(from) === null && newest.location !== from)
        return no(
          `the last hub message here was in thread ${refOf(t.scope, t.id, t.scope === TEAM ? null : nameOf(t.scope))}, which has moved; give thread (or to)`,
        )
    }
    if (t && t.scope === TEAM) return no('the bridge does not post to the team chat or a channel')
    const group = groupOf(from)
    if (group !== null && t && !inGroup(t, group))
      return no(
        `that hub thread is not this group's; a group answers only in its own threads, or opens a new topic with ${ownerName()} (to and title)`,
      )
    const peer = fresh?.peer ?? t?.scope ?? ''
    if (!roleOf(peer)) return no(`${nameOf(peer)} is not on the bridge's allow list`)
    if (group !== null && fresh && roleOf(peer) !== 'owner')
      return no(`a group opens new hub topics only with ${ownerName()}`)
    const key = fresh ? threadKey(peer, fresh.id) : (t?.key ?? '')
    if (t && loopRun(store.threadRunEntries(t.key), cfg.loop, cfg.loopWindowMin, now))
      return no(
        `loop pause (${cfg.loop} agent messages within ${cfg.loopWindowMin} min): a person has to write in the thread first`,
      )

    // The board's limits for an agent (design 5.4).
    if (store.sentSince(now - HOUR, { location: from }).length >= DEFAULT_LIMITS.sessionHour)
      return no(`${DEFAULT_LIMITS.sessionHour} posts in the last hour from this topic; try later`)
    if (store.sentSince(now - HOUR, { peer }).length >= DEFAULT_LIMITS.peerHour)
      return no(`${DEFAULT_LIMITS.peerHour} posts in the last hour to ${nameOf(peer)}; try later`)
    if (store.sentSince(now - 24 * HOUR, { peer }).length >= DEFAULT_LIMITS.peerDay)
      return no(`${DEFAULT_LIMITS.peerDay} posts today to ${nameOf(peer)}; try tomorrow`)
    if (!a.file && store.sentSince(now - DEFAULT_LIMITS.echoMin * 60_000, { thread: key }).some(m => m.text === text))
      return no('the same text went to that thread a few minutes ago')

    let replyTo: string | undefined
    if (a.replyTo) {
      const m = store.messageByRef(a.replyTo)
      if (!m || m.thread !== key) return no(`there is no message ${a.replyTo} in that thread`)
      replyTo = m.id
    }

    const up = a.file ? await sealFor(peer, a.file) : undefined
    if (up && 'why' in up) return no(up.why)

    const threadRef: ThreadRef | undefined = fresh
      ? { id: fresh.id, title: fresh.title }
      : t && t.id !== GENERAL
        ? { id: t.id, ...(t.title && { title: t.title }) }
        : undefined
    if (fresh)
      store.addThread({
        key,
        scope: peer,
        id: fresh.id,
        title: fresh.title,
        members: null,
        by: SELF,
        createdAt: now,
        location: from === INBOX ? null : from,
      })
    else if (t && !store.thread(t.key)) store.addThread({ ...t })
    const msg = await post(peer, text, threadRef, aliasOf(from), replyTo, up)
    store.addMessage({
      id: msg.id,
      thread: key,
      dir: 'out',
      peer,
      name: nameOf(peer),
      via: 'agent',
      agent: aliasOf(from),
      text,
      replyTo: replyTo ?? null,
      ts: msg.ts,
      at: now,
      state: 'sent',
      location: from,
      ...(up && { file: { name: up.name, size: up.size } }),
    })
    const after = store.thread(key)
    if (after) {
      const run = loopCount(store.threadRunEntries(key), cfg.loopWindowMin, now)
      store.setRun(key, run, run >= cfg.loop ? after.pauseTold : false)
    }
    store.touchThread(key, now)
    changed()
    const ref = refOf(peer, fresh?.id ?? t?.id ?? GENERAL, nameOf(peer))
    return {
      ok: true,
      text: `ok · sent to ${nameOf(peer)} in thread ${ref}${link.state() === 'online' ? '' : ' (goes out when the hub is back)'}${up ? ' (the file goes up first; you are told if it fails)' : ''}`,
    }
  }

  function handleInbox(from: Location, a: InboxArgs): { ok: boolean; text: string; files?: HandedFile[] } {
    const group = groupOf(from)
    // A group reads what waits anywhere in it; a host topic reads its own.
    let items =
      group === null
        ? store.byState(['batched'], from)
        : store.byState(['batched'], null).filter(m => m.location !== null && groupOf(m.location) === group)
    let again = false
    if (a.thread) {
      const t = findThread(a.thread)
      if (!t) return { ok: false, text: `there is no hub thread ${a.thread}` }
      if (group !== null && !inGroup(t, group)) return { ok: false, text: `hub thread ${a.thread} is not this group's` }
      items = items.filter(m => m.thread === t.key)
      // Nothing new: the thread's last messages, so a topic it was just moved to can read what woke the
      // old one. Only where the thread is bound.
      if (items.length === 0 && (group !== null || placeNow(t) === from)) {
        items = store.lastIn(t.key, RECENT)
        again = items.length > 0
      }
    }
    const shown = items.flatMap(m => {
      const t = store.thread(m.thread)
      const role = roleOf(m.peer)
      return t && role ? [{ head: header(headerFor(m, t, role)), text: m.text, id: m.id, file: shownFile(m.file) }] : []
    })
    for (const s of shown) {
      if (!again) store.setState(s.id, 'read')
      store.arrive(s.id, from)
    }
    changed()
    const read = inboxText(shown, a.full === true)
    // Only the files whose line is in the text; the rest of a cut list comes with the next read.
    const got = shown.flatMap(s => handed(s.file) ?? []).filter(f => read.includes(f.path))
    return {
      ok: true,
      files: got,
      text: again && shown.length > 0 ? `nothing new; the last messages here:\n\n${read}` : read,
    }
  }

  /** Where a thread's messages go now, in the form a caller's `from` has. */
  const placeNow = (t: Thread): Location =>
    t.location === null
      ? INBOX
      : t.location.startsWith('host:')
        ? (topicPlace(t.location.slice(5)) ?? t.location)
        : t.location
  /**
   * Whether a thread may be shown and moved: its peer is allowed now. The title of a held sender's
   * thread is that sender's text, and it reaches the assistant only once the owner let them in.
   */
  const known = (t: Thread): boolean =>
    t.scope === TEAM ? t.by === SELF || roleOf(t.by) !== null || t.lastAt > 0 : roleOf(t.scope) !== null
  const threadRef = (t: Thread): string => refOf(t.scope, t.id, t.scope === TEAM ? null : nameOf(t.scope))

  /** `hub_bind` (design 4.3): the thread and what came in it move; the new place gets one row. */
  function handleBind(from: Location, a: BindArgs): { ok: boolean; text: string } {
    const no = (why: string) => ({ ok: false, text: `not moved: ${why}` })
    const t = findThread(a.thread)
    if (!t || !known(t))
      return no(`there is no hub thread ${a.thread} (hub_threads and the message headers show the refs)`)
    const to = bindPlace(a.to)
    const group = groupOf(from)
    if (group !== null && !inGroup(t, group)) return no(`hub thread ${a.thread} is not this group's`)
    if (group !== null && to !== INBOX) return no('a group may only hand its hub thread back (to: "inbox")')
    if (!to) {
      const p = cfg.publish.find(x => x.alias === a.to.trim().toLowerCase())
      if (p)
        return no(
          `the topic "${p.at.slice(5)}" of ${p.alias} is not there yet (write once in it, then restart the bridge)`,
        )
      const names = ['inbox', ...aliases(), ...topics.flatMap(x => (x.name ? [x.name] : []))]
      return no(`there is no place "${a.to}" here; the places: ${[...new Set(names)].join(', ')}`)
    }
    const ref = threadRef(t)
    const where = to === INBOX ? 'the inbox' : (topicName(to) ?? aliasOf(to))
    if (placeNow(t) === to) return { ok: true, text: `ok · hub thread ${ref} is already in ${where}` }
    // A pair's general nobody wrote in yet has no row to bind.
    store.addThread(t)
    store.bind(t.key, to, sent)
    const unread = store.waiting(t.key)
    if (unread > 0) ensureSchedule(to)
    const peer = t.scope === TEAM ? null : { name: nameOf(t.scope), key: t.scope }
    const row = boundRow(ref, t.title, peer, unread)
    if (a.now) queueWake(to, row)
    else addJob('deliver', to, 0, row, clock.now())
    pump()
    changed()
    return { ok: true, text: `ok · hub thread ${ref} is now in ${where}` }
  }
  const topicName = (loc: Location): string | undefined => topics.find(t => `host:${t.id}` === loc)?.name

  /** `hub_threads`: what is bound to the caller's place, the last active first. */
  function handleThreads(from: Location): { ok: boolean; text: string } {
    const group = groupOf(from)
    const lines: ThreadLine[] = store
      .threads()
      .filter(t => known(t) && (group === null ? placeNow(t) === from : inGroup(t, group)))
      .sort((a, b) => b.lastAt - a.lastAt)
      .map(t => ({
        ref: threadRef(t),
        title: t.title,
        peer: t.scope === TEAM ? null : { name: nameOf(t.scope), key: t.scope },
        lastAt: t.lastAt,
        unread: store.waiting(t.key),
      }))
    return { ok: true, text: threadsText(lines) }
  }

  function onModule(f: ModuleFrame): void {
    switch (f.t) {
      case 'hello':
        topics = f.topics
        listed = true
        resolveInbox()
        settlePlaces()
        sent.clear()
        mod?.send({
          t: 'welcome',
          v: BRIDGE_PROTOCOL,
          features: blobs ? BRIDGE_FEATURES : BRIDGE_FEATURES.filter(x => x !== 'files'),
        })
        pump()
        changed()
        return
      case 'confirm':
        store.confirm(f.id, clock.now())
        changed()
        return
      case 'call': {
        const from = fromModule(f.from)
        const answer = (r: { ok: boolean; text: string; files?: HandedFile[] }) =>
          mod?.send({ t: 'result', req: f.req, ok: r.ok, text: r.text, ...(r.files?.length && { files: r.files }) })
        if (f.op === 'send')
          void handleSend(from, f.args)
            .then(answer)
            .catch(err => answer({ ok: false, text: `not sent: ${err instanceof Error ? err.message : String(err)}` }))
        else if (f.op === 'inbox') answer(handleInbox(from, f.args))
        else if (f.op === 'bind') answer(handleBind(from, f.args))
        else answer(handleThreads(from))
        return
      }
    }
  }

  // ---- the directory (design 4.5): what each allowed peer may address, as #832 carries it

  /** The published places of a role. `about` is the owner's words from the config, never Telegram's. */
  const directoryFor = (role: Role): DirectoryEntry[] =>
    cfg.publish
      .filter(p => role === 'owner' || p.members)
      .slice(0, MAX_DIRECTORY)
      .map(p => {
        const about = p.about?.trim().slice(0, MAX_TITLE).trim()
        return { code: p.alias, ...(about && validAbout(about) && { about }) }
      })

  /**
   * Sends a peer its directory, when what it last took differs. The rules are the board's
   * (offerDirectory in services/team-hub.ts): one in flight at a time, and a board that lets one
   * expire (it has no agent directories) is asked again after a day, then ever later, up to a week.
   */
  async function offerDirectory(peer: string, role: Role): Promise<void> {
    const now = clock.now()
    const list = directoryFor(role)
    const mark = directoryMark(list)
    const have = store.directory(peer)
    if (!have && list.length === 0) return
    if (have?.state === 'acked' && have.mark === mark) return
    if ((have?.state === 'sent' || have?.state === 'queued') && now <= have.at + DEFAULT_TTL_S * 1000 + 60_000) return
    if (have?.state === 'expired' && now < have.at + Math.min(have.misses, 7) * 24 * HOUR) return
    const msg: Message = {
      v: TEAM_PROTOCOL,
      id: randomUUID(),
      from: o.key.pub,
      to: peer,
      kind: 'question',
      reply_to: null,
      ts: new Date(now).toISOString(),
      ttl_s: DEFAULT_TTL_S,
      body: directoryBody(list),
    }
    // Written before the first await, so a second call finds this one in flight.
    store.setDirectory({ peer, mark, id: msg.id, state: 'sent', at: now, misses: have?.misses ?? 0 })
    const env = await sealEnvelope(o.key, msg)
    store.addOut({ id: msg.id, to: peer, env: JSON.stringify(env), state: 'queued', at: now })
    link.send(env)
  }

  function offerDirectories(): void {
    for (const p of store.pins()) {
      // As between boards: one too old to read a directory would drop it unread (#840).
      const role = readsUncapped(roster.get(p.peer)) ? roleOf(p.peer) : null
      if (role)
        offerDirectory(p.peer, role).catch(err => o.log(`directory: ${err instanceof Error ? err.message : err}`))
    }
  }

  function settleDirectory(id: string, state: Directory['state']): void {
    const d = store.directoryById(id)
    if (!d || d.state === state) return
    if (state === 'expired') store.setDirectory({ ...d, state, misses: d.misses + 1, at: clock.now() })
    else store.setDirectory({ ...d, state, ...(state === 'acked' && { misses: 0 }) })
    // The list may have changed while this one was on its way.
    if (state === 'acked') offerDirectories()
  }

  // ---- the hub

  const link: HubLink = createHubLink({
    hub: cfg.hub,
    key: o.key,
    caps: blobs ? [...BRIDGE_CAPS, 'files'] : BRIDGE_CAPS,
    ...(blobs && o.box && { box: o.box }),
    version: o.version ?? 'dev',
    clock,
    ...(o.random && { random: o.random }),
    ...(o.socket && { socket: o.socket }),
    log: o.log,
    onWelcome: (name, hubFiles) => {
      myName = name
      hubMax = hubFiles?.max ?? null
      blobs?.online(hubFiles !== null)
      if (!hubFiles) for (const u of store.uploads()) uploaded(u, 'off')
      fetchFiles()
      changed()
    },
    onBlob: f => blobs?.frame(f),
    onRoster: peers => {
      roster.clear()
      for (const p of peers) if (p.peer !== o.key.pub) roster.set(p.peer, p)
      pinAllowed()
      takeBoxes()
      offerDirectories()
      pump()
      changed()
    },
    onPresence: f => {
      const p = roster.get(f.peer)
      if (!p) return
      const next: RosterPeer = { ...p, online: f.online, last_seen: f.at }
      if (f.online) {
        delete next.caps
        if (f.caps) next.caps = f.caps
        delete next.box
        if (f.box) next.box = f.box
      }
      roster.set(f.peer, next)
      if (f.online) takeBoxes()
    },
    onMessage,
    onState: async f => {
      const out = store.out(f.id)
      if (!out) return
      if (f.state === 'acked') {
        const a = f.ack
        const ok =
          !!a &&
          a.by === out.to &&
          (await verify(a.by, ackBytes({ by: a.by, id: f.id, to: o.key.pub, ts: a.ts }), a.sig))
        store.setOut(f.id, ok ? 'acked' : 'delivered', f.at)
        if (ok) settleDirectory(f.id, 'acked')
      } else {
        store.setOut(f.id, f.state, f.at)
        settleDirectory(f.id, f.state === 'expired' ? 'expired' : 'queued')
      }
      changed()
    },
    onRefused: (id, code) => {
      if (blobs?.refused(id, code)) return
      if (!store.out(id)) return
      store.setOut(id, 'refused', clock.now())
      o.log(`hub: refused ${id.slice(0, 8)} (${code})`)
      // Not sent again until the list changes, as the board does.
      settleDirectory(id, 'acked')
      notGone(id, code)
      changed()
    },
    unsettled: () => store.unsettled().map(i => JSON.parse(i.env) as Envelope),
    onStateChange: () => {
      if (link.state() !== 'online') blobs?.offline()
      changed()
    },
  })

  function prune(): void {
    store.prune(clock.now())
    files?.sweep(clock.now(), new Set(store.uploads().map(u => u.path)))
  }

  return {
    start: async () => {
      mod = await listenModule({
        path: cfg.socket,
        log: o.log,
        onFrame: onModule,
        onClose: () => {
          sent.clear()
          changed()
        },
      })
      resolveInbox()
      prune()
      pruneTimer = clock.setInterval(() => {
        prune()
        offerDirectories()
      }, HOUR)
      link.start()
      changed()
    },
    stop: async () => {
      link.stop()
      blobs?.offline()
      if (pumpTimer !== undefined) clock.clearTimeout(pumpTimer)
      if (pruneTimer !== undefined) clock.clearInterval(pruneTimer)
      pumpTimer = pruneTimer = undefined
      await mod?.close()
      mod = null
    },
    reload: next => {
      cfg = next
      pinAllowed()
      takeBoxes()
      resolveInbox()
      settlePlaces()
      releaseHeld()
      offerDirectories()
      changed()
    },
    status,
  }
}
