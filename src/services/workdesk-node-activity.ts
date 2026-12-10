import { createHash } from 'node:crypto'
import { damageOf, openDb } from '../adapters/db.ts'
import { getThread } from '../adapters/work-thread-store.ts'
import { workdeskHandoffReader } from '../adapters/workdesk-store.ts'
import { type WorkerRound, workerRoster, workerRounds } from '../adapters/workdesk-worker-store.ts'
import { nodeKey, parseNodeKey } from '../core/nodes.ts'
import { isMirrored } from '../core/thread-import.ts'
import { isOpen } from '../core/work-threads.ts'
import type { WorkdeskTask } from '../core/workdesk.ts'
import { stableWorkdeskSid, topologyV1, WORKER_LIMIT, workerTaskKey } from '../core/workdesk-topology.ts'
import type { NodeRosterSession, NodeRosterSnapshot } from './workdesk-node-roster.ts'

export type NodeActivityReader = (device: string, signal: AbortSignal) => Promise<NodeRosterSnapshot | null>
type BoundWorker = WorkerRound & { session_id: string; name: string; phase: NodeRosterSession['phase'] }

function heldOnNodes(tasks: readonly WorkdeskTask[]) {
  if (damageOf() !== null) return null
  const db = openDb({ create: false })
  if (!db) return null
  try {
    const find = workdeskHandoffReader(db)
    return tasks.flatMap(task => {
      if (task.status === 'queued' || !task.executor) return []
      const saved = find(task.id)
      const scoped = saved && parseNodeKey(saved.session_key)
      if (!saved || !scoped || !stableWorkdeskSid(scoped.key) || saved.executor !== task.executor) return []
      const thread = saved.thread_id && getThread(db, saved.thread_id)
      if (
        !thread ||
        !isOpen(thread.status) ||
        thread.scope !== 'local' ||
        isMirrored(thread) ||
        thread.assignee?.kind !== 'session' ||
        thread.assignee.key !== saved.session_key ||
        thread.assignee.name !== saved.executor
      )
        return []
      return [
        {
          task,
          device: scoped.device,
          sid: scoped.key,
          roster: workerRoster(db, saved.session_key),
          rounds: workerRounds(db, saved.session_key),
        },
      ]
    })
  } finally {
    db.close()
  }
}

function rosterActive(roster: string[] | null, device: string, snapshot: NodeRosterSnapshot): number | null {
  if (!roster) return null
  let active = 0
  for (const key of roster) {
    const matches = snapshot.sessions.filter(session => nodeKey(device, session.sid) === key)
    const worker = matches[0]
    if (matches.length > 1 || worker?.phase === 'unknown' || (!worker && snapshot.unidentified)) return null
    if (worker && !worker.fork && (worker.phase === 'running' || worker.phase === 'dialog')) active++
  }
  return active <= WORKER_LIMIT ? active : null
}

/** Publish only the held, scoped tasks delegated to another authenticated device. */
export async function observeWorkdeskNodeActivity(
  ownDevice: string,
  tasks: readonly WorkdeskTask[],
  observe: NodeActivityReader,
  published: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const initial = heldOnNodes(tasks)
  if (!initial) return []
  const devices = new Set([...published, ...initial.map(entry => entry.device)])
  devices.delete(ownDevice)
  const snapshots = await Promise.all(
    [...devices].map(async device => {
      const current = initial.some(entry => entry.device === device)
      return { device, snapshot: current ? await observe(device, signal) : null }
    }),
  )
  signal.throwIfAborted()
  // A handoff or roster may have changed while the node was answering.
  const held = heldOnNodes(tasks)
  if (!held) return []
  return snapshots.map(({ device, snapshot }) => {
    const entries = held.filter(entry => entry.device === device)
    const observedAt = snapshot?.observedAt ?? Date.now()
    const masters = new Map<
      string,
      { session_id: string; name: string; task_ids: number[]; workers_active: number | null }
    >()
    const workers: BoundWorker[] = []
    if (snapshot)
      for (const { task, sid, roster, rounds } of entries) {
        const masterSessions = snapshot.sessions.filter(session => session.sid === sid)
        if (masterSessions.length !== 1 || masterSessions[0]?.fork || !task.executor) continue
        const master = masters.get(sid) ?? {
          session_id: sid,
          name: task.executor,
          task_ids: [],
          workers_active: rosterActive(roster, device, snapshot),
        }
        if (master.name !== task.executor) continue
        master.task_ids.push(task.id)
        masters.set(sid, master)
        if (task.status !== 'doing' || !task.assignment || !task.key) continue
        for (const round of rounds) {
          if (
            round.task_id !== task.id ||
            round.assignment_id !== task.assignment.id ||
            round.revision !== task.assignment.revision
          )
            continue
          const matches = snapshot.sessions.filter(session => nodeKey(device, session.sid) === round.worker_sid)
          const worker = matches[0]
          if (matches.length !== 1 || !worker || worker.fork || workerTaskKey(worker.name) !== task.key) continue
          // Workdesk v1 needs a portable ID. Hash the device-scoped key rather than publishing an unscoped SID.
          const session_id = `node:${createHash('sha256').update(round.worker_sid).digest('hex')}`
          workers.push({
            task_id: task.id,
            assignment_id: round.assignment_id,
            revision: round.revision,
            session_id,
            name: worker.name,
            phase: worker.phase,
          })
        }
      }
    const topology = topologyV1(device, observedAt, [...masters.values()])
    const scopedWorkers =
      workers.length <= WORKER_LIMIT && new Set(workers.map(worker => worker.session_id)).size === workers.length
        ? workers
        : []
    const worker_activity = { version: 1, device_id: device, observed_at: observedAt, workers: scopedWorkers }
    return {
      device,
      current: entries.length > 0,
      topology,
      worker_activity:
        Buffer.byteLength(JSON.stringify(worker_activity), 'utf8') <= 16_384
          ? worker_activity
          : { ...worker_activity, workers: [] },
    }
  })
}
