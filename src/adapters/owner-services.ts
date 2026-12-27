// The board keeps only token hashes. Session keys are public and never recycled.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  isAttachmentThread,
  isOwnerServiceKey,
  type LocalAttachmentScope,
  localAttachmentScope,
  OWNER_SERVICE_PREFIX,
  type OwnerService,
  sameLocalAttachment,
} from '../core/owner-services.ts'
import { validName } from '../core/team.ts'
import { MAX_SERVICES } from '../core/team-services.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { configDir, stateDir } from './paths.ts'
import { audit } from './team-store.ts'

interface Stored
  extends Omit<OwnerService, 'attachmentThreads' | 'localAttachments' | 'answersSince' | 'confirmsSince'> {
  hash: string
  answersSince?: unknown
  confirmsSince?: unknown
  localAttachments?: unknown
  attachmentThreads?: unknown
}

const file = () => join(stateDir(), 'owner-services.json')
const tokenShape = /^bos_[A-Za-z0-9_-]{43}$/
const hash = (token: string) => createHash('sha256').update(token).digest('base64url')
const stored = (value: unknown): value is Stored[] =>
  Array.isArray(value) &&
  value.every(
    s =>
      isRecord(s) &&
      typeof s.key === 'string' &&
      isOwnerServiceKey(s.key) &&
      validName(s.name) &&
      typeof s.hash === 'string',
  )

const read = () => readJson(file(), stored) ?? []
const grantsOf = (s: Stored): string[] =>
  Array.isArray(s.attachmentThreads) ? s.attachmentThreads.filter(isAttachmentThread) : []
const localGrantsOf = (s: Stored): LocalAttachmentScope[] =>
  Array.isArray(s.localAttachments)
    ? s.localAttachments.flatMap(value => {
        const scope = localAttachmentScope(isRecord(value) ? value : null)
        return scope ? [scope] : []
      })
    : []
const identityOf = (s: Stored): OwnerService => {
  const { key, name, attachmentThreads } = s
  const localAttachments = localGrantsOf(s)
  const answersSince = typeof s.answersSince === 'number' ? s.answersSince : null
  // Only beside the answer grant.
  const confirmsSince = answersSince !== null && typeof s.confirmsSince === 'number' ? s.confirmsSince : null
  return {
    key,
    name,
    ...(answersSince !== null && { answersSince }),
    ...(confirmsSince !== null && { confirmsSince }),
    ...(Array.isArray(attachmentThreads) && { attachmentThreads: attachmentThreads.filter(isAttachmentThread) }),
    ...(localAttachments.length > 0 && { localAttachments }),
  }
}
export const ownerServices = (): OwnerService[] => read().map(identityOf)

/** The keys of the saved list, or null when it cannot be read: who is gone is told only by a list that reads. */
export const savedOwnerServiceKeys = (): string[] | null => readJson(file(), stored)?.map(s => s.key) ?? null

/**
 * The same for the team's service agents (#1662): every key `team.services` of config.json names,
 * also one the board takes no card from; null when the file or the list cannot be read.
 */
export function savedServiceKeys(): string[] | null {
  const team = readJson(join(configDir(), 'config.json'), isRecord)?.team
  if (!isRecord(team)) return null
  const list = team.services ?? []
  return Array.isArray(list) ? list.flatMap(s => (isRecord(s) && typeof s.key === 'string' ? [s.key] : [])) : null
}

export function authenticateOwnerService(token: string): OwnerService | null {
  if (!tokenShape.test(token)) return null
  const digest = hash(token)
  const service = read().find(s => s.hash === digest)
  return service ? identityOf(service) : null
}

export function ownerServiceNameError(services: readonly Pick<OwnerService, 'name'>[], name: string): string | null {
  if (services.some(s => s.name.toLowerCase() === name.toLowerCase())) return 'taken'
  return services.length >= MAX_SERVICES ? 'full' : null
}

export function addOwnerService(name: string) {
  mkdirSync(stateDir(), { recursive: true })
  const token = `bos_${randomBytes(32).toString('base64url')}`
  const service = { key: OWNER_SERVICE_PREFIX + randomUUID(), name }
  let error: string | null = null
  updateJson(
    file(),
    current => {
      const services = current ?? []
      error = ownerServiceNameError(services, name)
      return error ? undefined : [...services, { ...service, hash: hash(token) }]
    },
    stored,
    { mode: 0o600 },
  )
  if (error) return { ok: false as const, error }
  audit('owner-service', null, { op: 'add', ...service })
  return { ok: true as const, service, token }
}

