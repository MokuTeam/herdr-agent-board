// The winter's keepsakes (#1414, core/winter.ts): GET reads this winter, POST does one op on it and
// answers with the winter after it. The owner's, on any of the owner's devices; a node passes both up to its
// master (core/master-relay.ts), so there is one winter for all of them. Nothing of it is in the payload.
import { changeWinter, readWinter, type WinterView } from '../../adapters/winter-store.ts'
import { winterOpOf } from '../../core/winter.ts'
import { json, type Route } from '../http.ts'

/**
 * `tree`: this board keeps the tree too. One without it (#1414 alone) would refuse what is hung. `made`: and
 * what was made by hand for it (#1495).
 */
const answer = (view: WinterView): Response => json(200, { ok: true, tree: true, made: true, ...view })

export function winterRoutes(): Route[] {
  return [
    { method: 'GET', path: '/api/winter', handle: () => answer(readWinter()) },
    {
      method: 'POST',
      path: '/api/winter',
      guard: ['board-header', 'origin'],
      async handle(_req, ctx) {
        const op = winterOpOf(await ctx.rawBody())
        return op ? answer(changeWinter(op)) : json(400, { ok: false, error: 'op' })
      },
    },
  ]
}
