// The move of a session to the other agent from its card (#1119): the item in the card's menu, why a
// card a move holds offers nothing that types into its pane, the move's line on the card, and what
// the page reads of the move's answer. Who can move is the service's rule (src/core/switch-block.ts
// switchBlock), never one of the page's own.
import type { SwitchTargets } from '../../../src/core/payload.ts'
import {
  type ItemSwitchEnd,
  type ItemSwitching,
  MOVING_REFUSED,
  type SwitchAgent,
  type SwitchCandidate,
  switchAgentOf,
  switchBlock,
  switchScheduled,
} from '../../../src/core/switch-block.ts'
import type { Translator } from '../../../src/core/types.ts'

/** The agents as the page names them: product names, the same in every language. */
export const SWITCH_AGENT_NAMES: Readonly<Record<SwitchAgent, string>> = { agy: 'agy', claude: 'Claude Code' }

/** Where a card moves: the other agent of a Claude Code or agy card; null for a card of any other agent. */
export function switchTargetOf(it: Pick<SwitchCandidate, 'agent'>): SwitchAgent | null {
  const from = switchAgentOf(it)
  return from === 'claude' ? 'agy' : from === 'agy' ? 'claude' : null
}

/** What switchTargetsOf reads of the payload. */
export interface SwitchData {
  switchTo?: SwitchTargets | undefined
  /** On a node's own page (#744): its sessions move only through its master. */
  nodeMaster?: unknown
  devices?: readonly { id: string; switchTo?: SwitchTargets | undefined }[] | undefined
}

/**
 * Where board switch can move a card's session on the computer it runs on: the board's `switchTo`,
 * or on a master its device's row. None on a node's own page, which refuses a move asked there
 * (switch.err.node): its master's page offers it.
 */
export function switchTargetsOf(
  it: { device?: string | undefined },
  data: SwitchData | null | undefined,
): SwitchTargets | undefined {
  if (!data || data.nodeMaster) return undefined
  if (it.device) return data.devices?.find(d => d.id === it.device)?.switchTo
  return data.switchTo
}

/**
 * The card's move as its menu offers it: to the other agent where that agent is on its computer
 * (`targets`), with why it cannot move now in the service's words, '' when it can: its rules in its
 * order (switchBlock, then an entry of the board's `schedules` that acts on the session,
 * switchScheduled), naming the session and its agent as the service does. Null for a card of another
 * agent, or where the other agent is not there.
 */
export function switchOffer(
  it: SwitchCandidate & { name?: string | undefined; switching?: ItemSwitching | undefined },
  targets: SwitchTargets | undefined,
  t: Translator,
  schedules: readonly { key?: unknown; kind?: unknown; id?: unknown }[] = [],
): { to: SwitchAgent; why: string } | null {
  const to = switchTargetOf(it)
  if (!to || !targets?.[to]) return null
  // Moved, its move waiting for wake to forget the old session (#1129): the service refuses another
  // move with the move's line until it ends or is given up; nothing else of the card waits.
  const waits = it.switching?.waitsForWake ? it.switching.kept : undefined
  if (waits) return { to, why: waits.how ? t('switch.err.kept', { why: waits.why, how: waits.how }) : waits.why }
  const params = { name: it.name ?? '', agent: it.agent ?? 'claude' }
  const why = switchBlock(it, { agent: to })
  if (why) return { to, why: t(why, params) }
  const due = switchScheduled(it.key, schedules)
  return {
    to,
    why: due ? t('switch.err.scheduled', { ...params, kind: String(due.kind), id: String(due.id ?? '') }) : '',
  }
}

/** What a card carries of a move. */
export interface SwitchCard {
  name: string
  switching?: ItemSwitching | undefined
  switchEnd?: ItemSwitchEnd | undefined
}

/**
 * Why a card that a move holds (under way, or kept as it is) offers nothing that types into its pane:
 * the service's own refusal of those actions (server/routes/session.ts), a kept move's with why and
 * the way out when its board names one. '' for any other card, for a kept move given up from this
 * page while its card waits for the refresh (`gaveUp`), and for a card whose move waits only for wake
 * to forget the old session, which holds no pane (#1129: the service lets its actions through).
 */
