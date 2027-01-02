// Requests for another device's card (#501, docs/design/nodes 5, 6.2, 10 item 2, 12): made by
// server/app.ts only once config.json has `nodes`, and put first in the board's route table, which
// the phones' listener and the tunnel share, so they reach it after their own refusals
// (server/streams.ts remoteRefusal). Without `nodes` the table is what it was and this does not exist.
//
// A request that names a key of another device (core/node-proxy.ts) goes to that device's link
// (services/nodes/link.ts) after this board's own guards for its route: the same method, the path
// with the node's own key, the body and the query; the node's status and body come back. The link
// being online stands in for fresh herdr data: what the node acts on is its own herdr, which it
// checks itself. Nothing of the caller's headers goes on but what the route reads
// (core/node-proxy.ts FORWARDED_REQUEST_HEADERS): no cookie, no Authorization, no Origin.
//
// - `/api/session/<key>/...`, `/api/term/<key>/...`, `/api/launch/<id>/...` by the key in the path;
//   focusing a pane or a tab there is 403 desktop, as for a phone.
// - `/api/sleep`, `/api/move`, `/api/archive`: split by device, this computer's part answered by the
//   board's own route, each device's part by its node, the outcomes put back in the asked order.
// - `/api/todos`, `/api/schedule` by the key or entry id in the body; `/api/secret/<id>` when a node's
//   card holds that request, its values crossing this process's memory only, and a line in this
//   board's secrets audit with the names of what went to the device (#507).
// - Files: `/api/fs/(stat|preview|dirs)` with the session's `key` in the body, `/api/fs/(raw|download)`
//   and `/uploads/...` with `?key=`, `/api/upload?key=` into the node's uploads. `/api/fs/open`,
//   `/api/open-url` and `/api/reveal` for a node key are 403 desktop.
// - The terminal's stream and the file bytes take this board's file token on the way in and the
//   node's (from its payload, kept in this process by the link) on the way out.
// - A device that is not reachable: 503 `{ error: 'node-offline', device }`; one refused for its
//   link's version: 503 `node-api`. A device config.json does not have: 404, as a session that is gone.

import { randomUUID } from 'node:crypto'
import { isRecord } from '../../adapters/json-store.ts'
import { knobMs } from '../../adapters/pacing.ts'
import { pushAttachments } from '../../adapters/send-files.ts'
import { AGY_AGENT, isAgyItem, isAgySession } from '../../core/agy.ts'
import { busyForIdle } from '../../core/board.ts'
import { browserViewOn } from '../../core/browser-view.ts'
import { isCodexItem, isCodexSession } from '../../core/codex.ts'
import { t } from '../../core/lang.ts'
import { CLAUDE_AGENT } from '../../core/launch/agents.ts'
import { AGY_CONTINUATION_RECEIPT, CODEX_DELIVERY_RECEIPT, CODEX_NOW } from '../../core/node-door.ts'
import {
  type Asked,
  answerHeaders,
  desktopRest,
  deviceKey,
  FORWARDED_REQUEST_HEADERS,
  inAskedOrder,
  type KeyedPath,
  keyedPath,
  nodePath,
  nodeQuery,
  pickHeaders,
  rekeyOutcome,
  splitTargets,
} from '../../core/node-proxy.ts'
import { LOCAL, type NodesConfig, nodeKey, nodesConfig, parseNodeKey } from '../../core/nodes.ts'
import type { Config, Item } from '../../core/types.ts'
import { isHold } from '../../services/actions.ts'
import type { Link } from '../../services/nodes/link.ts'
import type { NodeLinks } from '../../services/nodes/links.ts'
import type { RemoteDelivery, RemoteDeviceState, RemoteSent } from '../../services/scheduler.ts'
import { auditForwarded } from '../../services/secrets.ts'
import { isConfirm } from '../../services/service-answers.ts'
import { switchRunMs } from '../../services/session-switch.ts'
import { terminalOn } from '../../services/terminals.ts'
import { cancelForSleep } from '../../services/thread-continuation.ts'
import { type Body, type Guard, json, type Route, type RouteContext } from '../http.ts'
import { MAX_UPLOAD } from '../uploads.ts'
import type { HtmlTicketStore } from './fs.ts'

export interface NodeProxyApp {
  /** The live config: `nodes` and `terminal` are read at each request. */
  cfg: Config
  links: Pick<NodeLinks, 'link' | 'onChange'>
  /** Another device's item by its prefixed key (server/board-state.ts findAny). */
  find(key: string): Item | undefined
  /** This board's own items: a secret request of its own is answered here, whatever a node holds. */
  own(): Item[]
  /** Every other device's item in the payload now, for a secret form's answer. */
  remote(): Item[]
  /** The board's own routes, without this one: this computer's part of a bulk request. */
  local: readonly Route[]
  /** Single-use ticket store shared with fsRoutes for rendering node HTML files safely. */
  htmlTickets?: HtmlTicketStore
  /** Starting a MokuPilot call for a node card runs MokuPilot on the master (#618). */
  pilotCall?(req: Request, ctx: RouteContext, p: KeyedPath): Promise<Response>
  /** Move master-side threads and time entries when a node session completes a handoff (#634). */
  onNodeHandoff?(from: string, to: string, name: string): { threads: number; time: number }
  /** A node session moved to the other agent (#1117): this board's threads, time and schedule follow its new key. */
  onNodeSwitch?(from: string, to: string, name: string): void
  /** Open thread keys on the master assigned to `key`, forwarded into the node's handoff brief (#634). */
  openThreads?(key: string): string[]
  /**
   * The handoffs under way: this board's update waits for one a node makes too, whose threads and time
   * it moves (#1499). Such a one is in it as the session's `@<device>:<key>` and an id of the request's own.
   */
  handoffs?: Set<string>
  /** This board restarts in a moment, at the end of its own update. */
  restarts?(): boolean
  /** An update of that device is on its way: its board restarts at the end of it (#1510). */
  updating?(device: string): boolean
  /** Remove master-held schedule entries for a node session (`board unschedule all`, #997). */
  cancelMasterSchedule?(key: string): number
}

