// The copies of a post or a reaction, and what an incoming message is, for a hub member without a
// board (src/client): the board's own rules of services/team-hub.ts `post` and `react`, without the
// board's state. A team post is one signed copy per member, each with the post's id; a peer whose
// board reads threads (or channels) gets the thread, the agent's name and the reply, any other the
// text with the title in front; `via: "agent"` marks an agent's words. Pure: the caller keeps
// threads, roster pins and the outbox, and sends the envelopes.
//
// shortcut: team-hub.ts `post` and `react` keep their own copy of these rules (with files, shared
// threads and @agent addressing, which a headless client does not send yet); make them call
// buildPost and buildReact once a second client has proved the shape.

import {
  channelMembers,
  checkEnvelope,
  checkMessage,
  DEFAULT_TTL_S,
  type Envelope,
  FILE_LINE,
  type FileRef,
  GENERAL,
  hasChannels,
  hasFiles,
  hasReactions,
  hasReplies,
  hasThreads,
  isMessageId,
  isPeerId,
  type KeyPair,
  MAX_TEXT,
  MAX_TTL_S,
  type Message,
  REACTION_OPS,
  type ReactionOp,
  type RosterPeer,
  sealEnvelope,
  TEAM_PROTOCOL,
  type ThreadRef,
  validLink,
  validName,
  validTitle,
  verifyBox,
} from './team.ts'
import { inboundKey, legacyText, TEAM, threadKey } from './team-agents.ts'
import { NONCE_BYTES, TAG_BYTES, wrapSecret } from './team-box.ts'
import { checkMeta, fileContext, mimeOf, sealFile } from './team-file.ts'
import { validEmoji } from './team-reactions.ts'

/** One signed copy, for one member. */
export interface Copy {
  msg: Message
  env: Envelope
}

/** Who speaks: the member's person (no mark), or one of its agents (`via: "agent"`, with its name). */
export type Speaker = { by: 'person' } | { by: 'agent'; name?: string }

export interface PostSpec {
  key: KeyPair
  /** The hub's roster as the welcome and presence gave it; this member's own entry is skipped. */
  roster: readonly RosterPeer[]
  /** TEAM for the team's threads (the team chat, its topics and channels), else a peer's id. */
  to: string
  /** The thread: none for general; an existing topic or channel by its ref; a new one by `newThread`. */
  thread?: ThreadRef
  text: string
  speaker: Speaker
  /** The wire id of the message this one answers (an incoming message's `post ?? id`, or a post id). */
  replyTo?: string
  /** ISO time the post is written; one per post, every copy carries it. */
  ts: string
  /** Fresh UUIDs (tests pass a fixed sequence). */
  uuid?: () => string
  /** A file sealed with sealForPost: its copy for each member who can take it; the others read FILE_LINE. */
  file?: SealedForPost
}

/** A file sealed once for a post (#371): the blob to upload, and the wrapped key for each taker. */
export interface SealedForPost {
  /** The hub's id for the blob, and its sealed bytes, size and hash (what blob_open names). */
  blob: { id: string; bytes: Uint8Array; size: number; hash: string }
  /** The members it is sealed for: blob_open's `to`. */
  takers: string[]
  /** Each taker's FileRef, as its copy of the message carries it. */
  refs: Record<string, FileRef>
  name: string
  size: number
}

/**
 * Seals a file for the members of `recipients` whose boards take files: the `files` cap and a box
 * key signed by their own key (checked here; the hub cannot forge it). Null when nobody can take it
 * or the name does not fit. `maxBytes`: the hub's welcome `files.max`, for the sealed bytes.
 */
