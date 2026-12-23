// The page's routes for NetSuite session sharing (#1343), this computer's only (core/remote.ts
// localOnly). What shares or takes waits for the owner's passkey every time, with no unlock for a
// while; what narrows goes at once.

import { nsAccount, nsUser } from '../../core/ns-sessions.ts'
import { isNsId } from '../../core/ns-share.ts'
import type { NsPage, NsShareAction } from '../../services/ns-page.ts'
import type { TeamConfirm } from '../../services/team-confirm.ts'
import { json, type Route } from '../http.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200

/** The owner action a body asks for, or null. */
export function nsShareActionOf(b: Record<string, unknown>): NsShareAction | null {
  const account = nsAccount(b.account)
  const user = nsUser(b.user)
  if (b.op === 'grant') {
    const to = b.recipients
    return account && user && Array.isArray(to) && to.length && to.length <= 50 && to.every(text)
      ? { kind: 'ns-share', op: 'grant', account, user, recipients: to as string[] }
      : null
  }
  if (b.op === 'settings')
    return account && user && typeof b.shared === 'boolean' && typeof b.deny === 'boolean'
      ? { kind: 'ns-share', op: 'settings', account, user, shared: b.shared, deny: b.deny }
      : null
  if (b.op === 'take')
    return isNsId(b.grant_id) && text(b.machine) && text(b.profile)
      ? { kind: 'ns-share', op: 'take', grant: b.grant_id, machine: b.machine, profile: b.profile }
      : null
  if (b.op === 'confirm')
    return isNsId(b.take_id) && text(b.pub) ? { kind: 'ns-share', op: 'confirm', take: b.take_id, pub: b.pub } : null
  if (b.op === 'switch') return { kind: 'ns-share', op: 'switch' }
  return null
}

export function nsShareRoutes(page: NsPage, confirm: TeamConfirm): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/ns-share',
      handle: () => json(200, page.view()),
    },
    {
      method: 'POST',
      path: '/api/ns-share',
      async handle(req, ctx) {
        const refused = ctx.refuse('board-header') ?? ctx.refuse('origin')
        if (refused) return refused
        if (!page.shown()) return json(409, { ok: false, error: 'off' })
        const raw = await ctx.rawBody()
        const b = isRecord(raw) ? raw : {}
        if ((b.op === 'revoke' || b.op === 'signout' || b.op === 'return') && isNsId(b.grant_id)) {
          const r = await page.narrow(b.op, b.grant_id)
          return json(r.status, r.body)
        }
        if (b.op === 'off') {
          const r = page.off()
          return json(r.status, r.body)
        }
        const action = nsShareActionOf(b)
        if (!action) return json(400, { ok: false, error: 'body' })
        if (!confirm.safe()) return json(503, { ok: false, error: 'loopback' })
        // Never from away, and never under a send's unlock: each asks the passkey (2.0).
        if (confirm.away(req.url)) return json(403, { ok: false, error: 'computer' })
        const id = confirm.pend(action)
        return json(428, { ok: false, error: 'confirm', id, confirm: confirm.urlOf(id) })
      },
    },
  ]
}
