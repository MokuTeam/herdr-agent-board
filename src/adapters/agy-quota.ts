// Evidence from a root AGY lifecycle hook and its exact visible terminal.
import { createHash } from 'node:crypto'
import { AGY_AGENT, type AgyQuotaTurn } from '../core/agy.ts'
import { agyQuotaScreen } from '../core/dialogs/agy-dialogs.ts'
import type { LostAccess } from '../core/lost-access.ts'
import { readCard, updateCard } from './cards.ts'
import { asPane, type HerdrPane, herdr, herdrText } from './herdr.ts'

const readAgent = async (pane: string) =>
  asPane((await herdr<{ agent?: unknown } | null>(['agent', 'get', pane], 350))?.agent)
const readScreen = (pane: string) => herdrText(['pane', 'read', pane, '--source', 'visible', '--ansi'], 350)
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
  try {
    const ansi = await read(pane)
    const last = await agent(pane)
    if (
      !exact(last, pane, sid, first.terminal_id) ||
      last.state_change_seq !== first.state_change_seq ||
      last.completion_seq !== first.completion_seq ||
      last.revision !== first.revision ||
      last.agent_status !== first.agent_status ||
      !ansi.trim()
    )
      return null
    return agyQuotaScreen(ansi)
  } catch {
    return null
  }
}

/** Publish a pending start before doing I/O, so a failed read or late result cannot leave the old turn active. */
export async function beginAgyQuota(pane: string, sid: string, step: number): Promise<void> {
  const started = updateCard(sid, card => {
    if (step <= (card?.agyQuotaStep ?? -1)) return
    const { agyQuotaTurn: _old, ...rest } = card ?? { key: sid }
    return { ...rest, agyQuotaStep: step }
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
  const terminal = agent.terminal_id
  const boundary = await screen(pane, sid, agent)
  if (!boundary) return
  updateCard(sid, card => {
    if (card?.agyQuotaStep !== step || card.agyQuotaStopped === step) return
    return {
      ...card,
      agyQuotaTurn: { step, pane, terminal, sequence, before: boundary.ids.map(digest) },
    }
  })
}

/** Stop is synchronous in the root hook. Only an error can leave the fence armed for the visible banner. */
export async function stopAgyQuota(pane: string, sid: string, reason: unknown, error: unknown): Promise<boolean> {
  const refused =
    typeof reason === 'string' &&
    reason.toUpperCase() === 'ERROR' &&
    typeof error === 'string' &&
    /(?:ResourceExhausted|RESOURCE_EXHAUSTED)[^:\n]*[):]?:[^\n]*Individual quota reached\./i.test(error)
  const at = Date.now()
  const prior = readCard(sid)
  const step = prior?.agyQuotaStep
  if (step === undefined || prior?.agyQuotaStopped === step) return false
  const agent = await readAgent(pane).catch(() => null)
  if (!exact(agent, pane, sid, prior?.agyQuotaTurn?.terminal)) return false
  const saved = updateCard(sid, card => {
    if (card?.agyQuotaStep !== step) return
    if (refused && card.agyQuotaTurn) {
      const current = card.agyQuotaTurn
      return current.refusedAt || current.event ? undefined : { ...card, agyQuotaTurn: { ...current, refusedAt: at } }
    }
    const { agyQuotaTurn: _old, ...rest } = card
    return { ...rest, agyQuotaStopped: step }
  })
  return refused && !!(saved?.agyQuotaTurn?.refusedAt || prior?.agyQuotaTurn?.refusedAt || prior?.agyQuotaTurn?.event)
}

export function quotaOnPane(turn: AgyQuotaTurn | undefined, pane: HerdrPane, sid: string): LostAccess | undefined {
  return turn && pane.pane_id === turn.pane && exact(pane, turn.pane, sid, turn.terminal) ? turn.event : undefined
}

export function createAgyQuotaObserver(agent = readAgent, read = readScreen, clock = Date.now) {
  const running = new Set<string>()
  const previous = new Map<string, { step: number; sequence: number; at: number }>()
  async function check(turn: AgyQuotaTurn, sid: string, onChange?: () => void): Promise<void> {
    const first = await agent(turn.pane)
    if (
      !exact(first, turn.pane, sid, turn.terminal) ||
      typeof first.state_change_seq !== 'number' ||
      first.state_change_seq < turn.sequence
    )
      return
    const working = first.agent_status === 'working'
    if (
      !working &&
      ((first.agent_status !== 'done' && first.agent_status !== 'idle') ||
        typeof first.completion_seq !== 'number' ||
        first.completion_seq <= turn.sequence)
    )
      return
    const visible = await screen(turn.pane, sid, first, read, agent)
    if (!visible) return
    const at = clock()
    const old = previous.get(sid)
    const banner = visible.bottom
    const error = banner && digest(banner.id)
    if (!banner || !error || turn.before.includes(error)) {
      if (working) previous.set(sid, { step: turn.step, sequence: first.state_change_seq, at })
      return
    }
    previous.delete(sid)
    // The short sampling interval bounds countdown accuracy only. Turn ownership is checked by
    // native step, immutable terminal, state sequence and the changed native Error ID.
    const fresh = working && old?.step === turn.step && old.sequence === first.state_change_seq && at - old.at <= 500
    // A settled viewport alone may replay history. A matching native quota Stop lets us accept
    // the changed banner even if Board missed the working frames.
    if (!fresh && !turn.refusedAt) return
    const observed = fresh ? at : (turn.refusedAt ?? at)
    const event: LostAccess = {
      kind: 'limit',
      source: 'agy-quota',
      at: observed,
      resetsAt: banner.resetMs !== null ? observed + banner.resetMs : null,
    }
    const saved = updateCard(sid, card => {
      const current = card?.agyQuotaTurn
      if (
        !current ||
        current.step !== turn.step ||
        current.terminal !== turn.terminal ||
        current.pane !== turn.pane ||
        current.event ||
        card.agyQuotaStopped === turn.step
      )
        return
      if (card.agyQuotaSeen?.includes(error)) return
      return { ...card, agyQuotaSeen: [...(card.agyQuotaSeen ?? []), error], agyQuotaTurn: { ...current, event } }
    })
    if (saved) onChange?.()
  }
  return (turn: AgyQuotaTurn, sid: string, onChange?: () => void): void => {
    if (turn.event || running.has(sid)) return
    running.add(sid)
    void check(turn, sid, onChange)
      .catch(() => {})
      .finally(() => running.delete(sid))
  }
}
