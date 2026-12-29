// CLI and MCP run here on the master. The node supplies only its own caller's
// local key; the master qualifies it and checks its own view of the session.
import { getArchived, readArchiveLog } from '../adapters/archive-store.ts'
import { editLaneMaster, readConfigFile } from '../adapters/config-file.ts'
import { addEntry } from '../adapters/schedule-store.ts'
import { audit } from '../adapters/team-store.ts'
import { scope } from '../core/agent-policy.ts'
import { checkSendFilesMessage } from '../core/agent-send.ts'
import { normalizeConfig } from '../core/categories.ts'
import { assignment, lanePlan, type MasterPatch } from '../core/lane-master.ts'
import { parseNodeKey } from '../core/node-key.ts'
import type { UplinkResult } from '../core/node-uplink.ts'
import { subLanesOn } from '../core/sub-lanes.ts'
import type { Item } from '../core/types.ts'

const fail = (error: string): UplinkResult => ({ code: 1, out: [], err: [error] })
const ok = (line: string): UplinkResult => ({ code: 0, out: [line], err: [] })

export function runLaneMaster(argv: readonly string[], actor: string | null, items: readonly Item[]): UplinkResult {
  const [address, ...args] = argv
  const usage = 'board lane-master <id[/sub]> [--master <session|->] [--backup <session|->] [--force]'
  if (!address || address.startsWith('-')) return fail(usage)
  if (actor !== null && !items.some(i => i.key === actor && !i.closed)) return fail('Unavailable to this session')
  const cfg = normalizeConfig(readConfigFile())
  if (address.includes('/') && !subLanesOn(cfg)) return fail('Sub-lanes are off')
  const patch: MasterPatch = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--force') {
      patch.force = true
      continue
    }
    if (arg !== '--master' && arg !== '--backup') return fail(usage)
    const word = args[++i]?.trim()
    if (!word || word.startsWith('--')) return fail(usage)
    patch[arg === '--master' ? 'master' : 'backup'] = word === '-' ? '' : word
  }
  const label = (key?: string) => (key ? `${items.find(i => i.key === key)?.name || 'unavailable'} [${key}]` : '-')
  let warning = ''
  if (patch.master !== undefined || patch.backup !== undefined) {
    const result = saveAssignment(address, patch, actor, items)
    if (!result.ok) return fail(result.error)
    warning = result.warning
  } else if (patch.force) return fail(usage)
  const current = normalizeConfig(readConfigFile()).categories
  const [id, sub] = address.split('/')
  const row = current.find(c => c.id === id)
  if (!row || (sub !== undefined && !row.subLanes?.some(s => s.id === sub)) || address.split('/').length > 2)
    return fail('Unknown category or sub-lane')
  const roles = assignment(current, address)
  const history =
    roles && Number.isFinite(new Date(roles.at).getTime())
      ? ` · by ${roles.by} at ${new Date(roles.at).toISOString()}${roles.forced ? ' (--force)' : ''}`
      : ''
  return ok(`${address} · master ${label(roles?.master)} · backup ${label(roles?.backup)}${history}${warning}`)
}

// A missing card alone is not proof of removal. The latest archive event
// distinguishes a removal from a restore, even after its record is gone.
export function locallyRemoved(key: string) {
  return (
    !parseNodeKey(key) &&
    (getArchived(key)?.state === 'archived' || readArchiveLog(90).find(e => e.key === key)?.result === 'removed')
  )
}

export function queueLane(
  lane: string,
  message: string,
  self: string,
  items: readonly Item[],
  own: string,
  offline: Set<string>,
  closed: boolean,
  attachments: readonly string[] = [],
): UplinkResult {
  const cfg = normalizeConfig(readConfigFile())
  if (lane.includes('/') && !subLanesOn(cfg)) return fail('Sub-lanes are off')
  if (attachments.length) {
    const error = checkSendFilesMessage(message)
    if (error) return fail(error)
  }
  const plan = lanePlan(
    cfg.categories,
    lane,
    message,
    self,
    items,
    own,
    offline,
    Date.now(),
    closed,
    locallyRemoved,
    scope(cfg),
  )
  if ('error' in plan) return fail(plan.error)
  addEntry({ ...plan.entry, ...(attachments.length && { attachments: [...attachments] }) })
  return ok(plan.line)
}

export function saveAssignment(address: string, patch: MasterPatch, actor: string | null, items: readonly Item[]) {
  const changed = editLaneMaster(address, patch, actor, items)
  if (!changed.ok) return changed
  let warning = ''
  const { next, previous } = changed
  try {
    audit('lane-master', null, {
      lane: address,
      by: next.by,
      master: next.master ?? '',
      backup: next.backup ?? '',
      force: !!next.forced,
    })
  } catch {
    warning = ' · audit log unavailable'
  }
  const by = actor === null ? 'owner' : items.find(i => i.key === actor)?.name || actor
  for (const key of new Set([previous?.master, changed.effective])) {
    if (!key || key === actor || previous?.master === changed.effective) continue
    const recipient = items.find(i => i.key === key)
    try {
      const text = `${!recipient || recipient.closed ? 'The board' : by.replace(/[\r\n]/g, ' ')} changed the master assignment for ${address}.`
      addEntry({ key, text, at: next.at, next: next.at, by: 'agent', idle: true }, { overCap: true })
    } catch {
      warning += ' · notification unavailable'
    }
  }

  return { ok: true as const, at: next.at, warning }
}
