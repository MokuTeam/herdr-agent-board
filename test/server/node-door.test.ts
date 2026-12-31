// The master door on a node (server/node-listener.ts, docs/design/nodes 6.1 to 6.3): a sandbox
// board with `node` in its config, a door port of its own, and masters seeded in its own state
// folder. Every route of the board's table is classified for the door; refusals in both spellings
// of a path; the Host, an Origin, tokens and their rate; a master forgotten ends its streams and
// only its. A board with both `node` and `nodes` serves its door. Without `node` nothing listens,
// the board's route table is the same, and the local hello is byte for byte main's.
import { beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { createNodeStore } from '../../src/adapters/node-store.ts'
import { relayMatch } from '../../src/core/master-relay.ts'
import { doorRefusal, NODE_API } from '../../src/core/node-door.ts'
import { NODE_PORT } from '../../src/core/nodes.ts'
import { REMOTE_API } from '../../src/core/remote.ts'
import { THREAD_FILE_PATH } from '../../src/core/upload-name.ts'
import { HTML_CSP } from '../../src/server/routes/fs.ts'
import { logged, serveBoard, sharedSandbox, unusedPort } from '../support/board-server.ts'
import { type Child, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import {
  NODE_ONLY_ROUTES,
  routeTable,
  stateFolder,
  type TableRoute,
  THREAD_ATTACHMENT_SAMPLE,
} from '../support/tunnel-board.ts'

const TOKEN_A = 'A'.repeat(43)
const TOKEN_B = 'B'.repeat(43)
const ID_A = 'aaaaaaaaaaaa'
const ID_B = 'bbbbbbbbbbbb'
const PACE = { BOARD_TEST_PACE: '0.02' }
const VERSION = String((await Bun.file(join(import.meta.dir, '..', '..', 'package.json')).json()).version)

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
const nodeFolder = (box: Sandbox): string => join(stateFolder(box), 'node')

/** masters.json in the sandbox's state folder, as `board node token` leaves it. */
function seedMasters(box: Sandbox, masters: { id: string; token: string }[]): void {
  mkdirSync(nodeFolder(box), { recursive: true })
  const list = masters.map(m => ({
    id: m.id,
    name: `master ${m.id.slice(0, 1)}`,
    tokenHash: sha(m.token),
    pairedAt: 1795000000000,
    seenAt: null,
    via: 'hand',
  }))
  writeFileSync(join(nodeFolder(box), 'masters.json'), JSON.stringify(list, null, 2), { mode: 0o600 })
}

/** The pane `s1` in the sandbox's fake herdr. */
function oneSession(box: Sandbox): void {
  const snapshot = {
    panes: [{ pane_id: 'p1', agent: 'claude', agent_session: { value: 's1' }, agent_status: 'idle', cwd: box.dir }],
    tabs: [],
    workspaces: [],
  }
  box.state({ 'api snapshot': { result: { snapshot } } })
}

/** Requests to the door as a master's link sends them: its own Host, a token, X-Board on writes. */
function viaDoor(port: number, token?: string) {
  const headersOf = (more: Record<string, string>): Record<string, string> =>
    Object.fromEntries(
      Object.entries({
        host: `127.0.0.1:${port}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...more,
      }).filter(([, v]) => v !== ''),
    )
  const base = `http://127.0.0.1:${port}`
  return {
    get: (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers: headersOf(headers) }),
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: headersOf({ 'content-type': 'application/json', 'x-board': '1', ...headers }),
        body: JSON.stringify(body),
      }),
  }
}

const answer = async (res: Response | Promise<Response>): Promise<[number, unknown]> => {
  const r = await res
  return [r.status, await r.json()]
}

/** A response's status and text; an event stream's content type instead of its text, the stream cancelled. */
async function said(res: Response | Promise<Response>): Promise<[number, string]> {
  const r = await res
  const type = r.headers.get('content-type') ?? ''
  if (!type.startsWith('text/event-stream')) return [r.status, await r.text()]
  await r.body?.cancel()
  return [r.status, type]
}

/** The status line's code of a GET /api/board sent as written, with `Host: <host>` (an empty one too). */
function rawStatus(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(
        `GET /api/board HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${TOKEN_A}\r\nConnection: close\r\n\r\n`,
      ),
    )
    let said = ''
    socket.on('data', chunk => {
      said += chunk.toString('latin1')
    })
    socket.on('error', reject)
    socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(said)?.[1] ?? 0)))
  })
}

