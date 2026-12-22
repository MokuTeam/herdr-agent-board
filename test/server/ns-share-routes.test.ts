// The page's side of NetSuite session sharing (#1343): nothing while off, the passkey for what
// shares or takes, what narrows at once, this computer only, and what a confirmed action does.
import { beforeEach, describe, expect, test } from 'bun:test'
import { readNsShareSettings } from '../../src/adapters/ns-share-settings.ts'
import { nsIssueTake, nsLogRefusal, nsRevokeIn, nsSaveGrant } from '../../src/adapters/ns-share-store.ts'
import { createNsStore } from '../../src/core/ns-sessions.ts'
import { localOnly } from '../../src/core/remote.ts'
import { nsShareActionOf, nsShareRoutes } from '../../src/server/routes/ns-share.ts'
import { createNsPage } from '../../src/services/ns-page.ts'
import { createNsShare } from '../../src/services/ns-share.ts'
import { createTeamConfirm } from '../../src/services/team-confirm.ts'
import { isolatedHome } from '../support/env.ts'

const ACCT = '1234567_SB1'
const USER = 'agent@example.com'

beforeEach(() => void isolatedHome())

function setup(on: boolean) {
  const store = createNsStore()
  const share = createNsShare({ store, team: () => null, enabled: () => on, log: () => {} })
  const page = createNsPage({ share, store, team: () => null })
  const confirm = createTeamConfirm({ port: () => 12999 })
  const routes = nsShareRoutes(page, confirm)
  const call = async (method: string, body?: unknown, url = 'http://127.0.0.1:12999/api/ns-share') => {
    const route = routes.find(r => r.method === method)
    const res = await route?.handle(new Request(url, { method }), {
      refuse: () => null,
      rawBody: async () => body,
    } as never)
    return { status: (res as Response).status, json: (await (res as Response).json()) as Record<string, unknown> }
  }
  return { page, confirm, call }
}

const grant = { op: 'grant', account: ACCT, user: USER, recipients: ['p'.repeat(43)] }

describe('the page routes (#1343)', () => {
  test('off: the view says so and nothing is asked or done', async () => {
    const h = setup(false)
    expect((await h.call('GET')).json).toEqual({ enabled: false })
    expect((await h.call('POST', grant)).json.error).toBe('off')
    expect(h.confirm.waiting()).toHaveLength(0)
    expect((await h.page.perform(nsShareActionOf(grant) as never)).body.error).toBe('off')
  })

  test('what shares or takes waits for the passkey, with no unlock; what narrows goes at once', async () => {
    const h = setup(true)
    for (const body of [
      grant,
      { op: 'take', grant_id: 'grant-0001', machine: 'ben-pc', profile: 'main' },
      { op: 'confirm', take_id: 'take-0001-xxxx' },
      { op: 'settings', account: ACCT, user: USER, shared: true, deny: false },
    ]) {
      const r = await h.call('POST', body)
      expect([r.status, r.json.error]).toEqual([428, 'confirm'])
    }
    expect(readNsShareSettings()?.shared_accounts).toEqual([])
    const narrow = await h.call('POST', { op: 'revoke', grant_id: 'grant-0001' })
    expect([narrow.status, narrow.json.error]).toEqual([404, 'grant'])
    expect((await h.call('POST', { op: 'grant', account: ACCT })).status).toBe(400)
  })

  test('asked from away: refused, nothing waits', async () => {
    const h = setup(true)
    const r = await h.call('POST', grant, 'https://board.example.com/api/ns-share')
    expect(r.status).toBe(403)
    expect(h.confirm.waiting()).toHaveLength(0)
    expect(localOnly('/api/ns-share')).toBe(true)
    expect(localOnly('/api/ns-sessions/list')).toBe(false)
  })

  test('a confirmed setting is written; a deny takes the account out of grants', async () => {
    const h = setup(true)
    const set = (shared: boolean, deny: boolean) =>
      h.page.perform(nsShareActionOf({ op: 'settings', account: ACCT, user: USER, shared, deny }) as never)
    expect((await set(true, false)).status).toBe(200)
    expect(readNsShareSettings()?.shared_accounts).toEqual([{ account: ACCT, user: USER }])
    await set(true, true)
    expect(readNsShareSettings()?.deny_accounts).toEqual([ACCT])
    expect((await h.page.perform(nsShareActionOf(grant) as never)).body).toEqual({ ok: false, error: 'policy' })
    await set(false, false)
    expect(readNsShareSettings()).toMatchObject({ shared_accounts: [], deny_accounts: [] })
  })
})

describe('a grant that is over and still holds the account (final review)', () => {
  const HOLDER = 'h'.repeat(43)
  const who = { giver: { peer: 'a'.repeat(43), name: 'anna' } }
  const seed = (id: string, expiresAt: number, at: number) =>
    nsSaveGrant({ id, account: ACCT, user: USER, recipients: [HOLDER], expiresAt, status: 'open' }, who, at)
  const grants = (h: ReturnType<typeof setup>) => h.page.view().grants as Record<string, unknown>[]

  test('revoked with a take open: shown as over, with its holder; the journal has the refusal code', () => {
    const h = setup(true)
    const now = Date.now()
    seed('grant-0001', now + 3_600_000, now)
    expect(nsIssueTake('grant-0001', HOLDER, 'take-0001-xxxx', 1, 3600, who, now).ok).toBe(true)
    nsRevokeIn('grant-0001', who, now)
    expect(grants(h)).toMatchObject([{ grant_id: 'grant-0001', over: true, busy: {} }])
    nsLogRefusal('grant-0001', 'take-0002-xxxx', 'revoked', who, now)
    expect((h.page.view().journal as unknown[])[0]).toMatchObject({ event: 'take_no', code: 'revoked' })
  })

  test('expired with a take open stays; revoked with nothing taken goes', () => {
    const h = setup(true)
    const past = Date.now() - 7_200_000
    seed('grant-0001', past + 3_600_000, past)
    expect(nsIssueTake('grant-0001', HOLDER, 'take-0001-xxxx', 1, 3600, who, past).ok).toBe(true)
    expect(grants(h)).toMatchObject([{ grant_id: 'grant-0001', over: true }])
    seed('grant-0002', Date.now() + 3_600_000, Date.now())
    nsRevokeIn('grant-0002', who, Date.now())
    expect(grants(h).map(g => g.grant_id)).toEqual(['grant-0001'])
  })
})
