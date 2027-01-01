// Evidence from a root AGY lifecycle hook and its exact visible terminal.
import { createHash } from 'node:crypto'
import { AGY_AGENT, type AgyQuotaTurn } from '../core/agy.ts'
import { agyQuotaScreen } from '../core/dialogs/agy-dialogs.ts'
import { stripAnsi } from '../core/dialogs/input-box.ts'
import type { LostAccess } from '../core/lost-access.ts'
import type { AgyHome } from './agy-home.ts'
import { readAgyModel } from './agy-model.ts'
import { readCard, rewriteCard, updateCard } from './cards.ts'
import { asPane, type HerdrPane, herdr, herdrText } from './herdr.ts'

const readAgent = async (pane: string) =>
  asPane((await herdr<{ agent?: unknown } | null>(['agent', 'get', pane], 350))?.agent)
const readScreen = (pane: string) => herdrText(['pane', 'read', pane, '--source', 'visible', '--ansi'], 350)
/** Which quota the conversation's model is counted in now, for a stop just seen. */
const quotaOf = (sid: string): { quota?: string } => {
  const group = readAgyModel(sid)?.group
  return group ? { quota: group } : {}
}
const digest = (id: string) => createHash('sha256').update(id).digest('hex')

function exact(p: HerdrPane | null, pane: string, sid: string, terminal?: string): p is HerdrPane {
  return (
    !!p &&
    p.pane_id === pane &&
    p.agent === AGY_AGENT &&
    !!p.terminal_id &&
    (!terminal || p.terminal_id === terminal) &&
    p.agent_session?.value === sid
  )
}

async function screen(pane: string, sid: string, first: HerdrPane, read = readScreen, agent = readAgent) {
  const ansi = await read(pane).catch(() => undefined)
  const last = await agent(pane).catch(() => null)
  if (
    !exact(last, pane, sid, first.terminal_id) ||
    last.state_change_seq !== first.state_change_seq ||
    last.completion_seq !== first.completion_seq ||
    last.revision !== first.revision ||
    last.agent_status !== first.agent_status
  )
    return null
  return ansi && stripAnsi(ansi).trim() ? agyQuotaScreen(ansi) : undefined
}

/** The last event stays on the card into the next turn of the same terminal. */
function carried(prior: AgyQuotaTurn | undefined, pane: string, terminal: string) {
  if (!prior?.event || prior.pane !== pane || prior.terminal !== terminal) return
  return { event: prior.event, eventStep: prior.eventStep ?? prior.step }
}

/**
 * Publish a pending start before doing I/O, so a failed read or late result cannot leave the old turn active.
 * `terminal` is the one the caller saw `sid` in: it arms the picker probe, which never needs the screen.
 */
export async function beginAgyQuota(
  pane: string,
  sid: string,
  step: number,
  terminal: string | null | undefined,
): Promise<void> {
  const started = updateCard(sid, card => {
    if (step <= (card?.agyQuotaStep ?? -1)) return
    return {
      ...(card ?? { key: sid }),
      agyQuotaStep: step,
      ...(terminal && { agyQuotaTurn: { step, pane, terminal, ...carried(card?.agyQuotaTurn, pane, terminal) } }),
    }
  })
  if (!started) return
  const agent = await readAgent(pane).catch(() => null)
  if (
    !exact(agent, pane, sid) ||
    typeof agent.state_change_seq !== 'number' ||
    !Number.isSafeInteger(agent.state_change_seq) ||
    !agent.terminal_id
  )
    return
  const sequence = agent.state_change_seq
  const seen = agent.terminal_id
  const boundary = await screen(pane, sid, agent)
  if (!boundary) return
  updateCard(sid, card => {
    if (card?.agyQuotaStep !== step) return
    return {
      ...card,
      agyQuotaTurn: {
        step,
        pane,
        terminal: seen,
        sequence,
        before: boundary.ids.map(digest),
        ...carried(card.agyQuotaTurn, pane, seen),
      },
    }
  })
}

/** Stop has no native step. It can suppress a duplicate notification but cannot change quota state. */
export function isAgyQuotaStop(agy: AgyHome, sid: string, reason: unknown): boolean {
  if (typeof reason !== 'string' || reason.toUpperCase() !== 'ERROR') return false
  const card = readCard(sid)
  return card?.agyQuotaStep !== undefined && agy.turnOutcome(sid, card.agyQuotaStep)?.kind === 'quota'
}

export function quotaOnPane(turn: AgyQuotaTurn | undefined, pane: HerdrPane, sid: string): LostAccess | undefined {
  return turn && pane.pane_id === turn.pane && exact(pane, turn.pane, sid, turn.terminal) ? turn.event : undefined
}

function ownEvent(turn: AgyQuotaTurn, step = turn.step): boolean {
  return !!turn.event && (turn.eventStep ?? turn.step) === step
}

function completion(pane: HerdrPane, turn: AgyQuotaTurn): number | undefined {
  const seq = pane.completion_seq
  if (
    (pane.agent_status === 'done' || pane.agent_status === 'idle') &&
    typeof seq === 'number' &&
    Number.isSafeInteger(seq) &&
    turn.sequence !== undefined &&
    seq > turn.sequence
  )
    return seq
}