/** Whether anything accepts a connection on 127.0.0.1:`port`. */
async function listens(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/hello`, { signal: AbortSignal.timeout(1500) })
    await res.body?.cancel()
    return true
  } catch {
    return false
  }
}

/** What a stream carries from here until it ends; it must end within `ms`. */
async function rest(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 5000): Promise<string> {
  const decoder = new TextDecoder()
  let seen = ''
  const timeout = Bun.sleep(ms).then(() => null)
  for (;;) {
    const next = await Promise.race([reader.read(), timeout])
    if (next === null) throw new Error(`The stream did not end: ${seen}`)
    if (next.done) return seen
    seen += decoder.decode(next.value)
  }
}

/** Whether the stream is still open after `ms`: no end and no `unpaired` in that time. */
async function stillOpen(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<boolean> {
  const decoder = new TextDecoder()
  const deadline = Date.now() + ms
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) return true
    const next = await Promise.race([reader.read(), Bun.sleep(left).then(() => null)])
    if (next === null) return true
    if (next.done || decoder.decode(next.value).includes('unpaired')) return false
  }
}

/** main's hello on the local board, byte for byte (server/remote.ts hello, the remote mode off, no Tailscale names). */
const mainHello = (): string =>
  JSON.stringify({
    board: 'agent-board',
    api: REMOTE_API,
    version: VERSION,
    host: hostname(),
    name: null,
    dnsName: null,
    platform: process.platform,
    remote: false,
  })

/**
 * Each route of the board's table (method, and a RegExp route's source), with the paths that stand
 * for it (`x1` is no session, so no action acts) and what the door does with each: door (on the
 * allowlist) or refused (404 there). A route
 * the board gains without an entry here fails the classification test, so it is never reachable
 * through the door, or refused, by accident.
 */
const CLASSIFIED: Record<string, [method: string, raw: string, door: 'door' | 'refused'][]> = {
  // The master relay (#764): first in a node's own table but for the NetSuite store's check (#860),
  // never the door's; what it passes up to
  // the master is no path of the door's, so a master never asks a node for its own threads.
  'ANY ^\\/(?:api|uploads)\\/': [
    ['GET', '/api/threads', 'refused'],
    ['GET', '/api/threads/events', 'refused'],
    ['POST', '/api/threads/atlas-1', 'refused'],
  ],
  // Passkey window loopback guard for master-scoped settings on a node (#887): local only.
  'ANY ^\\/api\\/master\\/team\\/confirm\\/': [
    ['GET', '/api/master/team/confirm/AAAAAAAAAAAAAAAAAAAAAA', 'refused'],
    ['POST', '/api/master/team/confirm/AAAAAAAAAAAAAAAAAAAAAA', 'refused'],
  ],
  // The NetSuite session store (#860): a bridge on this computer, with its token; a node's own route
  // (first, before the relay) checks it and passes the rest up to its master's store.
  'ANY ^\\/api\\/ns-sessions(?:\\/|$)': [
    ['GET', '/api/ns-sessions/list', 'refused'],
    ['POST', '/api/ns-sessions/entry', 'refused'],
  ],
  'POST /api/ns-sessions/entry': [['POST', '/api/ns-sessions/entry', 'refused']],
  'GET /api/ns-sessions/entry': [['GET', '/api/ns-sessions/entry', 'refused']],
  'POST /api/ns-sessions/touch': [['POST', '/api/ns-sessions/touch', 'refused']],
  'POST /api/ns-sessions/dead': [['POST', '/api/ns-sessions/dead', 'refused']],
  'POST /api/ns-sessions/lock': [['POST', '/api/ns-sessions/lock', 'refused']],
  'POST /api/ns-sessions/unlock': [['POST', '/api/ns-sessions/unlock', 'refused']],
  'GET /api/ns-sessions/list': [['GET', '/api/ns-sessions/list', 'refused']],
  'GET /api/ns-sessions/events': [['GET', '/api/ns-sessions/events', 'refused']],
  'POST /api/ns-sessions/forget': [['POST', '/api/ns-sessions/forget', 'refused']],
  'POST /api/ns-sessions/notify': [['POST', '/api/ns-sessions/notify', 'refused']],
  'GET /api/setup': [['GET', '/api/setup', 'refused']],
  'GET /api/process': [['GET', '/api/process', 'refused']],
  'GET /api/hello': [['GET', '/api/hello', 'door']],
  // Decisions (#487) are this computer's in phase 1: the master's door does not take them.
  'POST /api/decisions': [['POST', '/api/decisions', 'refused']],
  'GET /api/decisions': [['GET', '/api/decisions', 'refused']],
  'GET /api/remote': [['GET', '/api/remote', 'refused']],
  'POST /api/remote': [['POST', '/api/remote', 'refused']],
  'GET /api/board': [['GET', '/api/board', 'door']],
  'GET /api/events': [['GET', '/api/events', 'door']],
  'POST /api/fs/dirs': [['POST', '/api/fs/dirs', 'door']],
  'POST /api/fs/stat': [['POST', '/api/fs/stat', 'door']],
  'POST /api/fs/preview': [['POST', '/api/fs/preview', 'door']],
  'POST /api/fs/html': [['POST', '/api/fs/html', 'door']],
  'POST /api/fs/open': [['POST', '/api/fs/open', 'refused']],
  'POST ^\\/api\\/fs\\/': [
    ['POST', '/api/fs/list', 'refused'],
    ['POST', '/api/fs/%6Fpen', 'refused'],
  ],
  'POST /api/open-url': [['POST', '/api/open-url', 'refused']],
  'GET /api/fs/raw': [['GET', '/api/fs/raw', 'door']],
  'GET /api/fs/html': [['GET', '/api/fs/html', 'door']],
  'GET /api/fs/download': [['GET', '/api/fs/download', 'door']],
  'POST /api/upload': [['POST', '/api/upload', 'door']],
  'GET ^\\/uploads\\/(\\d{4}-\\d{2}-\\d{2})\\/([^/]+)$': [['GET', '/uploads/2026-11-21/a.png', 'door']],
  'POST /api/reveal': [['POST', '/api/reveal', 'refused']],
  'POST /api/settings': [['POST', '/api/settings', 'refused']],
  'POST /api/feature-settings': [['POST', '/api/feature-settings', 'refused']],
  'POST /api/schedule': [['POST', '/api/schedule', 'door']],
  'POST /api/sleep': [['POST', '/api/sleep', 'door']],
  'POST /api/move': [['POST', '/api/move', 'door']],
  'GET /api/archive': [['GET', '/api/archive', 'door']],
  'POST /api/archive': [['POST', '/api/archive', 'door']],
  // The archive panel's parked entries (#295): not in 6.2.
  'POST /api/archive/held': [['POST', '/api/archive/held', 'refused']],
  'POST /api/todos': [['POST', '/api/todos', 'door']],
  'POST ^\\/api\\/secret\\/([0-9a-f]{12})$': [['POST', '/api/secret/0123456789ab', 'door']],
  // the owner's secret store (Settings → Secrets…): this computer's page and the board's own server only
  'GET /api/secrets': [['GET', '/api/secrets', 'refused']],
  'POST /api/secrets': [['POST', '/api/secrets', 'refused']],
  'GET /api/launch/options': [['GET', '/api/launch/options', 'door']],
  'POST /api/launch': [['POST', '/api/launch', 'refused']],
  'POST ^\\/api\\/launch\\/([\\w-]+)\\/dismiss$': [['POST', '/api/launch/l1/dismiss', 'door']],
  'POST ^\\/api\\/launch\\/([\\w-]+)\\/(focus|trust|close)$': [
    ['POST', '/api/launch/l1/trust', 'door'],
    ['POST', '/api/launch/l1/focus', 'refused'],
    ['POST', '/api/launch/l1/close', 'door'],
  ],
  'POST ^\\/api\\/launch': [['POST', '/api/launch/l1', 'refused']],
  'ANY ^\\/api\\/term\\/': [
    ['GET', '/api/term/x1/agent/stream', 'door'],
    ['GET', '/api/term/x1/shell/stream', 'door'],
    ['POST', '/api/term/x1/agent/input', 'door'],
    ['POST', '/api/term/x1/shell/open', 'door'],
    ['POST', '/api/term/x1/shell/close', 'door'],
    ['POST', '/api/term/x1/shell/focus', 'refused'],
    ['POST', '/api/term/x1/agent/focus', 'refused'],
    ['POST', '/api/term/x1/agent/stream', 'refused'],
  ],
  'ANY ^\\/api\\/browser\\/': [
    ['GET', '/api/browser/x1/tabs', 'door'],
    ['GET', '/api/browser/x1/stream', 'door'],
    ['POST', '/api/browser/x1/input', 'door'],
    ['POST', '/api/browser/x1/tabs', 'refused'],
    ['GET', '/api/browser/x1/input', 'refused'],
    ['GET', '/api/browser/x1/other', 'refused'],
  ],
  'ANY ^\\/api\\/session\\/([^/]+)(?:\\/(\\w+))?$': [
    ['GET', '/api/session/x1', 'door'],
    ['POST', '/api/session/x1/wake', 'door'],
    ['POST', '/api/session/x1', 'refused'],
    ['GET', '/api/session/x1/wake', 'refused'],
  ],
  'GET ^\\/api\\/session\\/([^/]+)\\/changes$': [['GET', '/api/session/x1/changes', 'door']],
  'GET ^\\/api\\/session\\/([^/]+)\\/history$': [['GET', '/api/session/x1/history', 'door']],
  'GET ^\\/api\\/session\\/([^/]+)\\/meter$': [['GET', '/api/session/x1/meter', 'door']],
  // Card chat's slash commands (#191): not in 6.2 yet.
  'GET ^\\/api\\/session\\/([^/]+)\\/commands$': [['GET', '/api/session/x1/commands', 'refused']],
  'GET ^\\/api\\/session\\/([^/]+)$': [['GET', '/api/session/x1', 'door']],
  'GET ^\\/api\\/session\\/([^/]+)\\/helper\\/([A-Za-z0-9-]{1,120})$': [
    ['GET', '/api/session/x1/helper/h1', 'refused'],
  ],
  'POST ^\\/api\\/session\\/([^/]+)\\/(answer|permit|archive|workspace|fork|handoff|stop|sendnow)$': [
    ['POST', '/api/session/x1/answer', 'door'],
    ['POST', '/api/session/x1/permit', 'door'],
    ['POST', '/api/session/x1/archive', 'door'],
    ['POST', '/api/session/x1/workspace', 'door'],
    ['POST', '/api/session/x1/fork', 'door'],
    ['POST', '/api/session/x1/handoff', 'door'],
    ['POST', '/api/session/x1/stop', 'door'],
    ['POST', '/api/session/x1/sendnow', 'door'],
  ],
  'POST ^\\/api\\/session\\/([^/]+)\\/(mokupilot)$': [['POST', '/api/session/x1/mokupilot', 'refused']],
  'POST ^\\/api\\/session\\/([^/]+)\\/aside$': [['POST', '/api/session/x1/aside', 'door']],
  // board switch (#1117): the master asks a node's board to move its session; the card's commit and
  // the recovery of a move cut short are the node's own command's, never the door's.
  'POST ^\\/api\\/session\\/([^/]+)\\/switch$': [['POST', '/api/session/x1/switch', 'door']],
  'POST /api/switch/commit': [['POST', '/api/switch/commit', 'refused']],
  'POST /api/switch/recover': [['POST', '/api/switch/recover', 'refused']],
  'POST ^\\/api\\/session\\/([^/]+)\\/(focus|wake|sleep|restart|message|urgent)$': [
    ['POST', '/api/session/x1/focus', 'refused'],
    ['POST', '/api/session/x1/wake', 'door'],
    ['POST', '/api/session/x1/sleep', 'door'],
    ['POST', '/api/session/x1/restart', 'door'],
    ['POST', '/api/session/x1/message', 'door'],
    ['POST', '/api/session/x1/urgent', 'door'],
  ],
  'POST ^\\/api\\/session\\/([^/]+)\\/(\\w+)$': [
    ['POST', '/api/session/x1/rename', 'door'],
    ['POST', '/api/session/x1/card', 'door'],
    ['POST', '/api/session/x1/callstart', 'door'],
    ['POST', '/api/session/x1/callend', 'door'],
    ['POST', '/api/session/x1/callreport', 'door'],
    // A reaction to a message of the thread stays with the board it was set on.
    ['POST', '/api/session/x1/react', 'refused'],
    ['POST', '/api/session/x1/other', 'refused'],
  ],
  // For the board on this computer only (core/remote.ts localOnly), and the rest of the board's
  // settings and its other features: none is on the allowlist.
  'GET /api/access': [['GET', '/api/access', 'refused']],
  'GET /api/access/server-command': [['GET', '/api/access/server-command', 'refused']],
  'POST /api/access': [['POST', '/api/access', 'refused']],
  'GET /api/links/log': [['GET', '/api/links/log', 'refused']],
  'GET /api/mokupilot': [['GET', '/api/mokupilot', 'refused']],
  'POST /api/mokupilot': [['POST', '/api/mokupilot', 'refused']],
  'POST /api/mokupilot/launch': [['POST', '/api/mokupilot/launch', 'refused']],
  'GET /api/presence': [['GET', '/api/presence', 'refused']],
  'POST /api/presence': [['POST', '/api/presence', 'refused']],
  // The board's MCP (#813): this computer's own sessions only, never a master's.
  'ANY /mcp': [
    ['POST', '/mcp', 'refused'],
    ['GET', '/mcp', 'refused'],
  ],
  // the away journal (#489) is this computer's owner's, as presence is: phase 1 stays local
  'GET /api/journal': [['GET', '/api/journal', 'refused']],
  'POST /api/journal': [['POST', '/api/journal', 'refused']],
  'GET /api/team': [['GET', '/api/team', 'refused']],
  'GET ^\\/api\\/team\\/thread\\/([^/]+)$': [['GET', '/api/team/thread/p1', 'refused']],
  'POST /api/team/send': [['POST', '/api/team/send', 'refused']],
  'GET /api/team/threads': [['GET', '/api/team/threads', 'refused']],
  'GET ^\\/api\\/team\\/threads\\/([^/]+)\\/([^/]+)$': [['GET', '/api/team/threads/team/general', 'refused']],
  'POST /api/team/post': [['POST', '/api/team/post', 'refused']],
  'POST /api/team/upload': [['POST', '/api/team/upload', 'refused']],
  'GET ^\\/api\\/team\\/files\\/([^/]+)\\/([^/]+)\\/([^/]+)\\/([^/]+)$': [
    ['GET', '/api/team/files/team/general/id/photo.png', 'refused'],
  ],
  'POST /api/team/react': [['POST', '/api/team/react', 'refused']],
  'POST /api/team/agent-react': [['POST', '/api/team/agent-react', 'refused']],
  'POST ^\\/api\\/team\\/threads\\/([^/]+)\\/([^/]+)\\/(assign|release|mute|unmute|hide|unhide|mentions|all)$': [
    ['POST', '/api/team/threads/team/general/mute', 'refused'],
    ['POST', '/api/team/threads/team/general/hide', 'refused'],
    ['POST', '/api/team/threads/team/general/unhide', 'refused'],
    ['POST', '/api/team/threads/team/general/mentions', 'refused'],
    ['POST', '/api/team/threads/team/general/all', 'refused'],
  ],
  'POST /api/team/listen': [['POST', '/api/team/listen', 'refused']],
  'GET /api/team/agents': [['GET', '/api/team/agents', 'refused']],
  // The peers' agent directories (#832) and the owner's service agents (#819): Team stays local.
  'GET /api/team/directory': [['GET', '/api/team/directory', 'refused']],
  'POST /api/team/agents': [['POST', '/api/team/agents', 'refused']],
  'POST /api/team/services': [['POST', '/api/team/services', 'refused']],
  'POST /api/team/draft': [['POST', '/api/team/draft', 'refused']],
  'POST /api/team/lane-word': [['POST', '/api/team/lane-word', 'refused']],
  'POST ^\\/api\\/team\\/draft\\/([^/]+)\\/(send|discard)$': [['POST', '/api/team/draft/d1/send', 'refused']],
  'POST /api/team/trust': [['POST', '/api/team/trust', 'refused']],
  'POST ^\\/api\\/team\\/threads\\/team\\/([^/]+)\\/members$': [
    ['POST', '/api/team/threads/team/general/members', 'refused'],
  ],
  // A team channel's delete, leave and restore (#855): the owner's, as its members are.
  'POST ^\\/api\\/team\\/threads\\/team\\/([^/]+)\\/delete$': [
    ['POST', '/api/team/threads/team/general/delete', 'refused'],
  ],
  'POST ^\\/api\\/team\\/threads\\/team\\/([^/]+)\\/leave$': [
    ['POST', '/api/team/threads/team/general/leave', 'refused'],
  ],
  'POST ^\\/api\\/team\\/threads\\/team\\/([^/]+)\\/restore$': [
    ['POST', '/api/team/threads/team/general/restore', 'refused'],
  ],
  'GET /api/team/welcome': [['GET', '/api/team/welcome', 'refused']],
  'POST /api/team/welcome': [['POST', '/api/team/welcome', 'refused']],
  'ANY /api/owner-services': [
    ['GET', '/api/owner-services', 'refused'],
    ['POST', '/api/owner-services', 'refused'],
  ],
  'GET /api/team/passkeys': [['GET', '/api/team/passkeys', 'refused']],
  'POST /api/team/passkeys': [['POST', '/api/team/passkeys', 'refused']],
  'GET /api/team/confirm': [['GET', '/api/team/confirm', 'refused']],
  'GET ^\\/api\\/team\\/confirm\\/([^/]+)$': [['GET', '/api/team/confirm/AAAAAAAAAAAAAAAAAAAAAA', 'refused']],
  'POST ^\\/api\\/team\\/confirm\\/([^/]+)$': [['POST', '/api/team/confirm/AAAAAAAAAAAAAAAAAAAAAA', 'refused']],
  'GET /api/team/unread': [['GET', '/api/team/unread', 'refused']],
  'POST /api/team/read': [['POST', '/api/team/read', 'refused']],
  'POST /api/team/focus': [['POST', '/api/team/focus', 'refused']],
  'GET /api/threads-settings': [['GET', '/api/threads-settings', 'refused']],
  'POST /api/threads-settings': [['POST', '/api/threads-settings', 'refused']],
  'GET /api/threads': [['GET', '/api/threads', 'refused']],
  [`GET ${THREAD_FILE_PATH.source}`]: [['GET', THREAD_ATTACHMENT_SAMPLE, 'refused']],
  [`POST ${THREAD_FILE_PATH.source}`]: [['POST', THREAD_ATTACHMENT_SAMPLE, 'refused']],
  'GET /api/threads/events': [['GET', '/api/threads/events', 'refused']],
  'GET ^\\/api\\/threads\\/([^/]+)$': [['GET', '/api/threads/atlas-1', 'refused']],
  'POST /api/threads': [['POST', '/api/threads', 'refused']],
  'POST ^\\/api\\/threads\\/([^/]+)$': [['POST', '/api/threads/atlas-1', 'refused']],
  'GET /api/time': [['GET', '/api/time', 'refused']],
  'POST /api/time': [['POST', '/api/time', 'refused']],
  'GET /api/time-settings': [['GET', '/api/time-settings', 'refused']],
  'POST /api/time-settings': [['POST', '/api/time-settings', 'refused']],
  'GET /api/spend': [['GET', '/api/spend', 'door']],
  'POST /api/calendar-reminders': [['POST', '/api/calendar-reminders', 'refused']],
  'GET /api/calendar': [['GET', '/api/calendar', 'refused']],
  'POST /api/calendar': [['POST', '/api/calendar', 'refused']],
  'GET /api/calendar-settings': [['GET', '/api/calendar-settings', 'refused']],
  'POST /api/calendar-settings': [['POST', '/api/calendar-settings', 'refused']],
  'POST /api/seasons': [['POST', '/api/seasons', 'refused']],
  // the winter (#1414) is the master's own, as presence is: nothing of it goes through a node's door
  'GET /api/winter': [['GET', '/api/winter', 'refused']],
  'POST /api/winter': [['POST', '/api/winter', 'refused']],
  'GET /api/backup': [['GET', '/api/backup', 'refused']],
  'POST /api/backup': [['POST', '/api/backup', 'refused']],
  'GET /api/self-update': [['GET', '/api/self-update', 'refused']],
  'POST /api/self-update': [['POST', '/api/self-update', 'refused']],
  'GET /api/housekeeping': [['GET', '/api/housekeeping', 'refused']],
  'POST /api/housekeeping': [['POST', '/api/housekeeping', 'refused']],
  'POST /api/log': [['POST', '/api/log', 'refused']],
  'GET /api/wake': [['GET', '/api/wake', 'refused']],
  'POST /api/wake': [['POST', '/api/wake', 'refused']],
  'POST /api/categories': [['POST', '/api/categories', 'refused']],
  'POST /api/profiles': [['POST', '/api/profiles', 'refused']],
  'GET /omarchy-theme.css': [['GET', '/omarchy-theme.css', 'refused']],
  'GET ^': [
    ['GET', '/', 'refused'],
    ['GET', '/app.js', 'refused'],
  ],
}

/** The board's route table, kept from the node board for the board without `node`. */
let nodeTable: TableRoute[] = []

const listening = (proc: Child, port: number): boolean =>
  logged(proc, `node door: listening on 127.0.0.1:${port} as server-1`)

describe('the master door', () => {
  const shared = sharedSandbox()
  let box: Sandbox
  let url = ''
  let doorPort = 0
  let proc: Child
  let master: ReturnType<typeof viaDoor>

  beforeAll(async () => {
    box = await shared()
    oneSession(box)
    seedMasters(box, [
      { id: ID_A, token: TOKEN_A },
      { id: ID_B, token: TOKEN_B },
    ])
    doorPort = await unusedPort()
    ;({ url, proc } = await serveBoard(
      box,
      { language: 'en', node: { id: 'server-1', port: doorPort, workRoot: box.dir } },
      { TEST_ROUTE_TABLE: '1', ...PACE },
    ))
    nodeTable = routeTable(proc)
    master = viaDoor(doorPort, TOKEN_A)
    await until(() => listening(proc, doorPort))
  }, 30_000)

  test("hello before the token: the board's own hello and node, the local one as it was", async () => {
    const local = await (await fetch(`${url}/api/hello`)).text()
    expect(local).toBe(mainHello())
    const [status, body] = await answer(viaDoor(doorPort).get('/api/hello'))
    expect(status).toBe(200)
    expect(body).toEqual({ ...JSON.parse(local), node: { api: NODE_API, id: 'server-1', claimed: true } })
  })

  test('every route of the board’s table is classified for the door, and the door does what the class says', async () => {
    const keyOf = (r: TableRoute): string => `${r.method} ${r.path}`
    const missing = nodeTable.map(keyOf).filter(k => !(k in CLASSIFIED))
    expect(missing).toEqual([])
    const stale = Object.keys(CLASSIFIED).filter(k => !nodeTable.some(r => keyOf(r) === k))
    expect(stale).toEqual([])
    const NOT_FOUND = JSON.stringify({ error: 'not found' })
    for (const r of nodeTable) {
      for (const [method, raw, door] of CLASSIFIED[keyOf(r)] ?? []) {
        if (r.path.startsWith('^')) expect([raw, new RegExp(r.path).test(raw)]).toEqual([raw, true])
        const refused = doorRefusal(method, raw, decodeURIComponent(raw))
        expect([method, raw, refused === null ? 'door' : 'refused']).toEqual([method, raw, door])
        // Through the door: a refused one is the door's 404. An allowed one reaches the board: a GET
        // answers as the web board answers it (hello aside, which has its own test), a POST is not
        // the door's 404. A GET the node's own page passes up to its master (#786, the relay's
        // table: the launch options) is the node's own answer on the door, which has no relay; the
        // page's is the master's, and no master holds the relay's stream here. One that goes up only for
        // another machine's session (#1573) names none here: the page's answer is the node's too.
        const [status, text] = await said(method === 'GET' ? master.get(raw) : master.post(raw, {}))
        const up = relayMatch(method, raw, () => true)
        if (door === 'refused') expect([method, raw, status, text]).toEqual([method, raw, 404, NOT_FOUND])
        else if (method === 'POST')
          expect([method, raw, status === 404 && text === NOT_FOUND]).toEqual([method, raw, false])
        else if (up?.kind === 'table' && !up.entry.when) {
          expect([method, raw, status]).toEqual([method, raw, 200])
          const [pageStatus, pageText] = await said(fetch(url + raw))
          expect([method, raw, pageStatus, JSON.parse(pageText).error]).toEqual([
            method,
            raw,
            503,
            'node-master-offline',
          ])
        } else if (raw !== '/api/hello')
          expect([method, raw, status, text]).toEqual([method, raw, ...(await said(fetch(url + raw)))])
      }
    }
  }, 60_000)

  test('through the door: the payload and the card; the refused ones in any spelling', async () => {
    // The node's own payload, its session in it, once the board has read herdr.
    const keys = async (): Promise<string[]> => {
      const res = await master.get('/api/board')
      expect(res.status).toBe(200)
      return ((await res.json()) as { items: { key: string }[] }).items.map(i => i.key)
    }
    let seen: string[] = []
    const deadline = Date.now() + 10_000
    for (;;) {
      seen = await keys()
      if (seen.includes('s1') || Date.now() > deadline) break
      await Bun.sleep(50)
    }
    expect(seen).toContain('s1')
    expect((await master.get('/api/session/s1')).status).toBe(200)
    for (const [method, raw] of [
      ['POST', '/api/fs/%6Fpen'],
      ['GET', '/api/%72emote'],
      ['POST', '/api/fs/open'],
      ['GET', '/api/process'],
      ['POST', '/api/session/s1/focus'],
      ['GET', '/api/access'],
    ] as const) {
      const res = method === 'GET' ? master.get(raw) : master.post(raw, { path: box.dir })
      expect([method, raw, ...(await answer(res))]).toEqual([method, raw, 404, { error: 'not found' }])
    }
    // A path that does not decode.
    expect(await answer(master.get('/api/session/%E0%A4%A/changes'))).toEqual([400, { error: 'path' }])
    // A write without X-Board.
    expect(await answer(master.post('/api/sleep', { keys: [] }, { 'x-board': '' }))).toEqual([403, { error: 'header' }])
  })

  test('HTML quick look ticket round trip through the door (#1006): POST mints, GET serves with HTML_CSP and sandbox, single use, own files refused', async () => {
    const htmlFile = join(box.dir, 'report.html')
    const htmlBody = '<!doctype html><html><body><script>window.x=1</script></body></html>'
    writeFileSync(htmlFile, htmlBody)
    const ownHtml = join(nodeFolder(box), 'own.html')
    writeFileSync(ownHtml, '<p>secret</p>')

    expect(await answer(master.post('/api/fs/html', { path: htmlFile }, { 'x-board': '' }))).toEqual([
      403,
      { error: 'header' },
    ])
    expect((await master.post('/api/fs/html', { path: ownHtml })).status).toBe(403)
    expect(await answer(master.post('/api/fs/%68tml', { path: htmlFile }))).toEqual([404, { error: 'not found' }])
    expect(await answer(master.get('/api/fs/%68tml?ticket=abc'))).toEqual([404, { error: 'not found' }])

    const [mintStatus, mintBody] = await answer(master.post('/api/fs/html', { path: htmlFile }))
    expect(mintStatus).toBe(200)
    const { ticket } = mintBody as { ticket: string }
    expect(typeof ticket).toBe('string')
    expect(ticket.length).toBeGreaterThan(0)

    const served = await master.get(`/api/fs/html?ticket=${encodeURIComponent(ticket)}`)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(served.headers.get('content-security-policy')).toBe(HTML_CSP)
    expect(HTML_CSP).toMatch(/sandbox allow-scripts allow-popups(;|$)/)
    expect(HTML_CSP).not.toMatch(/allow-same-origin/)
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    expect(served.headers.get('cache-control')).toBe('no-store')
    expect(await served.text()).toBe(htmlBody)

    expect(await answer(master.get(`/api/fs/html?ticket=${encodeURIComponent(ticket)}`))).toEqual([
      403,
      { error: 'ticket' },
    ])
  })

  test("GET /api/node/status on the door: the node's facts; the web board has no such route", async () => {
    const [status, body] = await answer(master.get('/api/node/status'))
    expect(status).toBe(200)
    expect(body).toMatchObject({
      api: 1,
      id: 'server-1',
      version: VERSION,
      platform: process.platform,
      arch: process.arch,
      sessions: { awake: 1, working: 0, asleep: 0 },
      launches: 0,
      profiles: expect.any(Array),
      agents: expect.any(Array),
    })
    const s = body as { cpus: number; memTotalMb: number; workRootFreeMb: number | null; commit: string; at: number }
    expect(s.cpus).toBeGreaterThan(0)
    expect(s.memTotalMb).toBeGreaterThan(0)
    expect(typeof s.workRootFreeMb).toBe('number')
    expect(typeof s.commit).toBe('string')
    expect(Math.abs(s.at - Date.now())).toBeLessThan(60_000)
    // The web board answers it as any path it has no route for.
    const none = await answer(fetch(`${url}/api/no-such-route`))
    expect(await answer(fetch(`${url}/api/node/status`))).toEqual(none)
  })

  test("POST /api/node/master-flags through the door (#775): kept beside the config, the node's page shows them as the master's", async () => {
    const flags = {
      master: 'laptop',
      on: ['presence', 'watches', 'todos'],
      presence: { state: 'away', since: 1000, by: 'user', mode: 'auto' },
    }
    expect(await answer(master.post('/api/node/master-flags', flags))).toEqual([200, { ok: true }])
    const kept = JSON.parse(readFileSync(join(stateFolder(box), 'node', 'master-flags.json'), 'utf8'))
    expect(kept).toMatchObject(flags)
    // The user's presence where the node's hooks read it.
    expect(JSON.parse(readFileSync(join(stateFolder(box), 'presence.json'), 'utf8'))).toEqual({
      state: 'away',
      since: 1000,
      by: 'user',
    })
    let shown = ''
    for (const deadline = Date.now() + 5000; Date.now() < deadline; await Bun.sleep(20)) {
      const [, board] = await answer(fetch(`${url}/api/board`, { headers: { 'x-board': '1' } }))
      shown = (board as { masterFlags?: { on: string[] } }).masterFlags?.on.join() ?? ''
      if (shown) break
    }
    expect(shown).toBe('presence,watches,todos')
    // Not the door's: the web board has no such route.
    expect(
      (
        await fetch(`${url}/api/node/master-flags`, {
          method: 'POST',
          headers: { 'x-board': '1', 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).not.toBe(200)
  })

  test('the Host must name loopback, any port; a request with an Origin is refused, before the token', async () => {
    // A forward lands on whatever local port is free: a loopback name passes with any port, or none.
    for (const host of [
      `localhost:${doorPort}`,
      `127.0.0.1:${doorPort + 1}`,
      'localhost:50123',
      '127.0.0.1',
      `[::1]:${doorPort}`,
      'LOCALHOST:7',
    ])
      expect([host, (await master.get('/api/board', { host })).status]).toEqual([host, 200])
    // Another name, one that only starts like loopback, or none: a page of another site.
    for (const host of [
      `board.example.com:${doorPort}`,
      `evil.example:${doorPort}`,
      `127.0.0.1.evil.example:${doorPort}`,
      `localhost.evil.example:${doorPort}`,
      `[::2]:${doorPort}`,
    ])
      expect([host, ...(await answer(master.get('/api/board', { host })))]).toEqual([host, 403, { error: 'host' }])
    expect(await rawStatus(doorPort, '')).toBe(403)
    for (const origin of [`http://127.0.0.1:${doorPort}`, 'https://evil.example', 'null']) {
      expect([origin, ...(await answer(master.get('/api/hello', { origin })))]).toEqual([
        origin,
        403,
        { error: 'origin' },
      ])
      expect([origin, ...(await answer(master.get('/api/board', { origin })))]).toEqual([
        origin,
        403,
        { error: 'origin' },
      ])
    }
  })

  test('two masters with a token each both get in; forgetting one ends only its streams, within the paced poll', async () => {
    const a = await master.get('/api/events')
    const b = await viaDoor(doorPort, TOKEN_B).get('/api/events')
    expect([a.status, b.status]).toEqual([200, 200])
    const readA = a.body?.getReader()
    const readB = b.body?.getReader()
    if (!readA || !readB) throw new Error('no stream')
    // Their first payload.
    await readA.read()
    await readB.read()
    // Forgotten as `board node forget` does it, from another process than the board's.
    const at = Date.now()
    expect(createNodeStore({ dir: nodeFolder(box) }).forget(ID_A)).toBe(true)
    const seen = await rest(readA, 3000)
    expect(seen).toContain('event: unpaired')
    expect(Date.now() - at).toBeLessThan(3000)
    expect(await stillOpen(readB, 500)).toBe(true)
    await readB.cancel()
    expect(await answer(master.get('/api/board'))).toEqual([401, { error: 'token' }])
    expect((await viaDoor(doorPort, TOKEN_B).get('/api/board')).status).toBe(200)
    // B is still there: the node is still claimed.
    expect(((await (await viaDoor(doorPort).get('/api/hello')).json()) as { node: unknown }).node).toEqual({
      api: 1,
      id: 'server-1',
      claimed: true,
    })
  })
})

