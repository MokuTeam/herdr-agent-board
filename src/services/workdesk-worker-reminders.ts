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

function bindings(onlyTask: number | undefined): Map<string, WorkerReminderBinding> | null {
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
    const cards = new Map<string, Omit<WorkerReminderBinding, 'sid'> | null>()
    for (const { sid, master } of workers) {
      if (!stableWorkdeskSid(sid) || !stableWorkdeskSid(master) || sid === master) continue
      if (!cards.has(master)) {
        const open = handoffs.all(master).filter(row => {
          const thread = getThread(db, row.thread_id)
          return (
            thread &&
            isOpen(thread.status) &&
            thread.assignee?.kind === 'session' &&
            thread.assignee.key === master &&
            thread.assignee.name === row.executor
          )
        })
        const [card] = open
        let key: unknown
        if (open.length === 1 && card && (onlyTask === undefined || onlyTask === card.task_id)) {
          // The original handoff note contains the canonical key even if the thread is renamed.
          const first = entriesOf(db, card.thread_id)[1]
          if (first?.type === 'note' && first.author.kind === 'owner') {
            try {
              key = object(JSON.parse(first.text.split('\n\n').at(-1) ?? ''))?.key
            } catch {
              // Older handoffs may lack a canonical key.
            }
          }
        }
        cards.set(
          master,
          card && typeof key === 'string' && /^[A-Z]{1,12}-[1-9][0-9]{0,15}$/.test(key)
            ? { master, thread: card.thread_id, key }
            : null,
        )
      }
      const card = cards.get(master)
      if (card) result.set(sid, { sid, ...card })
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
  const routes = bindings(cfg.onlyTaskId)
  if (!routes) return
  const exact = (sid: string) => {
    const matches = items.filter(item => item.session === sid)
    const [item] = matches
    return matches.length === 1 && item && ordinary(item) ? item : undefined
  }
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
    const route = routes.get(sid)
    if (route?.master !== master || route.thread !== thread || route.key !== key) {
      if (journal.reserveWorkerReminder(id)) journal.finishWorkerReminder(id)
      continue
    }
    const worker = exact(sid)
    const target = exact(master)
    const native = current.find(o => o.sid === master && o.phase === 'free' && o.pane === target?.pane)
    if (!worker || !target || !native || target.sleeping || !journal.reserveWorkerReminder(id)) continue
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
