import { readCard } from '../adapters/cards.ts'
import { type BoardDb, openDb } from '../adapters/db.ts'
import { agentGet, snapshot } from '../adapters/herdr.ts'
import { getThread } from '../adapters/work-thread-store.ts'
import { workdeskHandoffTable } from '../adapters/workdesk-store.ts'
import { changeWorkerRoster, type WorkerChange, type WorkerRound } from '../adapters/workdesk-worker-store.ts'
import { isNodeOnly, nodeKey } from '../core/nodes.ts'
import { isMirrored } from '../core/thread-import.ts'
import type { Config } from '../core/types.ts'
import { isOpen } from '../core/work-threads.ts'
import { workdeskConfig } from '../core/workdesk.ts'
import { stableWorkdeskSid, workdeskAgent, workerTaskKey } from '../core/workdesk-topology.ts'

import type { NodeRosterSession } from './workdesk-node-roster.ts'

async function callerSid(): Promise<string> {
  const pane = process.env.HERDR_PANE_ID
  const live = pane ? await agentGet(pane) : null
  if (live && stableWorkdeskSid(live.session)) {
    const claude = process.env.CLAUDE_CODE_SESSION_ID
    if (live.kind === 'claude' && claude === live.session) return live.session
    if (
      live.kind === 'codex' &&
      process.env.CODEX_THREAD_ID === live.session &&
      (!claude || readCard(live.session)?.codexParentClaude === claude)
    )
      return live.session
  }
  throw new Error('Workdesk workers requires the master’s own Claude or Codex session with an exact Herdr SID')
}

function requireHandoff(db: BoardDb, master: string, remote: boolean, workerName?: string): WorkerRound | null {
  const rows = workdeskHandoffTable(db)
    ? db.db
        .query<{ task_id: number; thread_id: string; executor: string }, [string]>(
          'SELECT task_id, thread_id, executor FROM workdesk_handoffs WHERE session_key=? AND thread_id IS NOT NULL',
        )
        .all(master)
    : []
  let open = false
  const key = workerTaskKey(workerName)
  const tasks: typeof rows = []
  for (const row of rows) {
    const thread = getThread(db, row.thread_id)
    if (!thread || !isOpen(thread.status) || thread.assignee?.kind !== 'session' || thread.assignee.key !== master)
      continue
    if (!remote) return null
    if (thread.scope !== 'local' || isMirrored(thread) || thread.assignee.name !== row.executor) continue
    open = true
    if (key && thread.title.startsWith(`${key} `)) tasks.push(row)
  }
  if (!open) throw new Error('Workdesk workers requires a local Workdesk handoff assigned to this master')
  const task = tasks[0]
  if (!task || tasks.length !== 1) return null
  return db.db
    .query<WorkerRound, [number, string, string]>(`
    SELECT task_id, assignment_id, revision FROM workdesk_dialog_bindings
    WHERE task_id=? AND thread_id=? AND executor=?
  `)
    .get(task.task_id, task.thread_id, task.executor)
}

function change(
  master: string,
  edit: WorkerChange,
  remote?: { device: string; claimedSid: string; workerName?: string },
): void {
  const db = openDb({ create: false })
  if (!db) throw new Error('No Workdesk handoff database')
  try {
    if (!remote) requireHandoff(db, master, false)
    changeWorkerRoster(
      db,
      master,
      edit,
      remote && {
        ...remote,
        check: () => requireHandoff(db, master, true, remote.workerName),
      },
    )
  } finally {
    db.close()
  }
}

function checkWorker(master: string, worker: unknown): string {
  if (!stableWorkdeskSid(worker) || worker === master) throw new Error('Give the worker’s exact Herdr SID')
  if (readCard(worker)?.forkOf) throw new Error('A fork cannot be registered as a Workdesk worker')
  return worker
}

export const WORKERS_USAGE = 'board workdesk workers link <SID> | unlink <SID> | complete | incomplete'

function requireTopology(raw: unknown): void {
  if (!workdeskConfig(raw)?.topologyDeviceId) throw new Error('Workdesk topology is not configured on this board')
}