describe('wrong tokens', () => {
  test('no token and wrong tokens: 401, past five a minute 429; the right token still opens', async () => {
    const box = await sandbox()
    seedMasters(box, [{ id: ID_A, token: TOKEN_A }])
    const doorPort = await unusedPort()
    const { proc } = await serveBoard(box, { language: 'en', node: { id: 'server-1', port: doorPort } }, PACE)
    await until(() => listening(proc, doorPort))
    const tries = [
      () => viaDoor(doorPort).get('/api/board'),
      () => viaDoor(doorPort, 'W'.repeat(43)).get('/api/board'),
      () => viaDoor(doorPort).get('/api/board', { authorization: 'Bearer short' }),
      () => viaDoor(doorPort).get('/api/board', { authorization: `Basic ${TOKEN_A}` }),
      () => viaDoor(doorPort, TOKEN_B).get('/api/events'),
    ]
    for (const send of tries) expect(await answer(send())).toEqual([401, { error: 'token' }])
    const limited = await viaDoor(doorPort, 'X'.repeat(43)).get('/api/board')
    expect([limited.status, await limited.json()]).toEqual([429, { error: 'limited' }])
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await viaDoor(doorPort, TOKEN_A).get('/api/board')).status).toBe(200)
    // hello needs no token: it answers whatever the count.
    expect((await viaDoor(doorPort).get('/api/hello')).status).toBe(200)

    // masters.json a crash cut short is put back from its good copy (#1232): the master gets in.
    const masters = join(nodeFolder(box), 'masters.json')
    const good = readFileSync(masters, 'utf8')
    writeFileSync(masters, good.slice(0, 40))
    const { atime, mtime } = statSync(`${masters}.good`)
    utimesSync(masters, atime, mtime)
    expect((await viaDoor(doorPort, TOKEN_A).get('/api/board')).status).toBe(200)
    expect(readFileSync(masters, 'utf8')).toBe(good)
    // A broken hand edit is not (#1416), nor anything with no good copy that parses either: no master is
    // turned away as a wrong token, and nothing of the file is told before a token checks out; the
    // hello says only that it is damaged.
    for (const copy of [good, '{ half']) {
      writeFileSync(`${masters}.good`, copy)
      writeFileSync(masters, '{ half')
      expect(await answer(viaDoor(doorPort, TOKEN_A).get('/api/board'))).toEqual([500, { error: 'server' }])
      const [status, hello] = await answer(viaDoor(doorPort).get('/api/hello'))
      expect([status, (hello as { node: unknown }).node]).toEqual([
        200,
        { api: 1, id: 'server-1', claimed: true, damaged: 'masters' },
      ])
    }
  }, 30_000)
})

