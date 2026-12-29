import { type CodexOnly, blocked as denied, unavailable } from './agent-policy.ts'
// A category address is explicit. Stored recipients are exact keys, never name queries.
import { messageEntry, messageText, resolveSendTarget, sendBlocked, targetsOf, whereOf } from './agent-send.ts'
import { inheritedRoles } from './lane-roles.ts'
import { parseNodeKey } from './node-key.ts'
import type { Category, Item, LaneMaster } from './types.ts'

export type MasterPatch = { master?: string; backup?: string; force?: boolean; expected?: number }
export type LaneRoute = {
  lane: string
  missingSince?: number
  since?: number
  attempted?: boolean
  backup?: boolean
  closed?: boolean
}
export function routeAction(route: LaneRoute, state: 'gone' | 'missing' | 'offline' | 'available', now: number) {
  if (route.attempted) return 'unknown'
  if (state === 'available') return 'send'
  if (state === 'missing') return now - (route.missingSince ?? now) >= 60_000 ? 'backup' : 'hold'
  return state === 'gone' || now - (route.since ?? now) >= 600000 ? 'backup' : 'hold'
}

function locate(categories: readonly Category[], address: string) {
  const [id, sub, ...extra] = address.split('/')
  const parent = categories.find(c => c?.id === id)
  if (!id || !parent || extra.length) return
  const row =
    sub === undefined ? parent : sub && Array.isArray(parent.subLanes) && parent.subLanes.find(s => s?.id === sub)
  if (row) return { parent, row }
}
export function assignment(categories: readonly Category[], address: string) {
  const found = locate(categories, address)
  if (!found) return
  const own = found.row.laneMaster
  const parent = found.parent.laneMaster
  return inheritedRoles(parent, own)
}

export type MasterResult =
  | { ok: true; previous?: LaneMaster; next: LaneMaster; effective?: string }
  | { ok: false; error: string }
const refuse = (error: string): MasterResult => ({ ok: false, error })
// null is reserved for the owner's page. A CLI or uplink call always supplies its own actor.
export function changeMaster(
  categories: Category[],
  address: string,
  patch: MasterPatch,
  actor: string | null,
  items: readonly Item[],
  now: number,
): MasterResult {
  const caller = items.find(i => i.key === actor)
  if (actor !== null && (!caller || caller.closed)) return refuse('This session cannot assign category masters')
  const found = locate(categories, address)
  if (!found) return refuse('Unknown category or sub-lane')
  if (actor === null && patch.expected !== undefined && patch.expected !== (found.row.laneMaster?.at ?? 0))
    return refuse('stale')
  const previous = assignment(categories, address)
  if (
    actor !== null &&
    (previous?.master || previous?.backup) &&
    actor !== previous.master &&
    actor !== previous.backup &&
    !patch.force
  )
    return refuse(
      'Only its master, backup or the owner may change this assignment. Use --force only at the owner’s request.',
    )
  const next: LaneMaster = {
    by: actor ?? 'owner',
    at: Math.max(now, (found.row.laneMaster?.at ?? 0) + 1),
    ...(patch.force && { forced: true }),
  }
  const targets = targetsOf(items)
  for (const role of ['master', 'backup'] as const) {
    const word = patch[role]
    if (word === undefined) {
      const keep = found.row.laneMaster?.[role]
      if (keep) next[role] = keep
      continue
    }
    if (word === '') continue
    // The page chooses an exact key. A stale choice cannot fall back to a similarly named session.
    const exact = targets.find(t => t.key === word)
    const match = actor === null ? (exact ? { target: exact } : null) : resolveSendTarget(targets, word)
    if (!match || 'error' in match) return refuse('Use a unique session name or exact key')
    const item = items.find(i => i.key === match.target.key)
    if (!item || (item.closed && (actor !== null || item.category !== found.parent.id)))
      return refuse('Session unavailable for this category')
    next[role] = item.key
  }
  const inherited = found.row === found.parent ? undefined : found.parent.laneMaster
  const master = next.master ?? inherited?.master
  if (master && master === (next.backup ?? inherited?.backup))
    return refuse('Choose different sessions for master and backup')
  found.row.laneMaster = next
  const effective = assignment(categories, address)?.master
  return { ok: true, ...(previous && { previous }), next, ...(effective && { effective }) }
}

export function lanePlan(
  categories: readonly Category[],
  lane: string,
  message: string,
  self: string,
  items: readonly Item[],
  own: string,
  offline: Set<string>,
  now: number,
  closed = false,
  removed: (key: string) => boolean = () => false,
  policy?: CodexOnly,
) {
  const sender = items.find(i => i.key === self)
  const hidden = { error: 'Category unavailable to this profile' }
  if (!sender) return { error: 'Unknown sending session' }
  const privateSender = closed || !!sender.closed
  if (privateSender && sender.category !== lane.split('/')[0]) return hidden
  const roles = assignment(categories, lane)
  if (!roles?.master || typeof roles.master !== 'string')
    return privateSender ? hidden : { error: 'No master assigned to this category' }
  if (roles.master === self) return { error: 'This session is the category master. Nothing was sent.' }
  const text = messageText(message)
  if ('error' in text) return { error: text.error }
  const targets = targetsOf(items, own)
  for (const key of policy ? [roles.master] : [roles.master, roles.backup]) {
    if (!key || typeof key !== 'string' || self === key) continue
    const item = items.find(i => i.key === key)
    const node = parseNodeKey(key)
    const away = !!node && offline.has(node.device)
    if (
      privateSender &&
      (!item ||
        !sender.profile ||
        sender.profile !== item.profile ||
        sender.device !== item.device ||
        item.category !== sender.category)
    )
      return hidden
    const target = targets.find(t => t.key === key)
    // A fresh snapshot can omit a session during a restart or wake (#267).
    if (!policy && !away && (target ? sendBlocked(target) : removed(key))) continue
    const backup = key !== roles.master
    const laneRoute: LaneRoute = {
      lane,
      ...(away && { since: now }),
      ...(!away && !target && { missingSince: now }),
      ...(backup && { backup: true }),
      ...(privateSender && { closed: true }),
    }
    const device = sender.device ?? (node ? own : '')
    const from = { key: self, name: sender.name || sender.autoName || '', device }
    const entry = target
      ? messageEntry(target, text.text, from, now)
      : {
          key,
          text: text.text,
          at: now,
          next: now,
          by: 'agent',
          from,
          replyBy: 'board' as const,
          replyTo: self,
          ...(device && { fromDevice: device }),
        }
    const who = target ? `${target.name} ${whereOf(target, own)}` : key
    return {
      entry: { ...entry, laneRoute },
      line: denied(policy, item?.agent, item?.profile)
        ? `${unavailable} Message held.`
        : `ok · queued for ${backup ? 'backup' : 'master'} ${who}${away ? ' (offline)' : ''}`,
    }
  }
  return privateSender ? hidden : { error: 'No reachable master or backup. Nothing was sent.' }
}