export interface NodeProxy extends RemoteDelivery {
  route: Route
}

/** What a write of the board's page needs here, whatever the route: the header, and the page's own Origin when a browser sends one. */
const WRITE: readonly Guard[] = ['board-header', 'origin']
const SECRET = /^\/api\/secret\/([0-9a-f]{12})$/
const UPLOADS = /^\/uploads\/\d{4}-\d{2}-\d{2}\/[^/]+$/
const BULK: Readonly<Record<string, 'targets' | 'keys'>> = {
  '/api/sleep': 'targets',
  '/api/move': 'targets',
  '/api/archive': 'keys',
}
const BY_KEY = new Set(['/api/todos', '/api/fs/stat', '/api/fs/preview', '/api/fs/dirs'])
const DESKTOP = new Set(['/api/fs/open', '/api/open-url', '/api/reveal'])
const ARCHIVE_OPS: ReadonlySet<unknown> = new Set(['archive', 'return', 'remove'])
/** As the board's own bulk routes: more than a lane shows. */
const MAX_TARGETS = 200

/**
 * How long a scheduled delivery waits for the node's answer (#876). The link stays online through a
 * short drop (a node's update restarts its board in seconds), so nothing else ends a request the
 * node will never answer, and the session's queue on the master would wait behind it for good. The
 * node's own work for one (a wake, its named wait, the typing) ends well within it.
 * BOARD_NODE_SEND_MS in tests.
 */
const NODE_SEND_MS = 120_000
const sendMs = (): number => knobMs('BOARD_NODE_SEND_MS', NODE_SEND_MS)

const desktop = (): Response => json(403, { error: 'desktop' })
const gone = (): Response => json(404, { error: t('err.gone') })
const offline = (device: string): Response => json(503, { error: 'node-offline', device })
/** What forward() answers when the link did not carry a request: a node's own routes never answer 503. */
const isOffline = (res: Response): boolean => res.status === 503
const jsonInit = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** The first of `guards` that refuses, or null. */
function refusal(ctx: RouteContext, guards: readonly Guard[]): Response | null {
  for (const g of guards) {
    const r = ctx.refuse(g)
    if (r) return r
  }
  return null
}

/**
 * `res` with only the headers the page reads; `done` once its body ended or was dropped. One that breaks
 * off on the way ends in an error, so half a file never looks like a whole one (#1573); an event stream
 * just ends, and its page opens it again.
 */
function passed(res: Response, done: () => void, onCancel?: () => void): Response {
  const headers = answerHeaders(res.headers)
  if (!res.body) {
    done()
    return new Response(null, { status: res.status, headers })
  }
  const events = (headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')
  const reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read().catch((err: unknown) => {
        if (!events) controller.error(err)
        return { done: true as const, value: undefined }
      })
      if (next.done) {
        done()
        try {
          controller.close()
        } catch {}
        return
      }
      controller.enqueue(next.value)
    },
    cancel() {
      onCancel?.()
      done()
      return reader.cancel().catch(() => {})
    },
  })
  return new Response(body, { status: res.status, headers })
}

