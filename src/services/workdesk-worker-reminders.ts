import type {
  boardEventStore,
  SessionObservation,
  WorkerReminderBinding,
  WorkerReminderObservation,
} from '../adapters/board-event-store.ts'
import { damageOf, openDb } from '../adapters/db.ts'
import type { HerdrSnapshot } from '../adapters/herdr.ts'
import { entriesOf, getThread } from '../adapters/work-thread-store.ts'
import { workdeskHandoffTable } from '../adapters/workdesk-store.ts'
import type { Item } from '../core/types.ts'
import { isOpen } from '../core/work-threads.ts'
import { object, workdeskConfig } from '../core/workdesk.ts'
import { stableWorkdeskSid, workdeskAgent } from '../core/workdesk-topology.ts'
import type { send } from './actions.ts'
import type { Deps } from './deps.ts'

function ordinary(item: Item): boolean {
  return item.key === item.session && workdeskAgent(item.agent) && !item.fork && !item.call && !item.day
}

const canonicalKey = /^[A-Z]{1,12}-[1-9][0-9]{0,15}$/

type MasterCard = { taskId: number; thread: string; key: string | null }

function bindings(
  onlyTask: number | undefined,
  exact: (sid: string) => Item | undefined,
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
      if (!stableWorkdeskSid(sid) || !stableWorkdeskSid(master) || sid === master) continue
      const worker = exact(sid)
      if (!worker) continue
      let open = cards.get(master)
      if (!open) {
        open = handoffs.all(master).flatMap(row => {
          const thread = getThread(db, row.thread_id)
          if (
            !thread ||
            !isOpen(thread.status) ||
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
      const matches = prefix && canonicalKey.test(prefix) ? open.filter(card => card.key === prefix) : open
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
  const exact = (sid: string) => {
    const matches = items.filter(item => item.session === sid)
    const [item] = matches
    return matches.length === 1 && item && ordinary(item) ? item : undefined
  }
  const routes = bindings(cfg.onlyTaskId, exact)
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
    const { id, sid, master, thread, key, reason } = pending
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
    const message = reason === 'free' ? 'исполнитель завершил ход' : 'исполнитель перешёл в сон'
    return deliver(deps, target, `[Workdesk] ${key} · ${message}. Проверь состояние карточки.`, {
      free: true,
      draft: true,
      boundTerminal: native.terminal,
    }).then(
      result => journal.finishWorkerReminder(id, !result.ok && !!result.busy),
      () => {
        journal.finishWorkerReminder(id)
        deps.log('Workdesk worker reminder delivery unconfirmed')
      },
    )
  }
}
