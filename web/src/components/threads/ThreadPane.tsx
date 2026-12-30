// One thread in the panel (#392, docs/design/threads 10.3, 9.3): the head (back, the parent as a
// crumb, the link; the key and title; the status menu, the assignee, the lane; the summary), a
// proposed close with Confirm and Keep open (3.5), the sub-threads, the feed (status changes as
// quiet lines, entries as Team's bubbles, a question for the owner as a block) and Team's composer,
// whose words answer the open question (6.6) or go in as the owner's note.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Delivery } from '../../../../src/core/work-threads.ts'
import { sharingOf } from '../../../../src/core/work-threads.ts'
import { ApiError, api, errorText } from '../../api/client.ts'
import { useHoldReload } from '../../hooks/useHoldReload.ts'
import { useTeamRoster } from '../../hooks/useTeamRoster.ts'
import { type ThreadFiles, useThreadFiles } from '../../hooks/useThreadFiles.ts'
import { rereadThread, settleOutbox, takenFrom, useThreadOutbox } from '../../hooks/useThreadOutbox.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import type { ThreadLine } from '../../models/team.ts'
import type { Quote } from '../../models/team-chat.ts'
import { confirmError, ownerPost } from '../../models/team-confirm.ts'
import { entryOfMessage, type OutMessage } from '../../models/thread-outbox.ts'
import { offerPeers, outWord, sendable, sentToast, shareStateOf } from '../../models/work-share.ts'
import {
  feedDays,
  feedOf,
  isOwnerParty,
  partyLabel,
  STATUS_MENU,
  stateLines,
  statusColor,
  type ThreadEntryView,
  type ThreadStatus,
  type ThreadView,
  threadHref,
} from '../../models/work-threads.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { classNames } from '../class-names.ts'
import { GrantButton } from '../GrantButton.tsx'
import { Attachments } from '../sheet/Attachments.tsx'
import { Dictation } from '../sheet/Dictation.tsx'
import { useDictationBox } from '../sheet/useDictationBox.ts'
import { AttachButton } from '../team/AttachButton.tsx'
import { TeamComposer } from '../team/TeamComposer.tsx'
import { TeamMessage } from '../team/TeamMessage.tsx'
import { KeyText, MiniRow, StatusDot, statusWord, WhoChip } from './bits.tsx'
import { CaseHead } from './CaseHead.tsx'
import { ShareButton, ThreadShare, useShareable } from './ThreadShare.tsx'
import { ThreadVerify } from './ThreadVerify.tsx'

/** The ops that share, unshare, take or send (#394): the owner's, through the passkey when it is on. */
const SHARE_OPS = new Set(['share', 'unshare', 'decline-share', 'take', 'decline', 'history', 'send'])

export interface ThreadPaneProps {
  view: ThreadView
  active?: boolean
  onOpen(key: string): void
  onBack(): void
}

const iso = (at: number) => new Date(at).toISOString()

/** What a message this page sent says when the thread knows nothing of its way: still queued is then unknown. */
const lost = (d: Delivery | undefined): Delivery | undefined => (d === 'waiting' ? 'unknown' : d)

/** How often a thread whose message still waits for its agent is read again. */
const WAITING_MS = 4000

/** Where the owner's words are on their way to the agent they wake (#1680). */
function AgentMark({ state }: { state: Delivery | undefined }) {
  const t = useT()
  return state ? (
    <span className={classNames('wt-agent', state === 'failed' && 'wt-send-failed')} data-agent={state}>
      {t(`wt.agent.${state}`)}
    </span>
  ) : null
}

/** Under a message not in the thread yet: being sent, not sent with why, or of unknown end. */
function SendMark({ m, onRetry, onEdit }: { m: OutMessage; onRetry(): void; onEdit(): void }) {
  const t = useT()
  const { canEdit } = useBoardContext()
  const stuck = m.state === 'failed' || m.state === 'unknown'
  return (
    <span
      className={classNames('wt-out', m.state === 'failed' && 'wt-send-failed', m.state === 'unknown' && 'wt-out-held')}
      data-send-state={m.state}
      role="status"
    >
      <span>
        {t(`wt.send.${m.state}`)}
        {stuck && m.why ? `: ${m.why}` : ''}
      </span>
      {stuck && canEdit && (
        <>
          <button type="button" className="mini" data-retry onClick={onRetry}>
            {t('detail.retry')}
          </button>
          {/* Only one surely not written: edited, it goes as another message. */}
          {m.state === 'failed' && (
            <button type="button" className="mini" data-edit onClick={onEdit}>
              {t('queue.edit')}
            </button>
          )}
        </>
      )}
    </span>
  )
}

