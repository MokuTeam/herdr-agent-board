// The Team panel's list of conversations (#370, #835), the sidebar of a wide panel and the first
// screen of a narrow one. On top: a sticky bar with where the connection stands, People and agents
// (TeamPeople.tsx), New channel, and a quick filter over topic titles, people and channels. Then a
// new member's welcome while it waits, what the owner's phone asked (TeamWaiting.tsx, #377), and
// the agents' drafts that wait for the owner (TeamDrafts.tsx, #415). Under them, Slack-like
// sections: Team chat, Channels, People, and Former. Per person (and team chat), general and recent
// or unread topics stay visible while older read topics (> 7 days) fold under one quiet "Older (N)"
// row remembered in localStorage.
// A topic can be hidden from the list from its row's menu (#1718): it folds under "Hidden (N)", and a
// person's topics fold into the person's row. What is unread, on show or waits is never out of sight.

import { type ReactNode, useContext, useState } from 'react'
import { useT } from '../../i18n/I18nProvider.tsx'
import { isMenuKey } from '../../models/board-menus.ts'
import {
  type AgentsView,
  archivedChannelsOf,
  channelsOf,
  type DraftLine,
  scopeThreads,
  stateLine,
  type TeamRosterPeer,
  type TeamView,
  type ThreadView,
  type Waiting,
  type Welcome,
} from '../../models/team.ts'
import { initialOf, lastLine, listWhen, toneOf } from '../../models/team-chat.ts'
import {
  FOLDED_KEY,
  filterScope,
  HIDDEN_OPEN_KEY,
  isHeldTopic,
  loadExpandedScopes,
  matchesEntry,
  normalizeQuery,
  OLDER_OPEN_KEY,
  type ScopeEntry,
  saveExpandedScopes,
  splitScopeEntries,
  toggleExpandedScope,
} from '../../models/team-list.ts'
import { topicWork } from '../../models/work-share.ts'
import { statusColor } from '../../models/work-threads.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { classNames } from '../class-names.ts'
import { SearchIcon } from '../icons.tsx'
import { PeerConditions } from '../LocalConditions.tsx'
import type { MenuEngine } from '../menu/menu-engine.ts'
import { StatusDot, statusWord } from '../threads/bits.tsx'
import { TeamDrafts } from './TeamDrafts.tsx'
import { ShortAddresses } from './TeamMessage.tsx'
import { WelcomeCard } from './TeamPeople.tsx'
import { TeamWaiting } from './TeamWaiting.tsx'

export interface TeamListProps {
  view: TeamView
  threads: ThreadView[]
  selected: string | null
  unread: Record<string, number>
  agents: AgentsView | null
  pending: string[]
  disabled: boolean
  onSelect(key: string): void
  onPeople(): void
  onWelcome?(w: Welcome): void
  onNewChannel?(): void
  /** The agents' drafts that wait, every thread's (#415), with Send and Discard. */
  drafts?: readonly DraftLine[]
  onSendDraft?(id: string): void
  onDiscardDraft?(id: string): void
  onMarkWord?(lane: string, word: string): void
  /** What the owner's phone asked and waits for the passkey here (#377), with Confirm. */
  waiting?: readonly Waiting[]
  onConfirmWaiting?(id: string): void
  /** Puts a topic out of the list or back (#1718); with `menu`, each topic's row offers it. */
  onHide?(key: string, hidden: boolean): void
  menu?: Pick<MenuEngine, 'open'> | undefined
  /** Threads with something written and not sent in this page. */
  writing?: readonly string[]
}

