import { isMessageId, isPeerId, isThreadId } from './team.ts'
import { splitKey, TEAM } from './team-agents.ts'

export function isAttachmentThread(value: unknown): value is string {
  const parts = typeof value === 'string' ? splitKey(value) : null
  return !!parts && (parts.scope === TEAM || isPeerId(parts.scope)) && isThreadId(parts.id)
}

// The owner service's session key is reserved at the MCP door, even after revocation.
export const OWNER_SERVICE_HEADER = 'x-board-owner-service'
export const OWNER_SERVICE_PREFIX = 'owner-service-'
const KEY = /^owner-service-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const isOwnerServiceKey = (key: unknown): key is `owner-service-${string}` =>
  typeof key === 'string' && KEY.test(key)

export interface LocalAttachmentScope {
  thread: string
  entry: string
  attachment: string
}

export function localAttachmentScope(value: Record<string, unknown> | null): LocalAttachmentScope | null {
  if (!value) return null
  const { thread, entry, attachment } = value
  return isMessageId(thread) && isMessageId(entry) && isMessageId(attachment) ? { thread, entry, attachment } : null
}

export const sameLocalAttachment = (a: LocalAttachmentScope, b: LocalAttachmentScope): boolean =>
  a.thread === b.thread && a.entry === b.entry && a.attachment === b.attachment

export interface OwnerService {
  key: string
  name: string
  localAttachments?: LocalAttachmentScope[]
  attachmentThreads?: string[]
  /** May bring the owner's answers back (#1402): since when; absent: not. */
  answersSince?: number
  /** When it got the further grant to bring confirmations of important steps (#1402). */
  confirmsSince?: number
}

export const ownerServiceBy = (name: string): string => `service ${name}`
