import { boardEventStore, openBoardEventDb } from '../adapters/board-event-store.ts'
import { readCard } from '../adapters/cards.ts'
import { openDb } from '../adapters/db.ts'
import { type HerdrSnapshot, nativeBoardSid } from '../adapters/herdr.ts'
import { peekAgySleepers, peekWakeSessions, wakeCodexFile } from '../adapters/wake-files.ts'
import { parseNodeKey } from '../core/node-key.ts'
import { nodeConfig, nodeKey } from '../core/nodes.ts'
import type { Item } from '../core/types.ts'
import { object, workdeskConfig } from '../core/workdesk.ts'
import { WORKDESK_NODE_REMINDER } from '../core/workdesk-node-reminder.ts'
import { stableWorkdeskSid } from '../core/workdesk-topology.ts'
import { send, wake } from './actions.ts'
import { collect } from './board.ts'
import type { Deps } from './deps.ts'
import type { Link } from './nodes/link.ts'
import {
  isCanonicalReminderKey,
  ordinaryWorkdeskSession,
  workerReminderBindings,
  workerReminderText,
} from './workdesk-worker-reminders.ts'

type Session = { sid: string; name: string; phase: 'running' | 'free' | 'sleeping' }
type NodeLink = (device: string) => Pick<Link, 'fetch'> | null

async function localSessions(deps: Deps): Promise<{ item: Item; session: Session; terminal?: string }[]> {
  let snapshot: HerdrSnapshot | undefined
  const items = await collect(deps, {
    observed: fresh => {
      snapshot = fresh
    },
  })
  const panes = snapshot?.panes ?? []
  const tabs = new Map(snapshot?.tabs.map(tab => [tab.tab_id, tab.label]))
  const claudeSleepers = Object.values(peekWakeSessions())
  const codexSleepers = peekAgySleepers(wakeCodexFile())
  return items.flatMap<{ item: Item; session: Session; terminal?: string }>(item => {
    const sid = item.session
    if (!stableWorkdeskSid(sid) || !ordinaryWorkdeskSession(item)) return []
    const native = panes.filter(pane => pane.agent_session?.value === sid)
    const [pane] = native
    if (item.sleeping) {
      // Only a sleeper recorded by this node. An absent native pane alone does not establish sleep.
      const saved =
        item.agent === 'codex'
          ? Number(codexSleepers[sid]?.session === sid)
          : claudeSleepers.filter(entry => entry.session === sid && entry.slept_at).length
      if (saved === 1 && native.length === 0 && !panes.some(p => p.pane_id === item.pane && p.agent))
        return [{ item, session: { sid, name: item.name, phase: 'sleeping' } }]
      return []
    }
    if (
      native.length !== 1 ||
      !pane?.terminal_id ||
      nativeBoardSid(pane) !== sid ||
      pane.pane_id !== item.pane ||
      pane.agent !== item.agent
    )
      return []
    const phase =
      pane.agent_status === 'working'
        ? 'running'
        : (pane.agent_status === 'idle' || pane.agent_status === 'done') &&
            item.attention !== 'ask' &&
            item.attention !== 'question'
          ? 'free'
          : null
    const name =
      readCard(sid)?.name ||
      (pane.tab_id && tabs.get(pane.tab_id)) ||
      pane.label ||
      pane.terminal_title_stripped ||
      item.name
    return phase ? [{ item, terminal: pane.terminal_id, session: { sid, name, phase } }] : []
  })
}

/** Only the authenticated master door exposes the live node's observation and fixed reminder. */
export function workdeskNodeReminderDoor(deps: Deps) {
  const running = new Set<string>()
  return async (raw: unknown): Promise<unknown> => {
    const body = object(raw)
    const device = nodeConfig(deps.cfg.node)?.id
    if (!device || !body || body.device !== device) return { state: 'refused' }
    if (body.op === 'observe') {
      const observedAt = Date.now()
      const sessions = (await localSessions(deps)).map(row => row.session)
      return { device, observedAt, sessions }
    }
    const scoped = typeof body.master === 'string' ? parseNodeKey(body.master) : null
    const worker = typeof body.worker === 'string' ? parseNodeKey(body.worker) : null
    const key = body.key
    const reason = body.reason
    if (
      (body.op !== 'wake' && body.op !== 'deliver') ||
      scoped?.device !== device ||
      worker?.device !== device ||
      scoped.key === worker.key ||
      !stableWorkdeskSid(scoped.key) ||
      !stableWorkdeskSid(worker.key) ||
      !isCanonicalReminderKey(key) ||
      (reason !== 'free' && reason !== 'sleeping')
    )
      return { state: 'refused' }
    const sid = scoped.key
    if (running.has(sid)) return { state: 'retry' }
    running.add(sid)
    try {
      const exact = async () => {
        const rows = await localSessions(deps)
        const workers = rows.filter(row => row.session.sid === worker.key)
        if (workers.length !== 1 || workers[0]?.session.name.match(/^([^ ]+) · \S/u)?.[1] !== key) return
        const matches = rows.filter(row => row.session.sid === sid)
        return matches.length === 1 ? matches[0] : undefined
      }
      const target = await exact()
      if (nodeConfig(deps.cfg.node)?.id !== device) return { state: 'refused' }
      if (body.op === 'wake') {
        if (target?.session.phase === 'free') return { state: 'awake' }
        if (target?.session.phase !== 'sleeping') return { state: 'retry' }
        const result = await wake(deps, target.item, { exactSid: true }).finally(() => deps.wake.forget())
        if (!result.ok || nodeConfig(deps.cfg.node)?.id !== device) return { state: 'retry' }
        // The wake reply's pane is not identity evidence.
        const resumed = await exact()
        return { state: resumed?.terminal && resumed.session.phase === 'free' ? 'awake' : 'retry' }
      }
      if (!target?.terminal || target.session.phase !== 'free') return { state: 'retry' }
      const result = await send(deps, target.item, workerReminderText(key, reason), {
        boundTerminal: target.terminal,
        free: true,
        draft: true,
      })
      return { state: result.ok ? 'sent' : result.busy ? 'retry' : 'unknown' }
    } finally {
      running.delete(sid)
    }
  }
}