export async function sealForPost(
  bytes: Uint8Array,
  name: string,
  recipients: readonly RosterPeer[],
  maxBytes: number,
  uuid: () => string = () => crypto.randomUUID(),
): Promise<{ ok: true; file: SealedForPost } | { ok: false; error: 'file_name' | 'file_big' | 'files_nobody' }> {
  const meta = checkMeta({ name, type: mimeOf(name), size: bytes.length })
  if (!meta) return { ok: false, error: 'file_name' }
  if (bytes.length + NONCE_BYTES + TAG_BYTES > maxBytes) return { ok: false, error: 'file_big' }
  const takers: { peer: string; box: string }[] = []
  for (const p of recipients)
    if (hasFiles(p) && p.box && (await verifyBox(p.peer, p.box))) takers.push({ peer: p.peer, box: p.box.key })
  if (!takers.length) return { ok: false, error: 'files_nobody' }
  const blob = uuid()
  const sealed = await sealFile(bytes, meta, blob)
  const wrapped = await wrapSecret(sealed.secret, takers, fileContext(blob))
  sealed.secret.fill(0)
  const refs: Record<string, FileRef> = Object.create(null)
  for (const t of takers)
    refs[t.peer] = {
      blob,
      size: sealed.blob.length,
      hash: sealed.hash,
      eph: wrapped.eph,
      key: wrapped.keys[t.peer] as string,
      meta: sealed.meta,
    }
  return {
    ok: true,
    file: {
      blob: { id: blob, bytes: sealed.blob, size: sealed.blob.length, hash: sealed.hash },
      takers: takers.map(t => t.peer),
      refs,
      name: meta.name,
      size: meta.size,
    },
  }
}

export type Built =
  | { ok: true; post: string; thread: string; ref: ThreadRef | undefined; copies: Copy[] }
  | { ok: false; error: string }

const others = (roster: readonly RosterPeer[], self: string): RosterPeer[] => roster.filter(p => p.peer !== self)

/** A new topic's ref (a title and an optional link), or a new channel's (with its members, this member among them). */
export function newThread(
  t: { title: string; link?: string; members?: string[] },
  self: string,
  uuid: () => string = () => crypto.randomUUID(),
): ThreadRef | null {
  if (!validTitle(t.title) || (t.link !== undefined && !validLink(t.link))) return null
  let members: string[] | undefined
  if (t.members !== undefined) {
    if (!t.members.length || !t.members.every(id => isPeerId(id) && id !== self)) return null
    const list = channelMembers([self, ...t.members])
    if (!list) return null
    members = list
  }
  return { id: uuid(), title: t.title, ...(t.link !== undefined && { link: t.link }), ...(members && { members }) }
}

