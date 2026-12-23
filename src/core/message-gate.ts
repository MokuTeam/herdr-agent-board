// One in-flight message per session. Successful request IDs suppress HTTP replays
// within this server process, and on a node past its restarts too (#1398: a master that heard no
// answer sends the same id again); this does not make Herdr get/prompt atomic.
import { createHash } from 'node:crypto'
import { t } from './lang.ts'

export type GateResult = { ok: boolean; error?: string; deliveryUnknown?: true; [extra: string]: unknown }
export type MessageGate = (
  key: string,
  id: unknown,
  payload: unknown,
  action: () => GateResult | Promise<GateResult>,
) => Promise<GateResult>

type Entry = { token: string; signature: string; promise?: Promise<GateResult>; result?: GateResult }

/** A delivered request as it is kept past a restart. */
export type KeptDelivery = [token: string, signature: string, result: GateResult]

export function messageGate(kept?: { load(): KeptDelivery[]; save(rows: KeptDelivery[]): void }): MessageGate {
  const pending = new Map<string, Entry>()
  const completed = new Map<string, Entry>()
  let loaded = false
  const load = (): void => {
    if (loaded) return
    loaded = true
    for (const [token, signature, result] of kept?.load() ?? []) completed.set(token, { token, signature, result })
  }
  return async (key, id, payload, action) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(id)) return { ok: false, error: t('err.msg.id') }
    load()
    const token = `${key}:${id}`
    const signature = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const previous = completed.get(token) ?? pending.get(key)
    if (previous) {
      if (previous.token !== token || previous.signature !== signature) return { ok: false, error: t('err.msg.busy') }
      return (previous.result ?? previous.promise) as GateResult | Promise<GateResult>
    }
    const entry: Entry = { token, signature }
    // Install the entry before invoking asynchronous work.
    pending.set(key, entry)
    const promise = Promise.resolve().then(action)
    entry.promise = promise
    try {
      const result = await promise
      if (result.ok || result.deliveryUnknown) {
        completed.set(token, { ...entry, result })
        if (completed.size > 500) completed.delete(completed.keys().next().value as string)
        kept?.save([...completed.values()].map(e => [e.token, e.signature, e.result as GateResult]))
      }
      return result
    } finally {
      pending.delete(key)
    }
  }
}
