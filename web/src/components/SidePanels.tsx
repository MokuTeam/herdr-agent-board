// The side panels, one open at a time in their shared place: the session sheet, the categories,
// the schedule, the archive and, with more than one Claude profile folder found, the profiles; sleep
// and wake while the payload carries its state line; the phones while the remote mode is on;
// MokuPilot always; tasks while the board has them on (#202); the calendar while it is on (#328); Team while
// the payload carries teamRev (#231, local page only); Remote access, Backup, Time tracking and Calendar
// settings once each was first opened, on the local board; Secrets once it was first opened, on the local board
// and the board's own server; the paths on this computer once first opened, on the board seen from another
// device. A session sheet that fails to draw says so on its own and leaves the board; opening another session
// tries again. The board's own server's state (Settings → Server…) once first opened, on its page only. All
// but the sheet and the threads are parts of the page that come later (parts.ts): one opened before its part
// is here comes in with it, and a part that does not come closes what was asked of it and says why.
import { useEffect, useRef } from 'react'
import type { Archive } from '../hooks/useArchive.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { offersProfiles } from '../models/profiles.ts'
import { remotePage } from '../models/remote-page.ts'
import { offersTeam } from '../models/team.ts'
import { isWakeView } from '../models/wake.ts'
import { type PartMissing, panelsPart, sayMissing, settingsPart, usePart } from '../parts.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import type { AccessPanelProps } from './access/AccessPanel.tsx'
import type { BackupPanelProps } from './backup/BackupPanel.tsx'
import type { CalendarPanelProps } from './calendar/CalendarPanel.tsx'
import type { CalendarSettingsPanelProps } from './calendar/CalendarSettingsPanel.tsx'
import type { CategoriesPanelProps } from './categories/CategoriesPanel.tsx'
import type { DecisionsPanelProps } from './decisions/DecisionsPanel.tsx'
import type { DevicesPanelProps } from './devices/DevicesPanel.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import type { HousekeepingPanelProps } from './housekeeping/HousekeepingPanel.tsx'
import type { MokupilotPanelProps } from './mokupilot/MokupilotPanel.tsx'
import type { LocalPathsPanelProps } from './phones/LocalPathsPanel.tsx'
import type { PhonesPanelProps } from './phones/PhonesPanel.tsx'
import type { ProfilesPanelProps } from './profiles/ProfilesPanel.tsx'
import type { SchedulePanelProps } from './schedule/SchedulePanel.tsx'
import type { SecretsPanelProps } from './secrets/SecretsPanel.tsx'
import type { ServerPanelProps } from './server/ServerPanel.tsx'
import type { SettingsPanelProps } from './settings/SettingsPanel.tsx'
import { Sheet, type SheetSlots } from './sheet/Sheet.tsx'
import type { SpendPanelProps } from './spend/SpendPanel.tsx'
import type { TeamPanelProps } from './team/TeamPanel.tsx'
import { ThreadsPanel, type ThreadsPanelProps } from './threads/ThreadsPanel.tsx'
import type { TimePanelProps } from './time/TimePanel.tsx'
import type { TimeSettingsPanelProps } from './time/TimeSettingsPanel.tsx'
import type { TodosPanelProps } from './todos/TodosPanel.tsx'
import type { UpdatesPanelProps } from './updates/UpdatesPanel.tsx'
import type { WakePanelProps } from './wake/WakePanel.tsx'

export interface SidePanelsProps {
  categories: CategoriesPanelProps
  schedule: SchedulePanelProps
  /** Settings → Profiles…; drawn only with more than one profile folder (models/profiles.ts offersProfiles). */
  profiles?: ProfilesPanelProps
  /** Settings → Sleep and wake…; drawn only while the payload carries wake's state line. */
  wake?: WakePanelProps
  /** Settings → Phones…; drawn only while the remote mode is on (the payload's `remote`). */
  phones?: PhonesPanelProps
  /** Settings → MokuPilot…; drawn when given (the page gives it once opened; offered always, models/settings-menu.ts offersMokupilot). */
  mokupilot?: MokupilotPanelProps
  /** Settings → Remote access…; drawn when given (the page gives it once opened, on the local board only). */
  access?: AccessPanelProps
  /** Settings → Secrets…; drawn when given (the page gives it once opened, where offersSecrets offers it). */
  secrets?: SecretsPanelProps
  /** Settings → Paths on this computer…; drawn only on the board seen from another device. */
  localPaths?: LocalPathsPanelProps
  /** What the page hands the session sheet. */
  sheet?: SheetSlots
  /** The archive's panel (hooks/useArchive.ts); none: not drawn. */
  archive?: Archive
  /** Tasks (#202): drawn while the board has them on. */
  todos?: TodosPanelProps
  /** Threads (#392): given by the page while the payload carries `threads`. */
  threads?: ThreadsPanelProps
  /** Decisions (#487): drawn while the payload carries `decisions`. */
  decisions?: DecisionsPanelProps
  /** Settings → Backup… (#233); drawn when given (the page gives it once opened, on the local board only). */
  backup?: BackupPanelProps
  /** Settings → Updates… (#617); drawn when given (once opened, on the local board only). */
  updates?: UpdatesPanelProps
  /** Settings → Housekeeping… (#652); drawn when given (once opened, on the local board only). */
  housekeeping?: HousekeepingPanelProps
  /** Time (#233): drawn while the board has time tracking on. */
  time?: TimePanelProps
  /** Token spend (#636): mounted on first opening. */
  spend?: SpendPanelProps
  /** Settings → Time tracking… (#237); drawn when given (the page gives it once opened, on the local board only). */
  timeSettings?: TimeSettingsPanelProps
  /** The calendar (#328): drawn while the board has it on. */
  calendar?: CalendarPanelProps
  /** Settings → Calendar (#328); drawn when given (the page gives it once opened, on the local board only). */
  calendarSettings?: CalendarSettingsPanelProps
  /** Settings → Team… (#231): given by the page while it offers it (the local page, the payload's teamRev). */
  team?: TeamPanelProps
  /** Settings → Server… and the head's chip: given by the page once opened, on the board's own server's page only (offersServer). */
  server?: ServerPanelProps
  /**
   * Settings → Devices… (#510): given by the page once opened, on the local page; a board without
   * `nodes` gets Add a server alone there (#509).
   */
  devices?: DevicesPanelProps
  /** Structured Settings panel (#651). */
  settings?: SettingsPanelProps
}

