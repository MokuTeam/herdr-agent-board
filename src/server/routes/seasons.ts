// Location belongs to the viewer, never the board payload, URLs or Team. The usual POST guards
// apply even for a lookup, which may contact a provider on the board computer.
import { seasonService } from '../../services/seasons.ts'
import { json, type Route } from '../http.ts'

export function seasonsRoute(lookup = seasonService()): Route {
  return {
    method: 'POST',
    path: '/api/seasons',
    guard: ['board-header', 'origin'],
    async handle(_req, ctx) {
      const body = await ctx.body()
      try {
        const result = lookup(body)
        return result ? json(200, await result) : json(400, { ok: false })
      } catch {
        return json(503, { ok: false })
      }
    },
  }
}