export function createAgyQuotaObserver(
  turnOutcome: AgyHome['turnOutcome'],
  agent = readAgent,
  read = readScreen,
  clock = Date.now,
) {
  function sameTurn(current: AgyQuotaTurn | undefined, turn: AgyQuotaTurn): current is AgyQuotaTurn {
    return !!current && current.step === turn.step && current.pane === turn.pane && current.terminal === turn.terminal
  }

  async function check(turn: AgyQuotaTurn, sid: string, seq: number, onChange?: () => void): Promise<void> {
    // A durable claim consumes the attempt before I/O, including across restart.
    let firstAttempt = false
    if (
      !rewriteCard(sid, card => {
        const current = card?.agyQuotaTurn
        if (card?.agyQuotaStep !== turn.step || !sameTurn(current, turn) || ownEvent(current)) return
        firstAttempt = current.checked === undefined
        if (!firstAttempt && (current.checked !== seq || !current.retryScreen)) return
        return { ...card, agyQuotaTurn: { ...current, checked: seq, retryScreen: false } }
      })
    )
      return

    const first = await agent(turn.pane)
    if (!exact(first, turn.pane, sid, turn.terminal) || completion(first, turn) !== seq) return
    const visible = await screen(turn.pane, sid, first, read, agent)
    if (visible === undefined && firstAttempt) {
      // Only an unavailable screen on the same completion earns one more attempt.
      rewriteCard(sid, card => {
        const current = card?.agyQuotaTurn
        if (
          card?.agyQuotaStep !== turn.step ||
          !sameTurn(current, turn) ||
          current.checked !== seq ||
          ownEvent(current)
        )
          return
        return { ...card, agyQuotaTurn: { ...current, retryScreen: true } }
      })
      return
    }
    if (!visible) return
    const banner = visible.bottom
    if (!banner && !turn.event) return
    const error = banner && digest(banner.id)
    const result = turnOutcome(sid, turn.step)
    const saved = updateCard(sid, card => {
      const current = card?.agyQuotaTurn
      if (card?.agyQuotaStep !== turn.step || !sameTurn(current, turn) || current.checked !== seq || ownEvent(current))
        return
      if (!error || current.before?.includes(error) || card.agyQuotaSeen?.includes(error)) {
        if (result?.kind !== 'success' || !current.event) return
        const { event: _event, eventStep: _step, ...rest } = current
        return { ...card, agyQuotaTurn: rest }
      }
      const native = result?.kind === 'quota' ? result : undefined
      const event: LostAccess = {
        kind: 'limit',
        source: 'agy-quota',
        ...quotaOf(sid),
        at: native?.at ?? clock(),
        resetsAt:
          native?.at != null && native.resetMs !== null && banner?.resetMs === native.resetMs
            ? native.at + native.resetMs
            : null,
      }
      return {
        ...card,
        agyQuotaSeen: [...(card.agyQuotaSeen ?? []), error],
        agyQuotaTurn: { ...current, eventStep: current.step, event },
      }
    })
    if (saved) onChange?.()
  }
  /** `step` is the card's agyQuotaStep: `turn` can lag it, and then gives only the terminal to check. */
  return (
    turn: AgyQuotaTurn,
    step: number,
    pane: HerdrPane,
    sid: string,
    onChange?: () => void,
  ): LostAccess | undefined => {
    if (!exact(pane, turn.pane, sid, turn.terminal)) return
    // The turn can go on with another model and run into that one's quota too (#1791).
    const known = ownEvent(turn, step) ? turn.event?.at : undefined
    // 1.6.0 writes the provider error before opening the picker. It need not emit a completion
    // or show an empty composer. Use its timestamp and countdown, never the picker's local clock.
    const native = turnOutcome(sid, step, 'picker')
    if (native?.kind === 'quota' && (known === undefined || (native.at ?? 0) > known)) {
      const event: LostAccess = {
        kind: 'limit',
        source: 'agy-quota',
        agyPicker: true,
        ...quotaOf(sid),
        at: native.at ?? clock(),
        resetsAt: native.at !== null && native.resetMs !== null ? native.at + native.resetMs : null,
      }
      try {
        const saved = updateCard(sid, card => {
          const current = card?.agyQuotaTurn
          if (card?.agyQuotaStep !== step || !sameTurn(current, turn)) return
          if (ownEvent(current, step) && current.event?.at !== known) return
          return { ...card, agyQuotaTurn: { ...current, eventStep: step, event } }
        })
        return saved?.agyQuotaTurn?.event
      } catch {
        // A locked card can be retried on the next snapshot without losing the other sessions.
        return
      }
    }
    if (known !== undefined) return
    const seq = turn.step === step ? completion(pane, turn) : undefined
    if (seq !== undefined && (turn.checked === undefined || (turn.checked === seq && turn.retryScreen)))
      void Promise.resolve()
        .then(() => check(turn, sid, seq, onChange))
        .catch(() => {})
  }
}