export function SidePanels({
  categories,
  schedule,
  profiles,
  wake,
  phones,
  mokupilot,
  access,
  secrets,
  localPaths,
  sheet,
  archive,
  todos,
  threads,
  decisions,
  backup,
  updates,
  housekeeping,
  time,
  spend,
  timeSettings,
  calendar,
  calendarSettings,
  team,
  server,
  devices,
  settings,
}: SidePanelsProps) {
  const t = useT()
  const { data, ui, dispatch, toast } = useBoardContext()
  const late = [
    categories,
    schedule,
    todos,
    decisions,
    time,
    spend,
    calendar,
    team,
    archive && { open: archive.panel.open, onClose: archive.closePanel },
  ]
  const inSettings = [
    settings,
    profiles,
    wake,
    phones,
    mokupilot,
    access,
    secrets,
    backup,
    updates,
    housekeeping,
    timeSettings,
    calendarSettings,
    localPaths,
    server,
    devices,
  ]
  const missing = (panels: typeof late | typeof inSettings) => (why: PartMissing) => {
    for (const p of panels) if (p?.open) p.onClose()
    sayMissing(why, t, toast)
  }
  const P = usePart(
    panelsPart,
    late.some(p => p?.open),
    missing(late),
  )
  const S = usePart(
    settingsPart,
    inSettings.some(p => p?.open),
    missing(inSettings),
  )
  // One panel at a time (panel/place.ts), one still on its way included: what is opened after it takes its place.
  const before = useRef<readonly unknown[]>([])
  useEffect(() => {
    const waiting = [...(P ? [] : late), ...(S ? [] : inSettings)]
    const now = [ui.open, threads?.open, ...late.map(p => p?.open), ...inSettings.map(p => p?.open)]
    const opened = now.some((open, i) => open && open !== before.current[i])
    const last = [...late, ...inSettings].find((p, i) => p?.open && !before.current[i + 2])
    before.current = now
    if (opened) for (const p of waiting) if (p?.open && p !== last) p.onClose()
  })
  return (
    <>
      <ErrorBoundary scope="panel" resetKey={ui.open} onClose={() => dispatch({ type: 'open', key: null })}>
        <Sheet {...sheet} />
      </ErrorBoundary>
      {P && <P.CategoriesPanel {...categories} />}
      {P && <P.SchedulePanel {...schedule} />}
      {P && archive && <P.ArchivePanel archive={archive} />}
      {S && profiles && offersProfiles(data?.profiles) && <S.ProfilesPanel {...profiles} />}
      {S && wake && isWakeView(data?.wake) && <S.WakePanel {...wake} />}
      {S && phones && data?.remote && <S.PhonesPanel {...phones} />}
      {S && mokupilot && <S.MokupilotPanel {...mokupilot} />}
      {S && access && <S.AccessPanel {...access} />}
      {S && secrets && <S.SecretsPanel {...secrets} />}
      {P && todos && data?.todos && <P.TodosPanel {...todos} />}
      {threads && data?.threads && <ThreadsPanel {...threads} />}
      {P && decisions && data?.decisions && <P.DecisionsPanel {...decisions} />}
      {S && backup && <S.BackupPanel {...backup} />}
      {S && updates && <S.UpdatesPanel {...updates} />}
      {S && housekeeping && <S.HousekeepingPanel {...housekeeping} />}
      {P && time && data?.time && <P.TimePanel {...time} />}
      {P && spend && <P.SpendPanel {...spend} />}
      {S && timeSettings && <S.TimeSettingsPanel {...timeSettings} />}
      {P && calendar && data?.calendar && <P.CalendarPanel {...calendar} />}
      {S && calendarSettings && <S.CalendarSettingsPanel {...calendarSettings} />}
      {S && localPaths && remotePage() && <S.LocalPathsPanel {...localPaths} />}
      {P && team && offersTeam(data) && <P.TeamPanel {...team} />}
      {S && server && <S.ServerPanel {...server} />}
      {S && devices && <S.DevicesPanel {...devices} />}
      {S && settings && <S.SettingsPanel {...settings} />}
    </>
  )
}
