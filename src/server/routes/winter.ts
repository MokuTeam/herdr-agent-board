// The winter's keepsakes (#1414, core/winter.ts): GET reads this winter, POST does one op on it and
// answers with the winter after it. The owner's, on any of the owner's devices; a node passes both up to its
// master (core/master-relay.ts), so there is one winter for all of them. Nothing of it is in the payload.
import { changeWinter, readWinter } from '../../adapters/winter-store.ts'
import { winterOpOf } from '../../core/winter.ts'
import { json, type Route } from '../http.ts'

export function winterRoutes(): Route[] {
  return [
    { method: 'GET', path: '/api/winter', handle: () => json(200, { ok: true, ...readWinter() }) },
    {
      method: 'POST',
      path: '/api/winter',
      guard: ['board-header', 'origin'],
      async handle(_req, ctx) {
        const op = winterOpOf(await ctx.rawBody())
        return op ? json(200, { ok: true, ...changeWinter(op) }) : json(400, { ok: false, error: 'op' })
      },
    },
  ]
}
