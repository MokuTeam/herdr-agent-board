// NetSuite session sharing under Settings > Devices (#1343): what is shared, offered, borrowed and
// done, and the owner's buttons. Grant, Take, Confirm and the settings open the passkey window.
// Shown while the board can share (Team and "Confirm with a passkey") or still holds something shared.
import { useCallback, useEffect, useState } from 'react'
import { nsCode, nsPubOf } from '../../../../src/core/ns-entry.ts'
import { ApiError, errorText, replyOf } from '../../api/client.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { confirmError, ownerPost } from '../../models/team-confirm.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { Switch } from '../team/Switch.tsx'

export interface NsShareView {
  enabled: boolean
  /** New grants and takes are on; `live`: on, or something lent or borrowed is still to end. */
  on?: boolean
  live?: boolean
  error?: string
  peers: { peer: string; name: string; fingerprint?: string }[]
  sessions: { account: string; user: string; can?: boolean }[]
  settings: { shared_accounts: { account: string; user: string }[]; deny_accounts: string[] } | null
  grants: {
    grant_id: string
    account: string
    user: string
    expires_at: number
    recipients: string[]
    over?: boolean
    busy?: { name: string; until: number; ended: boolean }
  }[]
  offers: { grant_id: string; from: string; account: string; user: string; expires_at: number }[]
  borrows: { grant_id: string; from: string; account: string; user: string; ends_at: number }[]
  takes: {
    take_id: string
    account: string
    user: string
    machine: string
    profile: string
    confirmed: boolean
    pub?: string
  }[]
  profiles: { machine: string; profile: string }[]
  journal: {
    at: number
    event: string
    account: string
    user: string
    giver: string
    taker?: string
    code?: string
    erased?: string
  }[]
}

export const NS_SHARE_OFF: NsShareView = {
  enabled: false,
  peers: [],
  sessions: [],
  settings: null,
  grants: [],
  offers: [],
  borrows: [],
  takes: [],
  profiles: [],
  journal: [],
}

/** How often the list is read again while the panel is open: a popup's key comes at any moment. */
const POLL_MS = 3000

const clock = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** The code of a popup's key, computed here: no answer of the board carries it. */
export function Code({ takeId, pub }: { takeId: string; pub: string }) {
  const [code, setCode] = useState('')
  useEffect(() => {
    const raw = nsPubOf(pub)
    if (raw) void nsCode(takeId, raw).then(setCode)
  }, [takeId, pub])
  return <code className="ns-code">{code}</code>
}