function parseWorkerChange(args: readonly string[]): WorkerChange {
  const [workers, op, worker] = args
  if (workers === 'workers') {
    if (args.length === 2 && (op === 'complete' || op === 'incomplete')) return { op }
    if (args.length === 3 && (op === 'link' || op === 'unlink')) {
      if (!stableWorkdeskSid(worker)) throw new Error('Give the worker’s exact Herdr SID')
      return { op, worker }
    }
  }
  throw new Error(WORKERS_USAGE)
}

type RosterConfig = Pick<Config, 'workdesk' | 'node' | 'nodes' | 'port'>

const forwardsRoster = (cfg: RosterConfig): boolean =>
  (cfg.workdesk === undefined || cfg.workdesk === null || cfg.workdesk === false) && isNodeOnly(cfg)

const workerArgs = (edit: WorkerChange): string[] => ['workers', edit.op, ...('worker' in edit ? [edit.worker] : [])]

async function forwardRoster(cfg: Pick<Config, 'port'>, master: string, edit: WorkerChange): Promise<void> {
  const { callBoard } = await import('../entrypoints/node-call.ts')
  const answer = await callBoard(cfg.port)({
    cmd: 'workdesk',
    argv: workerArgs(edit),
    session: master,
    lane: null,
    files: [],
  })
  if (answer?.state !== 'answered' || answer.code !== 0)
    throw new Error(answer?.state === 'answered' ? answer.err.join('\n') : 'Workdesk roster master is unavailable')
}

export async function workdeskWorkerCommand(args: readonly string[], cfg: RosterConfig): Promise<void> {
  if (args.length === 1 && args[0] === '--help') return console.log(WORKERS_USAGE)
  const parsed = parseWorkerChange(args)
  const remote = forwardsRoster(cfg)
  if (!remote) requireTopology(cfg.workdesk)
  const master = await callerSid()
  if ('worker' in parsed) checkWorker(master, parsed.worker)
  if (remote) await forwardRoster(cfg, master, parsed)
  else {
    if (parsed.op === 'link' && 'worker' in parsed) {
      const matches = (await snapshot()).panes.filter(
        p => p.agent_session?.value === parsed.worker && workdeskAgent(p.agent),
      )
      if (matches.length !== 1) throw new Error('The worker SID does not identify one local Claude or Codex session')
    }
    change(master, parsed)
  }
  console.log(`ok · Workdesk workers · ${parsed.op}`)
}

export async function prepareWorkerLaunch(
  cfg: RosterConfig,
): Promise<(kind: string, sid: string | null) => Promise<void>> {
  const remote = forwardsRoster(cfg)
  if (!remote) requireTopology(cfg.workdesk)
  const master = await callerSid()
  const edit = async (operation: WorkerChange) => {
    if (remote) await forwardRoster(cfg, master, operation)
    else change(master, operation)
  }
  // Until the master confirms coverage again, an in-flight or failed launch can leave the roster incomplete.
  await edit({ op: 'incomplete' })
  return async (kind, sid) => {
    if (!workdeskAgent(kind)) throw new Error('The launched worker does not have a supported Herdr identity')
    const worker = checkWorker(master, sid)
    await edit({ op: 'link', worker })
  }
}

export async function changeNodeWorkerRoster(
  raw: unknown,
  device: string,
  claimedSid: string,
  args: readonly string[],
  snapshotOfNode: () => Promise<NodeRosterSession[] | null>,
): Promise<void> {
  requireTopology(raw)
  if (!stableWorkdeskSid(claimedSid)) throw new Error('Give the master’s exact Herdr SID')
  const edit = parseWorkerChange(args)
  if ('worker' in edit && edit.worker === claimedSid) throw new Error('Give the worker’s exact Herdr SID')
  const sessions = await snapshotOfNode()
  function observed(sid: string) {
    const matches = sessions?.filter(item => item.sid === sid)
    return matches?.length === 1 && !matches[0]?.fork ? matches[0] : undefined
  }
  if (!observed(claimedSid)) throw new Error('The claimed SID is not unique in a fresh Herdr snapshot of this node')
  const worker = edit.op === 'link' && 'worker' in edit ? observed(edit.worker) : undefined
  if (edit.op === 'link' && !worker)
    throw new Error('The worker SID is not unique in a fresh Herdr snapshot of this node')
  const scoped = 'worker' in edit ? { ...edit, worker: nodeKey(device, edit.worker) } : edit
  change(nodeKey(device, claimedSid), scoped, { device, claimedSid, ...(worker && { workerName: worker.name }) })
}
