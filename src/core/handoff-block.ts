// Why a session cannot be handed off now (#634), apart from the rest of core/handoff.ts and with no
// runtime import, so the web page can bundle it beside the card menu: core/handoff.ts brings core/pi.ts,
// which reads paths with node:path. board switch (#1117) refuses by it too (core/switch-block.ts).

import type { LostAccess } from './lost-access.ts'

export interface HandoffCandidate {
  key?: string | undefined
  agent?: string | undefined
  status?: string | undefined
  lostAccess?: LostAccess | undefined
  sleeping?: boolean | undefined
  cwd?: string | undefined
  helpers?: { running?: number | undefined; workflows?: number | undefined } | null | undefined
  launchOnly?: boolean | undefined
  launch?: unknown
}

/**
 * Why a session cannot be handed off right now, as an i18n key, or '' when it can.
 * Refuses mid-turn (`working`), dialog-blocked (`blocked`), still starting, missing folder, or
 * active helpers.
 */
export function handoffBlock(it: HandoffCandidate | null | undefined): string {
  if (!it || it.launchOnly || it.launch) return 'handoff.err.starting'
  if (!it.cwd) return 'handoff.err.noFolder'
  if ((it.status === 'working' || it.status === 'blocked') && it.agent === 'agy' && it.lostAccess?.agyPicker)
    return 'access.agyPicker'
  if (it.status === 'working') return 'handoff.err.working'
  if (it.status === 'blocked') return 'handoff.err.dialog'
  if (!it.sleeping && (it.helpers?.running || it.helpers?.workflows)) return 'handoff.err.helpers'
  return ''
}
