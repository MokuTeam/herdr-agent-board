// `/mcp` (#813, entrypoints/mcp-http.ts): the board's MCP over Streamable HTTP, stateless: each POST
// is one JSON-RPC message, answered with one JSON body (202 and none for a notification); no
// session id, no event stream (GET and DELETE: 405).
//
// Only this computer's own clients: refused through a remote listener (Tailscale, serve, tunnel), a
// relayed request (both mark it remote) and any peer that is not loopback; the master door never
// lists it (core/node-door.ts). A browser's Origin must be the board's own, and the body must say it
// is JSON, which a page of another site cannot send without a CORS preflight this server never
// grants. Who calls comes from X-Board-Pane or X-Board-Session, read on every request.
import { within } from '../../adapters/folders.ts'
import { authenticateOwnerService } from '../../adapters/owner-services.ts'
import { isOwnerServiceKey, OWNER_SERVICE_HEADER } from '../../core/owner-services.ts'
import type { Caller, HttpMcp } from '../../entrypoints/mcp-http.ts'
import { auditAnswer } from '../../services/service-answers.ts'
import { json, type Route } from '../http.ts'

/** The largest message taken: a brief and a thread post fit many times over. */
const BODY_MAX = 1 << 20

/** A herdr pane id as herdr gives it (w5:p2P, 3, p_1). */
const PANE = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,127}$/
/** A herdr workspace id as herdr gives it (w12, w5). */
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,127}$/
/** A session key: a UUID, pane-<id>, a pi session's file; one line, never a flag. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a key is one line of printable characters
const SESSION = /^(?!-)[^\x00-\x1f\x7f]{1,512}$/

export const isLoopback = (peer: string): boolean =>
  peer === '' || peer === '::1' || peer.startsWith('127.') || peer.startsWith('::ffff:127.')

const rpcError = (status: number, message: string): Response =>
  json(status, { jsonrpc: '2.0', id: null, error: { code: -32600, message } })

type CallerRef = { pane?: string; session?: string; workspace?: string }

/**
 * The session the board knows by this pane, key or workspace: its key, folder, Claude folder, and
 * pane when it runs on this computer.
 */
export type FindCaller = (ref: CallerRef) => {
  pane?: string
  session?: string
  agent?: string
  day?: boolean
  cwd?: string
  configDir?: string
  workspace?: string
} | null

/** Who the request says it is from; a string when what it says cannot be read. */
export function callerOf(req: Request, find: FindCaller): Caller | null | string {
  const pane = req.headers.get('x-board-pane')?.trim() || undefined
  const session = req.headers.get('x-board-session')?.trim() || undefined
  const workspace = req.headers.get('x-board-workspace')?.trim() || undefined
  if (pane !== undefined && !PANE.test(pane)) return 'X-Board-Pane is not a herdr pane id'
  if (session !== undefined && !SESSION.test(session)) return 'X-Board-Session is not a session key'
  if (workspace !== undefined && !WORKSPACE.test(workspace)) return 'X-Board-Workspace is not a herdr workspace id'
  if (pane === undefined && session === undefined && workspace === undefined) return null
  // When X-Board-Pane is present, ignore X-Board-Session so a stale inherited id never pins an earlier conversation (#630).
  return callerBy({ ...(pane ? { pane } : session && { session }), ...(workspace && { workspace }) }, find)
}

/** The session by its key, else by its pane, by its workspace only with neither. */
const lookup = ({ pane, session, workspace }: CallerRef, find: FindCaller): ReturnType<FindCaller> =>
  find(session ? { session } : pane ? { pane } : workspace ? { workspace } : {})

function callerBy(ref: CallerRef, find: FindCaller): Caller {
  const known = lookup(ref, find)
  const ownPane = ref.pane ?? known?.pane
  const ownSession = ref.session ?? known?.session
  const ownWorkspace = ref.workspace ?? known?.workspace
  return {
    ...(ownPane && { pane: ownPane }),
    ...(ownSession && { session: ownSession }),
    ...(known?.agent && { agent: known.agent }),
    ...(known?.day && { day: known.day }),
    ...(known?.cwd && { cwd: known.cwd }),
    ...(known?.configDir && { configDir: known.configDir }),
    ...(ownWorkspace && { workspace: ownWorkspace }),
  }
}