/** An entry as Team's bubble takes it: the owner's on the right, everyone else's on the left. */
const lineOf = (e: ThreadEntryView): ThreadLine => ({
  id: e.id,
  dir: isOwnerParty(e.author) ? 'out' : 'in',
  text: e.text,
  ts: iso(e.at),
  ...(e.replyTo && { replyTo: e.replyTo }),
})

function Files({ entry, thread }: { entry: ThreadEntryView; thread: string }) {
  if (!entry.files?.length && !entry.links?.length) return null
  return (
    <div className="wt-files">
      {entry.files?.map(f => (
        <button
          type="button"
          key={f.ref}
          className="fs-chip wt-file"
          data-fs="file"
          data-thread-file={thread}
          data-file-name={f.name}
          data-attachment={f.previewId ?? f.id ?? ''}
        >
          {f.name}
          <small>{f.size < 1024 ? `${f.size} B` : `${Math.round(f.size / 1024)} KB`}</small>
        </button>
      ))}
      {entry.links?.map(l =>
        /^https?:\/\//i.test(l.url) ? (
          <a key={l.url} className="ext wt-link" href={l.url} target="_blank" rel="noopener noreferrer">
            {l.title || l.url}
          </a>
        ) : (
          <span key={l.url} className="wt-link">
            <KeyText text={l.url} />
          </span>
        ),
      )}
    </div>
  )
}

/** The mark over a session's or a peer's entry: who wrote it, and a session's opens its sheet. */
function Mark({ entry }: { entry: ThreadEntryView }) {
  return (
    <div className="team-agent-mark wt-mark">
      <WhoChip party={entry.author} />
    </div>
  )
}

/**
 * How a shared entry got on (#394, 11.3): held for the owner, with Send; not sent yet; not sent;
 * discarded; or copied from a teammate's history. Nothing for an entry on its way as it should be.
 */
function OutMark({ entry, busy, onSend }: { entry: ThreadEntryView; busy: boolean; onSend(id: string): void }) {
  const t = useT()
  const { canEdit } = useBoardContext()
  const word = outWord(entry.out)
  if (!word) return null
  return (
    <span className={classNames('wt-out', `wt-out-${entry.out}`)} data-out={entry.out}>
      <span>{t(word)}</span>
      {canEdit && sendable(entry.out) && (
        <button type="button" className="mini" disabled={busy} onClick={() => onSend(entry.id)}>
          {t('wt.out.send')}
        </button>
      )}
    </span>
  )
}

function NotifiedMark({ entry }: { entry: ThreadEntryView }) {
  const t = useT()
  if (!entry.notified?.length) return null
  return (
    <span className="wt-notified">
      {t('wt.notified', { who: entry.notified.map(p => partyLabel(p, t('wt.you'))).join(', ') })}
    </span>
  )
}

export function ThreadPane(props: ThreadPaneProps) {
  const files = useThreadFiles()
  return <ThreadBody key={props.view.head.id} files={files} {...props} />
}