export function revokeOwnerService(key: string): boolean {
  mkdirSync(stateDir(), { recursive: true })
  let removed: Stored | undefined
  updateJson(
    file(),
    current => {
      removed = current?.find(s => s.key === key)
      return removed ? current?.filter(s => s.key !== key) : undefined
    },
    stored,
    { mode: 0o600 },
  )
  if (!removed) return false
  audit('owner-service', null, { op: 'revoke', key, name: removed.name })
  return true
}

export const anyAnswerGrant = (): boolean => read().some(s => typeof s.answersSince === 'number')

/** Some service may bring confirmations (#1647): without one, nothing speaks of them. */
export const anyConfirmGrant = (): boolean => read().some(s => typeof s.confirmsSince === 'number')

/** What a session's brief says of owner services (core/brief.ts). */
export const serviceBriefFor = (): boolean | 'confirm' => (anyConfirmGrant() ? 'confirm' : anyAnswerGrant())

/** The note to an asker who did not mark a question (core/i18n/decision-strings.ts). */
export const markedNote = (): 'svc.marked' | 'svc.markedConfirm' =>
  anyConfirmGrant() ? 'svc.markedConfirm' : 'svc.marked'

/**
 * The answer grant (#1402), and the further one for confirmations: when it was given, or none. Given
 * again, the first time stays. Taking the answer grant away takes the confirmations too.
 */
export function setAnswerGrant(key: string, allow: boolean, now = Date.now(), confirms = false): boolean {
  let found = false
  let changed = false
  mkdirSync(stateDir(), { recursive: true })
  updateJson(
    file(),
    current => {
      const service = current?.find(s => s.key === key)
      // Confirmations only for a service that already brings answers.
      if (!service || (confirms && allow && typeof service.answersSince !== 'number')) return undefined
      found = true
      const field = confirms ? 'confirmsSince' : 'answersSince'
      if ((typeof service[field] === 'number') === allow) return undefined
      changed = true
      if (allow) service[field] = now
      else {
        delete service[field]
        delete service.confirmsSince
      }
      return current
    },
    stored,
    { mode: 0o600 },
  )
  const op = `${confirms ? 'confirm' : 'answer'}-${allow ? 'grant' : 'remove'}`
  if (changed) audit('owner-service', null, { op, key })
  return found
}

export function setAttachmentGrant(key: string, thread: string, allow: boolean): boolean {
  let found = false
  let changed = false
  updateJson(
    file(),
    current => {
      const service = current?.find(s => s.key === key)
      if (!service) return undefined
      found = true
      const threads = grantsOf(service)
      if (threads.includes(thread) === allow) return undefined
      changed = true
      service.attachmentThreads = allow ? [...threads, thread] : threads.filter(t => t !== thread)
      return current
    },
    stored,
    { mode: 0o600 },
  )
  if (changed) audit('owner-service', null, { op: allow ? 'attachment-grant' : 'attachment-remove', key, thread })
  return found
}

/** Remove every service's grant before a channel is purged or archived. */
export function dropAttachmentGrants(thread: string): void {
  const keys: string[] = []
  updateJson(
    file(),
    current => {
      for (const service of current ?? []) {
        const threads = grantsOf(service)
        if (!threads.includes(thread)) continue
        service.attachmentThreads = threads.filter(t => t !== thread)
        keys.push(service.key)
      }
      return keys.length ? current : undefined
    },
    stored,
    { mode: 0o600 },
  )
  for (const key of keys) audit('owner-service', null, { op: 'attachment-remove', key, thread })
}

export function setLocalAttachmentGrant(key: string, scope: LocalAttachmentScope, allow: boolean): boolean {
  let found = false
  let removed = false
  updateJson(
    file(),
    current => {
      const service = current?.find(s => s.key === key)
      if (!service) return undefined
      found = true
      const grants = localGrantsOf(service)
      if (grants.some(grant => sameLocalAttachment(grant, scope)) === allow) return undefined
      if (allow) audit('owner-service', null, { op: 'local-attachment-grant', key, ...scope })
      else removed = true
      service.localAttachments = allow ? [...grants, scope] : grants.filter(grant => !sameLocalAttachment(grant, scope))
      return current
    },
    stored,
    { mode: 0o600 },
  )
  if (removed) audit('owner-service', null, { op: 'local-attachment-remove', key, ...scope })
  return found
}
