import { readCard } from '../adapters/cards.ts'
import { asSnapshot, herdr, nativeBoardSid } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { stableWorkdeskSid, WORKDESK_NODE_SESSIONS, workdeskAgent } from '../core/workdesk-topology.ts'
import type { Link } from './nodes/link.ts'

const REQUEST_MS = 5_000
const MAX_AGE_MS = 15_000
const phases = ['running', 'dialog', 'free', 'unknown'] as const
type Phase = (typeof phases)[number]

export interface NodeRosterSession {
  sid: string
  fork: boolean
  name: string
  phase: Phase
}

export interface NodeRosterSnapshot {
  observedAt: number
  sessions: NodeRosterSession[]
  unidentified: boolean
}

const phaseOf = (status: string | undefined): Phase => {
  if (status === 'working') return 'running'
  if (status === 'blocked') return 'dialog'
  return status === 'idle' || status === 'done' ? 'free' : 'unknown'
}

export async function captureWorkdeskNodeSessions(): Promise<NodeRosterSnapshot> {
  const observedAt = Date.now()
  // Use the native observation directly. The UI's resumed-session fallback is not a Herdr SID observation.
  const snapshot = asSnapshot(await herdr(['api', 'snapshot'], REQUEST_MS))
  const tabs = new Map(snapshot.tabs.map(tab => [tab.tab_id, tab.label]))
  const sessions: NodeRosterSession[] = []
  let unidentified = false
  for (const pane of snapshot.panes) {
    if (!workdeskAgent(pane.agent)) continue
    const sid = nativeBoardSid(pane)
    if (!sid) {
      unidentified = true
      continue
    }
    const card = readCard(sid)
    const name =
      card?.name || (pane.tab_id && tabs.get(pane.tab_id)) || pane.label || pane.terminal_title_stripped || ''
    sessions.push({ sid, fork: Boolean(card?.forkOf), name, phase: phaseOf(pane.agent_status) })
  }
  return { observedAt, sessions, unidentified }
}

/** The Link identifies the device. A SID here is an observation, not the process making the call. */
export async function readWorkdeskNodeSessions(
  link: Pick<Link, 'fetch'>,
  parent?: AbortSignal,
): Promise<NodeRosterSnapshot | null> {
  try {
    const timeout = AbortSignal.timeout(REQUEST_MS)
    const response = await link.fetch(WORKDESK_NODE_SESSIONS, {
      signal: parent ? AbortSignal.any([parent, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const value: unknown = await response.json()
    if (!isRecord(value) || typeof value.observedAt !== 'number' || !Number.isSafeInteger(value.observedAt)) return null
    if (Math.abs(Date.now() - value.observedAt) > MAX_AGE_MS || !Array.isArray(value.sessions)) return null
    if (typeof value.unidentified !== 'boolean') return null
    const sessions: NodeRosterSession[] = []
    for (const row of value.sessions) {
      if (
        !isRecord(row) ||
        !stableWorkdeskSid(row.sid) ||
        typeof row.fork !== 'boolean' ||
        typeof row.name !== 'string'
      )
        return null
      const phase = phases.find(phase => phase === row.phase)
      if (!phase) return null
      sessions.push({ sid: row.sid, fork: row.fork, name: row.name, phase })
    }
    return { observedAt: Math.min(value.observedAt, Date.now()), sessions, unidentified: value.unidentified }
  } catch {
    return null
  }
}
