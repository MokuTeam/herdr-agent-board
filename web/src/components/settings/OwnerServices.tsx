import { useEffect, useRef, useState } from 'react'
import { grantService } from '../../../../src/core/owner-grants.ts'
import type { LocalAttachmentScope, OwnerService } from '../../../../src/core/owner-services.ts'
import { api, errorText, isReply } from '../../api/client.ts'
import type { GrantTarget } from '../../hooks/useGrantLinks.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { type SettingsScope, scopedPath } from '../../models/master-scope.ts'
import { ownerPost } from '../../models/team-confirm.ts'

interface AttachmentChoice extends LocalAttachmentScope {
  label: string
}

type OwnerServiceAction =
  | { op: 'passkey' | 'add' | 'revoke'; name?: string; key?: string }
  | { op: 'answer-grant' | 'answer-remove' | 'confirm-grant' | 'confirm-remove'; key: string }
  | ({ op: 'local-attachment-grant' | 'local-attachment-remove'; key: string } & LocalAttachmentScope)

interface View {
  services: OwnerService[]
  hasPasskey: boolean
}
const isView = (value: unknown): value is View =>
  isReply(value) &&
  typeof value.hasPasskey === 'boolean' &&
  Array.isArray(value.services) &&
  value.services.every(s => isReply(s) && typeof s.key === 'string' && typeof s.name === 'string')

