// A hub member without a board: what a program needs to be a member of a team hub on its own, with
// the board's protocol and rules and none of the board (no herdr, no web page, no files of the
// board's state folder). The assistant bridge (assistant-bridge/) uses it, and so can any other
// program that is a member on its own. Every module here runs on Bun and on Node 22 or later (global
// WebSocket, WebCrypto Ed25519); none imports a board service, adapter or Bun API.
//
// A member is one key and one name on the hub. A person who wants their own words and their
// agents' words to come from two users joins twice: one member for the person, whose posts carry
// no mark, and one for the agents, whose posts carry `via: "agent"` and the session's name.

export { backoffMs } from '../core/backoff.ts'
export {
  BLOB_CHUNK,
  BLOB_WINDOW,
  type DeliveryState,
  type Envelope,
  type ErrorCode,
  FILE_LINE,
  type Frame,
  fingerprint,
  GENERAL,
  generateKey,
  type HubFiles,
  isMessageId,
  isPeerId,
  type KeyPair,
  MAX_NAME,
  MAX_TEXT,
  MAX_TITLE,
  type Message,
  normalizeHub,
  openEnvelope,
  type RosterPeer,
  TEAM_PROTOCOL,
  type ThreadRef,
  validName,
  validTitle,
} from '../core/team.ts'
export {
  type AgentLimits,
  DEFAULT_LIMITS,
  inboundKey,
  type LoopEntry,
  legacyText,
  loopRun,
  secretHit,
  splitKey,
  TEAM,
  threadKey,
} from '../core/team-agents.ts'
export {
  type Built,
  buildPost,
  buildReact,
  type Copy,
  type Incoming,
  newThread,
  type PostSpec,
  type ReactSpec,
  readIncoming,
  type SealedForPost,
  type Speaker,
  sealForPost,
} from '../core/team-post.ts'
export { normalizeEmoji, QUICK_REACTIONS, validEmoji } from '../core/team-reactions.ts'
export { type JoinOutcome, type JoinRequest, joinHub, TRIES, TRY_MS } from '../services/team-join.ts'
export {
  type Clock,
  createHubLink,
  type HubLink,
  type LinkOptions,
  type LinkState,
  realClock,
  type WsLike,
} from './team-link.ts'

/**
 * What a headless member says it reads (the hello's `caps`): team threads and topics, channels,
 * replies and reactions. Not `files` (no box key, so no file is sealed for it; a board sends it the
 * text and a line that a file was sent) and not `work` (a shared thread reaches it as a topic with
 * status lines, as on a board without shared threads).
 */
export const CLIENT_CAPS: string[] = ['threads', 'channels', 'replies', 'reactions']
