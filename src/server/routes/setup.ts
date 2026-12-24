// The setup check (services/setup-check.ts): run again on request, the whole list with the summary.
import { viewerPlace } from '../../core/mokupilot-mode.ts'
import type { SetupChecks } from '../../services/setup-check.ts'
import { ownAddresses } from '../../services/tunnel.ts'
import { json, type Route } from '../http.ts'

export interface SetupRouteOptions {
  /** Whether a node reports MokuPilot installed (#761). */
  nodePilot?: () => boolean
  /** This computer's own addresses; services/tunnel.ts ownAddresses by default. */
  own?: () => readonly string[]
}

export function setupRoute(
  setup: SetupChecks,
  { nodePilot = () => false, own = ownAddresses }: SetupRouteOptions = {},
): Route {
  return {
    method: 'GET',
    path: '/api/setup',
    async handle(req, ctx) {
      const checks = await setup.seen(() => ({
        away: !viewerPlace({ peer: ctx.peer(), forwardedFor: req.headers.get('x-forwarded-for') }, own()).local,
        nodePilot: nodePilot(),
      }))
      return json(200, { checks, ...setup.summary() })
    },
  }
}