function scopedDevices(): string[] {
  const db = openDb({ create: false })
  try {
    if (!db?.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'workdesk_workers'").get()) return []
    const rows = db.db
      .query<{ master_sid: string; worker_sid: string }, []>(
        "SELECT master_sid, worker_sid FROM workdesk_workers WHERE master_sid LIKE '@%'",
      )
      .all()
    const devices = rows.flatMap(row => {
      const master = parseNodeKey(row.master_sid)
      const worker = parseNodeKey(row.worker_sid)
      return master &&
        worker?.device === master.device &&
        stableWorkdeskSid(master.key) &&
        stableWorkdeskSid(worker.key)
        ? [master.device]
        : []
    })
    return [...new Set(devices)]
  } finally {
    db?.close()
  }
}

async function callNode(
  link: Pick<Link, 'fetch'>,
  body: object,
  timeout: number,
): Promise<Record<string, unknown> | null> {
  const response = await link.fetch(WORKDESK_NODE_REMINDER, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) {
    await response.body?.cancel()
    return null
  }
  return object(await response.json())
}

export async function passScopedWorkdeskReminders(deps: Deps, linkFor: NodeLink, active: () => boolean): Promise<void> {
  const config = workdeskConfig(deps.cfg.workdesk)
  if (!config?.topologyDeviceId) return
  const observations = await Promise.allSettled(
    scopedDevices().map(async device => {
      const link = linkFor(device)
      if (!link || device === config.topologyDeviceId) return
      const received = await callNode(link, { op: 'observe', device }, 5_000)
      if (
        !active() ||
        linkFor(device) !== link ||
        !received ||
        received.device !== device ||
        typeof received.observedAt !== 'number' ||
        !Number.isSafeInteger(received.observedAt) ||
        Math.abs(Date.now() - received.observedAt) > 15_000 ||
        !Array.isArray(received.sessions)
      )
        return
      const sessions = new Map<string, Session | null>()
      for (const raw of received.sessions) {
        const row = object(raw)
        const phase = row?.phase
        if (
          !row ||
          !stableWorkdeskSid(row.sid) ||
          typeof row.name !== 'string' ||
          (phase !== 'running' && phase !== 'free' && phase !== 'sleeping')
        )
          return
        const key = nodeKey(device, row.sid)
        sessions.set(key, sessions.has(key) ? null : { sid: row.sid, name: row.name, phase })
      }
      const latest = workdeskConfig(deps.cfg.workdesk)
      if (!latest?.topologyDeviceId || latest.topologyDeviceId === device) return
      const routes = workerReminderBindings(latest.onlyTaskId, sid => sessions.get(sid) ?? undefined, device)
      if (!routes?.size) return
      const db = openBoardEventDb()
      if (!db) return
      try {
        const journal = boardEventStore(db)
        journal.workerTransitions(
          [...routes.values()].flatMap(route => {
            const worker = sessions.get(route.sid)
            return worker ? [{ ...route, phase: worker.phase }] : []
          }),
        )
        for (const pending of journal.pendingWorkerReminders()) {
          const route = routes.get(pending.sid)
          const target = sessions.get(pending.master)
          if (
            !route ||
            route.master !== pending.master ||
            route.thread !== pending.thread ||
            route.key !== pending.key ||
            (target?.phase !== 'free' && target?.phase !== 'sleeping')
          )
            continue
          if (!active() || linkFor(device) !== link) return
          const address = {
            device,
            master: pending.master,
            worker: pending.sid,
            key: pending.key,
            reason: pending.reason,
          }
          if (target.phase === 'sleeping') {
            // A separate pass after resume revalidates the open handoff before any delivery attempt.
            await callNode(link, { ...address, op: 'wake' }, 240_000)
            return
          }
          if (!journal.reserveWorkerReminder(pending.id)) return
          // At-most-once across restart. Only the authenticated node's explicit pre-prompt refusal can release the reservation.
          let retry = false
          try {
            const result = await callNode(link, { ...address, op: 'deliver' }, 35_000)
            retry = result?.state === 'retry'
            if (!retry && result?.state !== 'sent') deps.log('Workdesk node reminder delivery unconfirmed')
          } finally {
            journal.finishWorkerReminder(pending.id, retry)
          }
          // The next pass re-observes the node after wake or delivery.
          return
        }
      } finally {
        db.close()
      }
    }),
  )
  if (observations.some(result => result.status === 'rejected')) deps.log('Workdesk node reminder request failed')
}