export function switchHeld(it: SwitchCard, t: Translator, gaveUp = false): string {
  const m = it.switching
  if (!m || m.waitsForWake) return ''
  if (!m.kept) return t('switch.moving', { name: it.name })
  if (gaveUp) return ''
  return m.kept.how ? t('switch.kept', { why: m.kept.why, how: m.kept.how }) : m.kept.why
}

/**
 * Why `action` (the session route's name for it: message, stop, wake…) waits while a move holds the
 * card: the service refuses those in MOVING_REFUSED (core/switch-block.ts) with these words (`held`,
 * switchHeld); '' for any other action, and for a card no move holds.
 */
export const heldFor = (action: string, held: string): string => (held && MOVING_REFUSED.has(action) ? held : '')

/** The move's line on a card: under way and where, kept as it is and why, given up here, or how it ended. */
export interface SwitchLine {
  kind: 'moving' | 'kept' | 'gaveUp' | 'moved' | 'failed'
  label: string
  detail: string
  /** Every line of it, for the card's tooltip. */
  title: string
}

/**
 * The card's move as its line shows it, or how it ended while the payload carries that: the board
 * drops it after ten minutes by its own clock, never this page by the browser's (#1171). Null without one.
 */
export function switchLine(it: SwitchCard, t: Translator, gaveUp = false): SwitchLine | null {
  const m = it.switching
  if (m) {
    const target = SWITCH_AGENT_NAMES[m.to]
    if (!m.kept) {
      const label = t('switch.card.moving', { target })
      const detail = t(`switch.phase.${m.phase}`, { target })
      return { kind: 'moving', label, detail, title: `${label}: ${detail}` }
    }
    if (gaveUp) {
      // Moved already, its move waiting only for wake (#1129): nothing follows but the line going.
      const label = t(m.waitsForWake ? 'switch.card.gaveUpWake' : 'switch.card.gaveUp')
      return { kind: 'gaveUp', label, detail: '', title: label }
    }
    const title = m.kept.how ? t('switch.kept', { why: m.kept.why, how: m.kept.how }) : m.kept.why
    return { kind: 'kept', label: t('switch.card.kept'), detail: m.kept.why, title }
  }
  const end = it.switchEnd
  if (!end) return null
  const target = SWITCH_AGENT_NAMES[end.to]
  return {
    kind: end.ok ? 'moved' : 'failed',
    label: t(end.ok ? 'switch.card.moved' : 'switch.card.notMoved', { target }),
    detail: end.lines.join(' · '),
    title: end.lines.join('\n'),
  }
}

/**
 * The move's answer as the page reads it: moved, kept as it is, not (with "move anyway"), or no answer
 * at all, in its lines.
 */
export interface SwitchOutcome {
  ok: boolean
  kept: boolean
  /** The refusal for agy's view: the same move with allowCut goes through. */
  allowCut: boolean
  /**
   * No answer of the board's came (the connection dropped, a proxy's page in its place): the move may
   * still run, and its card shows how it ends. Its lines: what the page got instead.
   */
  lost: boolean
  lines: string[]
}

const linesOf = (v: unknown): string[] => (typeof v === 'string' ? v.split('\n').filter(Boolean) : [])

/** POST /api/session/<key>/switch's answer, as the session actions give it (hooks/useSessionActions.ts act). */
export function switchOutcome(r: { ok: boolean; [field: string]: unknown }): SwitchOutcome {
  if (r.ok) return { ok: true, kept: false, allowCut: false, lost: false, lines: linesOf(r.text) }
  // A master's link to the node that dropped once it had asked: its "not reachable" is not the move's.
  if (r.lost === true)
    return {
      ok: false,
      kept: false,
      allowCut: false,
      lost: true,
      lines: r.deliveryUnknown === true ? [] : linesOf(r.error),
    }
  return { ok: false, kept: r.kept === true, allowCut: r.allowCut === true, lost: false, lines: linesOf(r.error) }
}
