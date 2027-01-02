import { paneOfKey, parseNodeKey, validMasterUrl } from '../../../src/core/node-key.ts'
import type { BoardPayload } from '../../../src/core/payload.ts'
import type { Item } from '../../../src/core/types.ts'
import { nodeOffline } from './devices.ts'

type Addresses = {
  shareOrigin?: string | undefined
  panePins?: Record<string, string> | undefined
  nodeMaster?: unknown
}

// Share the master's advertised address when available. A node's own snapshot uses local keys.
export function sessionHref(item: Pick<Item, 'key'>, data: Addresses, origin: string): string | null {
  const key = item.key
  const own = parseNodeKey(key)?.key ?? key
  if (!/^[a-zA-Z0-9._:-]+$/.test(own)) return null
  const pin = paneOfKey(key) ? data.panePins?.[key] : undefined
  if (paneOfKey(key) && !pin) return null
  const publicUrl = data.nodeMaster ? null : validMasterUrl(data.shareOrigin)
  if (!URL.canParse(publicUrl ?? origin)) return null
  const url = new URL(publicUrl ?? origin)
  if (!['http:', 'https:'].includes(url.protocol)) return null
  const local = data.nodeMaster ? '?local=1' : ''
  const guard = pin ? `&pin=${encodeURIComponent(pin)}` : ''
  return `${url.origin}/${local}#session=${encodeURIComponent(key)}${guard}`
}

export function sessionTarget(hash: string, data: BoardPayload): string | null {
  const params = new URLSearchParams(hash.slice(1))
  const key = params.get('session')
  if (!key || params.getAll('session').length !== 1) return null
  const item = data.items.find(i => i.key === key)
  if (!item || parseNodeKey(key)?.device !== item.device || nodeOffline(item, data.devices)) return null
  // Legacy notification links have only a key. Never downgrade a pinned link to that lookup.
  if (params.has('pin') && (!params.get('pin') || params.get('pin') !== data.panePins?.[key] || data.stale)) return null
  return key
}
