// A case's head in the thread pane (#488, case files): its outside reference, where it stands (the
// state, with its date and author) and the sessions that worked on it, each with where the board
// sees it now. Read only: an agent writes them with board thread. Nothing renders for a thread that
// is no case and has no sessions, and the route sends no `case` while case files are off.
import { useEffect } from 'react'
import {
  type CaseFolder,
  type CaseSessionView,
  type PinView,
  pinTargetKind,
  shortKey,
} from '../../../../src/core/work-cases.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { partyLabel, type ThreadRow } from '../../models/work-threads.ts'
import { WhoChip } from './bits.tsx'

/** The case files' sheet (web/styles/cases.css), linked the first time a case is shown, before the Terminal look's. */
export function linkCasesSheet(doc: Document = document): void {
  if (doc.getElementById('cases-css')) return
  const link = doc.createElement('link')
  link.id = 'cases-css'
  link.rel = 'stylesheet'
  link.href = 'styles/cases.css'
  const look = doc.querySelector('link[href$="look-terminal.css"]')
  if (look?.parentNode) look.parentNode.insertBefore(link, look)
  else doc.head.append(link)
}

const when = (at: number): string =>
  new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** One folder of the case: a chip that opens the folder in Quick Look; one on a node says where and copies its path. */
function FolderChip({ folder }: { folder: CaseFolder }) {
  const t = useT()
  if (folder.device)
    return (
      <button
        type="button"
        className="fs-chip wt-top-folder"
        data-remote=""
        title={t('wt.top.copyPath', { path: folder.path, device: folder.device })}
        onClick={() => void navigator.clipboard?.writeText(folder.path)}
      >
        <span className="wt-top-name">{folder.name}</span>
        <span className="wt-top-meta">{folder.device}</span>
      </button>
    )
  return (
    <button
      type="button"
      className="fs-chip wt-top-folder"
      data-fs="dir"
      data-abs={folder.path}
      data-missing={folder.exists === false ? '' : undefined}
      title={folder.exists === false ? t('wt.top.missing', { path: folder.path }) : folder.path}
    >
      <span className="wt-top-name">{folder.name}</span>
    </button>
  )
}

/** One pinned artifact: a link opens in a new tab, a local file or folder in Quick Look, a thread key in the panel. */
function PinChip({ pin, onOpen }: { pin: PinView; onOpen: ((key: string) => void) | undefined }) {
  const t = useT()
  const what = pinTargetKind(pin.target)
  const missing = pin.exists === false
  const when_ =
    pin.mtime !== undefined ? t('wt.top.changed', { when: when(pin.mtime) }) : t('wt.top.set', { when: when(pin.at) })
  const body = (
    <>
      <span className="wt-top-kind">{t(`wt.pin.kind.${pin.kind ?? 'link'}`)}</span>
      <span className="wt-top-name">{pin.title}</span>
      <span className="wt-top-meta">{missing ? t('wt.top.gone') : when_}</span>
    </>
  )
  const tip = [pin.target, pin.note].filter(Boolean).join('\n')
  if (what === 'url')
    return (
      <a
        className="fs-chip wt-top-pin ext"
        href={pin.target}
        target="_blank"
        rel="noopener noreferrer"
        title={tip}
        data-pin={pin.id}
      >
        {body}
      </a>
    )
  if (what === 'thread')
    return (
      <button
        type="button"
        className="fs-chip wt-top-pin"
        title={tip}
        data-pin={pin.id}
        onClick={() => onOpen?.(pin.target)}
      >
        {body}
      </button>
    )
  return (
    <button
      type="button"
      className="fs-chip wt-top-pin"
      data-pin={pin.id}
      data-fs={pin.kind === 'folder' ? 'dir' : 'file'}
      data-abs={pin.target}
      data-missing={missing ? '' : undefined}
      title={missing ? t('wt.top.missing', { path: pin.target }) : tip}
    >
      {body}
    </button>
  )
}

export function CaseHead({
  head,
  sessions,
  pins = [],
  folders = [],
  onOpen,
}: {
  head: ThreadRow
  sessions: readonly CaseSessionView[] | undefined
  /** The case's top block (herdr-7): its pinned artifacts and the folders it is worked in, as the route sends them. */
  pins?: readonly PinView[] | undefined
  folders?: readonly CaseFolder[] | undefined
  onOpen?: ((key: string) => void) | undefined
}) {
  const t = useT()
  const shown =
    !!sessions && (!!head.ref || !!head.state || sessions.length > 0 || pins.length > 0 || folders.length > 0)
  // The sheet once a case is shown, after the render as the threads' own sheet is linked.
  useEffect(() => {
    if (shown) linkCasesSheet()
  }, [shown])
  if (!sessions || !shown) return null
  // The author by the name the board knows for that session now (an archived one's record keeps it).
  const stateBy = (p: NonNullable<ThreadRow['state']>['by']): string =>
    (p.kind === 'session' && sessions.find(s => s.key === p.key)?.name) || partyLabel(p, t('wt.you'))
  return (
    <section className="wt-case" aria-label={t('wt.case.title')}>
      {folders.length > 0 && (
        <div className="wt-top wt-top-folders">
          <span className="wt-case-label">{t('wt.top.folder')}</span>
          {folders.map(f => (
            <FolderChip key={`${f.device ?? ''}:${f.path}`} folder={f} />
          ))}
        </div>
      )}
      {pins.length > 0 && (
        <div className="wt-top wt-top-pins">
          <span className="wt-case-label">{t('wt.top.pinned')}</span>
          {pins.map(p => (
            <PinChip key={p.id} pin={p} onOpen={onOpen} />
          ))}
        </div>
      )}
      {head.ref && (
        <p className="wt-case-ref">
          <span className="wt-case-label">{t('wt.case.ref')}</span>
          {/^https?:\/\//i.test(head.ref) ? (
            <a className="ext" href={head.ref} target="_blank" rel="noopener noreferrer">
              {head.ref}
            </a>
          ) : (
            <code>{head.ref}</code>
          )}
        </p>
      )}
      {head.state && (
        <div className="wt-case-state">
          <span className="wt-case-label">
            {t('wt.case.state')} · {when(head.state.at)} · {stateBy(head.state.by)}
          </span>
          <p>{head.state.text}</p>
        </div>
      )}
      {sessions.length > 0 && (
        <div className="wt-case-sessions">
          <span className="wt-case-label">{t('wt.case.sessions')}</span>
          <ul>
            {sessions.map(s => (
              <li key={s.key} data-state={s.state}>
                <WhoChip party={{ kind: 'session', key: s.key, name: s.name || s.key.slice(0, 8) }} />
                <code title={s.key}>{shortKey(s.key)}</code>
                <span className="wt-case-live">
                  {!s.device
                    ? t(`wt.case.live.${s.state}`)
                    : s.state === 'unknown'
                      ? t('wt.case.onDevice', { device: s.device })
                      : s.seenAt !== undefined
                        ? t('wt.case.lastSeen', {
                            state: t(`wt.case.live.${s.state}`),
                            device: s.device,
                            when: when(s.seenAt),
                          })
                        : t('wt.case.liveOn', { state: t(`wt.case.live.${s.state}`), device: s.device })}
                </span>
                {s.holds && <span className="wt-case-holds">{t('wt.case.holds')}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
