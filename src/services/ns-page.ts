// What the board's page shows and does for NetSuite session sharing (#1343): the list, and the
// owner's actions, each already confirmed by the time it gets here. Names and ids only: no cookie,
// no key of a session, and not the code (the page computes that from the popup's public key).
import { type NsShareSettings, readNsShareSettings, writeNsShareSettings } from '../adapters/ns-share-settings.ts'
import { readNsState } from '../adapters/ns-share-store.ts'
import { readNsTransfers } from '../adapters/ns-transfers.ts'
import type { NsStore } from '../core/ns-sessions.ts'
import { nsReleased } from '../core/ns-share.ts'
import type { OwnerAction } from '../core/team-confirm.ts'
import type { NsShare } from './ns-share.ts'
import type { TeamService } from './team-hub.ts'

export type NsShareAction = Extract<OwnerAction, { kind: 'ns-share' }>
export interface NsShareReply {
  status: number
  body: Record<string, unknown>
}

/** Lines of the journal the page shows. */
const JOURNAL_LINES = 30

const no = (error: string, status = 409): NsShareReply => ({ status, body: { ok: false, error } })
const ok = (more: Record<string, unknown> = {}): NsShareReply => ({ status: 200, body: { ok: true, ...more } })

export function createNsPage(d: {
  share: NsShare
  store: NsStore
  team(): Pick<TeamService, 'nsPeers' | 'nameOf'> | null
  now?: () => number
}) {
  const now = d.now ?? Date.now
  const nameOf = (peer: string): string => d.team()?.nameOf(peer) ?? peer.slice(0, 8)

  function view(): Record<string, unknown> {
    if (!d.share.enabled()) return { enabled: false }
    const s = readNsState()
    const settings = readNsShareSettings()
    const t = now()
    const grants = Object.values(s.grants).flatMap(g => {
      const lease = Object.values(s.leases).find(l => l.grantId === g.id)
      const over = g.status !== 'open' || g.expiresAt <= t
      // A grant that is over stays while it holds the account: the owner must see why, and can sign out.
      if (over && (!lease || nsReleased(lease))) return []
      return [
        {
          grant_id: g.id,
          account: g.account,
          user: g.user,
          expires_at: g.expiresAt,
          recipients: g.recipients.map(nameOf),
          // Held until B shows it gone or A's sign-out is confirmed, whatever the term.
          ...(over && { over }),
          ...(lease && { busy: { name: nameOf(lease.holder), until: lease.endsAt, ended: !!lease.ended } }),
        },
      ]
    })
    const offers = Object.values(s.offers)
      .filter(o => o.status === 'open' && o.expiresAt > t)
      .map(o => ({
        grant_id: o.grantId,
        from: nameOf(o.from),
        account: o.account,
        user: o.user,
        expires_at: o.expiresAt,
      }))
    const borrows = Object.values(s.borrows)
      .filter(b => b.clearedAt === null)
      .map(b => ({ grant_id: b.grantId, from: nameOf(b.from), account: b.account, user: b.user, ends_at: b.endsAt }))
    return {
      enabled: true,
      peers:
        d
          .team()
          ?.nsPeers()
          .map(p => ({ peer: p.peer, name: p.name })) ?? [],
      sessions: d.store
        .list()
        .filter(e => e.user)
        .map(e => ({ account: e.account, user: e.user })),
      // Null: the settings file does not read, and nothing is shared until it does.
      settings: settings && { shared_accounts: settings.shared_accounts, deny_accounts: settings.deny_accounts },
      grants,
      offers,
      borrows,
      takes: d.share.taker.takes(),
      profiles: d.share.profiles(),
      journal: readNsTransfers()
        .slice(-JOURNAL_LINES)
        .reverse()
        .map(e => ({
          at: e.at,
          event: e.event,
          account: e.account,
          user: e.user,
          giver: e.giver.name,
          taker: e.taker?.name,
          ...(e.code && { code: e.code }),
          ...(e.erased && { erased: e.erased }),
        })),
    }
  }

  /** What the confirmation window says, in the board's words. */
  function describe(a: NsShareAction): Record<string, unknown> {
    const s = readNsState()
    const base = { kind: a.kind, op: a.op }
    if (a.op === 'grant') return { ...base, account: a.account, user: a.user, names: a.recipients.map(nameOf) }
    if (a.op === 'settings') return { ...base, account: a.account, user: a.user, shared: a.shared, deny: a.deny }
    if (a.op === 'take') {
      const o = s.offers[a.grant]
      return {
        ...base,
        account: o?.account,
        user: o?.user,
        who: o && nameOf(o.from),
        profile: `${a.machine}/${a.profile}`,
      }
    }
    const t = d.share.taker.takes().find(x => x.take_id === a.take)
    // The popup's public key, from which the window computes the code to compare; never the code.
    return {
      ...base,
      account: t?.account,
      user: t?.user,
      profile: t && `${t.machine}/${t.profile}`,
      ...(t?.pub && { take_id: t.take_id, pub: t.pub }),
    }
  }

  async function perform(a: NsShareAction): Promise<NsShareReply> {
    if (!d.share.enabled()) return no('off')
    if (a.op === 'grant') {
      const r = await d.share.owner.grant({ account: a.account, user: a.user, recipients: a.recipients })
      return r.ok ? ok() : no(r.why)
    }
    if (a.op === 'take') {
      const r = await d.share.taker.take(a.grant, { machine: a.machine, profile: a.profile })
      return r.ok ? ok({ take_id: r.take_id }) : no(r.why)
    }
    if (a.op === 'confirm') return d.share.taker.confirm(a.take) ? ok() : no('take', 404)
    const cur = readNsShareSettings()
    if (!cur) return no('settings')
    const rest = cur.shared_accounts.filter(x => x.account !== a.account || x.user !== a.user)
    const next: NsShareSettings = {
      ...cur,
      shared_accounts: a.shared ? [...rest, { account: a.account, user: a.user }] : rest,
      deny_accounts: [...cur.deny_accounts.filter(x => x !== a.account), ...(a.deny ? [a.account] : [])],
    }
    try {
      writeNsShareSettings(next)
    } catch {
      return no('settings', 400)
    }
    return ok()
  }

  /** What narrows goes at once: revoke, revoke and sign out, return. */
  async function narrow(op: string, grantId: string): Promise<NsShareReply> {
    if (!d.share.enabled()) return no('off')
    if (op === 'return') return d.share.taker.giveBack(grantId) ? ok() : no('borrow', 404)
    const done = op === 'revoke' ? await d.share.owner.revoke(grantId) : await d.share.owner.revokeAndSignOut(grantId)
    return done ? ok() : no('grant', 404)
  }

  return { view, describe, perform, narrow, enabled: () => d.share.enabled() }
}

export type NsPage = ReturnType<typeof createNsPage>