export function NsShareSection({ open, canEdit, initial }: { open: boolean; canEdit: boolean; initial?: NsShareView }) {
  const t = useT()
  const { toast } = useBoardContext()
  const [view, setView] = useState<NsShareView | null>(initial ?? null)
  /** Recipients the owner ticked: nobody by default, since the hub gives the names. */
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [profile, setProfile] = useState('')

  const load = useCallback(() => {
    void fetch('/api/ns-share', { headers: { 'x-board': '1' }, cache: 'no-store' })
      .then(async res => {
        const body = (await replyOf(res)) as unknown as NsShareView
        if (res.ok) setView(body)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (open && !initial) load()
  }, [open, initial, load])

  // Read again only while sharing is on: a board without it is asked once.
  const polled = !!view?.live
  useEffect(() => {
    if (!open || initial || !polled) return
    const timer = setInterval(load, POLL_MS)
    return () => clearInterval(timer)
  }, [open, initial, polled, load])

  if (!view?.enabled) return null

  if (view.error)
    return (
      <section className="devices-section ns-share" aria-labelledby="ns-share-head">
        <h3 id="ns-share-head" className="devices-head">
          {t('ns.share.title')}
        </h3>
        <p className="ns-lock">{t('ns.share.badState', { why: view.error })}</p>
      </section>
    )

  const act = (body: Record<string, unknown>) =>
    void ownerPost('/api/ns-share', body)
      .then(load)
      .catch(err => {
        const unsigned = err instanceof ApiError && err.reply.error === 'not_signed_out'
        toast(unsigned ? t('ns.share.notSignedOut') : (confirmError(err, t) ?? errorText(err, t)), true)
        load()
      })

  const key = (s: { account: string; user: string }) => `${s.account}\u0000${s.user}`
  const shared = view.settings?.shared_accounts ?? []
  const deny = view.settings?.deny_accounts ?? []
  const chosen = view.peers.filter(p => picked[p.peer])
  const target = view.profiles.find(p => `${p.machine}/${p.profile}` === profile) ?? view.profiles[0]

  return (
    <section className="devices-section ns-share" aria-labelledby="ns-share-head">
      <h3 id="ns-share-head" className="devices-head">
        {t('ns.share.title')}
      </h3>
      <p className="sheet-meta">{t('ns.share.about')}</p>
      <div className="ns-notify-row">
        <Switch
          name="ns-share-on"
          label={t('ns.share.switch')}
          on={!!view.on}
          disabled={!canEdit}
          onFlip={next => act({ op: next ? 'switch' : 'off' })}
        />
        <span>{t('ns.share.switch')}</span>
      </div>
      {!view.on && <p className="ns-hint">{t('ns.share.offNote')}</p>}
      {!view.settings && <p className="ns-lock">{t('ns.share.badSettings')}</p>}

      {(view.on ? view.sessions : []).map(s => {
        const isShared = shared.some(a => key(a) === key(s))
        const denied = deny.includes(s.account)
        const set = (next: { shared: boolean; deny: boolean }) =>
          act({ op: 'settings', account: s.account, user: s.user, ...next })
        return (
          <div className="ns-row" key={key(s)}>
            <div className="ns-row-top">
              <strong className="ns-account">{s.account}</strong>
              <span className="ns-user">{s.user}</span>
            </div>
            <div className="ns-actions">
              <div className="ns-notify-row">
                <Switch
                  name={`ns-shared-${s.account}`}
                  label={t('ns.share.client')}
                  on={isShared}
                  disabled={!canEdit}
                  onFlip={next => set({ shared: next, deny: denied })}
                />
                <span>{t('ns.share.client')}</span>
                <Switch
                  name={`ns-deny-${s.account}`}
                  label={t('ns.share.never')}
                  on={denied}
                  disabled={!canEdit}
                  onFlip={next => set({ shared: isShared, deny: next })}
                />
                <span>{t('ns.share.never')}</span>
              </div>
              {isShared && !denied && (
                <button
                  type="button"
                  disabled={!canEdit || !chosen.length || s.can === false}
                  onClick={() =>
                    act({ op: 'grant', account: s.account, user: s.user, recipients: chosen.map(p => p.peer) })
                  }
                >
                  {t('ns.share.grant')}
                </button>
              )}
            </div>
            {isShared && !denied && s.can === false && <p className="ns-hint">{t('ns.share.cannot')}</p>}
          </div>
        )
      })}

      {view.on && shared.length > 0 && (
        <fieldset className="ns-recipients">
          <legend>{t('ns.share.to')}</legend>
          {view.peers.length === 0 && <span className="ns-none">{t('ns.share.noPeers')}</span>}
          {view.peers.map(p => (
            <label key={p.peer}>
              <input
                type="checkbox"
                checked={!!picked[p.peer]}
                onChange={e => setPicked(c => ({ ...c, [p.peer]: e.target.checked }))}
              />{' '}
              {p.name} <code>{p.fingerprint}</code>
            </label>
          ))}
        </fieldset>
      )}

      {view.grants.map(g => (
        <div className="ns-row" key={g.grant_id}>
          <p>
            {t(g.over ? 'ns.share.over' : 'ns.share.granted', {
              account: g.account,
              user: g.user,
              names: g.recipients.join(', '),
              time: clock(g.expires_at),
            })}
          </p>
          {g.busy && (
            <p className="ns-lock">
              {t(g.busy.ended ? 'ns.share.held' : 'ns.share.busy', { name: g.busy.name, time: clock(g.busy.until) })}
            </p>
          )}
          <div className="ns-actions">
            {!g.over && (
              <button type="button" disabled={!canEdit} onClick={() => act({ op: 'revoke', grant_id: g.grant_id })}>
                {t('ns.share.revoke')}
              </button>
            )}
            <button type="button" disabled={!canEdit} onClick={() => act({ op: 'signout', grant_id: g.grant_id })}>
              {t('ns.share.signout')}
            </button>
          </div>
        </div>
      ))}

      {view.on && view.offers.length > 0 && (
        <label>
          {t('ns.share.profile')}{' '}
          <select
            value={target ? `${target.machine}/${target.profile}` : ''}
            onChange={e => setProfile(e.target.value)}
          >
            {view.profiles.map(p => (
              <option key={`${p.machine}/${p.profile}`}>{`${p.machine}/${p.profile}`}</option>
            ))}
          </select>
        </label>
      )}
      {view.on && view.offers.length > 0 && !target && <p className="ns-hint">{t('ns.share.noProfile')}</p>}
      {(view.on ? view.offers : []).map(o => (
        <div className="ns-row" key={o.grant_id}>
          <p>{t('ns.share.offer', { name: o.from, account: o.account, user: o.user, time: clock(o.expires_at) })}</p>
          <div className="ns-actions">
            <button
              type="button"
              disabled={!canEdit || !target}
              onClick={() => target && act({ op: 'take', grant_id: o.grant_id, ...target })}
            >
              {t('ns.share.take')}
            </button>
          </div>
        </div>
      ))}

      {view.takes.map(k => (
        <div className="ns-row" key={k.take_id}>
          <p>{t('ns.share.taking', { account: k.account, user: k.user, profile: `${k.machine}/${k.profile}` })}</p>
          {!k.pub && <p className="ns-hint">{t('ns.share.openPopup')}</p>}
          {k.pub && !k.confirmed && (
            <>
              <p className="ns-hint">{t('ns.share.compare')}</p>
              <Code takeId={k.take_id} pub={k.pub} />
              <div className="ns-actions">
                <button
                  type="button"
                  disabled={!canEdit}
                  onClick={() => act({ op: 'confirm', take_id: k.take_id, pub: k.pub })}
                >
                  {t('ns.share.confirm')}
                </button>
              </div>
            </>
          )}
        </div>
      ))}

      {view.borrows.map(b => (
        <div className="ns-row" key={`${b.grant_id} ${b.account}`}>
          <p>{t('ns.share.borrowed', { account: b.account, user: b.user, name: b.from, time: clock(b.ends_at) })}</p>
          <div className="ns-actions">
            <button type="button" disabled={!canEdit} onClick={() => act({ op: 'return', grant_id: b.grant_id })}>
              {t('ns.share.return')}
            </button>
          </div>
        </div>
      ))}

      {view.journal.length > 0 && (
        <details className="ns-journal">
          <summary>{t('ns.share.journal')}</summary>
          <ul>
            {view.journal.map(e => (
              <li key={`${e.at} ${e.event} ${e.account} ${e.user}`}>
                {clock(e.at)} · {e.event} · {e.account} · {e.user} · {e.giver} → {e.taker ?? ''}
                {e.code && ` · ${e.code}`}
                {e.erased && ` · erased: ${e.erased}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
