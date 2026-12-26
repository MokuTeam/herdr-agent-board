import { isRecord } from '../../adapters/json-store.ts'
import {
  ownerServiceNameError,
  ownerServices,
  revokeOwnerService,
  setAttachmentGrant,
  setLocalAttachmentGrant,
} from '../../adapters/owner-services.ts'
import { readThreads } from '../../adapters/team-store.ts'
import { isAttachmentThread, isOwnerServiceKey, localAttachmentScope } from '../../core/owner-services.ts'
import { validName } from '../../core/team.ts'
import type { OwnerAction } from '../../core/team-confirm.ts'
import { localAttachment } from '../../services/local-attachment-read.ts'
import { dropWaiting } from '../../services/service-answers.ts'
import type { TeamConfirm } from '../../services/team-confirm.ts'
import { json, type Route } from '../http.ts'
import { isLoopback } from './mcp.ts'

const ANSWER_OPS = new Set(['answer-grant', 'answer-remove', 'confirm-grant', 'confirm-remove'])

export function ownerServicesRoutes(
  confirm: TeamConfirm,
  openConfirmation: () => void,
  changed: () => void,
  enabled: () => boolean,
  localThreadsOn: () => boolean,
): Route[] {
  return [
    {
      method: 'ANY',
      path: '/api/owner-services',
      async handle(req, ctx) {
        // This computer's own page, or the owner on a node's page asking for this master's (#887).
        if (!enabled() || (!ctx.masterScope && (ctx.remote || !isLoopback(ctx.peer()))))
          return json(404, { error: 'not found' })
        const refused = ctx.refuse('origin')
        if (refused) return refused
        if (req.method === 'GET') return json(200, { services: ownerServices(), hasPasskey: confirm.hasPasskey() })
        if (req.method !== 'POST') return json(405, { error: 'method' })
        const missing = ctx.refuse('board-header')
        if (missing) return missing
        const raw = await ctx.rawBody()
        if (!isRecord(raw)) return json(400, { ok: false, error: 'body' })
        if (raw.op === 'revoke' && typeof raw.key === 'string') {
          // While the service still has its name: what it did not deliver is noted under it.
          dropWaiting(raw.key)
          if (!revokeOwnerService(raw.key)) return json(404, { ok: false, error: 'service' })
          changed()
          return json(200, { ok: true })
        }

        if (raw.op === 'attachment-remove' && isOwnerServiceKey(raw.key) && isAttachmentThread(raw.thread)) {
          if (!setAttachmentGrant(raw.key, raw.thread, false)) return json(404, { ok: false, error: 'service' })
          changed()
          return json(200, { ok: true })
        }

        const scope = localAttachmentScope(raw)
        if (raw.op === 'local-attachment-remove' && isOwnerServiceKey(raw.key) && scope) {
          if (!setLocalAttachmentGrant(raw.key, scope, false)) return json(404, { ok: false, error: 'service' })
          changed()
          return json(200, { ok: true })
        }

        let action: OwnerAction
        if (raw.op === 'passkey' && !confirm.hasPasskey()) action = { kind: 'passkey-add' }
        else if (raw.op === 'add') {
          const name = typeof raw.name === 'string' ? raw.name.trim() : raw.name
          if (!validName(name)) return json(400, { ok: false, error: 'name' })
          if (!confirm.hasPasskey()) return json(403, { ok: false, error: 'passkey' })
          const error = ownerServiceNameError(ownerServices(), name)
          if (error) return json(400, { ok: false, error })
          action = { kind: 'owner-service-add', name }
        } else if (ANSWER_OPS.has(String(raw.op)) && isOwnerServiceKey(raw.key)) {
          // Both ways behind the passkey (#1402).
          if (!confirm.hasPasskey()) return json(403, { ok: false, error: 'passkey' })
          if (!ownerServices().some(s => s.key === raw.key)) return json(404, { ok: false, error: 'service' })
          const op = String(raw.op)
          action = {
            kind: 'owner-service-answers',
            key: raw.key,
            allow: op.endsWith('-grant'),
            ...(op.startsWith('confirm-') && { confirms: true }),
          }
        } else if (raw.op === 'local-attachment-grant' && isOwnerServiceKey(raw.key) && scope) {
          if (!confirm.hasPasskey()) return json(403, { ok: false, error: 'passkey' })
          if (!localThreadsOn() || !ownerServices().some(s => s.key === raw.key))
            return json(404, { ok: false, error: 'not found' })
          const sha256 = localAttachment(scope)?.file.plaintextSha256
          if (!sha256) return json(404, { ok: false, error: 'not found' })
          action = { kind: 'owner-service-local-attachment-grant', key: raw.key, ...scope, sha256 }
        } else if (raw.op === 'attachment-grant' && isOwnerServiceKey(raw.key) && isAttachmentThread(raw.thread)) {
          if (!confirm.hasPasskey()) return json(403, { ok: false, error: 'passkey' })
          if (!ownerServices().some(s => s.key === raw.key)) return json(404, { ok: false, error: 'service' })
          const thread = readThreads()[raw.thread]
          if (!thread || thread.archived) return json(404, { ok: false, error: 'thread' })
          action = {
            kind: 'owner-service-attachment-grant',
            key: raw.key,
            thread: raw.thread,
            createdAt: thread.createdAt,
          }
        } else return json(400, { ok: false, error: 'body' })
        openConfirmation()
        // A node's page (#887) confirms on its own localhost, through the relay.
        if (ctx.masterScope) {
          const id = confirm.pend(action, false, ctx.relayFrom)
          return json(428, { ok: false, error: 'confirm', id, scope: 'master' })
        }
        if (!confirm.safe()) return json(503, { ok: false, error: 'loopback' })
        const id = confirm.pend(action)
        return json(428, { ok: false, error: 'confirm', id, confirm: confirm.urlOf(id) })
      },
    },
  ]
}
