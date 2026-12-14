import type { StageObservation } from '../adapters/board-event-store.ts'
import { openDb } from '../adapters/db.ts'
import { knobMs } from '../adapters/pacing.ts'
import { supportsTopology, WorkdeskToolError, withWorkdeskMcp } from '../adapters/workdesk-mcp.ts'
import { type WorkdeskMaster, workdeskStore } from '../adapters/workdesk-store.ts'
import { AGY_AGENT, isAgySession } from '../core/agy.ts'
import { parseNodeKey } from '../core/node-key.ts'
import type { Config, Item } from '../core/types.ts'
import { threadsConfig } from '../core/work-threads.ts'
import {
  legacyWorkdeskMaster,
  object,
  projectKey,
  validTaskId,
  type WorkdeskConfig,
  type WorkdeskPayload,
  type WorkdeskProblem,
  type WorkdeskTask,
  workdeskConfig,
  workdeskTask,
} from '../core/workdesk.ts'
import { type BoardObservation, stableWorkdeskSid, type WorkdeskTopology } from '../core/workdesk-topology.ts'
import { sessionsFor } from './sleep.ts'
import { type NodeActivityReader, observeWorkdeskNodeActivity } from './workdesk-node-activity.ts'
import { observeWorkdesk } from './workdesk-topology.ts'

type Options = {
  cfg: Config
  items(): readonly Item[] | null
  nodeItems?(): readonly Item[]
  pairedMaster?(device: string, sid: string): Item | null | undefined
  nodeActivity?(): NodeActivityReader | undefined
  observation?(): BoardObservation | null
  onChange(): void
  log(message: string): void
  streamDriven?(): boolean
  stageTracking?(): boolean
  stages?(rows: StageObservation[]): void
}

// Workdesk expires each worker observation after 30 s, independently of the queue poll.
const NODE_ACTIVITY_REFRESH_MS = 12_000
type PollMode = 'tasks' | 'presence' | 'nodes'

const REQUIRED = ['board_heartbeat', 'list_board_tasks', 'claim_task', 'report_task']
const empty = (): WorkdeskPayload => ({ queue: null, polledAt: null, problem: null })

function masterFor(items: readonly Item[] | null, name: string): WorkdeskMaster | null {
  const matches = sessionsFor(items ?? [], name)
  const item = matches[0]
  if (matches.length !== 1 || !item || (item.agent !== 'claude' && item.agent !== 'codex')) return null
  return masterOf(item, name)
}

function masterOf(item: Item, name: string): WorkdeskMaster {
  const sid = item.session
  return { key: item.key, name, lane: item.category, ...(stableWorkdeskSid(sid) && { sid }) }
}

function routeMaster(
  items: readonly Item[] | null,
  active: WorkdeskConfig,
  task: WorkdeskTask,
  configured: string | undefined,
  savedExecutor?: string,
): WorkdeskMaster | null {
  const canonical = task.projectKey?.toLowerCase()
  const explicit = savedExecutor ?? configured
  if (explicit) return masterFor(items, explicit)
  if (canonical) {
    const matches = (items ?? []).filter(item => item.name.toLowerCase() === `${canonical}-codex-master`)
    if (matches.length > 1) return null
    const item = matches[0]
    if (item?.agent === 'codex') return masterOf(item, item.name)
  }
  return masterFor(items, legacyWorkdeskMaster(task.project) ?? active.fallback)
}

