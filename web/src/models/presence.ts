// Presence on the Status button and in its popover (#172, src/core/presence.ts), its rules on their
// own: whether it shows (only while the payload carries `presence`, so a board without presence looks
// as before), what it says, what a press sends, the offer detection makes in mode 'suggest', and "on
// a call" by hand where MokuPilot runs (#276; its calls switch by themselves).
import {
  isPresenceMode,
  isPresenceState,
  type PresenceSource,
  type PresenceState,
  type PresenceView,
} from '../../../src/core/presence.ts'
import type { Translator } from '../../../src/core/types.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The payload's `presence`, as far as the page relies on it. */
export const isPresenceView = (v: unknown): v is PresenceView =>
  isRecord(v) &&
  isPresenceState(v.state) &&
  typeof v.since === 'number' &&
  isPresenceMode(v.mode) &&
  typeof v.idleMinutes === 'number' &&
  (v.hint === null || isPresenceState(v.hint))

export interface PresenceSwitchView {
  state: PresenceState
  label: string
  /** Detection's offer (mode 'suggest'): its words and the state it offers; null: none. */
  offer: { text: string; state: PresenceState } | null
  /** "On a call" by hand is offered: where MokuPilot runs and the user is not on one. */
  call?: true
}

const LABEL = { here: 'presence.here', away: 'presence.away', call: 'presence.call' } as const

/** What the switch shows, or null while presence is not on (no switch at all). */
export function presenceSwitch(raw: unknown, t: Translator): PresenceSwitchView | null {
  if (!isPresenceView(raw)) return null
  const { state, hint } = raw
  const offer =
    hint && hint !== state
      ? { text: t(hint === 'away' ? 'presence.suggestAway' : 'presence.suggestHere'), state: hint }
      : null
  return {
    state,
    label: t(LABEL[state]),
    offer,
    ...(raw.calls === true && state !== 'call' && { call: true as const }),
  }
}

/** What a press sends: the state, and where it came from (a phone's page or the board's own). */
export const presenceBody = (state: PresenceState, phone: boolean): { state: PresenceState; from: PresenceSource } => ({
  state,
  from: phone ? 'phone' : 'web',
})
