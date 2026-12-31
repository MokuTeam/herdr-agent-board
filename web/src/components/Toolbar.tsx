// The Hybrid B+C header (#651):
// - Row 1 (46px desktop / 48px phone): search, quiet Profile & Device dropdowns, promoted imminent
//   call chip, Away journal trigger, composite Status & Usage readout, Next (N), primary + New (Shift+N).
//   On phone, a menu button at the left opens the navigation rail drawer.
// - Row 2 (36px): flat typographic lane tabs (1 click per lane, +N more overflow on desktop, horizontal
//   scroll strip on phone) + quiet board summary at far right on wide desktop. Folds smoothly on scroll
//   (useToolbarCollapse + useCollapse), surfacing a compact restore button (#toolbar-peek) in Row 1.
// - Below Row 2: connection banner, optional workdesk line, and the 5 column heads.
// On the board's own server its state's chip (components/server) sits in Row 1 before Status & Usage.
// A board too narrow for its columns becomes a staircase (hooks/useStairs.ts, styles/stairs.css).

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, errorText } from '../api/client.ts'
import { useBoardView } from '../hooks/useBoardView.ts'
import { useCollapse } from '../hooks/useCollapse.ts'
import { useColumnWidths } from '../hooks/useColumnWidths.ts'
import { useScrolled } from '../hooks/useScrolled.ts'
import type { SegmentPicks } from '../hooks/useSegmentPicks.ts'
import type { SettingsMenu } from '../hooks/useSettingsMenu.ts'
import type { SetupNoteState } from '../hooks/useSetupNote.ts'
import { useStairs } from '../hooks/useStairs.ts'
import { useToolbarCollapse } from '../hooks/useToolbarCollapse.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { narrowIdle } from '../models/board-view.ts'
import { deviceOptions, pickedDevice } from '../models/devices.ts'
import { litLanes } from '../models/lane-picks.ts'
import { isMokupilotLaunchReply, launchToastLine, mokupilotToolbarTarget } from '../models/mokupilot.ts'
import { pickedProfile, profileOptions } from '../models/profiles.ts'
import { adminHere } from '../models/remote-page.ts'
import { offersWakeSettings } from '../models/settings-menu.ts'
import { reducedMotion } from '../models/spring.ts'
import { columnHeads, documentTitle, laneOptions, summaryParts } from '../models/toolbar.ts'
import { filterCount, filterText } from '../models/toolbar-collapse.ts'
import { isWakeView, noteShown } from '../models/wake.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { ColumnsHead } from './ColumnsHead.tsx'
import { CalendarButton } from './calendar/CalendarButton.tsx'
import { classNames } from './class-names.ts'
import { DeviceSwitch } from './devices/DeviceSwitch.tsx'
import { NodeMasterBanner } from './devices/NodeMasterBanner.tsx'
import { CloseIcon, FilterIcon, JournalIcon, MenuIcon, PhoneIcon, PlusIcon, SearchIcon } from './icons.tsx'
import { Lanes } from './Lanes.tsx'
import { LocalConditions } from './LocalConditions.tsx'
import { NextAttention } from './NextAttention.tsx'
import { ProfileSwitch } from './ProfileSwitch.tsx'
import { StatusControl } from './StatusControl.tsx'
import { Summary } from './Summary.tsx'
import { ServerChip } from './server/ServerChip.tsx'
import { UpdateWaits } from './UpdateWaits.tsx'

export interface ToolbarProps {
  /** The status/usage button, which the popover is placed under and gives focus back to. */
  limitsAnchor: RefObject<HTMLButtonElement | null>
  onNewSession?: (from: HTMLElement) => void
  onCategories?: () => void
  onSchedule?: () => void
  onArchive?: () => void
  setup?: SetupNoteState
  onBackup?: (() => void) | undefined
  onWake?: () => void
  settings?: SettingsMenu
  picks?: SegmentPicks
  onTodos?: () => void
  onTime?: () => void
  onTeam?: () => void
  onThreads?: () => void
  onDecisions?: () => void
  onCalendar?: () => void
  journal?: { label: string; open: boolean; onToggle: () => void }
  /** Phone drawer toggle for the left navigation rail. */
  onOpenDrawer?: () => void
  /** True when any Place or system alert needs attention (dot on phone drawer button). */
  railAlert?: boolean
  /** The board's own server's state (Settings → Server…'s panel), out of its chip; its page only (models/server-state.ts offersServer). */
  onServer?: (() => void) | undefined
}