export function TeamList({
  view,
  threads,
  selected,
  unread,
  agents,
  pending,
  disabled,
  onSelect,
  onPeople,
  onWelcome,
  onNewChannel,
  drafts = [],
  onSendDraft,
  onDiscardDraft,
  onMarkWord,
  waiting = [],
  onConfirmWaiting,
  onHide,
  menu,
  writing = [],
}: TeamListProps) {
  const t = useT()
  const { now } = useBoardContext()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => loadExpandedScopes())
  const [hiddenOpen, setHiddenOpen] = useState<ReadonlySet<string>>(() =>
    loadExpandedScopes(undefined, HIDDEN_OPEN_KEY),
  )
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => loadExpandedScopes(undefined, FOLDED_KEY))
  // What keeps a topic in sight besides unread and being on show: drafts, confirmations, writing.
  const held = new Set([
    ...drafts.map(d => d.key),
    ...writing,
    ...waiting.flatMap(w => (typeof w.action.key === 'string' ? [w.action.key] : [])),
  ])
  // A welcome put off for now (Later): the person keeps their mark until it is done.
  const [later, setLater] = useState<string[]>([])
  const welcoming = agents ? view.roster.find(p => pending.includes(p.peer) && !later.includes(p.peer)) : undefined
  const channels = channelsOf(threads)
  const archivedChannels = archivedChannelsOf(threads)
  const chatMuted = agents?.peers.team?.muted === true
  // Threads with someone no longer in the roster: still there to read, and to clear their count.
  const inRoster = new Set(view.roster.map(p => p.peer))
  const gone = [...new Set(threads.map(x => x.scope))].filter(scope => scope !== 'team' && !inRoster.has(scope))
  const filtering = normalizeQuery(query) !== ''

  const toggle = (set: typeof setExpanded, store: string) => (scope: string) => {
    set(prev => {
      const next = toggleExpandedScope(prev, scope)
      saveExpandedScopes(next, undefined, store)
      return next
    })
  }
  const toggleScope = toggle(setExpanded, OLDER_OPEN_KEY)
  const toggleHidden = toggle(setHiddenOpen, HIDDEN_OPEN_KEY)
  const toggleFolded = toggle(setFolded, FOLDED_KEY)

  const openMenu = (thread: ThreadView, at: { x: number; y: number }, origin: HTMLElement, keyboard: boolean) => {
    const hide = !thread.hidden
    menu?.open([{ id: 'hide', label: t(hide ? 'team.hide' : 'team.unhide') }], {
      x: at.x,
      y: at.y,
      source: keyboard ? 'keyboard' : matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse',
      origin,
      label: thread.title ?? '',
      onPick: () => onHide?.(thread.key, hide),
    })
  }

  // A topic's row with its menu (#1718): the ⋯ button, a right click or the menu key on the row.
  // A channel and a general thread are never hidden.
  const topicRow = (entry: ScopeEntry, extra: Partial<RowProps>, inHidden = false) => {
    const thread = entry.thread
    const drawn = row(entry, { kind: 'topic' }, { sub: true, marked: !inHidden && thread?.hidden === true, ...extra })
    if (!onHide || !menu || !thread || thread.id === 'general' || thread.members) return drawn
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: the row and its button take the keys; this only hears them
      <div
        key={entry.key}
        className="team-entry"
        onKeyDown={e => {
          if (!isMenuKey(e)) return
          e.preventDefault()
          e.stopPropagation()
          const target = e.target as HTMLElement
          const rect = target.getBoundingClientRect()
          openMenu(thread, { x: rect.left + 24, y: rect.bottom }, target, true)
        }}
        onContextMenu={e => {
          e.preventDefault()
          e.stopPropagation()
          const target = e.target as HTMLElement
          const rect = target.getBoundingClientRect()
          // A press with no pointer behind it goes under the row.
          const keyboard = e.clientX === 0 && e.clientY === 0
          const at = keyboard ? { x: rect.left + 24, y: rect.bottom } : { x: e.clientX, y: e.clientY }
          openMenu(thread, at, target, keyboard)
        }}
      >
        {drawn}
        <button
          type="button"
          className="team-entry-menu"
          data-topic-menu={entry.key}
          aria-haspopup="menu"
          aria-label={t('team.topicMenu', { title: thread.title ?? '' })}
          title={t('team.topicMenu', { title: thread.title ?? '' })}
          onClick={e => {
            const rect = e.currentTarget.getBoundingClientRect()
            openMenu(thread, { x: rect.left, y: rect.bottom + 2 }, e.currentTarget, e.detail === 0)
          }}
        >
          <MoreGlyph />
        </button>
      </div>
    )
  }

  // A scope's head row, with the button that folds its topics into it (#1718).
  const headRow = (scope: string, content: ReactNode, topics: readonly ScopeEntry[]) => {
    if (!topics.length) return content
    const shut = folded.has(scope)
    const count = topics.reduce((n, e) => n + (e.thread?.muted ? 0 : (unread[e.key] ?? 0)), 0)
    return (
      <div className="team-head">
        {content}
        <button
          type="button"
          className={classNames('team-fold-toggle', !shut && 'open')}
          data-fold-toggle={scope}
          aria-expanded={!shut}
          aria-label={t(shut ? 'team.topicsShow' : 'team.topicsHide', { n: topics.length })}
          title={t(shut ? 'team.topicsShow' : 'team.topicsHide', { n: topics.length })}
          onClick={() => toggleFolded(scope)}
        >
          <ChevronGlyph />
          <span>{topics.length}</span>
          {shut && <Unread n={count} />}
        </button>
      </div>
    )
  }

  const row = (entry: { key: string; thread: ThreadView | null }, mark: Mark, extra: Partial<RowProps> = {}) => (
    <ThreadRow
      key={entry.key}
      entry={entry}
      mark={mark}
      unread={unread[entry.key] ?? 0}
      active={entry.key === selected}
      onSelect={onSelect}
      {...extra}
    />
  )

  const renderScope = (scope: string, head: Mark, name?: string, extra: Partial<RowProps> = {}) => {
    const entries = scopeThreads(scope, threads)
    if (filtering) {
      const { general, topics } = filterScope(entries, query, name ?? '')
      if (!general && !topics.length) return null
      return (
        <>
          {general ? (
            row(general, head, { ...(name && { title: name }), ...extra })
          ) : (
            <div className="team-peer-heading">
              <RowMark mark={head} />
              <span>{name}</span>
            </div>
          )}
          {topics.length > 0 && <div className="team-topics">{topics.map(entry => topicRow(entry, extra))}</div>}
        </>
      )
    }
    const split = splitScopeEntries(entries, { now, unread, selected, held })
    const { general } = split
    // Folded into the head row: only what is never out of sight stays under it.
    const shut = folded.has(scope)
    const visible = shut ? split.visible.filter(e => isHeldTopic(e, { unread, selected, held })) : split.visible
    const older = shut ? [] : split.older
    const hidden = shut ? [] : split.hidden
    const isOpen = expanded.has(scope)
    const showHidden = hiddenOpen.has(scope)
    return (
      <>
        {general && headRow(scope, row(general, head, { ...(name && { title: name }), ...extra }), entries.slice(1))}
        {(visible.length > 0 || older.length > 0 || hidden.length > 0) && (
          <div className="team-topics">
            {visible.map(entry => topicRow(entry, extra))}
            {older.length > 0 && (
              <>
                <button
                  type="button"
                  className={classNames('team-older-toggle', isOpen && 'open')}
                  data-older-toggle={scope}
                  aria-expanded={isOpen}
                  aria-label={
                    isOpen ? t('team.olderHide', { n: older.length }) : t('team.olderShow', { n: older.length })
                  }
                  onClick={() => toggleScope(scope)}
                >
                  <ChevronGlyph />
                  <span>{t('team.older', { n: older.length })}</span>
                </button>
                {isOpen && (
                  <div className="team-older-list" data-older-list={scope}>
                    {older.map(entry => topicRow(entry, extra))}
                  </div>
                )}
              </>
            )}
            {hidden.length > 0 && (
              <>
                <button
                  type="button"
                  className={classNames('team-older-toggle', showHidden && 'open')}
                  data-hidden-toggle={scope}
                  aria-expanded={showHidden}
                  aria-label={t(showHidden ? 'team.hiddenHide' : 'team.hiddenShow', { n: hidden.length })}
                  onClick={() => toggleHidden(scope)}
                >
                  <ChevronGlyph />
                  <span>{t('team.hidden', { n: hidden.length })}</span>
                </button>
                {showHidden && (
                  <div className="team-older-list" data-hidden-list={scope}>
                    {hidden.map(entry => topicRow(entry, extra, true))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </>
    )
  }

  const teamContent = renderScope('team', { kind: 'team' }, t('team.chat'), chatMuted ? { muted: true } : {})
  const shownChannels = filtering
    ? channels.filter(c => matchesEntry({ key: c.key, thread: c }, query, c.title ?? ''))
    : channels
  const shownArchivedChannels = filtering
    ? archivedChannels.filter(c => matchesEntry({ key: c.key, thread: c }, query, c.title ?? ''))
    : archivedChannels
  const rosterContent = view.roster.flatMap((p: TeamRosterPeer) => {
    const content = renderScope(
      p.peer,
      { kind: 'person', peer: p },
      p.name,
      pending.includes(p.peer) ? { fresh: true } : {},
    )
    if (!content) return []
    return [
      <div key={p.peer} className={classNames('team-peer', p.pin === 'changed' && 'changed')} data-peer={p.peer}>
        {content}
        <PeerConditions peer={p.peer} />
      </div>,
    ]
  })
  const goneContent = gone.flatMap(scope => {
    const peerName = threads.find(x => x.scope === scope)?.peerName ?? t('team.formerOne')
    const content = renderScope(scope, { kind: 'gone' }, peerName)
    if (!content) return []
    return [
      <div key={scope} className="team-peer">
        {content}
      </div>,
    ]
  })
  const noFilterMatches =
    filtering &&
    !teamContent &&
    !shownChannels.length &&
    !shownArchivedChannels.length &&
    !rosterContent.length &&
    !goneContent.length

  return (
    <nav className="team-side" aria-label={t('team.title')}>
      <div className="team-side-sticky">
        <div className="team-side-head">
          <p className={classNames('team-state', view.state)} data-state={view.state} title={stateLine(view, t)}>
            <span className="team-state-dot" aria-hidden="true" />
            <span>{stateLine(view, t)}</span>
          </p>
          <div className="team-side-tools">
            <button type="button" className="mini" data-people onClick={onPeople}>
              {t('team.peopleOpen')}
            </button>
            {onNewChannel && view.roster.length > 0 && (
              <button type="button" className="mini" disabled={disabled} onClick={onNewChannel}>
                {t('team.newChannel')}
              </button>
            )}
          </div>
        </div>
        <div className="team-filter">
          <label className="team-search">
            <SearchIcon />
            <input
              type="search"
              data-team-filter
              value={query}
              placeholder={t('team.filterPlaceholder')}
              aria-label={t('team.filterPlaceholder')}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && query) {
                  e.preventDefault()
                  setQuery('')
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="team-filter-clear"
                data-team-filter-clear
                aria-label={t('team.filterClear')}
                title={t('team.filterClear')}
                onClick={() => setQuery('')}
              >
                <ClearGlyph />
              </button>
            )}
          </label>
        </div>
      </div>
      {welcoming && agents && (
        <WelcomeCard
          key={welcoming.peer}
          peer={welcoming}
          agents={agents}
          channels={channels.filter(c => c.by === 'me' && !c.archived)}
          disabled={disabled}
          onDone={w => onWelcome?.(w)}
          onLater={() => setLater(l => [...l, welcoming.peer])}
        />
      )}
      <TeamWaiting waiting={waiting} disabled={disabled} onConfirm={id => onConfirmWaiting?.(id)} />
      <TeamDrafts
        drafts={drafts}
        threads={threads}
        view={view}
        disabled={disabled}
        onSelect={onSelect}
        onSend={id => onSendDraft?.(id)}
        onDiscard={id => onDiscardDraft?.(id)}
        onMark={(lane, word) => onMarkWord?.(lane, word)}
      />
      {teamContent && (
        <section className={classNames('team-scope', 'team-chat', chatMuted && 'muted')}>
          <h3>{t('team.chatSection')}</h3>
          {teamContent}
        </section>
      )}
      {(!filtering || shownChannels.length > 0) && (
        <section className="team-scope team-channels">
          <h3>{t('team.channels')}</h3>
          {!shownChannels.length && <p className="hint">{t('team.channelsNone')}</p>}
          {shownChannels.map(c =>
            row(
              { key: c.key, thread: c },
              { kind: 'channel' },
              { meta: c.archived ? t('team.channelArchived') : t('team.membersCount', { n: c.members?.length ?? 0 }) },
            ),
          )}
        </section>
      )}
      {shownArchivedChannels.length > 0 && (
        <details className="team-scope team-archive" data-channel-archive open={filtering || undefined}>
          <summary>
            <h3>{t('team.channelArchive')}</h3>
          </summary>
          {shownArchivedChannels.map(c =>
            row({ key: c.key, thread: c }, { kind: 'channel' }, { meta: t('team.channelArchived'), muted: true }),
          )}
        </details>
      )}
      {(!filtering || rosterContent.length > 0) && (
        <section className="team-scope team-roster">
          <h3>{t('team.roster')}</h3>
          {!view.roster.length && !filtering && <p className="hint">{t('team.rosterEmpty')}</p>}
          {rosterContent}
        </section>
      )}
      {goneContent.length > 0 && (
        <section className="team-scope team-gone">
          <h3>{t('team.former')}</h3>
          {goneContent}
        </section>
      )}
      {noFilterMatches && (
        <p className="hint team-filter-empty" data-filter-empty>
          {t('team.filterEmpty')}
        </p>
      )}
    </nav>
  )
}

/** A row's mark: the team chat's, a channel's #, a person's initial with their online dot, a topic's none. */
type Mark =
  | { kind: 'team' }
  | { kind: 'channel' }
  | { kind: 'person'; peer: TeamRosterPeer }
  | { kind: 'gone' }
  | { kind: 'topic' }

interface RowProps {
  entry: { key: string; thread: ThreadView | null }
  mark: Mark
  unread: number
  active: boolean
  onSelect(key: string): void
  /** The title when it is not the thread's own (a person, the team chat). */
  title?: string
  /** A word after the title (a channel's member count). */
  meta?: string
  /** A topic under its scope's general. */
  sub?: boolean
  /** Muted from above (the team chat as a whole). */
  muted?: boolean
  /** A new member who waits for a welcome (#355). */
  fresh?: boolean
  /** A hidden topic shown where it is not under "Hidden" (#1718): it says so. */
  marked?: boolean
}

/** A conversation's row: its mark, title, the latest message's line and time, the unread count or the muted mark. */
function ThreadRow({
  entry,
  mark,
  unread,
  active,
  onSelect,
  title,
  meta,
  sub,
  muted: mutedAbove,
  fresh,
  marked,
}: RowProps) {
  const t = useT()
  const { now } = useBoardContext()
  const thread = entry.thread
  const muted = thread?.muted === true || mutedAbove === true
  const hasUnread = unread > 0 && !muted
  const last = thread?.last
  const short = useContext(ShortAddresses)
  const person = mark.kind === 'person' ? mark.peer : null
  // A topic that is a shared thread (#394): its key and status on the row.
  const work = topicWork(thread)
  // The last message as the conversation shows it: its leading address short (#1685).
  const read = last?.text ? short(last.text)?.text : undefined
  const preview = thread
    ? lastLine(read === undefined || !last ? thread : { ...thread, last: { ...last, text: read } }, t)
    : t('team.threadEmpty')
  if (sub) {
    return (
      <button
        type="button"
        className={classNames('team-row', 'sub', muted && 'muted', active && 'active', hasUnread && 'unread')}
        data-thread={entry.key}
        aria-current={active ? 'true' : undefined}
        onClick={() => onSelect(entry.key)}
      >
        <span className="team-row-main">
          <span className="team-row-title">{title ?? thread?.title ?? t('team.general')}</span>
          {work && (
            <span
              className="wt-topic-pill"
              style={{ '--c': statusColor(work.status) }}
              title={t('wt.topic.pill', { key: work.key, status: statusWord(work.status, t) })}
            >
              <StatusDot status={work.status} />
              {work.key}
            </span>
          )}
          {marked && <span className="team-row-meta">{t('team.hiddenMark')}</span>}
          {last && <span className="team-row-last">{preview}</span>}
          {last && <span className="team-row-when">{listWhen(last.ts, t, now)}</span>}
          {muted ? <MutedMark /> : <Unread n={unread} />}
        </span>
      </button>
    )
  }
  return (
    <button
      type="button"
      className={classNames('team-row', muted && 'muted', active && 'active', hasUnread && 'unread')}
      data-thread={entry.key}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSelect(entry.key)}
    >
      <RowMark mark={mark} />
      <span className="team-row-main">
        <span className="team-row-top">
          <span className="team-row-title">{title ?? thread?.title ?? t('team.general')}</span>
          {work && (
            <span
              className="wt-topic-pill"
              style={{ '--c': statusColor(work.status) }}
              title={t('wt.topic.pill', { key: work.key, status: statusWord(work.status, t) })}
            >
              <StatusDot status={work.status} />
              {work.key}
            </span>
          )}
          {meta && <span className="team-row-meta">{meta}</span>}
          {fresh && (
            <span className="team-new" title={t('team.newMember')} role="img" aria-label={t('team.newMember')} />
          )}
          {person?.pin === 'changed' && <span className="team-row-changed">{t('team.keyChanged')}</span>}
          {last && <span className="team-row-when">{listWhen(last.ts, t, now)}</span>}
        </span>
        <span className="team-row-bottom">
          <span className="team-row-last">{preview}</span>
          {muted ? <MutedMark /> : <Unread n={unread} />}
        </span>
      </span>
    </button>
  )
}

function RowMark({ mark }: { mark: Mark }) {
  if (mark.kind === 'person')
    return (
      <span className={`team-avatar tone-${toneOf(mark.peer.peer)}`} aria-hidden="true">
        {initialOf(mark.peer.name)}
        <span className={classNames('team-avatar-dot', mark.peer.online && 'on')} />
      </span>
    )
  if (mark.kind === 'channel')
    return (
      <span className="team-avatar channel" aria-hidden="true">
        #
      </span>
    )
  if (mark.kind === 'team')
    return (
      <span className="team-avatar team" aria-hidden="true">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="5.5" cy="6" r="2.2" />
          <circle cx="10.5" cy="6" r="2.2" />
          <path d="M1.8 12.5c.6-2 2-3 3.7-3s3.1 1 3.7 3M6.8 12.5c.6-2 2-3 3.7-3s3.1 1 3.7 3" />
        </svg>
      </span>
    )
  return <span className="team-avatar gone" aria-hidden="true" />
}

function Unread({ n }: { n: number }) {
  const t = useT()
  if (n <= 0) return null
  return (
    <span className="n team-unread" title={t('team.unread', { n })}>
      {n}
    </span>
  )
}

function MutedMark() {
  const t = useT()
  return (
    <span className="team-muted" role="img" aria-label={t('team.muted')} title={t('team.muted')}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M6.5 13.5h3M4 11h8l-1-1.5V7a3 3 0 00-5.2-2M5 6.6v2.9L4 11M2.5 2.5l11 11" />
      </svg>
    </span>
  )
}

function MoreGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  )
}

function ChevronGlyph() {
  return (
    <svg className="team-older-chev" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4.5 2.5L8 6l-3.5 3.5" />
    </svg>
  )
}

function ClearGlyph() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 3l6 6M9 3l-6 6" />
    </svg>
  )
}
