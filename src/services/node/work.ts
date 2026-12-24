// What a restart of a node's board would cut (#1398): everything that runs inside its process. An
// update (services/node/update.ts) waits for it: a session start, a MokuPilot call and a session
// move are waited for by the master (the node answers `working`), a message on its way into a
// session is waited for here, right before the code changes. From then on nothing new starts: a
// request for it is answered `restarting` before anything is typed, and the master sends it again.
// Only a node installs this (server/app.ts); no other board asks it anything.
import { knobMs, pause } from '../../adapters/pacing.ts'
import { t } from '../../core/lang.ts'

export type Work = 'start' | 'delivery' | 'call' | 'move'

/** The messages on their way are waited for this long; longer, the update waits for the master's next try. */
const DRAIN_MS = 60_000
/** A board still up this long after it closed for an update takes work again (a guard that never restarted it). */
const REOPEN_MS = 5 * 60_000

/** The POSTs whose work runs in this process, by what a restart would cut of them. */
const POSTS: readonly [RegExp, Work][] = [
  [/^\/api\/(launch|node\/launch)(\/|$)/, 'start'],
  [/^\/api\/(move|node\/move|node\/handover|session\/[^/]+\/switch)(\/|$)/, 'move'],
  [/^\/api\/(node\/pilot-call\/start$|mokupilot\/node-call\/(open$|[^/]+\/runs$))/, 'call'],
  [/^\/api\/(session\/|upload$|secret\/|node\/telegram$|nodes\/telegram$)/, 'delivery'],
]

export function workOf(method: string, path: string): Work | null {
  if (method !== 'POST' && method !== 'PUT') return null
  return POSTS.find(([re]) => re.test(path))?.[1] ?? null
}

export interface WorkGate {
  /** A request run as the work it is; answered `restarting` without being run once the board closed for an update. */
  request(method: string, path: string, run: () => Promise<Response>): Promise<Response>
  /** Work that goes on without a request: asked whether some is under way. */
  source(kind: Work, busy: () => boolean): void
  /** What would hold an update before it starts: a start, a call, a move, or a message that did not end. */
  working(): Work | null
  /**
   * Nothing new from here on; the messages on their way are waited for. Null: nothing is under way,
   * the code may change. Else what still is; the caller opens the board again.
   */
  close(): Promise<Work | null>
  open(): void
}

export function createWorkGate(hooks: { closed?(): void; opened?(): void } = {}): WorkGate {
  const requests = new Set<{ kind: Work }>()
  const sources: { kind: Work; busy: () => boolean }[] = []
  let closed = false
  /** A message was still on its way when the last wait for it ended. */
  let stuck = false
  let reopen: ReturnType<typeof setTimeout> | undefined
  const busy = (kind: Work): boolean =>
    [...requests].some(r => r.kind === kind) || sources.some(s => s.kind === kind && s.busy())
  const long = (): Work | null => (['start', 'call', 'move'] as const).find(busy) ?? null
  const open = (): void => {
    clearTimeout(reopen)
    if (!closed) return
    closed = false
    hooks.opened?.()
  }
  return {
    async request(method, path, run) {
      const kind = workOf(method, path)
      if (!kind) return run()
      if (closed)
        return Response.json(
          { ok: false, busy: true, code: 'restarting', error: t('node.restarting') },
          { status: 409 },
        )
      const mine = { kind }
      requests.add(mine)
      try {
        return await run()
      } finally {
        requests.delete(mine)
      }
    },
    source(kind, is) {
      sources.push({ kind, busy: is })
    },
    working() {
      const found = long()
      if (found) return found
      if (stuck && busy('delivery')) return 'delivery'
      stuck = false
      return null
    },
    async close() {
      closed = true
      hooks.closed?.()
      reopen = setTimeout(open, REOPEN_MS)
      reopen.unref?.()
      for (const until = Date.now() + knobMs('BOARD_NODE_DRAIN_MS', DRAIN_MS); ; await pause(100)) {
        const found = long()
        if (found) return found
        stuck = busy('delivery') && Date.now() >= until
        if (stuck) return 'delivery'
        if (!busy('delivery')) return null
      }
    },
    open,
  }
}