/** This board's owner services, or with `scope` 'board' its master's (#887, the passkey signed on this page). */
export function OwnerServices({
  scope = 'here',
  target,
}: {
  scope?: SettingsScope
  target?: GrantTarget | null | undefined
} = {}) {
  const t = useT()
  const path = scopedPath('/api/owner-services', scope)
  const [view, setView] = useState<View | null>(null)
  const [name, setName] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [thread, setThread] = useState('')
  const [choices, setChoices] = useState<AttachmentChoice[]>([])
  const [attachment, setAttachment] = useState('')
  const [serviceKey, setServiceKey] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void api.get(path, isView, { signal: controller.signal }).then(setView, err => {
      if (!controller.signal.aborted) setError(errorText(err, t))
    })
    return () => controller.abort()
  }, [t, path])

  const submit = async (action: OwnerServiceAction) => {
    setBusy(true)
    setError('')
    setToken('')
    try {
      const result = await ownerPost(path, action)
      if (typeof result.token === 'string') {
        setToken(result.token)
        setName('')
      }
      setView(await api.get(path, isView))
    } catch (err) {
      setError(errorText(err, t))
    } finally {
      setBusy(false)
    }
  }

  const loadFiles = async () => {
    setBusy(true)
    setError('')
    setAttachment('')
    setChoices([])
    try {
      const route = scopedPath(`/api/threads/${encodeURIComponent(thread.trim())}`, scope)
      const result = await api.get(route, isReply)
      if (
        !isReply(result.head) ||
        typeof result.head.id !== 'string' ||
        result.head.scope !== 'local' ||
        !Array.isArray(result.entries)
      )
        return
      const threadId = result.head.id
      const files: AttachmentChoice[] = []
      for (const entry of result.entries) {
        if (!isReply(entry) || typeof entry.id !== 'string' || !Array.isArray(entry.files)) continue
        for (const file of entry.files) {
          if (!isReply(file) || typeof file.id !== 'string' || typeof file.name !== 'string') continue
          files.push({ thread: threadId, entry: entry.id, attachment: file.id, label: `#${entry.n} · ${file.name}` })
        }
      }
      setChoices(files)
    } catch (err) {
      setError(errorText(err, t))
    } finally {
      setBusy(false)
    }
  }
  // The grant a question's link names (#1668): scrolled to, and marked while it is not given. Nothing
  // is pressed or focused, so no passkey is asked for until the owner presses the button.
  const wanted = target && target !== 'list' ? grantService(view?.services ?? [], target.service) : null
  // Confirmations are given beside the answers: until those are, theirs is the button to press.
  const marked =
    target && target !== 'list' && wanted && wanted[`${target.kind}Since`] === undefined
      ? wanted.answersSince === undefined
        ? 'answers'
        : target.kind
      : null
  const shown = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (view && target) shown.current?.scrollIntoView?.({ block: 'center' })
  }, [view, target])

  const selected = choices.find(file => file.attachment === attachment)
  const key = view?.services.find(service => service.key === serviceKey)?.key ?? view?.services[0]?.key

  return (
    <div className="set-group">
      {view?.services.map(service => (
        <div key={service.key} className="set-service" ref={service.key === wanted?.key ? shown : undefined}>
          <div className="set-row">
            <span>{service.name}</span>
            <button type="button" disabled={busy} onClick={() => void submit({ op: 'revoke', key: service.key })}>
              {t('ownerServices.revoke')}
            </button>
          </div>
          {(['answers', 'confirms'] as const).map(kind => {
            const given = service[`${kind}Since`] !== undefined
            const waits = kind === 'confirms' && service.answersSince === undefined
            const op = kind === 'answers' ? 'answer' : 'confirm'
            return (
              <div
                key={kind}
                className={service.key === wanted?.key && kind === marked ? 'set-row marked' : 'set-row'}
                data-grant={kind}
              >
                <span>
                  {t(`ownerServices.${kind}What`)}
                  <small className="set-owned">
                    {t(
                      given
                        ? 'ownerServices.allowed'
                        : waits
                          ? 'ownerServices.afterAnswers'
                          : 'ownerServices.notAllowed',
                    )}
                  </small>
                </span>
                {view.hasPasskey && !waits && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submit({ op: `${op}-${given ? 'remove' : 'grant'}`, key: service.key })}
                  >
                    {t(`ownerServices.${kind}${given ? 'Stop' : 'Allow'}`)}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      ))}
      {view?.services.flatMap(
        service =>
          service.localAttachments?.map(attachment => (
            <div className="set-row" key={service.key + attachment.attachment}>
              <span>
                {service.name} · {attachment.attachment}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit({ op: 'local-attachment-remove', key: service.key, ...attachment })}
              >
                {t('ownerServices.localAttachmentRemove')}
              </button>
            </div>
          )) ?? [],
      )}
      {view?.hasPasskey && key && (
        <>
          <form
            className="set-row"
            onSubmit={event => {
              event.preventDefault()
              void loadFiles()
            }}
          >
            <input
              aria-label={t('ownerServices.localAttachmentThread')}
              placeholder={t('ownerServices.localAttachmentThread')}
              value={thread}
              disabled={busy}
              onChange={event => {
                setThread(event.target.value)
                setChoices([])
                setAttachment('')
              }}
            />
            <button type="submit" disabled={busy || !thread.trim()}>
              {t('ownerServices.localAttachmentLoad')}
            </button>
          </form>
          {choices.length > 0 && (
            <div className="set-row">
              <select
                aria-label={t('ownerServices.title')}
                value={key}
                disabled={busy}
                onChange={event => setServiceKey(event.target.value)}
              >
                {view.services.map(service => (
                  <option value={service.key} key={service.key}>
                    {service.name}
                  </option>
                ))}
              </select>
              <select
                aria-label={t('ownerServices.localAttachmentSelect')}
                value={attachment}
                disabled={busy}
                onChange={event => setAttachment(event.target.value)}
              >
                <option value="">{t('ownerServices.localAttachmentSelect')}</option>
                {choices.map(file => (
                  <option key={file.attachment} value={file.attachment}>
                    {file.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy || !selected}
                onClick={() => {
                  if (!selected) return
                  const { label: _label, ...target } = selected
                  void submit({ op: 'local-attachment-grant', key, ...target })
                }}
              >
                {t('ownerServices.localAttachmentGrant')}
              </button>
            </div>
          )}
        </>
      )}
      {view?.hasPasskey ? (
        <form
          className="set-row"
          onSubmit={event => {
            event.preventDefault()
            void submit({ op: 'add', name })
          }}
        >
          <input
            aria-label={t('ownerServices.name')}
            placeholder={t('ownerServices.name')}
            value={name}
            onChange={event => setName(event.target.value)}
          />
          <button type="submit" disabled={busy || !name.trim()}>
            {t('ownerServices.add')}
          </button>
        </form>
      ) : (
        view && (
          <div className="set-row">
            <span>{t('ownerServices.passkeyNeeded')}</span>
            <button type="button" disabled={busy} onClick={() => void submit({ op: 'passkey' })}>
              {t('ownerServices.passkey')}
            </button>
          </div>
        )
      )}
      {token && (
        <label className="set-row">
          {t('ownerServices.token')}
          <input readOnly value={token} onFocus={event => event.target.select()} />
        </label>
      )}
      {error && (
        <p className="set-row" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
