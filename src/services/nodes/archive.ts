// The nodes' part of the archive's list (#1576): each node is asked for its own records over its door
// at once, and one that is away, silent or too old is named instead of holding the list up. A node
// that asks for the list itself is not asked back: its page has its own records from its own board.
// Return and Remove of a record go to its machine by its key (server/routes/node-proxy.ts).
import { knobMs } from '../../adapters/pacing.ts'
import type { ArchiveMissing, PublicArchiveRecord } from '../../core/archive.ts'
import { nodeArchive } from '../../core/node-items.ts'
import { LOCAL } from '../../core/nodes.ts'
import type { SpendNodesSource } from '../spend.ts'

/** How long a node has to give its archive: it reads a folder of small files. BOARD_NODE_ARCHIVE_MS in tests. */
const NODE_ARCHIVE_MS = 3000

async function askNode(id: string, links: SpendNodesSource['links']): Promise<PublicArchiveRecord[] | ArchiveMissing> {
  const link = links.link(id)
  const st = link?.state()
  if (st?.state === 'refused' && st.reason === 'api') return { device: id, old: true }
  if (!link || st?.state !== 'online') return { device: id }
  try {
    const signal = AbortSignal.timeout(knobMs('BOARD_NODE_ARCHIVE_MS', NODE_ARCHIVE_MS))
    const res = await link.fetch('/api/archive?local=1', { method: 'GET', signal })
    if (res.ok) return nodeArchive(await res.json().catch(() => null), id) ?? { device: id, unread: true }
    await res.body?.cancel().catch(() => {})
    // The link's own word for a node that went (services/nodes/link.ts).
    if (res.status === 503) return { device: id }
    // The door of a board before #1576 does not take the path.
    return { device: id, ...(res.status === 404 ? { old: true } : { unread: true }) }
  } catch {
    return { device: id }
  }
}

/** Every linked node's records but `asker`'s, keyed `@<device>:<key>`, and the nodes that gave none. */
export async function nodeArchives(
  { conf, links }: SpendNodesSource,
  asker?: string,
): Promise<{ records: PublicArchiveRecord[]; missing: ArchiveMissing[] }> {
  const ids = conf.order.filter(
    id => id !== LOCAL && id !== asker && !!conf.devices[id]?.link && !conf.devices[id]?.revoked,
  )
  const parts = await Promise.all(ids.map(id => askNode(id, links)))
  return {
    records: parts.flatMap(p => (Array.isArray(p) ? p : [])),
    missing: parts.flatMap(p => (Array.isArray(p) ? [] : [p])),
  }
}
