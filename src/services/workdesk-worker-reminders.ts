import {
  boardEventStore,
  openBoardEventDb,
  type SessionObservation,
  type WorkerReminder,
  type WorkerReminderBinding,
  type WorkerReminderObservation,
} from '../adapters/board-event-store.ts'
import { damageOf, openDb } from '../adapters/db.ts'
import { type HerdrSnapshot, nativeBoardSid } from '../adapters/herdr.ts'
import { entriesOf, getThread } from '../adapters/work-thread-store.ts'
import { workdeskHandoffTable } from '../adapters/workdesk-store.ts'
import { parseNodeKey } from '../core/node-key.ts'
import { isMirrored } from '../core/thread-import.ts'
import type { Item } from '../core/types.ts'
import { isOpen } from '../core/work-threads.ts'
import { object, workdeskConfig } from '../core/workdesk.ts'
import { stableWorkdeskSid, workdeskAgent } from '../core/workdesk-topology.ts'
import { send } from './actions.ts'
import { collect } from './board.ts'
import type { Deps } from './deps.ts'

export const isCanonicalReminderKey = (key: unknown): key is string => typeof key === 'string' && canonicalKey.test(key)

export function ordinaryWorkdeskSession(item: Item): boolean {
  return (
    item.key === item.session && workdeskAgent(item.agent) && !item.fork && !item.call && !item.day && !item.movedTo
  )
}

const canonicalKey = /^[A-Z]{1,12}-[1-9][0-9]{0,15}$/

type MasterCard = { taskId: number; thread: string; key: string | null }

