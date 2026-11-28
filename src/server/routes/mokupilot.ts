// Settings → MokuPilot…: where a call starts (core/mokupilot-mode.ts). GET says the mode, whether
// MokuPilot is found on this computer, and where a call by the browser that asks would start now
// (under `auto` and under the mode set), with the branch that decided; POST { mode } saves it to
// config.json (adapters/config-file.ts editMokupilot), which the config watcher picks up.
import { editMokupilot } from '../../adapters/config-file.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { mokupilotLocalStatus } from '../../adapters/mokupilot-app.ts'
import { mokupilotCommand } from '../../adapters/setup-facts.ts'
import { mokupilotMode, resolveMode } from '../../core/mokupilot-mode.ts'
import type { Config } from '../../core/types.ts'
import { createNodeMokupilotLaunch, type MokupilotLaunchRouter } from '../../services/nodes/mokupilot-launch.ts'
import { ownAddresses } from '../../services/tunnel.ts'
import { json, type Route } from '../http.ts'

export interface MokupilotRouteOptions {
  /** This computer's own addresses; services/tunnel.ts ownAddresses by default. */
  own?: () => readonly string[]
  /** How the board would start MokuPilot here; adapters/setup-facts.ts mokupilotCommand by default. */
  find?: (cfg: Partial<Config>) => { state: string; file?: string }
  /** Cross-device Launch / Show MokuPilot router (#956); defaults to local-only. */
  launcher?: MokupilotLaunchRouter
}

export function mokupilotRoutes(
  cfg: Partial<Config>,
  { own = ownAddresses, find = c => mokupilotCommand(c), launcher }: MokupilotRouteOptions = {},
): Route[] {
  const launchRouter =
    launcher ??
    createNodeMokupilotLaunch({
      cfg,
      localStatus: () => mokupilotLocalStatus(cfg),
      own,
    })
  return [
    {
      method: 'GET',
      path: '/api/mokupilot',
      handle(req, ctx) {
        const set = cfg.mokupilot
        const mode = mokupilotMode(set)
        const viewer = { peer: ctx.peer(), forwardedFor: req.headers.get('x-forwarded-for') }
        const addresses = own()
        const auto = resolveMode('auto', viewer, addresses)
        const now = resolveMode(mode, viewer, addresses)
        // MokuPilot on this computer, whatever the mode: what `local` would start.
        const here = find({ ...cfg, mokupilot: { ...(isRecord(set) ? set : {}), mode: 'local' } })
        const tTarget = launchRouter.target(viewer)
        return json(200, {
          ok: true,
          mode,
          off: set === false,
          here: here.state === 'ok' ? 'ok' : 'missing',
          ...(here.file && { hereFile: here.file }),
          resolved: now.resolved,
          why: now.why,
          auto: { resolved: auto.resolved, why: auto.why, viewer: auto.viewer ?? '' },
          target: tTarget
            ? {
                device: tTarget.id,
                title: tTarget.title,
                installed: true,
                running: tTarget.status?.running ?? false,
                version: tTarget.status?.version ?? null,
                online: tTarget.online,
              }
            : null,
        })
      },
    },
    {
      method: 'POST',
      path: '/api/mokupilot',
      // It decides whether the board starts a program here: only from this board's own page.
      guard: ['board-header', 'origin'],
      async handle(_req, ctx) {
        const r = editMokupilot(await ctx.rawBody())
        return json(r.ok ? 200 : 409, r)
      },
    },
    {
      method: 'POST',
      path: '/api/mokupilot/launch',
      guard: ['board-header', 'origin'],
      async handle(req, ctx) {
        const raw = await ctx.rawBody().catch(() => null)
        const requestedDevice = isRecord(raw) && typeof raw.device === 'string' ? raw.device : undefined
        const viewer = { peer: ctx.peer(), forwardedFor: req.headers.get('x-forwarded-for') }
        const r = await launchRouter.launch(viewer, requestedDevice ? { device: requestedDevice } : undefined)
        return json(r.status, r.body)
      },
    },
  ]
}