export function createNodeProxy(app: NodeProxyApp): NodeProxy {
  // `nodes` as config.json has it now, read again only when the live config holds another value.
  let seen: unknown
  let parsed: NodesConfig | null = null
  const conf = (): NodesConfig | null => {
    if (app.cfg.nodes !== seen) {
      seen = app.cfg.nodes
      parsed = nodesConfig(seen)
    }
    return parsed
  }

  /** The device's link while it can be asked; else the answer that says why not. */
  function reach(device: string): { link: Link } | { refused: Response; code: string } {
    const link = conf()?.devices[device]?.link ? app.links.link(device) : null
    if (!link) return { refused: gone(), code: 'gone' }
    const s = link.state()
    if (s.state === 'refused' && s.reason === 'api')
      return { refused: json(503, { error: 'node-api', device }), code: 'node-api' }
    if (s.state !== 'online') return { refused: offline(device), code: 'node-offline' }
    return { link }
  }

  /**
   * `path` asked of the device through `link`. The answer ends when the caller goes, when the link
   * stops being online, when the device leaves config.json (a terminal's stream too), and when
   * `limit` aborts. With one, Bun's own limit is off: 5 minutes without a byte, less than some work takes.
   */
  async function forward(
    device: string,
    link: Link,
    path: string,
    init: RequestInit,
    req?: Request,
    limit?: AbortSignal,
    opts?: { markNotSent?: boolean; uncertainOnDrop?: boolean },
  ): Promise<Response> {
    const ac = new AbortController()
    const end = (): void => ac.abort()
    req?.signal.addEventListener('abort', end, { once: true })
    limit?.addEventListener('abort', end, { once: true })
    // Gone before it came this far: nothing is asked any more.
    if (req?.signal.aborted || limit?.aborted) end()
    const offState = link.onState(s => {
      if (s.state !== 'online') end()
    })
    const offLinks = app.links.onChange(id => {
      if (id === device && app.links.link(id) !== link) end()
    })
    let ended = false
    const done = (): void => {
      if (ended) return
      ended = true
      offState()
      offLinks()
      req?.signal.removeEventListener('abort', end)
      limit?.removeEventListener('abort', end)
    }
    try {
      const res = await link.fetch(path, {
        ...init,
        signal: ac.signal,
        ...(limit && { timeout: false }),
      } as RequestInit)
      // The link's own word that it has no door now (a pipe that failed while the stream had not
      // gone quiet yet) names the device, as every other offline answer here does.
      if (res.status === 503) {
        const said = await res
          .clone()
          .json()
          .catch(() => null)
        if (isRecord(said) && said.error === 'node-offline' && !('device' in said)) {
          await res.body?.cancel()
          done()
          return opts?.markNotSent ? json(503, { error: 'node-offline', device, notSent: true }) : offline(device)
        }
      }
      return passed(res, done, end)
    } catch {
      done()
      return opts?.uncertainOnDrop
        ? json(503, { error: 'node-offline', device, deliveryUnknown: true })
        : offline(device)
    }
  }

  /** A node's JSON answer, or null when it is none. */
  async function answerOf(res: Response): Promise<unknown> {
    return res.json().catch(() => null)
  }

  async function keyed(req: Request, ctx: RouteContext, p: KeyedPath): Promise<Response> {
    if (p.area === 'term' && !terminalOn(app.cfg)) return json(404, { error: t('term.off') })
    if (p.area === 'browser' && !browserViewOn(app.cfg)) return json(404, { error: t('browser.off') })
    if (desktopRest(p.area, p.rest)) return desktop()
    if (req.method !== 'GET' && req.method !== 'POST') return json(405, { error: 'method' })
    // MokuPilot runs on the master computer, with the call agent running on the node (#618).
    if (p.area === 'session' && p.rest === '/mokupilot' && req.method === 'POST' && app.pilotCall) {
      const refused = refusal(ctx, WRITE)
      if (refused) return refused
      return app.pilotCall(req, ctx, p)
    }
    // Handoff on a node (#634): map target Claude profile, forward master's open threads, and rekey master threads/time.
    if (p.area === 'session' && p.rest === '/handoff' && req.method === 'POST') {
      const refused = refusal(ctx, WRITE)
      if (refused) return refused
      const r = reach(p.device)
      if ('refused' in r) return r.refused
      const rawBody = await ctx.rawBody()
      const sent: Record<string, unknown> = isRecord(rawBody) ? { ...rawBody } : {}
      const profilesMap = conf()?.devices[p.device]?.profiles
      if (typeof sent.to === 'string' && /^claude:/i.test(sent.to.trim())) {
        const pid = sent.to.trim().slice(7).trim()
        sent.to = `claude:${profilesMap?.[pid] ?? pid}`
      }
      if (typeof sent.profile === 'string' && sent.profile) {
        sent.profile = profilesMap?.[sent.profile] ?? sent.profile
      }
      const oldMasterKey = nodeKey(p.device, p.key)
      const masterThreads = app.openThreads?.(oldMasterKey) ?? []
      if (masterThreads.length) {
        const prev = Array.isArray(sent.threads) ? sent.threads.filter((x): x is string => typeof x === 'string') : []
        sent.threads = [...new Set([...masterThreads, ...prev])]
      }
      // The threads and the time move here only once the node has answered.
      if (app.restarts?.()) return json(503, { ok: false, error: t('launch.err.updating') })
      if (app.updating?.(p.device))
        return json(503, { ok: false, error: t('launch.err.deviceUpdating', { device: p.device }) })
      const hold = `${oldMasterKey} ${randomUUID()}`
      app.handoffs?.add(hold)
      let res: Response
      let answer: unknown
      try {
        res = await forward(
          p.device,
          r.link,
          `${nodePath(p)}${nodeQuery(ctx.url.searchParams, ['t'])}`,
          jsonInit(sent),
          req,
        )
        answer = await answerOf(res)
      } finally {
        app.handoffs?.delete(hold)
      }
      if (res.ok && isRecord(answer) && answer.ok === true && typeof answer.key === 'string') {
        const newMasterKey = nodeKey(p.device, answer.key)
        const moved = app.onNodeHandoff?.(oldMasterKey, newMasterKey, String(answer.name ?? '')) ?? {
          threads: 0,
          time: 0,
        }
        return json(res.status, {
          ...answer,
          key: newMasterKey,
          oldKey: oldMasterKey,
          ...(typeof answer.id === 'string' && { id: nodeKey(p.device, answer.id) }),
          threadsMoved: (Number(answer.threadsMoved) || 0) + moved.threads,
          timeMoved: (Number(answer.timeMoved) || 0) + moved.time,
        })
      }
      return json(res.status, isRecord(answer) ? answer : { ok: false, error: `HTTP ${res.status}` })
    }
    // board switch on a node (#1117): the move runs there, as the node's own board switch; the
    // master maps a Claude profile to the node's, and its own threads and time follow the new key.
    if (p.area === 'session' && p.rest === '/switch' && req.method === 'POST') {
      const refused = refusal(ctx, WRITE)
      if (refused) return refused
      const r = reach(p.device)
      if ('refused' in r) return r.refused
      const rawBody = await ctx.rawBody()
      const sent: Record<string, unknown> = isRecord(rawBody) ? { ...rawBody } : {}
      if (typeof sent.to === 'string' && /^claude:/i.test(sent.to.trim())) {
        const pid = sent.to.trim().slice(7).trim()
        sent.to = `claude:${conf()?.devices[p.device]?.profiles?.[pid] ?? pid}`
      }
      const oldMasterKey = nodeKey(p.device, p.key)
      const name = app.find(oldMasterKey)?.name ?? ''
      // The link dropping once the move was asked is not "not reachable": the move may run on there
      // (deliveryUnknown, as the urgent send's, #1126). One down before it was sent still is.
      // The node ends its move itself, so it is waited for a little longer than it lets one run (#1522).
      const limit = AbortSignal.timeout(switchRunMs() * 1.05)
      const res = await forward(p.device, r.link, nodePath(p), jsonInit(sent), req, limit, { uncertainOnDrop: true })
      const answer = await answerOf(res)
      if (res.ok && isRecord(answer) && answer.ok === true && typeof answer.to === 'string') {
        const newMasterKey = nodeKey(p.device, answer.to)
        app.onNodeSwitch?.(oldMasterKey, newMasterKey, name)
        return json(res.status, { ...answer, from: oldMasterKey, to: newMasterKey })
      }
      return json(res.status, isRecord(answer) ? answer : { ok: false, error: `HTTP ${res.status}` })
    }
    if (p.area === 'session' && p.rest === '/urgent' && req.method === 'POST') {
      const refused = refusal(ctx, WRITE)
      if (refused) return refused
      const r = reach(p.device)
      if ('refused' in r)
        return r.code === 'node-offline'
          ? json(503, { error: 'node-offline', device: p.device, notSent: true })
          : r.refused
      return forward(
        p.device,
        r.link,
        `${nodePath(p)}${nodeQuery(ctx.url.searchParams, ['t'])}`,
        jsonInit(await ctx.rawBody()),
        req,
        undefined,
        { markNotSent: true, uncertainOnDrop: true },
      )
    }
    const termStream = p.area === 'term' && req.method === 'GET' && /^\/(agent|shell)\/stream$/.test(p.rest)
    const browserStream = p.area === 'browser' && req.method === 'GET' && p.rest === '/stream'
    const browserTabs = p.area === 'browser' && req.method === 'GET' && p.rest === '/tabs'
    const stream = termStream || browserStream
    // A terminal's other requests are POSTs, as on this board (routes/terminal.ts).
    if (p.area === 'term' && req.method === 'GET' && !termStream) return json(405, { error: 'method' })
    if (p.area === 'browser' && req.method === 'GET' && !browserStream && !browserTabs)
      return json(405, { error: 'method' })
    if (p.area === 'browser' && req.method === 'POST' && p.rest !== '/input') return json(405, { error: 'method' })
    // The stream and /tabs carry sensitive tab metadata and pixels: require fs-token on the way
    // in and swap for the node's own fsToken on the way across.
    const refused =
      stream || browserTabs
        ? (ctx.refuse('fs-token') ?? (browserTabs ? ctx.refuse('origin') : null))
        : req.method === 'POST'
          ? refusal(ctx, WRITE)
          : null
    if (refused) return refused
    const r = reach(p.device)
    if ('refused' in r) return r.refused
    if (stream || browserTabs) {
      const token = r.link.payload()?.fsToken
      if (!token) return offline(p.device)
      return forward(
        p.device,
        r.link,
        `${nodePath(p)}${nodeQuery(ctx.url.searchParams, [], { t: token })}`,
        stream ? { method: 'GET' } : { method: 'GET', headers: pickHeaders(req.headers, FORWARDED_REQUEST_HEADERS) },
        req,
      )
    }
    if (p.area === 'session' && p.rest === '/permit' && req.method === 'POST') {
      const body = await ctx.rawBody()
      if (isRecord(body) && typeof body.fingerprint === 'string' && body.fingerprint.startsWith('startup:')) {
        if (!terminalOn(app.cfg)) return json(404, { error: t('term.off') })
        // The key may already have reached Codex. Only a link with no door knows it never sent it.
        const res = await forward(
          p.device,
          r.link,
          `${nodePath(p)}${nodeQuery(ctx.url.searchParams, ['t'])}`,
          jsonInit(body),
          req,
          undefined,
          { markNotSent: true, uncertainOnDrop: true },
        )
        // A drop after the headers can leave an incomplete JSON reply.
        const answer = await answerOf(res)
        if (!isRecord(answer) || (res.ok && typeof answer.ok !== 'boolean'))
          return json(503, { error: 'node-offline', device: p.device, deliveryUnknown: true })
        return json(res.status, answer)
      }
    }
    const termOrder = p.area === 'term' ? req.headers.get('x-term-order') : null
    const browserOrder = p.area === 'browser' ? req.headers.get('x-browser-order') : null
    const init: RequestInit =
      req.method === 'GET'
        ? { method: 'GET', headers: pickHeaders(req.headers, FORWARDED_REQUEST_HEADERS) }
        : {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(termOrder && { 'x-term-order': termOrder }),
              ...(browserOrder && { 'x-browser-order': browserOrder }),
            },
            body: JSON.stringify(await ctx.rawBody()),
          }
    // This board's file token is never sent on: the node has a token of its own.
    const res = await forward(p.device, r.link, `${nodePath(p)}${nodeQuery(ctx.url.searchParams, ['t'])}`, init, req)
    if (p.area === 'session' && p.rest === '/sleep' && res.ok) cancelForSleep(nodeKey(p.device, p.key))
    return res
  }

  /** The node's outcomes of a bulk request, or, when it gave none, one failure for each target it was sent. */
  async function devicePart(
    path: string,
    body: Body,
    field: 'targets' | 'keys',
    device: string,
    asked: Asked[],
  ): Promise<Record<string, unknown>[][]> {
    const sent: Body = { ...body, [field]: asked.map(a => a.key) }
    // A profile of the master's by the node's own id (nodes.devices.<id>.profiles); one not named keeps its id.
    if (path === '/api/move' && typeof body.profile === 'string')
      sent.profile = conf()?.devices[device]?.profiles[body.profile] ?? body.profile
    const r = reach(device)
    let answer: unknown = null
    let code = ''
    if ('refused' in r) code = r.code
    else {
      const res = await forward(device, r.link, path, jsonInit(sent))
      answer = await answerOf(res)
      if (!isRecord(answer)) code = `HTTP ${res.status}`
      else if (typeof answer.error === 'string') code = answer.error
    }
    const outcomes = outcomesOf(path, answer, asked, code, o => rekeyOutcome(device, o, asked))
    if (path === '/api/sleep' && body.explicit === true)
      for (const o of outcomes[0] ?? [])
        if (typeof o.key === 'string' && (o.result === 'asleep' || o.result === 'already')) cancelForSleep(o.key)
    return outcomes
  }

  /** `answer`'s outcomes (results, or done and failed for the archive), each made by `rekey`; else a failure for each target. */
  function outcomesOf(
    path: string,
    answer: unknown,
    asked: Asked[],
    code: string,
    rekey: (o: unknown) => Record<string, unknown> | null,
  ): Record<string, unknown>[][] {
    const list = (v: unknown): Record<string, unknown>[] =>
      Array.isArray(v) ? v.map(rekey).filter((o): o is Record<string, unknown> => o !== null) : []
    if (path === '/api/archive') {
      if (isRecord(answer) && Array.isArray(answer.done) && Array.isArray(answer.failed))
        return [list(answer.done), list(answer.failed)]
      return [[], asked.map(a => ({ key: a.asked, error: code || 'error' }))]
    }
    if (isRecord(answer) && Array.isArray(answer.results)) return [list(answer.results)]
    const why = code || 'error'
    return [
      asked.map(a =>
        path === '/api/sleep'
          ? { target: a.asked, result: 'kept', why: 'error', detail: why }
          : { target: a.asked, result: 'refused', why },
      ),
    ]
  }

  async function bulk(
    req: Request,
    ctx: RouteContext,
    path: string,
    field: 'targets' | 'keys',
  ): Promise<Response | undefined> {
    // A body that is no JSON object goes on to the board's own route, which answers it as before.
    const body = await ctx.rawBody().catch(() => undefined)
    if (!isRecord(body)) return undefined
    const all = (Array.isArray(body[field]) ? (body[field] as unknown[]) : []).slice(0, MAX_TARGETS)
    const split = splitTargets(all)
    if (!split.devices.size) return undefined
    const own = app.local.find(r => r.method === 'POST' && r.path === path)
    if (!own) return undefined
    // What the board's own route would refuse is refused for all; a node's part needs its link online, not fresh data here.
    for (const g of own.guard ?? []) {
      if (g === 'fresh-data' && !split.local.length) continue
      const refused = ctx.refuse(g)
      if (refused) return refused
    }
    if (path === '/api/move' && (typeof body.profile !== 'string' || !body.profile)) return undefined
    if (path === '/api/archive' && !ARCHIVE_OPS.has(body.op)) return undefined
    const localAsked: Asked[] = split.local.map(k => ({ asked: String(k), key: String(k) }))
    const localPart = async (): Promise<Record<string, unknown>[][]> => {
      const mine: Body = { ...body, [field]: split.local }
      // What the board's own route throws fails this computer's targets, not the nodes' answers.
      let res: Response | undefined
      try {
        res = await own.handle(req, { ...ctx, rawBody: async () => mine, body: async () => mine })
      } catch {
        return outcomesOf(path, null, localAsked, 'error', o => (isRecord(o) ? o : null))
      }
      const answer = res ? await answerOf(res) : null
      const code = isRecord(answer) && typeof answer.error === 'string' ? answer.error : ''
      return outcomesOf(path, answer, localAsked, code, o => (isRecord(o) ? o : null))
    }
    const parts = await Promise.all([
      split.local.length ? localPart() : Promise.resolve([] as Record<string, unknown>[][]),
      ...[...split.devices].map(([device, asked]) => devicePart(path, body, field, device, asked)),
    ])
    if (path === '/api/archive') {
      const done = inAskedOrder(
        all,
        parts.flatMap(p => p[0] ?? []),
        'key',
      )
      const failed = inAskedOrder(
        all,
        parts.flatMap(p => p[1] ?? []),
        'key',
      )
      return json(done.length || !failed.length ? 200 : 409, {
        ok: !failed.length,
        done,
        failed,
        ...(failed[0] && { error: failed[0].error }),
      })
    }
    return json(200, {
      ok: true,
      results: inAskedOrder(
        all,
        parts.flatMap(p => p[0] ?? []),
        'target',
      ),
    })
  }

  /** A request whose body names a node's key or an explicit target device for `/api/fs/dirs`. */
  async function byBody(ctx: RouteContext, path: string): Promise<Response | undefined> {
    const body = await ctx.rawBody().catch(() => undefined)
    if (!isRecord(body)) return undefined
    if (DESKTOP.has(path)) return deviceKey(body.key) ? desktop() : undefined
    if (path === '/api/todos' && body.op === 'settings') return undefined
    if (path === '/api/fs/dirs' && typeof body.device === 'string' && body.device) {
      if (body.device === LOCAL) return undefined
      const refused = ctx.refuse('board-header')
      if (refused) return refused
      const r = reach(body.device)
      if ('refused' in r) return r.refused
      const { device: _device, key: _key, ...rest } = body
      return forward(body.device, r.link, path, jsonInit(rest))
    }
    const field = path === '/api/schedule' && body.op !== 'cancel-all' ? 'id' : 'key'
    const at = deviceKey(body[field])
    if (!at) return undefined
    const refused = ctx.refuse('board-header')
    if (refused) return refused
    const r = reach(at.device)
    if ('refused' in r) return r.refused
    // The file routes read the session's folder from the body: the node knows no key there.
    const { [field]: _, ...rest } = body
    const sent = path.startsWith('/api/fs/') ? rest : { ...rest, [field]: at.key }
    const res = await forward(at.device, r.link, path, jsonInit(sent))
    if (path === '/api/schedule' && body.op === 'cancel-all' && res.ok) {
      const answer = await answerOf(res.clone())
      const masterRemoved = app.cancelMasterSchedule?.(String(body.key)) ?? 0
      const base = isRecord(answer) ? answer : { ok: true }
      const nodeRemoved = typeof base.removed === 'number' ? base.removed : 0
      return json(res.status, { ...base, removed: nodeRemoved + masterRemoved })
    }
    return res
  }

  /** The owner's answer to a secret form a node's card holds (design 10, item 2). Never logged, never kept. */
  async function secret(req: Request, ctx: RouteContext, id: string): Promise<Response | undefined> {
    const holds = (i: Item): boolean => Array.isArray(i.secrets) && i.secrets.some(s => isRecord(s) && s.id === id)
    // A request of this board's own is answered here, as before.
    if (app.own().some(holds)) return undefined
    const item = app.remote().find(holds)
    if (!item?.device) return undefined
    const refused = refusal(ctx, WRITE)
    if (refused) return refused
    let body: unknown
    try {
      body = await ctx.rawBody()
    } catch {
      return json(400, { ok: false, error: t('secret.err.values') })
    }
    const r = reach(item.device)
    if ('refused' in r) return r.refused
    const res = await forward(item.device, r.link, `/api/secret/${id}`, jsonInit(body), req)
    // The master's own audit says values went to the device: the request's names, never a value. A
    // decline sends none, and an answer the link could not carry left nothing here.
    if (!isRecord(body) || body.op !== 'submit' || isOffline(res)) return res
    const view = (item.secrets as unknown[]).find(s => isRecord(s) && s.id === id)
    const v = isRecord(view) ? view : {}
    auditForwarded({
      device: item.device,
      sink: typeof v.sink === 'string' ? v.sink : '',
      fields: Array.isArray(v.fields)
        ? v.fields.flatMap(f => (isRecord(f) && typeof f.name === 'string' ? [f.name] : []))
        : [],
      id,
      key: item.key,
      status: res.status,
    })
    return res
  }

  /** A file sent to a node's session: into the node's uploads, its answer's path the node's own. */
  async function upload(req: Request, ctx: RouteContext): Promise<Response | undefined> {
    const key = ctx.url.searchParams.get('key')
    const at = deviceKey(key)
    if (!at || key === null) return undefined
    const refused = ctx.refuse('board-header')
    if (refused) return refused
    const r = reach(at.device)
    if ('refused' in r) return r.refused
    // Held here (30 MB at most, as the board's own uploads) and sent once.
    const chunks: Uint8Array[] = []
    let size = 0
    if (req.body)
      for await (const chunk of req.body) {
        size += chunk.byteLength
        if (size > MAX_UPLOAD) return json(413, { ok: false, error: t('err.upload.big', { mb: MAX_UPLOAD >> 20 }) })
        chunks.push(chunk)
      }
    const headers = pickHeaders(req.headers, ['x-filename', 'x-unpack', 'x-sha256'])
    headers.set('content-type', 'application/octet-stream')
    const res = await forward(
      at.device,
      r.link,
      '/api/upload',
      { method: 'POST', headers, body: Buffer.concat(chunks) },
      req,
    )
    const answer = await answerOf(res)
    if (!isRecord(answer)) return json(res.status, { ok: false, error: `HTTP ${res.status}` })
    // Its link on this board's page: through here, to the node's file.
    if (typeof answer.url === 'string' && answer.url) answer.url = `${answer.url}?key=${encodeURIComponent(key)}`
    return json(res.status, answer)
  }

  /** New session options for a specific device (`GET /api/launch/options?device=<id>`). */
  async function launchOptions(req: Request, ctx: RouteContext): Promise<Response | undefined> {
    const device = ctx.url.searchParams.get('device')
    if (!device || device === LOCAL) return undefined
    const r = reach(device)
    if ('refused' in r) return r.refused
    const query = nodeQuery(ctx.url.searchParams, ['device'])
    return forward(
      device,
      r.link,
      `/api/launch/options${query}`,
      { method: 'GET', headers: pickHeaders(req.headers, FORWARDED_REQUEST_HEADERS) },
      req,
    )
  }

  /** Bytes of a node's file: `/api/fs/(raw|download)` with this board's token in, the node's out; `/uploads/...`. */
  async function bytes(req: Request, ctx: RouteContext, tokened: boolean): Promise<Response | undefined> {
    const at = deviceKey(ctx.url.searchParams.get('key'))
    if (!at) return undefined
    const refused = tokened ? ctx.refuse('fs-token') : null
    if (refused) return refused
    const r = reach(at.device)
    if ('refused' in r) return r.refused
    let query = nodeQuery(ctx.url.searchParams, ['key', 't'])
    if (tokened) {
      const token = r.link.payload()?.fsToken
      if (!token) return offline(at.device)
      query = nodeQuery(ctx.url.searchParams, ['key'], { t: token })
    }
    const init = { method: 'GET', headers: pickHeaders(req.headers, FORWARDED_REQUEST_HEADERS) }
    return forward(at.device, r.link, `${ctx.rawPath}${query}`, init, req)
  }

  /** Single-use ticket for rendering a node's HTML file, minted from its `/api/fs/preview` answer. */
  async function htmlTicket(req: Request, ctx: RouteContext): Promise<Response | undefined> {
    const body = await ctx.rawBody().catch(() => undefined)
    if (!isRecord(body)) return undefined
    const at = deviceKey(body.key)
    if (!at) return undefined
    const refused = ctx.refuse('board-header')
    if (refused) return refused
    if (!app.htmlTickets) return json(404, { error: 'not found' })
    const r = reach(at.device)
    if ('refused' in r) return r.refused
    const { key: _, ...rest } = body
    const res = await forward(at.device, r.link, '/api/fs/preview', jsonInit(rest), req)
    const answer = await answerOf(res)
    if (!res.ok || !isRecord(answer))
      return json(res.status, isRecord(answer) ? answer : { error: `HTTP ${res.status}` })
    if (answer.error === 'missing') return json(404, { error: 'not found' })
    if (answer.error === 'denied') return json(403, { error: 'denied' })
    if (typeof answer.error === 'string') return json(500, { error: answer.error })
    if (answer.dir || answer.kind !== 'html' || typeof answer.text !== 'string') return json(403, { error: 'not html' })
    if (answer.truncated) return json(413, { error: 'truncated' })
    const targetPath = typeof answer.path === 'string' && answer.path ? answer.path : String(body.path ?? '')
    const ticket = app.htmlTickets.mint({ path: targetPath, key: String(body.key), html: answer.text })
    return json(200, { ticket })
  }

  const route: Route = {
    method: 'ANY',
    // Every path: what is not for a node goes on to the board's own routes, which answer it as before.
    path: /^\//,
    async handle(req, ctx) {
      if (!conf()) return undefined
      const p = keyedPath(ctx.rawPath)
      if (p) return keyed(req, ctx, p)
      const { path } = ctx
      if (req.method === 'POST') {
        const field = BULK[path]
        if (field) return bulk(req, ctx, path, field)
        if (BY_KEY.has(path) || DESKTOP.has(path) || path === '/api/schedule') return byBody(ctx, path)
        if (path === '/api/fs/html') return htmlTicket(req, ctx)
        const s = SECRET.exec(ctx.rawPath)
        if (s) return secret(req, ctx, s[1] ?? '')
        if (path === '/api/upload') return upload(req, ctx)
        return undefined
      }
      if (req.method === 'GET') {
        if (path === '/api/launch/options') return launchOptions(req, ctx)
        if (path === '/api/fs/raw' || path === '/api/fs/download') return bytes(req, ctx, true)
        if (UPLOADS.test(ctx.rawPath)) return bytes(req, ctx, false)
      }
      return undefined
    },
  }

  /** How `device` stands for scheduled deliveries (#695): online only once its fresh payload arrived. */
  function deviceState(device: string): RemoteDeviceState {
    const d = conf()?.devices[device]
    if (!d?.link) return 'forgotten'
    if (d.revoked) return 'revoked'
    const link = app.links.link(device)
    if (link?.state().state !== 'online') return 'offline'
    const payload = link.payload()
    if (!payload || payload.stale) return 'offline'
    return 'online'
  }

  return {
    route,
    deviceState,
    archived(device, key) {
      const log = app.links.link(device)?.payload()?.archive?.log
      const last = Array.isArray(log) ? log.find(e => e?.key === key) : undefined
      return last?.result === 'removed' || last?.result === 'closed'
    },
    async agyReceipt(key, digest, window) {
      const at = parseNodeKey(key)
      const state = at && deviceState(at.device)
      if (!at || state !== 'online') return window && state !== 'offline' ? false : undefined
      const link = app.links.link(at.device)
      if (!link) return
      const now = Date.now()
      const res = await forward(
        at.device,
        link,
        AGY_CONTINUATION_RECEIPT,
        jsonInit({
          session: at.key,
          digest,
          ...(window && { age: now - window.at, ...(window.until !== undefined && { until: now - window.until }) }),
        }),
        undefined,
        AbortSignal.timeout(sendMs()),
      )
      const answer = await answerOf(res)
      // Earlier nodes search the entire conversation. An older equal input proves nothing here.
      if (window && !isOffline(res) && (!res.ok || !isRecord(answer) || answer.windowed !== true)) return false
      return res.ok && isRecord(answer) ? answer.found === true : undefined
    },
    async codexReceipt(key, { session, digest, words, at: typedAt, until }) {
      const at = parseNodeKey(key)
      const state = at && deviceState(at.device)
      if (state === 'offline') return undefined
      const link = at && app.links.link(at.device)
      if (!at || state !== 'online' || !link) return false
      const now = Date.now()
      const res = await forward(
        at.device,
        link,
        CODEX_DELIVERY_RECEIPT,
        // As long ago, not when: the node's clock may differ from this one's.
        jsonInit({ session, digest, words, age: now - typedAt, ...(until !== undefined && { until: now - until }) }),
        undefined,
        AbortSignal.timeout(sendMs()),
      )
      if (isOffline(res)) return undefined
      const answer = await answerOf(res)
      return res.ok && isRecord(answer) && answer.found === true
    },
    async codexNow(key, run) {
      const at = parseNodeKey(key)
      const link = at && deviceState(at.device) === 'online' && app.links.link(at.device)
      if (!link || !at.key.startsWith('pane-')) return undefined
      const res = await forward(
        at.device,
        link,
        CODEX_NOW,
        jsonInit({ pane: at.key.slice('pane-'.length), run }),
        undefined,
        AbortSignal.timeout(sendMs()),
      )
      const answer = await answerOf(res)
      if (!res.ok || !isRecord(answer)) return undefined
      if (answer.other === true) return false
      return typeof answer.session === 'string' && isCodexSession(answer.session) ? answer.session : undefined
    },
    async send(key, text, o): Promise<RemoteSent> {
      const beforeSend = o.lane || o.continuationBudgetMs !== undefined ? { beforeSend: true as const } : {}
      const at = parseNodeKey(key)
      if (!at) return { ok: false, gone: true, ...beforeSend, error: 'gone' }
      // Device and link state come before cached session data so an offline snapshot never expires entries.
      const state = deviceState(at.device)
      if (state === 'forgotten') return { ok: false, end: true, error: 'node-forgotten' }
      if (state === 'revoked') return { ok: false, end: true, error: 'node-revoked' }
      if (state === 'offline') return { ok: false, offline: true, ...beforeSend, error: 'node-offline' }
      const item = app.find(key)
      if (!item) return { ok: false, gone: true, ...beforeSend, error: 'gone' }
      const agy = o.continuationAgent === AGY_AGENT
      const claude = o.continuationAgent === CLAUDE_AGENT
      const same = agy
        ? isAgyItem(item) && isAgySession(at.key)
        : (claude ? item.agent === CLAUDE_AGENT : isCodexItem(item)) && isCodexSession(at.key)
      if (o.continuationBudgetMs !== undefined && (item.session !== at.key || !same))
        return {
          ok: false,
          gone: true,
          error: `${agy ? 'Antigravity' : claude ? 'Claude Code' : 'Codex'} continuation session changed`,
        }
      // As the scheduler holds a session of its own: one that sleeps waits for a noWake entry, one that works for an idle one.
      // A MokuPilot day that is away there (#1498) gets it once it goes on.
      if (item.dayAway) return { ok: false, asleep: true, dayAway: true, error: 'asleep' }
      if (o.noWake && item.sleeping) return { ok: false, asleep: true, error: 'asleep' }
      if (o.idle && busyForIdle(item)) return { ok: false, busy: true, error: 'busy' }
      const link = app.links.link(at.device)
      if (!link) return { ok: false, offline: true, ...beforeSend, error: 'node-offline' }
      // An older board there would type a confirmation without asking whether it still stands (#1647).
      if (o.asked && isConfirm(o.asked) && link.view().status?.confirms !== true)
        return { ok: false, closed: true, error: t('svc.undelivered') }
      let files: string[] | undefined
      if (o.attachments?.length) {
        try {
          files = await pushAttachments(o.attachments, (p, init) => link.fetch(p, init))
        } catch {
          return { ok: false, error: t('msg.err.copy'), code: 'file', beforeSend: true }
        }
      }
      const verifyDelivery = o.verifyDelivery === true && isCodexItem(item) && !item.day
      const uncertain = {
        ok: false,
        deliveryUnknown: true,
        error: t(isAgyItem(item) ? 'err.agyDeliveryUnknown' : 'err.codexDeliveryUnknown'),
      } as const
      const limit = AbortSignal.timeout(Math.min(sendMs(), o.continuationBudgetMs ?? Infinity))
      const res = await forward(
        at.device,
        link,
        nodePath({ area: 'session', key: at.key, rest: '/message' }),
        jsonInit({
          text,
          session: item.session ?? null,
          requestId: o.requestId,
          ...(files && { files, queuedFiles: true }),
          ...(o.draft && { draft: true }),
          ...(o.holdAtLimit && { holdAtLimit: true }),
          ...(o.asked && { answerTo: o.asked, ...(isConfirm(o.asked) && { confirm: true }) }),
          ...(verifyDelivery && { verifyDelivery: true, draft: true, idleOnly: o.idle }),
          ...(verifyDelivery && o.codexRun && { codexRun: o.codexRun }),
          ...(o.continuationBudgetMs !== undefined && {
            continuationBudgetMs: o.continuationBudgetMs,
            ...((agy || claude) && { continuationAgent: o.continuationAgent }),
            // Older nodes enforce the original deadline. Updated nodes use their own clock.
            continuationDeadline: Date.now() + o.continuationBudgetMs,
          }),
        }),
        undefined,
        limit,
      )
      const answer = await answerOf(res)
      if (o.lane && isRecord(answer) && answer.deliveryUnknown === true) return uncertain
      if (res.ok && isRecord(answer) && answer.ok === true) {
        // An older agy node acknowledges only with ok. Keep its answer during rolling updates.
        if (isAgyItem(item) && answer.agyDeliveryConfirmed === false) return uncertain
        return !verifyDelivery || answer.codexDeliveryConfirmed === true ? { ok: true } : uncertain
      }
      if (
        (verifyDelivery || agy || isAgyItem(item)) &&
        (limit.aborted || res.status >= 500 || (isRecord(answer) && answer.deliveryUnknown === true))
      )
        return uncertain
      // No answer in time (#876): not sent as far as the master knows; the entry waits and goes
      // again on a later tick, with the same request id (core/message-gate.ts on the node).
      if (limit.aborted) return { ok: false, error: 'node-timeout' }
      if (isOffline(res)) {
        const nowState = deviceState(at.device)
        if (nowState === 'forgotten') return { ok: false, end: true, error: 'node-forgotten' }
        if (nowState === 'revoked') return { ok: false, end: true, error: 'node-revoked' }
        return { ok: false, offline: true, error: 'node-offline' }
      }
      const a = isRecord(answer) ? answer : {}
      return {
        ok: false,
        error: typeof a.error === 'string' && a.error ? a.error : `HTTP ${res.status}`,
        ...(a.code === 'file' && { code: 'file' as const }),
        ...(res.status === 404 && { gone: true }),
        ...(a.busy === true && { busy: true }),
        ...(a.dialog === true && { dialog: true }),
        ...(a.draft === true && { draft: true }),
        ...(a.limit === true && { limit: true }),
        ...(a.draft === true && typeof a.draftId === 'string' && { draftId: a.draftId }),
        // Typed into its input box there, its Enter not confirmed (#1327): not typed again.
        ...(a.unsent === true && { unsent: true }),
        // Its wake there ran and failed (#1389). An older node does not say so: any refusal is a wait then.
        ...(a.wakeFailed === true && { wakeFailed: true }),
        ...(a.wakeRefused === true && { wakeRefused: true }),
        // Held asleep there for a move to another device (#1529).
        ...(a.asleep === true && { asleep: true }),
        ...(a.replaced === true && { replaced: true }),
        ...(a.closed === true && { closed: true }),
        ...(o.continuationBudgetMs !== undefined && isHold(a.held) && { held: a.held }),
        // Being moved to the other agent there (#1117): it waits as for a session at work.
        ...(a.code === 'moving' && { busy: true, moving: true }),
      }
    },
  }
}
