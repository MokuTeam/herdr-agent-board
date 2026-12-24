// Who asked for an update of a board (#1024), in the log's words: the command line or the page, which
// say it themselves (`by` in the request; one of an older board does not), and the device they were on.
import { forwardedAddress } from '../../core/access.ts'
import type { RouteContext } from '../http.ts'

export function askedBy(req: Request, ctx: Pick<RouteContext, 'relayFrom' | 'remote' | 'peer'>, by: unknown): string {
  const where =
    ctx.relayFrom ??
    (ctx.remote
      ? forwardedAddress(req.headers.get('x-forwarded-for')) || ctx.peer() || 'another device'
      : 'this computer')
  if (by === 'cli') return `asked by the command line, ${where}`
  return by === 'page' ? `asked by the page, ${where}` : `asked from ${where}`
}