export function createWorkdeskWatcher({
  cfg,
  items,
  nodeItems,
  pairedMaster,
  nodeActivity,
  observation,
  onChange,
  log,
  streamDriven,
  stageTracking,
  stages,
}: Options) {
  let status: WorkdeskPayload | null = null
  let config: WorkdeskConfig | null = null
  let signature = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let nodeTimer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | null = null
  let inFlight: Promise<WorkdeskProblem | null> | null = null
  let lastTasks: Map<number, WorkdeskTask> | null = null
  const publishedNodes = new Set<string>()
  let loggedProblem = false
  let stopped = false

  function publish(next: WorkdeskPayload | null): void {
    status = next
    if (next?.problem && !loggedProblem) log(`Workdesk watcher: ${next.problem}`)
    loggedProblem = !!next?.problem
    onChange()
  }

  async function poll(
    active: WorkdeskConfig,
    signal: AbortSignal,
    mode: PollMode,
    targetId?: number,
  ): Promise<WorkdeskProblem | null> {
    let problem: WorkdeskProblem | null = null
    let queue = status?.queue ?? null
    const polledAt = Date.now()
    try {
      await withWorkdeskMcp(active, signal, async mcp => {
        const tools = await mcp.tools()
        const device =
          active.onlyTaskId === undefined && supportsTopology(tools.get('board_heartbeat'))
            ? active.topologyDeviceId
            : undefined
        const workersSupported = object(object(tools.get('board_heartbeat'))?.properties)?.worker_activity !== undefined
        async function heartbeat(topology: WorkdeskTopology | null = null, workerActivity?: unknown): Promise<boolean> {
          if (!tools.has('board_heartbeat') || signal.aborted) return false
          try {
            const activity = object(workerActivity)
            const result = object(
              await mcp.call('board_heartbeat', {
                ...(topology && { topology }),
                ...(activity && { worker_activity: activity }),
              }),
            )
            const ack = object(result?.topology)
            const workerAck = object(result?.worker_activity)
            if (
              result?.ok !== true ||
              !Number.isSafeInteger(result.received_at) ||
              (topology &&
                (ack?.version !== 1 ||
                  ack.device_id !== topology.device_id ||
                  ack.observed_at !== topology.observed_at ||
                  typeof ack.accepted !== 'boolean')) ||
              (activity &&
                (workerAck?.version !== 1 ||
                  workerAck.device_id !== activity.device_id ||
                  workerAck.observed_at !== activity.observed_at ||
                  typeof workerAck.accepted !== 'boolean'))
            ) {
              problem ??= 'heartbeat'
              return false
            }
            return (!topology || ack?.accepted === true) && (!activity || workerAck?.accepted === true)
          } catch {
            problem ??= 'heartbeat'
            return false
          }
        }

        async function publishTopology(tasks: Map<number, WorkdeskTask> | null): Promise<void> {
          const observeNode = device && tasks && workersSupported ? nodeActivity?.() : undefined
          let topology: WorkdeskTopology | null = null
          if (mode !== 'nodes' && device && tasks) {
            try {
              topology = observeWorkdesk(device, observation?.() ?? null, [...tasks.values()], !!observeNode)
            } catch {}
          }
          if (mode !== 'nodes') await heartbeat(topology)
          if (!device || !tasks || !observeNode || signal.aborted) return
          try {
            const remote = await observeWorkdeskNodeActivity(
              device,
              [...tasks.values()],
              observeNode,
              publishedNodes,
              signal,
            )
            for (const entry of remote) {
              if (await heartbeat(entry.topology, entry.worker_activity)) {
                if (entry.current) publishedNodes.add(entry.device)
                else publishedNodes.delete(entry.device)
              }
            }
          } catch {
            if (!signal.aborted) problem ??= 'heartbeat'
          }
        }
        if (mode !== 'tasks') {
          await publishTopology(lastTasks)
          return
        }
        // Older tools and installations keep the original heartbeat-before-queue path.
        if (!device && !streamDriven?.()) await heartbeat()
        let observedTasks: Map<number, WorkdeskTask> | null = null
        try {
          if (!REQUIRED.every(name => tools.has(name))) {
            problem = 'tools'
            return
          }

          const supportsKey = (tool: string) => object(object(tools.get(tool))?.properties)?.include_key !== undefined
          const listKey = supportsKey('list_board_tasks')
          const claimKey = supportsKey('claim_task')
          let listed: unknown
          const includeStage =
            stageTracking?.() === true &&
            object(object(tools.get('list_board_tasks'))?.properties)?.include_stage_started_at != null
          try {
            listed = object(
              await mcp.call('list_board_tasks', {
                ...(listKey && { include_key: true }),
                ...(includeStage && { include_stage_started_at: true }),
              }),
            )?.tasks
          } catch {
            problem ??= 'list'
            return
          }
          if (!Array.isArray(listed)) {
            problem ??= 'list'
            return
          }
          const scoped: WorkdeskTask[] = []
          const observedStages: StageObservation[] = []
          for (const raw of listed) {
            if (active.onlyTaskId && object(raw)?.id !== active.onlyTaskId) continue
            const task = workdeskTask(raw)
            if (task) {
              scoped.push(task)
              const body = object(raw)
              if (
                task.status !== 'queued' &&
                task.assignment &&
                typeof body?.stage === 'string' &&
                validTaskId(body.stage_started_at)
              ) {
                observedStages.push({
                  taskId: task.id,
                  assignmentId: task.assignment.id,
                  revision: task.assignment.revision,
                  stage: body.stage,
                  startedAt: body.stage_started_at,
                })
              }
            } else problem ??= 'list'
          }
          const byId = new Map(scoped.map(task => [task.id, task]))
          const tasks = [...byId.values()]
          if (problem !== 'list' && byId.size === scoped.length) {
            if (device) observedTasks = byId
            signal.throwIfAborted()
            if (includeStage) stages?.(observedStages)
          }
          const eligible = new Set(
            tasks.filter(task => task.status === 'queued' && task.executor === null).map(task => task.id),
          )
          queue = eligible.size
          const threadsOn = threadsConfig(cfg.threads)
          if (!threadsOn) {
            problem ??= 'threads'
            return
          }
          signal.throwIfAborted()

          try {
            const db = openDb()
            if (!db) throw new Error('Workdesk store unavailable')
            try {
              const store = workdeskStore(db)
              store.release(active.onlyTaskId, Date.now())
              for (const task of tasks) {
                if (targetId !== undefined && task.id !== targetId) continue
                signal.throwIfAborted()
                if (!threadsConfig(cfg.threads)) {
                  problem ??= 'threads'
                  return
                }
                const saved = store.find(task.id)
                const resumed = saved && task.executor === saved.executor
                if (saved?.thread_id || (!eligible.has(task.id) && !resumed)) continue

                const canonical = task.projectKey?.toLowerCase()
                const configured =
                  active.masters.get(projectKey(task.project)) ??
                  (canonical ? active.masters.get(canonical) : undefined)
                const qualified = configured ? parseNodeKey(configured) : null
                const pair = qualified && isAgySession(qualified.key) ? qualified : null
                const paired = () =>
                  pair && active.routeNodeMasters ? pairedMaster?.(pair.device, pair.key) : undefined
                const exactAgy = (item: Item | null | undefined): WorkdeskMaster | null => {
                  if (
                    !pair ||
                    !item ||
                    item.key !== configured ||
                    item.device !== pair.device ||
                    item.session !== pair.key ||
                    item.agent !== AGY_AGENT ||
                    item.projectMasterOffline
                  )
                    return null
                  return { ...masterOf(item, saved?.executor ?? item.name), agy: true }
                }

                const peer = paired()
                if (peer === null || (saved && pair && saved.session_key !== configured)) {
                  problem ??= 'master'
                  continue
                }
                const local = items()
                const candidates = active.routeNodeMasters && local ? [...local, ...(nodeItems?.() ?? [])] : local
                const master =
                  exactAgy(peer) ??
                  (saved?.agy ? null : routeMaster(candidates, active, task, configured, saved?.executor))
                if (
                  !master ||
                  (pair && master.key.toLowerCase() !== configured?.toLowerCase()) ||
                  (saved && (master.key !== saved.session_key || !!master.agy !== !!saved.agy))
                ) {
                  problem ??= 'master'
                  continue
                }
                if (master.agy && resumed && task.status !== 'queued' && task.device !== pair?.device) {
                  problem ??= 'master'
                  continue
                }
                if (!store.reserve(task.id, master)) continue
                let claimed: ReturnType<typeof workdeskTask>
                try {
                  // The list proves an earlier claim committed even when its reply was lost.
                  claimed =
                    master.agy && resumed && task.status !== 'queued'
                      ? task
                      : workdeskTask(
                          await mcp.call('claim_task', {
                            task_id: task.id,
                            executor: master.name,
                            ...(master.agy && { device: pair?.device }),
                            ...(claimKey && { include_key: true }),
                          }),
                        )
                } catch (err) {
                  problem ??= err instanceof WorkdeskToolError && err.conflict ? 'conflict' : 'claim'
                  if (err instanceof WorkdeskToolError && err.conflict) eligible.delete(task.id)
                  continue
                }
                signal.throwIfAborted()
                const handoffThreads = threadsConfig(cfg.threads)
                if (!handoffThreads) {
                  problem ??= 'threads'
                  return
                }
                if (
                  !claimed ||
                  claimed.id !== task.id ||
                  (task.assignment && claimed.assignment?.id !== task.assignment.id) ||
                  (task.key && claimed.key && claimed.key !== task.key) ||
                  claimed.executor !== master.name ||
                  (master.agy && claimed.device !== pair?.device) ||
                  claimed.status === 'queued'
                ) {
                  problem ??= 'claim'
                  continue
                }
                eligible.delete(task.id)
                if (master.agy && !exactAgy(paired())) {
                  problem ??= 'master'
                  continue
                }
                store.handoff(
                  claimed.key || !task.key ? claimed : { ...claimed, key: task.key, url: task.url },
                  master,
                  Date.now(),
                  handoffThreads,
                  active.verifyProjects,
                )
                observedTasks?.set(claimed.id, claimed)
              }
              store.release(active.onlyTaskId, Date.now())
            } finally {
              db.close()
            }
          } catch {
            problem ??= 'handoff'
            observedTasks = null
          } finally {
            queue = eligible.size
          }
        } finally {
          // A topology failure never gates the preceding claim or thread. Fall back to presence
          // without replacing the device snapshot when any source is partial.
          lastTasks = observedTasks
          if (device && !streamDriven?.())
            await publishTopology(threadsConfig(cfg.threads) && !signal.aborted ? observedTasks : null)
        }
      })
    } catch {
      problem ??= 'connection'
    } finally {
      if (!signal.aborted && mode === 'tasks') publish({ queue, polledAt, problem })
    }
    return problem
  }

  function start(active: WorkdeskConfig, mode: PollMode, parent?: AbortSignal, targetId?: number) {
    const controller = new AbortController()
    current = controller
    const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
    inFlight = poll(active, signal, mode, targetId).finally(() => {
      inFlight = null
      current = null
      armNode()
    })
    return inFlight
  }

  function armNode(): void {
    const active = config
    const refresh = knobMs('BOARD_TEST_WORKDESK_NODE_REFRESH_MS', NODE_ACTIVITY_REFRESH_MS)
    if (!active || stopped || !lastTasks || !publishedNodes.size || active.intervalSec * 1000 <= refresh) {
      clearTimeout(nodeTimer)
      nodeTimer = undefined
      return
    }
    if (nodeTimer) return
    const scheduled = setTimeout(async () => {
      // Retain this timer's ownership while another poll finishes; ordinary events must not push the node refresh back.
      while (inFlight && nodeTimer === scheduled) await inFlight
      if (nodeTimer !== scheduled || config !== active || stopped) return
      nodeTimer = undefined
      await start(active, 'nodes')
    }, refresh)
    nodeTimer = scheduled
  }

  function arm(delay: number): void {
    clearTimeout(timer)
    if (!config || stopped) return
    timer = setTimeout(() => {
      if (!config || stopped) return
      if (inFlight) {
        void inFlight.finally(() => arm(0))
        return
      }
      const active = config
      const started = Date.now()
      void start(active, streamDriven?.() === true ? 'presence' : 'tasks').finally(() =>
        arm(config !== active ? 0 : Math.max(0, active.intervalSec * 1000 - (Date.now() - started))),
      )
    }, delay)
  }

  return {
    view: () => status,
    async reconcile(signal: AbortSignal, targetId?: number): Promise<void> {
      while (inFlight) await inFlight
      signal.throwIfAborted()
      if (!config || stopped) throw new Error('Workdesk watcher unavailable')
      const problem = await start(config, 'tasks', signal, targetId)
      // A queued card with no local master remains in Workdesk for the next fallback scan.
      // A snapshot is still usable by the v2 relay and other assignments.
      if (
        problem &&
        problem !== 'heartbeat' &&
        problem !== 'conflict' &&
        !(targetId === undefined && problem === 'master')
      )
        throw new Error(`Workdesk reconciliation: ${problem}`)
    },
    configChanged(): void {
      const next = JSON.stringify(cfg.workdesk ?? null)
      if (signature === next) return
      signature = next
      current?.abort()
      lastTasks = null
      publishedNodes.clear()
      clearTimeout(nodeTimer)
      nodeTimer = undefined
      config = workdeskConfig(cfg.workdesk)
      if (config) publish(empty())
      else if (cfg.workdesk == null || cfg.workdesk === false) {
        if (status) publish(null)
      } else publish({ ...empty(), problem: 'config' })
      arm(0)
    },
    async stop(): Promise<void> {
      stopped = true
      clearTimeout(timer)
      clearTimeout(nodeTimer)
      nodeTimer = undefined
      current?.abort()
      await inFlight
    },
  }
}
