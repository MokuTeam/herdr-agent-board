// What a card's move to the other agent (#1117, services/session-switch.ts) says while its record holds
// the card: why it is kept as it is, and the refusal of what would act on the card meanwhile (its
// actions, a move to another profile or device, #1169). Apart from the move itself, so `board move`
// loads none of the move's readers and writers.
import { readCard, writeCard } from '../adapters/cards.ts'
import { isRecord } from '../adapters/json-store.ts'
import { paneHolder } from '../adapters/pane-guard.ts'
import { type MoveRecord, type MoveSide, readMoveRecord } from '../adapters/switch-records.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { t } from '../core/lang.ts'
import { heldMove } from '../core/move-device.ts'
import { giveUpHow } from '../core/session-switch.ts'
import type { Card, Item } from '../core/types.ts'

/**
 * Why a sleeping session is not woken here: a move to another device holds it, and that device may run it
 * by now (#1529). Asked by every way to wake one, the board's (actions.ts) and wake's own (wake/engine.ts).
 * Null: it may be woken.
 */
export function awayRefusal(item: Pick<Item, 'key' | 'name'>): string | null {
  const held = heldMove(readCard(item.key))
  return held && t('node.move.held', { name: item.name, to: held.to })
}

/** What the card of a session a move put to sleep says to its owner while it sleeps, and since when; null: nothing. */
export function moveSays(card: Card): { wait: string; waitSince: number } | null {
  const held = heldMove(card)
  if (held) return held.unsure ? { wait: t('node.move.unsure', { to: held.to }), waitSince: held.at } : null
  const left = card.leaving
  return isRecord(left) && left.unwoken === true
    ? { wait: t('node.move.unwoken'), waitSince: Number(left.at) || 0 }
    : null
}

/**
 * Nothing holds the card's session here any more, and the card says nothing of it; `move`: only when that
 * one did. That a move put it to sleep, and when, stays on the card: a finish that comes later goes by it
 * (move-out.ts upSince).
 */
export function letGo(key: string, move?: string): void {
  const left = readCard(key)?.leaving
  if (!isRecord(left) || (left.to === undefined && !left.unwoken) || (move !== undefined && left.move !== move)) return
  const { to: _to, unsure: _unsure, unwoken: _unwoken, ...mark } = left
  writeCard(key, { leaving: mark })
}

/** Its move is off, and it could not be woken again: its card says so until it is up (#1541). */
export function sayUnwoken(key: string): void {
  const left = readCard(key)?.leaving
  if (isRecord(left) && left.to === undefined) writeCard(key, { leaving: { ...left, unwoken: true } })
}

/** Its owner wakes it here, having read on its card that the other device has not answered: not held any more. */
export function ownerWakes(key: string): void {
  if (heldMove(readCard(key))?.unsure) letGo(key)
}

export const targetName = (s: MoveSide): string =>
  s.agent === AGY_AGENT ? 'agy' : `Claude Code${s.profile ? ` (${s.profile})` : ''}`

/** What every text about a move names. */
export const paramsOf = (rec: MoveRecord) => ({
  name: rec.name,
  target: targetName(rec.target),
  pane: rec.pane,
  key: rec.key,
  why: rec.kept?.detail ?? '',
  how: giveUpHow(rec),
})

/**
 * Why a move cut short is kept as it is, as the web board last said it: for the refusals its card
 * gives meanwhile, which name board switch --give-up too. Null for a move under way, or one no look
 * has kept yet.
 */
export function keptReason(rec: MoveRecord): string | null {
  // Kept only by a look that found no process running the move, or by the move as it ended.
  if (!rec.kept) return null
  // A `kept` written from outside that does not read (#1119): kept all the same, saying so, never a
  // throw where the card's actions are refused.
  const why: unknown = (rec.kept as { why?: unknown }).why
  return t(typeof why === 'string' ? why : 'switch.keptUnread', paramsOf(rec))
}

/**
 * The refusal while a move holds the card (its record) or its pane (another card's move, the target
 * of a move kept as it is running there, say): a kept one names why and the way out. Null: none. A
 * card that moved while wake did not forget its old sleeper is not held: that record holds no pane.
 */
export async function movingRefusal(item: Pick<Item, 'key' | 'name' | 'pane'>): Promise<string | null> {
  const own = readMoveRecord(item.key)
  const held = !own && item.pane ? await paneHolder(item.pane) : null
  const rec = own ?? (held ? readMoveRecord(held.key) : null)
  if (!rec) return null
  const kept = keptReason(rec)
  return kept
    ? t('switch.kept', { why: kept, how: giveUpHow(rec) })
    : t('switch.moving', { name: rec.key === item.key ? item.name : rec.name })
}
