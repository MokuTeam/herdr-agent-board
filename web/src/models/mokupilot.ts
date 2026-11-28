// Settings → MokuPilot…, its rules on their own: GET /api/mokupilot's answer read through its guard
// (src/server/routes/mokupilot.ts), and the line that says where a call from this browser starts
// right now under Auto.
import { MOKUPILOT_MODES, type MokupilotMode } from '../../../src/core/mokupilot-mode.ts'
import type { BoardPayload } from '../../../src/core/payload.ts'
import type { Translator } from '../../../src/core/types.ts'

export { MOKUPILOT_MODES, type MokupilotMode }

/** Where a call starts and the branch that decided (src/core/mokupilot-mode.ts resolveMode). */
export interface MokupilotPlace {
  resolved: 'local' | 'link'
  why: string
  viewer?: string
}

/** Resolved target device for Launch / Show MokuPilot (#956). */
export interface MokupilotTargetView {
  device: string
  title: string
  installed: true
  running: boolean
  version: string | null
  online: boolean
}

/** GET /api/mokupilot's answer, as far as the page relies on it. */
export interface MokupilotView extends MokupilotPlace {
  mode: MokupilotMode
  off: boolean
  /** MokuPilot on the board's computer: what `local` would start. */
  here: 'ok' | 'missing'
  hereFile?: string
  /** Where a call from this browser would start under Auto. */
  auto: MokupilotPlace
  /** Target device for Launch / Show MokuPilot; null when no device has MokuPilot. */
  target?: MokupilotTargetView | null
}

/** POST /api/mokupilot/launch success answer. */
export interface MokupilotLaunchReply {
  ok: true
  state: 'launched' | 'shown' | 'running'
  device: string
  deviceTitle: string
  version?: string | null
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isPlace = (v: unknown): v is MokupilotPlace =>
  isRecord(v) && (v.resolved === 'local' || v.resolved === 'link') && typeof v.why === 'string'

const isMokupilotTargetView = (v: unknown): v is MokupilotTargetView =>
  isRecord(v) &&
  typeof v.device === 'string' &&
  typeof v.title === 'string' &&
  v.installed === true &&
  typeof v.running === 'boolean' &&
  (v.version === null || typeof v.version === 'string') &&
  typeof v.online === 'boolean'

export const isMokupilotView = (v: unknown): v is MokupilotView =>
  isRecord(v) &&
  (MOKUPILOT_MODES as readonly unknown[]).includes(v.mode) &&
  typeof v.off === 'boolean' &&
  (v.here === 'ok' || v.here === 'missing') &&
  isPlace(v) &&
  isPlace(v.auto) &&
  (v.target === undefined || v.target === null || isMokupilotTargetView(v.target))

export const isMokupilotLaunchReply = (v: unknown): v is MokupilotLaunchReply =>
  isRecord(v) &&
  v.ok === true &&
  (v.state === 'launched' || v.state === 'shown' || v.state === 'running') &&
  typeof v.device === 'string' &&
  typeof v.deviceTitle === 'string'

/** Toast line for POST /api/mokupilot/launch's answer. */
export function launchToastLine(reply: Pick<MokupilotLaunchReply, 'state' | 'deviceTitle'>, t: Translator): string {
  const key =
    reply.state === 'shown'
      ? 'mokupilot.shownOn'
      : reply.state === 'running'
        ? 'mokupilot.alreadyRunningOn'
        : 'mokupilot.launchedOn'
  return t(key, { device: reply.deviceTitle })
}

export interface MokupilotToolbarTarget {
  device: string
  title: string
  running: boolean
  version: string | null
}

/** Pick the toolbar Launch / Show MokuPilot target from the board payload, or null when no device has it. */
export function mokupilotToolbarTarget(
  data: Pick<BoardPayload, 'mokupilotStatus' | 'devices' | 'machine'> | null | undefined,
  fallbackDeviceLabel: string,
): MokupilotToolbarTarget | null {
  if (data?.devices?.length) {
    const eligible = data.devices.filter(
      d => !d.revoked && d.mokupilotStatus?.installed && (d.id === 'local' || d.link?.state === 'online'),
    )
    if (eligible.length === 0) return null
    const pick = eligible.length === 1 ? eligible[0] : (eligible.find(d => d.id === 'local') ?? eligible[0])
    if (!pick?.mokupilotStatus) return null
    return {
      device: pick.id,
      title: pick.title,
      running: pick.mokupilotStatus.running,
      version: pick.mokupilotStatus.version,
    }
  }
  if (!data?.mokupilotStatus?.installed) return null
  return {
    device: 'local',
    title: data.machine || fallbackDeviceLabel,
    running: data.mokupilotStatus.running,
    version: data.mokupilotStatus.version,
  }
}

/** "Right now, from this browser: …" for Auto's answer; none yet: the board is being asked. */
export function nowLine(view: MokupilotView | null, t: Translator): string {
  if (!view) return t('mokupilot.now.asking')
  return t(view.auto.resolved === 'link' ? 'mokupilot.now.link' : 'mokupilot.now.local')
}

/** What decided Auto's answer, for a wrong guess to be told: the branch, and the address taken for the viewer. */
export function whyLine(view: MokupilotView | null, t: Translator): string {
  if (!view) return ''
  const { why, viewer } = view.auto
  return t('mokupilot.now.why', { why: viewer ? `${why}, ${viewer}` : why })
}
