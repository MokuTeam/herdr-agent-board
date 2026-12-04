// The schedule panel's changes: cancel an entry, cancel all entries of a session, or switch an
// entry between on time and when free. A watch (#486) can be cancelled only: `mode` finds no entry
// under its id, as no route edits one.
import {
  endWatches,
  getEntry,
  listEntries,
  removeEntry,
  removeWatch,
  updateEntry,
} from '../../adapters/schedule-store.ts'
import { t } from '../../core/lang.ts'
import type { ScheduleEntry } from '../../core/schedule-rules.ts'
import { dropHeld, heldEntry } from '../../services/archive.ts'
import { json, type Route } from '../http.ts'

export function scheduleRoute(refresh: () => void): Route {
  return {
    method: 'POST',
    path: '/api/schedule',
    guard: ['board-header'],
    async handle(_req, ctx) {
      const body = await ctx.body()
      if (body.op === 'cancel-all') {
        const key = String(body.key ?? '')
        if (!key) return json(400, { ok: false, error: 'key required' })
        const mine = listEntries().filter(e => e.key === key)
        for (const e of mine) removeEntry(e.id)
        const removed = mine.length + dropHeld(key).length + endWatches(key, []).length
        refresh()
        return json(200, { ok: true, removed })
      }
      const id = String(body.id ?? '')
      // A restart, and a sleep, always wait until the session is free.
      const kind = body.op === 'mode' ? getEntry(id)?.kind : undefined
      if (kind === 'restart' || kind === 'sleep')
        return json(400, { ok: false, error: t(kind === 'sleep' ? 'err.sleep.mode' : 'err.restart.mode') })
      if (body.op === 'cancel') {
        const cleanId = id.toLowerCase()
        const removed = removeEntry(cleanId)
        const held = removed ? null : heldEntry(cleanId)
        const entry = removed ?? (held ? (dropHeld(held.record.key, cleanId)[0] ?? null) : null)
        const watch = entry ? null : removeWatch(cleanId)
        if (!entry && !watch) return json(404, { ok: false, error: t('sched.err.gone') })
        refresh()
        if (watch) {
          return json(200, {
            ok: true,
            watch: true,
            id: watch.id,
            ...(watch.name && { name: watch.name }),
            cmd: watch.probe.cmd,
          })
        }
        if (entry) {
          return json(200, {
            ok: true,
            id: entry.id,
            ...(entry.name && { name: entry.name }),
            ...(entry.cron && { cron: entry.cron }),
            next: entry.next,
            text: entry.text,
            ...(held && { parked: true }),
          })
        }
      }
      if (body.op !== 'mode') return json(400, { error: `unknown op ${body.op}` })
      // mode: on time (idle false) or when the session is free.
      const done = updateEntry(id, entry => {
        // In place of main's `idle: undefined`: the key keeps its place, or goes.
        const next: ScheduleEntry = { ...entry, idle: true }
        if (!body.idle) delete next.idle
        return next
      })
      refresh()
      return json(done ? 200 : 404, done ? { ok: true } : { ok: false, error: t('sched.err.gone') })
    },
  }
}
