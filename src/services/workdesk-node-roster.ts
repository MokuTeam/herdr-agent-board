import { readCard } from '../adapters/cards.ts'
import { asSnapshot, herdr, nativeBoardSid } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { stableWorkdeskSid, WORKDESK_NODE_SESSIONS } from '../core/workdesk-topology.ts'
import type { Link } from './nodes/link.ts'

const REQUEST_MS = 5_000
const MAX_AGE_MS = 15_000

export async function captureWorkdeskNodeSessions() {
  const observedAt = Date.now()
  // Use the native observation directly. The UI's resumed-session fallback is not a Herdr SID observation.
  const snapshot = asSnapshot(await herdr(['api', 'snapshot'], REQUEST_MS))
  const sessions = snapshot.panes.flatMap(pane => {
    const sid = nativeBoardSid(pane)
    return sid ? [{ sid, fork: Boolean(readCard(sid)?.forkOf) }] : []
  })
  return { observedAt, sessions }
}

/** The Link identifies the device. A SID here is an observation, not the process making the call. */
export async function readWorkdeskNodeSessions(link: Pick<Link, 'fetch'>) {
  try {
    const response = await link.fetch(WORKDESK_NODE_SESSIONS, { signal: AbortSignal.timeout(REQUEST_MS) })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const value: unknown = await response.json()
    if (!isRecord(value) || typeof value.observedAt !== 'number' || !Number.isSafeInteger(value.observedAt)) return null
    if (Math.abs(Date.now() - value.observedAt) > MAX_AGE_MS || !Array.isArray(value.sessions)) return null
    const sessions: { sid: string; fork: boolean }[] = []
    for (const row of value.sessions) {
      if (!isRecord(row) || !stableWorkdeskSid(row.sid) || typeof row.fork !== 'boolean') return null
      sessions.push({ sid: row.sid, fork: row.fork })
    }
    return sessions
  } catch {
    return null
  }
}