/** How long a start waits for the board to read herdr before it is refused. */
const READ_MS = 20_000

/**
 * The caller of a start, for a board whose herdr data is too old to know it, as right after the board
 * started (an update does that): read again first, since its profile comes from there, and without it
 * the new session would run in another Claude account (#1552). A caller named by its key is known by its
 * card alone, without a folder or a pane: herdr says those, and so where the tab opens. For a caller the
 * board has read, and any on a board that is up to date, herdr is not asked. Null when it did not answer
 * in `ms` and nothing is known of the caller.
 */
export async function readCaller(
  caller: Caller,
  o: { find: FindCaller; stale: () => boolean; refresh: () => Promise<void>; ms?: number },
): Promise<Caller | null> {
  if (o.stale() && !lookup(caller, o.find)?.cwd) await within(o.refresh(), o.ms ?? READ_MS)
  return o.stale() && !lookup(caller, o.find) ? null : callerBy(caller, o.find)
}

// A removed or unknown token gets the same file denial as a valid token without that grant.
function toolCall(text: string): { name?: unknown; arguments?: Record<string, unknown> } | null {
  try {
    const call = JSON.parse(text)
    return call?.method === 'tools/call' ? (call.params ?? null) : null
  } catch {
    return null
  }
}

const isAttachmentCall = (text: string): boolean => {
  const call = toolCall(text)
  return call?.name === 'team' && call.arguments?.op === 'file'
}

async function bodyText(req: Request): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > BODY_MAX) return null
  if (!req.body) return ''
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  for await (const chunk of req.body) {
    size += chunk.length
    if (size > BODY_MAX) return null
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

export function mcpRoutes(o: { mcp: HttpMcp; find: FindCaller; ownerServicesEnabled?: () => boolean }): Route[] {
  return [
    {
      method: 'ANY',
      path: '/mcp',
      async handle(req, ctx) {
        // The network side never reaches it, nor names a caller.
        if (ctx.remote || !isLoopback(ctx.peer())) return json(404, { error: 'not found' })
        const foreign = ctx.refuse('origin')
        if (foreign) return foreign
        if (req.method !== 'POST') {
          const res = json(405, { error: 'method' })
          res.headers.set('allow', 'POST')
          return res
        }
        if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? ''))
          return rpcError(415, 'Content-Type must be application/json')
        const token = req.headers.get(OWNER_SERVICE_HEADER)
        if (token !== null && o.ownerServicesEnabled?.() === false)
          return rpcError(404, 'Owner services use the master board')
        const session = req.headers.get('x-board-session')
        if (token === null && isOwnerServiceKey(session?.trim()))
          return rpcError(401, 'An owner service token is required')
        if (
          token !== null &&
          (session !== null || req.headers.has('x-board-pane') || req.headers.has('x-board-workspace'))
        )
          return rpcError(400, 'The owner service token supplies the caller identity')
        const caller = token === null ? callerOf(req, o.find) : null
        if (typeof caller === 'string') return rpcError(400, caller)
        const text = await bodyText(req)
        if (text === null) return rpcError(413, 'the message is too large')
        const service = token === null ? null : authenticateOwnerService(token)
        if (token !== null && !service && !isAttachmentCall(text)) {
          const call = toolCall(text)
          if (call?.name === 'owner_questions') auditAnswer(null, call.arguments ?? {}, { refused: 'token' })
          return rpcError(401, 'Invalid owner service token')
        }
        const answer = await o.mcp.handle(text, service ? { session: service.key, ownerService: service } : caller)
        if (answer === null) return new Response(null, { status: 202 })
        return new Response(answer, {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    },
  ]
}