function ThreadBody({ view, active = true, onOpen, onBack, files }: ThreadPaneProps & { files: ThreadFiles }) {
  const t = useT()
  const { data, canEdit, toast } = useBoardContext()
  const { head } = view
  // Only local dictation drafts survive a panel change or reload. Never persist a send.
  const storageKey = `board.voice.thread.${head.id}`
  const [draft, changeDraft] = useState(() => {
    try {
      return document.querySelector('meta[name="board-local-dictation"]')
        ? (window.sessionStorage.getItem(storageKey) ?? '')
        : ''
    } catch {
      return ''
    }
  })
  const voiceDraft = useRef(!!draft)
  function setDraft(value: string) {
    changeDraft(value)
    if (!voiceDraft.current && !dictation.live) return
    voiceDraft.current = !!value
    try {
      if (value) window.sessionStorage.setItem(storageKey, value)
      else window.sessionStorage.removeItem(storageKey)
    } catch {
      /* Storage can be unavailable in a private window. */
    }
  }
  const [reply, setReply] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const attached = files.of(head.key)
  useHoldReload(draft.trim() !== '')
  const scroll = useRef<HTMLDivElement | null>(null)
  const box = useRef<HTMLTextAreaElement | null>(null)
  const feed = feedOf(head, view.entries, view.ask)
  const outbox = useThreadOutbox(reply => {
    // An answer typed into the session that asked, and one a shared thread could not send on.
    if (reply.told === false) toast(t('wt.notTold', { why: String(reply.why ?? '') }), true)
    const said = sentToast(reply, t)
    if (said) toast(said.text, said.error)
  })
  // What the thread does not show yet.
  const coming = outbox.list.filter(m => m.thread === head.key && !entryOfMessage(m, view.entries, takenFrom(m)))
  useLayoutEffect(() => settleOutbox(head.key, view.entries))
  // A close the agent proposed meanwhile is answered by Confirm or Keep open: the box adds a note.
  // An answer already on its way answers the question: what is written next is a note.
  const asking =
    view.ask !== null &&
    head.status === 'owner' &&
    !head.proposed &&
    !coming.some(m => m.op === 'answer' && (m.state === 'sending' || m.state === 'sent'))
  const dictation = useDictationBox({
    target: `thread:${head.key}`,
    boxRef: box,
    text: draft,
    setText: setDraft,
    intent: JSON.stringify([asking, view.ask, reply]),
    blocked: !active || !canEdit || busy || attached.some(f => f.status === 'uploading'),
    canSend: !!draft.trim() || (!asking && attached.some(f => f.status === 'done')),
    send,
  })
  // Save typed text too if the user leaves before even a partial transcript arrived.
  useLayoutEffect(() => {
    if (dictation.live && draft && !voiceDraft.current) setDraft(draft)
  })
  const waiting = view.entries.some(e => e.delivery === 'waiting')
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(rereadThread, WAITING_MS)
    return () => clearInterval(timer)
  }, [waiting])

  // A new entry, or another thread: the feed shows its end.
  const last = view.entries.at(-1)?.id
  const lastComing = coming.at(-1)?.id
  // biome-ignore lint/correctness/useExhaustiveDependencies: another thread or a new entry is when to scroll, not what it reads
  useLayoutEffect(() => {
    const el = scroll.current
    if (el) el.scrollTop = el.scrollHeight
  }, [head.id, last, lastComing])
  // biome-ignore lint/correctness/useExhaustiveDependencies: another thread is when the reply and the Share picker go
  useEffect(() => {
    setReply(null)
    setPicking(false)
  }, [head.id])

  // On a shared thread, and for the share ops, a write is the owner's that goes out (#394): through
  // ownerPost, which opens the passkey's window when the board answers 428. Any other goes as it did.
  const viaOwner = (body: Record<string, unknown>): boolean =>
    sharingOf(head) !== null || SHARE_OPS.has(String(body.op))
  const write = async (body: Record<string, unknown>, done?: () => void): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    const path = `/api/threads/${encodeURIComponent(head.key)}`
    try {
      const r = viaOwner(body) ? await ownerPost(path, body) : await api.post(path, body)
      done?.()
      if (r.told === false) toast(t('wt.notTold', { why: String(r.why ?? '') }), true)
      const said = sentToast(r, t)
      if (said) toast(said.text, said.error)
      return true
    } catch (err) {
      // A confirmation window the owner closed is no error. From the owner's phone (#377) it waits
      // for the passkey on the computer: said as waiting, not as refused.
      if (err instanceof ApiError && err.reply.error === 'confirm') toast(t('team.err.confirmAway'), false)
      else if (!(err instanceof ApiError && err.reply.error === 'cancelled'))
        toast(confirmError(err, t) ?? errorText(err, t), true)
      return false
    } finally {
      setBusy(false)
    }
  }
  const sendOut = (entry: string) => void write({ op: 'send', entry })
  function send() {
    const text = draft.trim()
    const sent = asking ? [] : attached.filter(f => f.status === 'done')
    outbox.send(
      {
        thread: head.key,
        op: asking ? 'answer' : 'post',
        text,
        files: sent.map(f => ({ path: f.path, name: f.name })),
        ...(!asking && reply && { replyTo: reply }),
        after: view.entries.reduce((n, e) => Math.max(n, e.seq), 0),
      },
      sharingOf(head) !== null,
    )
    // The message is in the feed from now on: the box is free for the next one.
    setDraft('')
    setReply(null)
    files.clear(
      head.key,
      sent.map(f => f.id),
    )
  }
  const takeBack = (id: string) => {
    const m = outbox.remove(id)
    if (!m) return
    setDraft([m.text, draft].filter(Boolean).join('\n'))
    files.restore(head.key, m.files)
    setReply(m.replyTo ?? null)
    box.current?.focus()
  }
  const quote = (id: string): Quote | null => {
    const e = view.entries.find(x => x.id === id)
    return e
      ? { id, found: true, who: partyLabel(e.author, t('wt.you')), text: e.text.split('\n')[0] ?? '' }
      : { id, found: false, who: '', text: null }
  }
  const jump = (id: string) =>
    scroll.current?.querySelector(`[data-line="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' })

  const sessions = (data?.items ?? []).filter(i => !i.call)
  // A shared thread (#394): the Team view for its names, and the teammates' boards it can be offered to.
  const { teamOn } = useShareable()
  const share = shareStateOf(head)
  const team = useTeamRoster(teamOn && (share.kind !== 'local' || picking), data?.teamRev)
  const offerTo =
    share.kind === 'shared'
      ? offerPeers(share.scope, team.view?.roster ?? [], team.view?.me.peer ?? null, t, head.assignee)
      : []
  const assigned = head.assignee
  const assignValue =
    assigned?.kind === 'session' ? assigned.key : assigned?.kind === 'peer' ? `peer:${assigned.peer}` : ''
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(threadHref(head.key, location.origin))
      toast(t('wt.copied'))
    } catch {
      toast(t('wt.copyFailed'), true)
    }
  }

  return (
    <div className="wt-thread" data-thread={head.key}>
      <header className="wt-head">
        <div className="wt-bar">
          <button
            type="button"
            className="team-icon-button wt-back"
            aria-label={t('wt.back')}
            title={t('wt.back')}
            onClick={onBack}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M10 3L5 8l5 5" />
            </svg>
          </button>
          {head.parentKey && (
            <span className="wt-crumb">
              <button type="button" onClick={() => onOpen(head.parentKey as string)}>
                {head.parentKey}
              </button>
              <span aria-hidden="true">›</span>
            </span>
          )}
          <span className="spacer" />
          <button
            type="button"
            className="team-icon-button"
            aria-label={t('wt.copyLink')}
            title={t('wt.copyLink')}
            onClick={copy}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" />
            </svg>
          </button>
        </div>
        <h3 className="wt-title">
          <code>{head.key}</code>
          {head.title}
        </h3>
        <div className="wt-pills">
          <label className="wt-status" style={{ '--c': statusColor(head.status) }} title={t('wt.statusHint')}>
            <StatusDot status={head.status} />
            <span>{statusWord(head.status, t)}</span>
            <select
              aria-label={t('wt.statusHint')}
              value={head.status}
              disabled={!canEdit || busy}
              onChange={e => void write({ op: 'post', status: e.target.value as ThreadStatus })}
            >
              {STATUS_MENU.map(s => (
                <option key={s} value={s}>
                  {statusWord(s, t)}
                </option>
              ))}
            </select>
          </label>
          <span className="wt-assignee">
            <WhoChip party={head.assignee} />
            <select
              className="wt-assign"
              aria-label={t('wt.assignHint')}
              title={t('wt.assignHint')}
              value={assignValue}
              disabled={!canEdit || busy}
              onChange={e => {
                const v = e.target.value
                // A teammate's board (11.6): an offer, which their owner takes or declines.
                if (v.startsWith('peer:')) {
                  const peer = v.slice(5)
                  const name = offerTo.find(p => p.peer === peer)?.name ?? ''
                  void write({ op: 'set', assignee: { peer, name } })
                  return
                }
                const item = sessions.find(i => i.key === v)
                void write({ op: 'set', assignee: item ? { key: item.key, name: item.name } : null })
              }}
            >
              <option value="">{t('wt.nobody')}</option>
              {head.assignee?.kind === 'session' &&
                !sessions.some(i => i.key === (head.assignee as { key: string }).key) && (
                  <option value={head.assignee.key}>{head.assignee.name}</option>
                )}
              {sessions.map(i => (
                <option key={i.key} value={i.key}>
                  {i.name}
                </option>
              ))}
              {assigned?.kind === 'peer' && !offerTo.some(p => p.peer === assigned.peer) && (
                <option value={assignValue}>{partyLabel(assigned, t('wt.you'))}</option>
              )}
              {offerTo.length > 0 && (
                <optgroup label={t('wt.offer.group')}>
                  {offerTo.map(p => (
                    <option key={p.peer} value={`peer:${p.peer}`}>
                      {t('wt.offer.to', { name: p.name })}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </span>
          <span className="wt-lane-pill">{data?.categories?.find(c => c.id === head.lane)?.title ?? head.lane}</span>
          <ShareButton head={head} busy={busy} onPicking={setPicking} />
        </div>
        <ThreadShare head={head} busy={busy} act={write} picking={picking} onPicking={setPicking} team={team} />
        <ThreadVerify head={head} />
        {head.waitingOn && (head.status === 'waiting' || head.status === 'owner') && !head.proposed && (
          <p className="wt-summary wt-waiting">
            <KeyText text={head.waitingOn} onOpen={onOpen} />
          </p>
        )}
        {head.summary && !head.proposed && (
          <p className="wt-summary">
            <KeyText text={head.summary} onOpen={onOpen} />
          </p>
        )}
        <CaseHead head={head} sessions={view.case?.sessions} />
        {head.proposed && (
          <div className="wt-proposed">
            <p>
              <b>{partyLabel(head.proposed.by, t('wt.you'))}</b>{' '}
              {t(head.proposed.verify ? 'wt.verify.held' : 'wt.proposed', { why: head.proposed.why })}
            </p>
            <button
              type="button"
              className="mini"
              disabled={!canEdit || busy}
              onClick={() => void write({ op: 'keep' })}
            >
              {t('wt.keepOpen')}
            </button>
            <button
              type="button"
              className="mini primary"
              disabled={!canEdit || busy}
              onClick={() => void write({ op: 'confirm' })}
            >
              {t('wt.confirm')}
            </button>
          </div>
        )}
        {view.children.length > 0 && (
          <div className="wt-subs">
            {view.children.map(k => (
              <MiniRow key={k.id} row={k} onOpen={onOpen} inParent />
            ))}
          </div>
        )}
      </header>
      <div className="wt-scroll" ref={scroll}>
        {feed.length === 0 && coming.length === 0 && (
          <p className="hint wt-empty">
            <b>{t('wt.noEntries')}</b>
            {t('wt.noEntriesHint')}
          </p>
        )}
        {feedDays(feed).map(({ at, items }) => (
          <div key={`day:${at}`} className="team-day-group">
            <div className="team-day">
              <span>{new Date(at).toLocaleDateString(t.lang, { weekday: 'long', month: 'long', day: 'numeric' })}</span>
            </div>
            {items.map((item, i) => {
              const e = item.entry
              if (item.kind === 'status')
                return (
                  <div key={`s:${e.id}`} className="wt-notice" data-line={e.id}>
                    <span className="wt-notice-mark" style={{ '--c': statusColor(item.to) }} aria-hidden="true" />
                    <span className="wt-notice-text">
                      {item.did === 'said' ? (
                        // The board's own line on a shared thread (entries missing, a history read in).
                        e.text
                      ) : (
                        <>
                          <b>{partyLabel(e.author, t('wt.you'))}</b>{' '}
                          {t(`wt.did.${item.did}`, {
                            status: statusWord(item.to, t),
                            verdict: e.set?.verdict ? t(`wt.verdict.${e.set.verdict}`) : '',
                          })}
                          {e.set?.summary && item.did !== 'shared' ? ': ' : ''}
                          {e.set?.summary && item.did !== 'shared' && <KeyText text={e.set.summary} onOpen={onOpen} />}
                          {/* Case files (#488): a state's first lines; the whole of it is in the head. */}
                          {e.set?.state && item.did !== 'shared'
                            ? `${e.set.summary ? ' · ' : ': '}${stateLines(e.set.state)}`
                            : ''}
                        </>
                      )}{' '}
                      <OutMark entry={e} busy={busy} onSend={sendOut} />
                      {!(e.text && e.type !== 'system') && !e.files?.length && !e.links?.length && (
                        <NotifiedMark entry={e} />
                      )}
                    </span>
                    <time className="when" dateTime={iso(e.at)}>
                      {new Date(e.at).toLocaleTimeString(t.lang, { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  </div>
                )
              if (item.kind === 'ask')
                return (
                  <div key={`a:${e.id}`} className={classNames('wt-asked', item.open && 'open')} data-line={e.id}>
                    <b>{t('wt.asks', { who: partyLabel(e.author, t('wt.you')) })}</b>
                    <p>
                      <KeyText text={e.text} onOpen={onOpen} />
                    </p>
                    {item.open && e.grant && <GrantButton grant={e.grant} />}
                    {item.open && <span className="wt-asked-hint">{t('wt.answerHint')}</span>}
                  </div>
                )
              const prev = items[i - 1]
              const next = items[i + 1]
              const same = (x: typeof prev) =>
                x?.kind === 'message' && JSON.stringify(x.entry.author) === JSON.stringify(e.author)
              return (
                <TeamMessage
                  key={e.id}
                  line={lineOf(e)}
                  uploadKey={
                    e.author.kind === 'session' && e.author.key.startsWith('@') && e.text?.includes('/uploads/')
                      ? e.author.key
                      : undefined
                  }
                  first={!same(prev)}
                  last={!same(next)}
                  named={false}
                  quote={e.replyTo ? quote(e.replyTo) : null}
                  onQuote={jump}
                  {...(canEdit && { onReply: (id: string) => setReply(id) })}
                  {...(!isOwnerParty(e.author) && { mark: <Mark entry={e} /> })}
                  extra={
                    <>
                      <Files entry={e} thread={head.id} />
                      <NotifiedMark entry={e} />
                      <OutMark entry={e} busy={busy} onSend={sendOut} />
                      {isOwnerParty(e.author) && (outbox.sent.has(e.id) || e.delivery) && (
                        <span className="wt-out" data-send-state="sent">
                          {outbox.sent.has(e.id) && <span>{t('wt.send.sent')}</span>}
                          <AgentMark state={e.delivery ?? lost(outbox.sent.get(e.id))} />
                        </span>
                      )}
                    </>
                  }
                />
              )
            })}
          </div>
        ))}
        {coming.map((m, i) => (
          <TeamMessage
            key={m.id}
            line={{ id: m.id, dir: 'out', text: m.text, ts: iso(m.at) }}
            first={i === 0}
            last={i === coming.length - 1}
            named={false}
            quote={m.replyTo ? quote(m.replyTo) : null}
            onQuote={jump}
            extra={
              <>
                {m.files.length > 0 && (
                  <div className="wt-files">
                    {m.files.map(f => (
                      <span key={f.path} className="fs-chip wt-file">
                        {f.name}
                      </span>
                    ))}
                  </div>
                )}
                <SendMark
                  m={m}
                  onRetry={() => outbox.retry(m.id, sharingOf(head) !== null)}
                  onEdit={() => takeBack(m.id)}
                />
              </>
            }
          />
        ))}
      </div>
      <div
        className="wt-foot"
        onPaste={e => {
          const given = [...(e.clipboardData?.files ?? [])]
          if (given.length && !asking) {
            e.preventDefault()
            files.add(head.key, given)
          }
        }}
      >
        <TeamComposer
          value={dictation.value}
          placeholder={asking ? t('wt.answer') : t('wt.note')}
          disabled={!canEdit || busy}
          canSend={dictation.canSubmit}
          onChange={(value, typed) => (typed ? dictation.change(typed) : setDraft(value))}
          onSend={dictation.submit}
          inputRef={box}
          onBoxKey={e => {
            if (!dictation.live || e.key !== 'Escape') return false
            e.preventDefault()
            e.stopPropagation()
            dictation.cancelRef.current?.()
            return true
          }}
          {...(dictation.available &&
            active &&
            canEdit && {
              tail: (
                <Dictation
                  key={head.key}
                  live={dictation.feed}
                  cancelRef={dictation.cancelRef}
                  discardDraft={null}
                  onCancel={() => box.current?.focus({ preventScroll: true })}
                />
              ),
            })}
          reply={reply ? quote(reply) : null}
          onCancelReply={() => setReply(null)}
          sendTitle={asking ? t('wt.answerSend') : t('wt.noteSend')}
          {...(attached.length > 0 && {
            attachments: (
              <Attachments id="wt-attachments" list={attached} onRemove={id => files.remove(head.key, id)} />
            ),
          })}
          {...(!asking && {
            actions: <AttachButton disabled={!canEdit || busy} onFiles={given => files.add(head.key, given)} />,
          })}
        />
      </div>
    </div>
  )
}
