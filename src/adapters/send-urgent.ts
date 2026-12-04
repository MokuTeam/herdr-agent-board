// Client helper for `board send --now` (#1126): calls POST /api/session/<key>/urgent on the
// running board (proxied to a node when the target is on one) and classifies refusals into
// queue fallback reasons vs uncertain delivery errors.
import { randomUUID } from 'node:crypto'
import { canSendNowAgent, labelOf, type Target } from '../core/agent-send.ts'
import { isRecord } from './json-store.ts'
import { knobMs } from './pacing.ts'

export type DeliverUrgentResult =
  | { ok: true }
  | { ok: false; queue: true; why: string }
  | { ok: false; queue: false; error: string }

const DEFAULT_TIMEOUT_MS = 120_000

/**
 * Attempt immediate mid-turn delivery to `target` via `/api/session/<key>/urgent`.
 * Returns `{ ok: true }` when typed, `{ ok: false, queue: true, why }` when safe to fall back
 * to the normal queue, or `{ ok: false, queue: false, error }` when delivery outcome is uncertain.
 */
export async function deliverUrgent(o: {
  target: Target
  prompt: string
  port: number
  offline?: ReadonlySet<string>
  fetchFn?: typeof fetch
  timeoutMs?: number
}): Promise<DeliverUrgentResult> {
  if (o.target.day || (!o.target.pane && !o.target.sleeping))
    return { ok: false, queue: true, why: 'session has no pane' }
  if (o.target.agent !== null && !canSendNowAgent(o.target.agent))
    return { ok: false, queue: true, why: `${o.target.agent} does not support mid-turn delivery` }
  if (o.target.device !== null && o.offline?.has(o.target.device))
    return { ok: false, queue: true, why: `node ${o.target.device} is offline` }

  const doFetch = o.fetchFn ?? fetch
  const timeoutMs = o.timeoutMs ?? knobMs('BOARD_NODE_SEND_MS', DEFAULT_TIMEOUT_MS)
  try {
    const res = await doFetch(`http://127.0.0.1:${o.port}/api/session/${encodeURIComponent(o.target.key)}/urgent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: o.prompt, session: o.target.session, requestId: randomUUID() }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw: unknown = await res.json().catch(() => null)
    const data = isRecord(raw) ? raw : {}
    if (res.ok && data.ok === true) return { ok: true }
    if (data.deliveryUnknown === true) {
      return {
        ok: false,
        queue: false,
        error:
          typeof data.error === 'string' && data.error
            ? data.error
            : 'delivery status unknown: check the session before sending again',
      }
    }
    if (
      (res.status === 404 && (!data.error || data.error === 'not found')) ||
      (typeof data.error === 'string' && /^unknown action urgent$/i.test(data.error))
    ) {
      return {
        ok: false,
        queue: true,
        why: o.target.device ? 'older node does not support --now' : 'older board does not support --now',
      }
    }
    if (res.status === 503 && data.error === 'node-offline')
      return { ok: false, queue: true, why: `node ${o.target.device} is offline` }
    if (res.status === 503 && data.error === 'node-api')
      return { ok: false, queue: true, why: `node ${o.target.device} runs an incompatible board version` }
    const why =
      (typeof data.why === 'string' && data.why) ||
      (data.dialog === true
        ? 'dialog open'
        : data.draft === true
          ? 'draft in input box'
          : typeof data.error === 'string' && data.error
            ? data.error
            : `HTTP ${res.status}`)
    return { ok: false, queue: true, why }
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return {
        ok: false,
        queue: false,
        error: `timed out delivering to ${labelOf(o.target)}: check the session before sending again`,
      }
    }
    return { ok: false, queue: true, why: 'board server unavailable' }
  }
}