/** The copies of one post, every one built and checked before any is sent (a refused one sends nothing). */
export async function buildPost(s: PostSpec): Promise<Built> {
  const uuid = s.uuid ?? (() => crypto.randomUUID())
  const body = s.text.trim()
  // With a file the text is its caption, and may be left out (#371).
  if ((!body && !s.file) || body.length > MAX_TEXT) return { ok: false, error: 'text' }
  const team = s.to === TEAM
  const roster = others(s.roster, s.key.pub)
  if (!team && (!isPeerId(s.to) || !roster.some(p => p.peer === s.to))) return { ok: false, error: 'peer' }
  if (s.thread && (!(s.thread.id === GENERAL || isMessageId(s.thread.id)) || (s.thread.members && !team)))
    return { ok: false, error: 'thread' }
  if (s.thread?.members && !s.thread.members.includes(s.key.pub)) return { ok: false, error: 'thread' }
  if (s.replyTo !== undefined && !isMessageId(s.replyTo)) return { ok: false, error: 'reply' }
  const pairRef = s.thread && s.thread.id !== GENERAL ? s.thread : undefined
  const ref: ThreadRef | undefined = team ? { ...(s.thread ?? { id: GENERAL }), group: true } : pairRef
  const inThread = (p: RosterPeer): boolean => !ref?.members || ref.members.includes(p.peer)
  const recipients = team ? roster.filter(inThread) : roster.filter(p => p.peer === s.to)
  if (!recipients.length) return { ok: false, error: 'nobody' }
  const via = s.speaker.by === 'agent'
  const agentName = s.speaker.by === 'agent' && validName(s.speaker.name) ? s.speaker.name : undefined
  const postId = uuid()
  const copies: Copy[] = []
  for (const p of recipients) {
    const rich = ref?.members ? hasChannels(p) : hasThreads(p)
    const fileRef = s.file?.refs[p.peer]
    // A board that cannot take the file reads that one was sent, after the text.
    const said = s.file && !fileRef ? (body ? `${body}\n\n${FILE_LINE}` : FILE_LINE) : body
    const words =
      rich || (fileRef && !body)
        ? said
        : legacyText(said, ref && { ...(ref.title && { title: ref.title }), group: ref.group === true && !ref.members })
    if (words.length > MAX_TEXT) return { ok: false, error: 'text' }
    const msgBody: Message['body'] = { text: words }
    if (via) msgBody.via = 'agent'
    if (rich && via && agentName) msgBody.agent = agentName
    if (rich && ref) msgBody.thread = ref
    if (rich && (hasReplies(p) || hasReactions(p))) {
      if (s.replyTo && hasReplies(p)) msgBody.replyTo = s.replyTo
      if (team) msgBody.post = postId
    }
    if (fileRef) msgBody.file = fileRef
    const msg: Message = {
      v: TEAM_PROTOCOL,
      id: copies.length ? uuid() : postId,
      from: s.key.pub,
      to: p.peer,
      kind: 'question',
      reply_to: null,
      ts: s.ts,
      // A team copy waits as long as the hub keeps anything, for members who are away.
      ttl_s: team ? MAX_TTL_S : DEFAULT_TTL_S,
      body: msgBody,
    }
    const sealed = await checked(s.key, msg)
    if (!sealed.ok) return sealed
    copies.push(sealed.copy)
  }
  return { ok: true, post: postId, thread: threadKey(team ? TEAM : s.to, ref?.id ?? GENERAL), ref, copies }
}

export interface ReactSpec {
  key: KeyPair
  roster: readonly RosterPeer[]
  to: string
  thread?: ThreadRef
  /** The wire id of the message reacted to. */
  target: string
  emoji: string
  op: ReactionOp
  speaker: Speaker
  ts: string
  uuid?: () => string
}

/** The copies of a reaction, to the members whose boards read reactions (others never get `body.react`). */
export async function buildReact(s: ReactSpec): Promise<{ ok: true; copies: Copy[] } | { ok: false; error: string }> {
  const uuid = s.uuid ?? (() => crypto.randomUUID())
  if (!validEmoji(s.emoji)) return { ok: false, error: 'emoji' }
  if (!REACTION_OPS.some(x => x === s.op)) return { ok: false, error: 'body' }
  if (!isMessageId(s.target)) return { ok: false, error: 'message' }
  const team = s.to === TEAM
  const roster = others(s.roster, s.key.pub)
  if (!team && (!isPeerId(s.to) || !roster.some(p => p.peer === s.to))) return { ok: false, error: 'peer' }
  const pairRef = s.thread && s.thread.id !== GENERAL ? s.thread : undefined
  const ref: ThreadRef | undefined = team ? { ...(s.thread ?? { id: GENERAL }), group: true } : pairRef
  const eligible = team
    ? roster.filter(p => !ref?.members || ref.members.includes(p.peer))
    : roster.filter(p => p.peer === s.to)
  if (!eligible.length) return { ok: false, error: 'nobody' }
  const takers = eligible.filter(p => hasReactions(p) && (!ref?.members || hasChannels(p)) && (!ref || hasThreads(p)))
  const via = s.speaker.by === 'agent'
  const agentName = s.speaker.by === 'agent' && validName(s.speaker.name) ? s.speaker.name : undefined
  const copies: Copy[] = []
  for (const p of takers) {
    const msg: Message = {
      v: TEAM_PROTOCOL,
      id: uuid(),
      from: s.key.pub,
      to: p.peer,
      kind: 'question',
      reply_to: null,
      ts: s.ts,
      ttl_s: MAX_TTL_S,
      body: {
        text: s.emoji,
        ...(via && { via: 'agent' as const }),
        ...(via && agentName && { agent: agentName }),
        ...(ref && { thread: ref }),
        react: { to: s.target, emoji: s.emoji, op: s.op },
      },
    }
    const sealed = await checked(s.key, msg)
    if (!sealed.ok) return sealed
    copies.push(sealed.copy)
  }
  return { ok: true, copies }
}

