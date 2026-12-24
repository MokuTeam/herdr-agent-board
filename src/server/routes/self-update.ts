// Settings → Updates… (#617, services/self-update.ts): how the board's update of itself from git
// stands, its switch and schedule, and Check now; `board update` asks the same. Paired nodes
// use the master's settings through the owner relay.
import { editAutoUpdate, loadConfig } from '../../adapters/config-file.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { t } from '../../core/lang.ts'
import { autoUpdateConfig, standing, standingText, type UpdateState } from '../../core/self-update.ts'
import type { SelfUpdate } from '../../services/self-update.ts'
import { json, type Route } from '../http.ts'
import { askedBy } from './asked-by.ts'

export interface SelfUpdateApp {
  updater: SelfUpdate
  load(): UpdateState
  /** The checkout's branch and commit now (null: no checkout). */
  checkout(): Promise<{ branch: string | null; commit: string } | null>
  /** The commit an install unpacked from an archive was made at (null: none written); asked only without a checkout. */
  archive?(): string | null
  node(): boolean
  masterId?(): string | undefined
  canRestart: boolean
  changed(): void
}

export function selfUpdateRoutes(app: SelfUpdateApp): Route[] {
  const view = async () => {
    const config = autoUpdateConfig(loadConfig().autoUpdate)
    const state = app.load()
    const st = standing(config, state, Date.now())
    const masterId = app.masterId?.()
    const checkout = await app.checkout()
    const node = app.node()
    // Its first check makes such an install a checkout (services/self-update.ts), so the page offers one (#751).
    const archive = checkout || node ? null : app.archive?.()
    return {
      config,
      state,
      standing: st && { level: st.level, text: standingText(st, t) },
      checkout,
      ...(archive && { archive }),
      node,
      ...(masterId && { masterId }),
      canRestart: app.canRestart,
      running: app.updater.running(),
    }
  }
  return [
    { method: 'GET', path: '/api/self-update', handle: async () => json(200, await view()) },
    {
      method: 'POST',
      path: '/api/self-update',
      guard: ['board-header', 'origin'],
      async handle(req, ctx) {
        const raw = await ctx.rawBody()
        const b = isRecord(raw) ? raw : {}
        if (b.op === 'settings') {
          const r = editAutoUpdate({ on: b.on, every: b.every, at: b.at })
          app.changed()
          return json(r.ok ? 200 : 400, { ...r, view: await view() })
        }
        if (b.op === 'check') {
          if (b.force !== undefined && typeof b.force !== 'boolean') return json(400, { ok: false, error: 'force' })
          const result = await app.updater.check({ byHand: true, force: b.force === true, by: askedBy(req, ctx, b.by) })
          app.changed()
          return json(200, { ok: true, result, view: await view() })
        }
        return json(400, { ok: false, error: t('selfUpdate.err.op') })
      },
    },
  ]
}