export function workerReminderBindings(
  onlyTask: number | undefined,
  exact: (sid: string) => Pick<Item, 'name'> | undefined,
  device?: string,
): Map<string, WorkerReminderBinding> | null {
  if (damageOf() !== null) return null
  const db = openDb({ create: false })
  if (!db) return null
  const result = new Map<string, WorkerReminderBinding>()
  try {
    if (!workdeskHandoffTable(db) || !db.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'workdesk_workers'").get())
      return result
    const workers = db.db
      .query<{ sid: string; master: string }, []>(
        'SELECT worker_sid AS sid, master_sid AS master FROM workdesk_workers',
      )
      .all()
    const handoffs = db.db.query<{ task_id: number; thread_id: string; executor: string }, [string]>(
      'SELECT task_id, thread_id, executor FROM workdesk_handoffs WHERE session_key = ? AND thread_id IS NOT NULL',
    )
    const cards = new Map<string, MasterCard[]>()
    for (const { sid, master } of workers) {
      if (sid === master) continue
      if (device) {
        const workerKey = parseNodeKey(sid)
        const masterKey = parseNodeKey(master)
        if (
          workerKey?.device !== device ||
          masterKey?.device !== device ||
          !stableWorkdeskSid(workerKey.key) ||
          !stableWorkdeskSid(masterKey.key)
        )
          continue
      } else if (!stableWorkdeskSid(sid) || !stableWorkdeskSid(master)) continue
      const worker = exact(sid)
      if (!worker) continue
      let open = cards.get(master)
      if (!open) {
        open = handoffs.all(master).flatMap(row => {
          const thread = getThread(db, row.thread_id)
          if (
            !thread ||
            !isOpen(thread.status) ||
            (device && (thread.scope !== 'local' || isMirrored(thread))) ||
            thread.assignee?.kind !== 'session' ||
            thread.assignee.key !== master ||
            thread.assignee.name !== row.executor
          )
            return []
          // The original handoff note contains the canonical key even if the thread is renamed.
          const note = entriesOf(db, row.thread_id)[1]
          let key: unknown
          if (note?.type === 'note' && note.author.kind === 'owner') {
            try {
              key = object(JSON.parse(note.text.split('\n\n').at(-1) ?? ''))?.key
            } catch {
              // Older handoffs may lack a canonical key.
            }
          }
          return [
            {
              taskId: row.task_id,
              thread: row.thread_id,
              key: typeof key === 'string' && canonicalKey.test(key) ? key : null,
            },
          ]
        })
        cards.set(master, open)
      }
      // The crew's session name starts with KEY ·. The SID roster establishes who owns
      // the worker; the prefix only narrows that master's confirmed handoffs.
      const prefix = worker.name.match(/^([^ ]+) · \S/u)?.[1]
      const matches =
        prefix && canonicalKey.test(prefix) ? open.filter(card => card.key === prefix) : device ? [] : open
      const [card] = matches
      if (matches.length === 1 && card?.key && (onlyTask === undefined || onlyTask === card.taskId))
        result.set(sid, { sid, master, thread: card.thread, key: card.key })
    }
    return result
  } finally {
    db.close()
  }
}

export function observeWorkerReminders(
  deps: Deps,
  deliver: typeof send,
  store: () => ReturnType<typeof boardEventStore>,
  snapshot: HerdrSnapshot,
  current: readonly SessionObservation[],
  items: readonly Item[],
  canDeliver: boolean,
): Promise<void> | undefined {
  const cfg = workdeskConfig(deps.cfg.workdesk)
  if (!cfg?.topologyDeviceId) return
  const exact = exactItems(items)
  const routes = workerReminderBindings(cfg.onlyTaskId, exact)
  if (!routes) return
  const observations: WorkerReminderObservation[] = []
  for (const route of routes.values()) {
    const item = exact(route.sid)
    if (!item) continue
    const live = current.find(o => o.sid === route.sid && o.pane === item.pane)
    const sleeping = item.sleeping && !snapshot.panes.some(pane => pane.agent_session?.value === route.sid)
    const phase = sleeping ? 'sleeping' : live?.phase
    if (phase === 'running' || phase === 'free' || phase === 'sleeping') observations.push({ ...route, phase })
  }
  const journal = store()
  journal.workerTransitions(observations)
  if (!canDeliver) return
  for (const pending of journal.pendingWorkerReminders()) {
    const { id, sid, master, thread, key } = pending
    const worker = exact(sid)
    if (!worker) continue
    const route = routes.get(sid)
    if (route?.master !== master || route.thread !== thread || route.key !== key) {
      if (journal.reserveWorkerReminder(id)) journal.finishWorkerReminder(id)
      continue
    }
    const target = exact(master)
    const native = current.find(o => o.sid === master && o.phase === 'free' && o.pane === target?.pane)
    if (!target || !native || target.sleeping || !journal.reserveWorkerReminder(id)) continue
    return deliverReserved(deps, deliver, journal, pending, target, native.terminal)
  }
}

function exactItems(items: readonly Item[]) {
  return (sid: string) => {
    const matches = items.filter(item => item.session === sid)
    const [item] = matches
    return matches.length === 1 && item && ordinaryWorkdeskSession(item) ? item : undefined
  }
}

export function workerReminderText(key: string, reason: WorkerReminder['reason']): string {
  const message = reason === 'free' ? 'исполнитель завершил ход' : 'исполнитель перешёл в сон'
  return `[Workdesk] ${key} · ${message}. Проверь состояние карточки.`
}

function deliverReserved(
  deps: Deps,
  deliver: typeof send,
  journal: ReturnType<typeof boardEventStore>,
  pending: WorkerReminder,
  target: Item,
  terminal: string,
): Promise<void> {
  return deliver(deps, target, workerReminderText(pending.key, pending.reason), {
    free: true,
    draft: true,
    boundTerminal: terminal,
  }).then(
    result => journal.finishWorkerReminder(pending.id, !result.ok && !!result.busy),
    () => {
      journal.finishWorkerReminder(pending.id)
      deps.log('Workdesk worker reminder delivery unconfirmed')
    },
  )
}

export function workdeskSleeperReminders(deps: Deps): WorkerReminder[] {
  if (!workdeskConfig(deps.cfg.workdesk)?.topologyDeviceId) return []
  try {
    const db = openBoardEventDb(false)
    try {
      return db ? boardEventStore(db).pendingWorkerReminders() : []
    } finally {
      db?.close()
    }
  } catch {
    deps.log('Workdesk worker reminder journal unavailable')
    return []
  }
}

export function workdeskSleeperTarget(
  deps: Deps,
  pending: WorkerReminder,
  snapshot: HerdrSnapshot,
  items: readonly Item[],
): Item | undefined {
  const target = exactItems(items)(pending.master)
  if (!target?.sleeping || !stableWorkdeskSid(pending.master)) return
  if (snapshot.panes.some(p => p.agent_session?.value === pending.master || (p.pane_id === target.pane && p.agent)))
    return
  if (currentBinding(deps, pending, items)) return target
}

function currentBinding(deps: Deps, pending: WorkerReminder, items: readonly Item[]): boolean {
  const cfg = workdeskConfig(deps.cfg.workdesk)
  if (!cfg?.topologyDeviceId) return false
  const route = workerReminderBindings(cfg.onlyTaskId, exactItems(items))?.get(pending.sid)
  return route?.master === pending.master && route.thread === pending.thread && route.key === pending.key
}

export async function deliverWokenWorkdeskReminder(deps: Deps, pending: WorkerReminder): Promise<void> {
  let fresh: HerdrSnapshot | undefined
  const items = await collect(deps, {
    observed: snapshot => {
      fresh = snapshot
    },
  })
  if (fresh) await deliverScheduledWorkdeskReminder(deps, pending, fresh, items)
}

export async function deliverScheduledWorkdeskReminder(
  deps: Deps,
  pending: WorkerReminder,
  snapshot: HerdrSnapshot,
  items: readonly Item[],
): Promise<void> {
  const native = snapshot.panes.filter(pane => pane.agent_session?.value === pending.master)
  const [pane] = native
  const target = exactItems(items)(pending.master)
  if (
    native.length !== 1 ||
    !pane?.terminal_id ||
    nativeBoardSid(pane) !== pending.master ||
    (pane.agent_status !== 'idle' && pane.agent_status !== 'done') ||
    !target ||
    target.sleeping ||
    target.pane !== pane.pane_id ||
    target.agent !== pane.agent ||
    target.attention === 'ask' ||
    target.attention === 'question' ||
    !currentBinding(deps, pending, items)
  )
    return
  const db = openBoardEventDb(false)
  if (!db) return
  try {
    const journal = boardEventStore(db)
    if (journal.reserveWorkerReminder(pending.id))
      await deliverReserved(deps, send, journal, pending, target, pane.terminal_id)
  } finally {
    db.close()
  }
}