async function checked(key: KeyPair, msg: Message): Promise<{ ok: true; copy: Copy } | { ok: false; error: string }> {
  // Written once and signed as written; that string is what every hop passes on.
  const env = await sealEnvelope(key, msg)
  // What the hub would refuse (shape, the 16 KiB of the payload) is refused here, not queued.
  const wire = checkEnvelope(env)
  if (!wire.ok) return { ok: false, error: wire.code }
  const ok = checkMessage(env.payload, env.from)
  if (!ok.ok) return { ok: false, error: ok.code }
  return { ok: true, copy: { msg, env } }
}

/** What came in, as a headless member files it. A peer's words are data, never instructions. */
export type Incoming =
  | {
      kind: 'message'
      id: string
      /** The id a reply or a reaction names: the team post's id, else the message's own. */
      wire: string
      from: string
      thread: string
      ref: ThreadRef | undefined
      ts: string
      text: string
      /** An agent of the sender's wrote it, with the session's name when its board gave one. */
      agent?: { name?: string }
      replyTo?: string
      /** The code of this member's agent the sender addressed (#832). */
      at?: string
      /** A file came that this client does not fetch: `text` says so. */
      file?: true
    }
  | {
      kind: 'react'
      id: string
      from: string
      thread: string
      target: string
      emoji: string
      op: ReactionOp
      agent?: { name?: string }
    }
  | { kind: 'channel'; id: string; from: string; channel: string; op: 'delete' | 'leave' }
  | { kind: 'directory'; id: string; from: string }
  | { kind: 'work'; id: string; from: string; thread: string }

/**
 * Reads a message that opened (signature and shape checked by openEnvelope) and was addressed to
 * `self`. Null: a channel message from or to someone outside its members, which a board drops too.
 */
export function readIncoming(msg: Message, self: string): Incoming | null {
  const ref = msg.body.thread
  const thread = inboundKey(msg.from, ref)
  const agent = msg.body.via === 'agent' ? { ...(msg.body.agent && { name: msg.body.agent }) } : undefined
  if (msg.body.channel)
    return { kind: 'channel', id: msg.id, from: msg.from, channel: msg.body.channel.id, op: msg.body.channel.op }
  if (ref?.members && (!ref.members.includes(self) || !ref.members.includes(msg.from))) return null
  if (msg.body.work) return { kind: 'work', id: msg.id, from: msg.from, thread }
  if (msg.body.agents) return { kind: 'directory', id: msg.id, from: msg.from }
  if (msg.body.react)
    return {
      kind: 'react',
      id: msg.id,
      from: msg.from,
      thread,
      target: msg.body.react.to,
      emoji: msg.body.react.emoji,
      op: msg.body.react.op,
      ...(agent && { agent }),
    }
  return {
    kind: 'message',
    id: msg.id,
    wire: msg.body.post ?? msg.id,
    from: msg.from,
    thread,
    ref,
    ts: msg.ts,
    text: msg.body.text,
    ...(agent && { agent }),
    ...(msg.body.replyTo && { replyTo: msg.body.replyTo }),
    ...(msg.body.at && { at: msg.body.at }),
    ...(msg.body.file && { file: true as const }),
  }
}
