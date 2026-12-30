// Node-side Telegram delivery (#701): served only on the node's master door (server/routes/node.ts).
// Delegates to the node's own wake process (`POST /route`) when wake is up so wake's session file,
// locks, and profile state stay consistent; falls back to direct local delivery via herdr when wake
// is off or unreachable.
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { readCard } from '../../adapters/cards.ts'
import { isRecord } from '../../adapters/json-store.ts'
import type { StartGate } from '../../adapters/start-gate.ts'
import { peekWakeSessions } from '../../adapters/wake-files.ts'
import { cliWakeHerdr, type WakeHerdr } from '../../adapters/wake-herdr.ts'
import { blocked, scope, unavailable } from '../../core/agent-policy.ts'
import { nodeConfig } from '../../core/nodes.ts'
import type { ProfileSet } from '../../core/profiles.ts'
import { waitWords } from '../../core/start-gate.ts'
import type { Config } from '../../core/types.ts'
import { wakeConfig } from '../../core/wake/config.ts'
import {
  ambiguousDeliveryNote,
  isRouteResult,
  nodeWakeTimeoutMs,
  parseRouteItemsBody,
  sharedKeyResult,
} from '../../core/wake/node-route.ts'
import { resolveAll } from '../../core/wake/route.ts'
import type { WakeSessions } from '../../core/wake/sessions.ts'
import { type Follow, followFiles } from '../wake/follow.ts'
import { type Timing, wakeClaudeEntry } from '../wake/pane-ops.ts'
import { defaultTabOps, type TabOps } from '../wake/tabs.ts'
import { deliverTarget, routeSnapshot } from '../wake/telegram.ts'
import type { Answer } from './bundle.ts'

export interface NodeTelegram {
  route(body: unknown): Promise<Answer>
}

export interface NodeTelegramDeps {
  cfg: Config
  profiles(): ProfileSet
  herdr?: WakeHerdr
  readSessions?: () => WakeSessions
  tabs?: TabOps
  follow?: Follow
  machine?: string
  platform?: string
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  askWake?: boolean
  wakeTimeoutMs?: number
  /** The board's start gate (#1207): a wake of its own here waits its turn there, as wake's do. */
  startGate?: StartGate
  log(text: string): void
  refresh?(): void
  sleep?(ms: number): Promise<void>
  now?(): number
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const isTimeoutError = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false
  const name = (err as { name?: unknown }).name
  return name === 'TimeoutError' || name === 'AbortError'
}

export function createNodeTelegram(deps: NodeTelegramDeps): NodeTelegram {
  const herdr = deps.herdr ?? cliWakeHerdr
  const readSessions = deps.readSessions ?? (() => peekWakeSessions())
  const tabs = deps.tabs ?? defaultTabOps(path => existsSync(path))
  const follow = deps.follow ?? followFiles
  const machine = deps.machine ?? (process.env.COMPUTERNAME || hostname())
  const platform = deps.platform ?? process.platform
  const fetchFn = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init))
  const timing: Timing = {
    log: text => deps.log(text),
    ...(deps.sleep && { sleep: deps.sleep }),
    ...(deps.now && { now: deps.now }),
  }

  return {
    async route(body) {
      const parsed = parseRouteItemsBody(body)
      if (!parsed) return { status: 400, body: { ok: false, error: 'body' } }
      const { items, liveOnly } = parsed
      const first = items[0]
      if (!first) return { status: 200, body: { matched: true, result: { ok: true } } }

      const wake = wakeConfig(deps.cfg.wake)
      if (wake.enabled && deps.askWake !== false) {
        const signal = AbortSignal.timeout(deps.wakeTimeoutMs ?? nodeWakeTimeoutMs(wake.wakeTimeoutSec))
        try {
          const res = await fetchFn(`http://127.0.0.1:${wake.port}/route`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items, ...(liveOnly && { liveOnly: true }) }),
            signal,
          })
          if (res.status === 503) return { status: 200, body: { matched: true, result: { retry: 15 } } }
          if (res.ok) {
            const ans: unknown = await res.json().catch(() => null)
            if (isRecord(ans) && ans.matched === false) return { status: 200, body: { matched: false } }
            if (isRecord(ans) && ans.matched === true && isRouteResult(ans.result)) {
              if ('ok' in ans.result) deps.refresh?.()
              return { status: 200, body: { matched: true, result: ans.result } }
            }
          }
        } catch (err) {
          if (signal.aborted || isTimeoutError(err)) {
            deps.log(`node telegram wake /route timed out (${messageOf(err)}); not falling back to avoid duplicate`)
            const label = nodeConfig(deps.cfg.node)?.id ?? machine
            return { status: 200, body: { matched: true, result: { skip: true, note: ambiguousDeliveryNote(label) } } }
          }
        }
      }

      // Fallback when wake is off or unreachable: route directly via local herdr and wake-sessions.json.
      try {
        const snap = await herdr.snapshot()
        const sessions = readSessions()
        const { target, shared } = resolveAll([first, ...items.slice(1)], routeSnapshot(snap), sessions, machine)
        if (shared.length)
          return { status: 200, body: { matched: true, result: sharedKeyResult(first.topic ?? first.key, shared) } }
        if (!target || (liveOnly && target.session)) return { status: 200, body: { matched: false } }

        if (deps.cfg.codexOnly && target.session) {
          const kept = sessions[target.pane]
          const profile = deps.profiles().list.find(p => p.closed && p.dir === kept?.profileDir)
          if (
            blocked(scope(deps.cfg), 'claude', {
              profile: profile?.id,
              closed: profile?.closed,
              category: kept && readCard(kept.session)?.category,
            })
          )
            return { status: 200, body: { matched: true, result: { retry: 300, note: unavailable } } }
        }
        const gate = deps.startGate
        // Whether the delivery waited for its turn: wake's file is read again then, as it may have
        // changed meanwhile.
        let waited = false
        const result = await deliverTarget(target, items, {
          codexOnly: () => scope(deps.cfg),
          herdr,
          timing,
          log: deps.log,
          ...(gate && {
            turn: t =>
              gate.take({
                kind: 'wake',
                name: sessions[t.pane]?.name || t.pane,
                ...(t.session && { session: t.session }),
                onWait: w => {
                  waited = true
                  deps.log(`node telegram: the wake in ${t.pane} ${waitWords(w)}`)
                },
              }),
          }),
          wakePane: async t => {
            const kept = sessions[t.pane]
            const now = waited ? readSessions() : sessions
            // Gone from wake's file while it waited (moved to another device, #681): not woken here any
            // more; tried again, the message is routed anew.
            if (kept && !Object.values(now).some(e => e.session === kept.session))
              return { ok: false, why: 'busy', error: `${kept.session} is not kept here any more` }
            return wakeClaudeEntry(t.pane, now[t.pane] ?? kept, t.session ?? '', {
              herdr,
              profiles: deps.profiles(),
              tabs,
              follow,
              timeoutMs: wake.wakeTimeoutSec * 1000,
              resumeLarge: wake.resumeLarge,
              platform,
              timing,
              reuseLive: true,
              onAwake: async (pane, wasFreed) => {
                if (!wasFreed) await herdr.rename(pane, null).catch(() => {})
              },
            })
          },
        })
        if ('ok' in result) deps.refresh?.()
        return { status: 200, body: { matched: true, result } }
      } catch (err) {
        deps.log(`node telegram delivery failed: ${messageOf(err)}`)
        return { status: 200, body: { matched: true, result: { retry: 30 } } }
      }
    },
  }
}