describe('a board with both node and nodes', () => {
  test('starts, serves its door, and its own board as before (21.3)', async () => {
    const box = await sandbox()
    seedMasters(box, [{ id: ID_A, token: TOKEN_A }])
    const doorPort = await unusedPort()
    const { url, proc } = await serveBoard(
      box,
      { language: 'en', nodes: { id: 'laptop' }, node: { id: 'server-1', port: doorPort } },
      PACE,
    )
    await until(() => listening(proc, doorPort))
    expect((await answer(viaDoor(doorPort, TOKEN_A).get('/api/node/status')))[1]).toMatchObject({ id: 'server-1' })
    expect((await fetch(`${url}/api/board`)).status).toBe(200)
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe(mainHello())
  }, 30_000)
})

describe('without node', () => {
  test('nothing listens, nothing is logged, the route table and the local hello are main’s; config.json’s node turns the door on and off live', async () => {
    const box = await sandbox()
    const webPort = await unusedPort()
    let doorPort = await unusedPort()
    while (doorPort === webPort) doorPort = await unusedPort()
    const defaultFree = !(await listens(NODE_PORT))
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      refreshSec: 3600,
      port: webPort,
    }
    // The sandbox's own config.json, never this computer's.
    const configPath = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')
    mkdirSync(join(configPath, '..'), { recursive: true })
    writeFileSync(configPath, JSON.stringify(cfg, null, 2))
    const { proc } = await serveBoard(box, cfg, { TEST_LIVE_CONFIG: '1', TEST_ROUTE_TABLE: '1', ...PACE })
    const url = `http://127.0.0.1:${webPort}`
    const reloads = (): number => proc.messages.filter(m => (m as { reloaded?: boolean }).reloaded).length

    // The same table, in the same order, as the board with `node` without the three routes only a
    // node puts first: the NetSuite store's check of its bridge's token (#860), the passkey
    // loopback guard for master-scoped settings (#887), then the master relay (#764). The door
    // adds no route to it.
    expect(nodeTable.slice(0, NODE_ONLY_ROUTES.length)).toEqual(NODE_ONLY_ROUTES)
    expect(routeTable(proc)).toEqual(nodeTable.slice(NODE_ONLY_ROUTES.length))
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe(mainHello())
    expect(await listens(doorPort)).toBe(false)
    if (defaultFree) expect(await listens(NODE_PORT)).toBe(false)
    expect(proc.messages.some(m => (m as { log?: string }).log?.includes('node door'))).toBe(false)
    expect(existsSync(nodeFolder(box))).toBe(false)

    // `node` added by hand: the door opens on its port; the local hello stays as it was.
    let before = reloads()
    writeFileSync(configPath, JSON.stringify({ ...cfg, node: { id: 'server-1', port: doorPort } }, null, 2))
    await until(() => reloads() > before)
    await until(() => listening(proc, doorPort))
    expect((await answer(viaDoor(doorPort).get('/api/hello')))[1]).toMatchObject({
      node: { api: 1, id: 'server-1', claimed: false },
    })
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe(mainHello())

    // Another port: the door moves, the old one is free.
    let moved = await unusedPort()
    while (moved === webPort || moved === doorPort) moved = await unusedPort()
    before = reloads()
    writeFileSync(configPath, JSON.stringify({ ...cfg, node: { id: 'server-1', port: moved } }, null, 2))
    await until(() => reloads() > before)
    await until(() => listening(proc, moved))
    expect(await listens(doorPort)).toBe(false)
    expect((await answer(viaDoor(moved).get('/api/hello')))[0]).toBe(200)
    doorPort = moved

    // Taken out again: the port is free.
    before = reloads()
    writeFileSync(configPath, JSON.stringify(cfg, null, 2))
    await until(() => reloads() > before)
    await until(() => logged(proc, 'node door: closed'))
    expect(await listens(doorPort)).toBe(false)
  }, 30_000)
})