function focusFilters(container: HTMLElement | null): void {
  const first = ['#lanes button:not([hidden])', '#lanes-pick', '#search']
    .map(selector => container?.querySelector<HTMLElement>(selector))
    .find(el => !!el)
  first?.focus()
}

export function Toolbar({
  limitsAnchor,
  onNewSession,
  setup,
  onWake,
  picks,
  onCalendar,
  journal,
  onOpenDrawer,
  railAlert = false,
  onServer,
}: ToolbarProps) {
  const t = useT()
  const { data, ui, dispatch, canMutate, canEdit, toast, now } = useBoardContext()
  const { visible, categoryOf, subOf, anyProfile, anyDevice, lanes: categories } = useBoardView()
  // Sub-lanes on (#1251): the lanes control offers them, and they count by them.
  const subsOf = data?.subLanes ? subOf : undefined
  const lanes = data && laneOptions(categories, visible, ui.filter, categoryOf, t, subsOf)
  const profiles = data && profileOptions(data.profiles, anyProfile, t)
  const profile = pickedProfile(ui.profile, data?.profiles)
  const devices = data && deviceOptions(data.devices, anyDevice, t)
  const device = pickedDevice(ui.device ?? 'all', data?.devices)

  const fit = useRef<HTMLDivElement>(null)
  const filters = useRef<HTMLDivElement>(null)
  const [phoneSearchOpen, setPhoneSearchOpen] = useState(false)
  const [mpLaunching, setMpLaunching] = useState(false)
  const mpTarget = mokupilotToolbarTarget(data, t('mokupilot.thisDevice'))

  const launchMokupilotApp = async () => {
    if (mpLaunching) return
    setMpLaunching(true)
    try {
      const res = await api.post('/api/mokupilot/launch', {}, isMokupilotLaunchReply)
      toast(launchToastLine(res, t))
    } catch (err) {
      toast(errorText(err, t), true)
    } finally {
      setMpLaunching(false)
    }
  }
  const scrolled = useScrolled()
  const collapse = useToolbarCollapse(filters, true)
  useCollapse(filters, collapse.collapsed)
  const parts = data && summaryParts(data.items, t)
  const heads = data ? columnHeads(data.columns, visible, ui.filter, categoryOf, t, ui.moves, subsOf, categories) : []
  // Idle folded to its counts (#1308) is as narrow as an empty column: no room of its own, no step.
  const shown = narrowIdle(ui) ? heads.map(h => (h.id === 'idle' ? { ...h, vacant: true } : h)) : heads
  useColumnWidths(shown)
  // A board too narrow for its columns: the staircase (styles/stairs.css).
  useStairs(shown)

  useEffect(() => {
    if (data) document.title = documentTitle(data.items)
  }, [data])

  // Anchor SetupPop under the Status button when setup warnings exist.
  const noteRef = setup?.noteRef
  useLayoutEffect(() => {
    if (noteRef) noteRef.current = limitsAnchor.current
  })

  // Wake's alert where its switches are: this computer's page, owner-admin (#694), the board's own server.
  const wakeDown =
    offersWakeSettings(!adminHere(), data) && noteShown(isWakeView(data?.wake) ? data.wake : undefined, now) && !!onWake
  const alertCount = (setup?.shown ? 1 : 0) + (data?.backup?.problem ? 1 : 0) + (wakeDown ? 1 : 0)

  const activeLaneOptions = ui.filter.length ? (lanes ?? []).filter(l => litLanes(ui.filter).includes(l.id)) : []
  const filtersOn = {
    lanes: activeLaneOptions.map(l => l.title),
    profile: profile === 'all' ? null : (profiles?.find(p => p.id === profile)?.title ?? null),
    query: ui.query.trim(),
    ...(device !== 'all' && { device: devices?.find(d => d.id === device)?.title ?? null }),
  }
  const activeCount = filterCount(filtersOn)
  const filterLabel = filterText(filtersOn)
  const peek = filterLabel ? t('tb.filtersOn', { text: filterLabel }) : t('tb.filters')
  const firstActiveLane = activeLaneOptions[0]
  const pinOnly = ui.filter.length === 1 && firstActiveLane?.alwaysShow
  const stopHighlight = useRef<(() => void) | null>(null)
  useEffect(() => () => stopHighlight.current?.(), [])

  function visitPin(id: string, title: string) {
    // Keep the strip open during the scroll, including for a digit key or a touch.
    const pin = [...(filters.current?.querySelectorAll<HTMLElement>('[data-pinned]') ?? [])].find(
      b => b.dataset.id === id,
    )
    collapse.open()
    pin?.focus({ preventScroll: true })
    const lane = [...document.querySelectorAll<HTMLElement>('#board .lane:not(.filtered,.empty-lane)')].find(
      el => el.dataset.cat === id,
    )
    if (lane) {
      const top = (filters.current?.closest('.toolbar')?.getBoundingClientRect().bottom ?? 0) + 12
      const rect = lane.getBoundingClientRect()
      if (rect.top < top || rect.bottom > innerHeight)
        window.scrollBy({ top: rect.top - top, behavior: reducedMotion.matches ? 'instant' : 'smooth' })
    } else toast(t('tb.pinEmpty', { title }))

    // Highlight in place without moving cards or disturbing the weather layers.
    stopHighlight.current?.()
    const target = lane ?? pin
    if (!target) return
    target.dataset.pinHighlight = ''
    const timer = setTimeout(() => stopHighlight.current?.(), 1100)
    stopHighlight.current = () => {
      clearTimeout(timer)
      delete target.dataset.pinHighlight
      stopHighlight.current = null
    }
  }

  return (
    <header className={classNames('toolbar', scrolled && 'scrolled', collapse.collapsed && 'folded')}>
      <div className="toolbar-fit" ref={fit}>
        <h1 className="sr-only">{t('tb.title')}</h1>

        {/* Row 1: Slim command bar (46px desktop, 48px phone) */}
        <div className={classNames('tb-top', phoneSearchOpen && 'phone-search-open')}>
          <div className="tb-left">
            {onOpenDrawer && (
              <button
                type="button"
                className="tb-btn tb-icon tb-menu-btn"
                id="rail-toggle"
                aria-label={t('nav.openMenu')}
                title={t('nav.openMenu')}
                onClick={onOpenDrawer}
              >
                <MenuIcon />
                {railAlert && <span className="tb-menu-dot" aria-hidden="true" />}
              </button>
            )}

            <button
              type="button"
              className={classNames('tb-btn tb-peek', activeCount > 0 && 'on')}
              id="toolbar-peek"
              hidden={!collapse.collapsed}
              aria-expanded={!collapse.collapsed}
              aria-controls="toolbar-filters"
              title={peek}
              aria-label={peek}
              onClick={e => {
                collapse.open()
                if (e.detail === 0) requestAnimationFrame(() => focusFilters(fit.current))
              }}
            >
              <FilterIcon />
              {firstActiveLane ? (
                <>
                  {firstActiveLane.color && (
                    <span className="lane-dot" style={{ '--lane': firstActiveLane.color }} aria-hidden="true" />
                  )}
                  <span className="tb-peek-text">
                    {activeLaneOptions.length > 1
                      ? `${firstActiveLane.title} +${activeLaneOptions.length - 1}`
                      : firstActiveLane.title}
                  </span>
                </>
              ) : (
                <span className="n">{activeCount || ''}</span>
              )}
            </button>

            <button
              type="button"
              className="tb-btn tb-icon tb-phone-search-toggle"
              aria-label={t('tb.search')}
              aria-expanded={phoneSearchOpen}
              onClick={() => {
                setPhoneSearchOpen(was => !was)
                requestAnimationFrame(() => document.getElementById('search')?.focus())
              }}
            >
              <SearchIcon />
            </button>

            <label className="search tb-search">
              <SearchIcon />
              <input
                id="search"
                type="search"
                placeholder={t('tb.searchPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                value={ui.query}
                onChange={e => dispatch({ type: 'query', text: e.currentTarget.value })}
              />
              {ui.query ? (
                <button
                  type="button"
                  className="search-clear"
                  aria-label={t('sheet.closeLabel')}
                  onClick={() => dispatch({ type: 'query', text: '' })}
                >
                  <CloseIcon />
                </button>
              ) : (
                <span className="kbd search-kbd" aria-hidden="true">
                  /
                </span>
              )}
            </label>

            {profiles && (
              <div className="tb-pick">
                <ProfileSwitch
                  options={profiles}
                  picked={profile}
                  onPick={id => dispatch({ type: 'profile', id })}
                  folded
                  picks={picks}
                />
              </div>
            )}
            {devices && (
              <div className="tb-pick">
                <DeviceSwitch
                  options={devices}
                  picked={device}
                  onPick={id => dispatch({ type: 'device', id })}
                  folded
                  picks={picks}
                />
              </div>
            )}
          </div>

          <div className="tb-right">
            {data?.calendar && <CalendarButton onOpen={() => onCalendar?.()} onlySoon />}
            {journal && (
              <button
                type="button"
                className={classNames('tb-btn journal-open', journal.open && 'on')}
                id="journal-open"
                aria-expanded={journal.open}
                aria-controls={journal.open ? 'away-strip' : undefined}
                title={t('journal.buttonHint')}
                onClick={() => journal.onToggle()}
              >
                <JournalIcon />
                <span>{journal.label}</span>
              </button>
            )}
            {mpTarget && (
              <button
                type="button"
                className={classNames('tb-btn mokupilot-tb-btn', mpTarget.running && 'running')}
                id="mokupilot-launch-tb"
                disabled={!canEdit || mpLaunching}
                title={t(mpTarget.running ? 'mokupilot.showHint' : 'mokupilot.launchHint', { device: mpTarget.title })}
                aria-label={t(mpTarget.running ? 'mokupilot.showHint' : 'mokupilot.launchHint', {
                  device: mpTarget.title,
                })}
                onClick={() => void launchMokupilotApp()}
              >
                <PhoneIcon />
                {mpTarget.running && <span className="mokupilot-tb-dot" aria-hidden="true" />}
                <span>
                  {t(mpTarget.running ? 'mokupilot.showOn' : 'mokupilot.launchOn', { device: mpTarget.title })}
                </span>
              </button>
            )}
            {onServer && <ServerChip onOpen={onServer} />}
            <StatusControl anchor={limitsAnchor} alerts={alertCount} />
            <div className="tb-sep" aria-hidden="true" />
            <NextAttention />
            <button
              type="button"
              className="tb-btn tb-primary new-session"
              id="new-session"
              disabled={!canMutate}
              title={t(canMutate ? 'launch.toolbarHint' : 'mobile.readOnly')}
              onClick={e => onNewSession?.(e.currentTarget)}
            >
              <PlusIcon />
              <span>{t('tb.newShort')}</span>
            </button>
          </div>
        </div>

        {/* Row 2: Flat typographic lane strip (36px, folds smoothly on scroll) */}
        <div
          className="toolbar-filters"
          id="toolbar-filters"
          ref={filters}
          data-picks={1 + (profiles ? 1 : 0) + (devices ? 1 : 0)}
          data-folded={collapse.collapsed ? '' : undefined}
        >
          <Lanes
            options={lanes}
            twoRows={ui.twoLaneRows}
            picked={ui.filter}
            onPick={id => {
              const tab = lanes?.find(o => o.id === id)
              if (data && tab?.group) dispatch({ type: 'pickGroup', group: tab.title, categories: data.categories })
              else if (tab?.alwaysShow && !tab.parts && ui.filter.length && !pinOnly) visitPin(id, tab.title)
              else if (pinOnly) dispatch({ type: 'filter', id: ui.filter[0] === id ? 'all' : id })
              else dispatch({ type: 'toggleLane', id, categories: data?.categories })
            }}
            picks={picks}
          />
          <LocalConditions />
          <Summary parts={parts} />
        </div>
      </div>

      <p id="connection-state" role="status" hidden={canMutate}>
        {t(canEdit ? 'mobile.readOnly' : 'live.off')}
      </p>
      <NodeMasterBanner />
      <UpdateWaits />
      {data?.workdesk && (
        <p className="workdesk-status" role="status">
          {t('workdesk.status', {
            queue: data.workdesk.queue ?? '-',
            time:
              data.workdesk.polledAt === null
                ? '-'
                : new Date(data.workdesk.polledAt).toLocaleTimeString(t.lang, {
                    hour: '2-digit',
                    minute: '2-digit',
                    hourCycle: 'h23',
                  }),
          })}
          {data.workdesk.problem && <> · {t(`workdesk.problem.${data.workdesk.problem}`)}</>}
        </p>
      )}
      <ColumnsHead
        heads={heads}
        only={ui.column}
        collapsed={ui.idleCollapsed}
        onToggle={() => dispatch({ type: 'toggleIdle' })}
      />
    </header>
  )
}
