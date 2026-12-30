// `board mcp` (#394, docs/design/threads 5.4): the threads as an MCP server on stdio, for a harness
// whose sessions cannot run a command. Two tools, so that the schema a session carries stays small:
// `threads` reads (list, show, changes) and `thread` writes (new, post, ask, set, watch). Each call
// is the `board thread` command run in this process, as the session that started the server (or
// the one --session names; else the owner), and returns the same lines the command prints. The
// tool list is fixed when the server starts and never changes while it runs: a session's tools are
// part of its cached prefix.
//
// JSON-RPC 2.0, one message a line on stdin and stdout; stdout carries nothing else, logs go to
// stderr. Methods: initialize, notifications/initialized, ping, tools/list, tools/call.

/** The most of a child's output kept, per stream. */
export const OUT_MAX = 256 * 1024

/** One run of `board thread <argv>`: its exit code and the lines it printed. */
export interface ThreadRun {
  code: number
  out: string[]
  err: string[]
}

export interface McpOptions {
  version: string
  /** Runs `board thread <argv>` as the server's session; never throws for a refusal, only prints it. */
  run: (argv: string[]) => Promise<ThreadRun>
}

export interface AgentsMcpOptions {
  version: string
  /** Lists all reachable sessions on the board (`board agents`). */
  listAgents: () => Promise<ThreadRun>
  /** Queues a message to a session on the board (`board send [--now] <to> <message>`). */
  laneMaster?: (args: string[]) => Promise<ThreadRun>
  sendMessage: (to: string, message: string, opts?: { now?: boolean; lane?: boolean }) => Promise<ThreadRun>
}

export const masterFields = {
  lane: { type: 'string', description: 'Category id or id/sub' },
  master: { type: 'string', description: 'Session name or key, - to clear' },
  backup: { type: 'string', description: 'Backup session name or key, - to clear' },
  force: { type: 'boolean', description: 'Override another assignment only at the owner’s request' },
} as const
export function masterArgs(args: Record<string, unknown>) {
  const lane = str(args.lane, 'lane')?.trim()
  if (!lane || lane.startsWith('-')) throw new Bad('master needs a lane')
  const argv = [lane]
  for (const field of ['master', 'backup'] as const) {
    if (args[field] === undefined) continue
    const value = str(args[field], field)?.trim()
    if (!value || value.startsWith('--')) throw new Bad('Expected a session or -')
    argv.push(`--${field}`, value)
  }
  if (args.force !== undefined && typeof args.force !== 'boolean') throw new Bad('force must be a boolean')
  if (args.force) argv.push('--force')
  return argv
}
const masterTool = {
  name: 'LaneMaster',
  description: 'Show a category assignment, or change the supplied roles. Use - to clear a role.',
  inputSchema: { type: 'object', properties: masterFields, required: ['lane'], additionalProperties: false },
}

const STATUSES = ['next', 'doing', 'waiting', 'owner', 'done', 'dropped']

/** The two agent-communication tools (`board mcp --agents`, #628). */
export const AGENT_TOOLS = [
  {
    name: 'ListAgents',
    description:
      'List all agent sessions on the board (Claude, Antigravity, pi, Codex; running and sleeping; across profiles and connected nodes). Use SendMessage to reach any session by name (or "Name [ref]" when two share a name).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'SendMessage',
    description:
      'Send a message to another session on the board (Claude, Antigravity, pi, Codex, or on a connected device). The board types it in, even while the target works (Antigravity and pi get it once they are free), waking it first if it sleeps; the reply comes back as a board reminder. Set now: true for urgent messages only (types mid-turn into Claude Code, falls back to the queue otherwise).',
    inputSchema: {
      type: 'object',
      properties: {
        lane: { type: 'string', description: 'Category id or id/sub instead of to. Queued for its master.' },
        to: { type: 'string', description: 'Target session name, "Name [ref]", or key from ListAgents' },
        message: { type: 'string', description: 'Message text to send (at most 2000 characters)' },
        now: {
          type: 'boolean',
          description: 'urgent only: type in mid-turn right away; falls back to the queue if not possible',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
] as const

/** The two tools (5.4). Small on purpose: every session that has the server carries this text. */
/**
 * The tools without what only a service's grant brings (#1402, #1647): as they were before it. `options`
 * of `thread` is for confirmations; a card's ask had them already.
 */
function withoutServiceMarks(
  tools: readonly unknown[],
  answers: boolean,
  confirms: boolean,
  services: boolean,
): unknown[] {
  return tools.map(tool => {
    const { inputSchema, ...rest } = tool as { name?: string; inputSchema?: { properties?: Record<string, unknown> } }
    if (!inputSchema?.properties) return tool
    const properties = { ...inputSchema.properties }
    if (!services) {
      delete properties.grant
      delete properties.grant_service
    }
    if (!answers) delete properties.service_ok
    if (!confirms) {
      delete properties.service_confirm
      if (rest.name === 'thread') delete properties.options
    }
    return { ...rest, inputSchema: { ...inputSchema, properties } }
  })
}

export const TOOLS = [
  {
    name: 'threads',
    description:
      "Read the board's threads: list (open threads, one line each), show (a thread's head and its last entries), changes (what moved since you last asked). Returns the lines `board thread` prints.",
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'show', 'changes'] },
        key: { type: 'string', description: 'A thread key like atlas-12 (show)' },
        mine: { type: 'boolean', description: 'list: the threads you created, were given or watch' },
        lane: { type: 'string', description: 'list: a lane id' },
        last: { type: 'integer', minimum: 0, description: 'show: the last n entries' },
        since: { type: 'integer', minimum: 0, description: 'show: the entries after number n' },
      },
      required: ['op'],
      additionalProperties: false,
    },
  },
  {
    name: 'thread',
    description: 'Board threads: new, post progress or results, ask the owner, set title/assignee/parent, or watch.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['new', 'post', 'ask', 'set', 'watch'] },
        key: { type: 'string', description: 'The thread key (all but new)' },
        title: { type: 'string', description: 'new, set: one line, 80 characters at most' },
        text: { type: 'string', description: 'new: what the work is; post: a note; ask: the question' },
        options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4, description: 'ask: answers' },
        service_ok: {
          type: 'boolean',
          description:
            'ask: an owner service may bring the answer; never mark money, logins and access, deletion, releases or messages to other people',
        },
        service_confirm: { type: 'boolean', description: 'ask with options: a service may confirm the named action' },
        grant: { type: 'string', enum: ['answers', 'confirms'] },
        grant_service: { type: 'string' },
        status: { type: 'string', enum: STATUSES },
        summary: { type: 'string', description: 'post: where it stands, one line' },
        to: { type: 'string', description: 'new, set: the session it goes to (none to clear, set)' },
        parent: { type: 'string', description: 'new, set: the parent thread key' },
        files: { type: 'array', items: { type: 'string' }, maxItems: 5, description: 'post: paths of reports' },
        action: {
          type: 'boolean',
          description: 'post with notify: explicit request for action or decision, never a receipt',
        },
        notify: {
          type: 'array',
          items: { type: 'string' },
          description: 'post, new: notify sessions by name or key',
        },
      },
      required: ['op'],
      additionalProperties: false,
    },
  },
] as const

/** A call's refusal before the command runs: the argument named, and why. */
export class Bad extends Error {}

export const str = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new Bad(`${name} must be a string`)
  return v
}

/** A key, lane, session or parent: a word, never one that would read as a flag. */
export const word = (v: unknown, name: string): string | undefined => {
  const s = str(v, name)?.trim()
  if (s === undefined || s === '') return undefined
  if (s.startsWith('-') || /\s/.test(s)) throw new Bad(`${name}: "${s}" is not a ${name}`)
  return s
}

/** A session reference for `to`: allows spaces (e.g. "anna [1a2b3c4d]"), rejects flags and control characters. */
export const targetWord = (v: unknown, name: string): string | undefined => {
  const s = str(v, name)?.trim()
  if (s === undefined || s === '') return undefined
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in session references
  if (s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s)) throw new Bad(`${name}: "${s}" is not a ${name}`)
  return s
}

export const count = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Bad(`${name} must be a whole number`)
  return String(v)
}

const need = (v: string | undefined, name: string, op: string): string => {
  if (v === undefined) throw new Bad(`${op} needs ${name}`)
  return v
}

/** `board thread …` for a call of `threads`. */
export function readArgv(a: Record<string, unknown>): string[] {
  const op = a.op
  if (op === 'list') {
    const lane = word(a.lane, 'lane')
    return ['list', ...(a.mine === true ? ['--mine'] : []), ...(lane ? ['--lane', lane] : [])]
  }
  if (op === 'show') {
    const key = need(word(a.key, 'key'), 'key', 'show')
    const last = count(a.last, 'last')
    const since = count(a.since, 'since')
    return ['show', key, ...(last ? ['--last', last] : []), ...(since ? ['--since', since] : [])]
  }
  if (op === 'changes') return ['changes']
  throw new Bad('op is list, show or changes')
}

/** `board thread …` for a call of `thread`; text goes after a lone `--`, so it never reads as a flag. */
export function writeArgv(a: Record<string, unknown>): string[] {
  const op = a.op
  const key = word(a.key, 'key')
  const status = str(a.status, 'status')
  if (status !== undefined && !STATUSES.includes(status)) throw new Bad(`status is ${STATUSES.join(', ')}`)
  const to = targetWord(a.to, 'to')
  const parent = word(a.parent, 'parent')
  const text = str(a.text, 'text')
  const title = str(a.title, 'title')
  const summary = str(a.summary, 'summary')
  const files = a.files === undefined ? [] : a.files
  if (!Array.isArray(files) || !files.every(f => typeof f === 'string')) throw new Bad('files must be paths')
  if (a.notify !== undefined && !Array.isArray(a.notify)) throw new Bad('notify must be session names or keys')
  const notify = Array.isArray(a.notify)
    ? a.notify.map(n => {
        const s = targetWord(n, 'notify')
        if (s === undefined) throw new Bad('notify cannot contain blank entries')
        return s
      })
    : []
  if (a.action !== undefined && (typeof a.action !== 'boolean' || (a.action && (op !== 'post' || !notify.length))))
    throw new Bad('action requires post with notify')
  if (notify.length && op !== 'post' && op !== 'new') throw new Bad('notify goes with post or new')
  // What an op does not take is refused, never dropped (#1755); a blank one says nothing and passes.
  if (op !== 'post') {
    const extra = [
      ...(text?.trim() && op !== 'new' && op !== 'ask' ? ['text'] : []),
      ...(summary?.trim() ? ['summary'] : []),
      ...(files.length ? ['files'] : []),
    ]
    if (extra.length) throw new Bad(`${extra.join(' and ')}: only with post, not with ${String(op)}`)
  }
  if (op === 'new') {
    if (!title?.trim()) throw new Bad('new needs a title')
    return [
      'new',
      ...(parent ? ['--parent', parent] : []),
      ...(to ? ['--to', to] : []),
      ...(status === 'doing' && !to ? ['--doing'] : []),
      ...(text?.trim() ? ['--text', text] : []),
      ...notify.flatMap(n => ['--notify', n]),
      '--',
      title,
    ]
  }
  if (op === 'post')
    return [
      'post',
      need(key, 'key', 'post'),
      ...(a.action === true ? ['--action'] : []),
      ...(status ? ['--status', status] : []),
      ...(summary !== undefined ? ['--summary', summary] : []),
      ...files.flatMap(f => ['--file', f as string]),
      ...notify.flatMap(n => ['--notify', n]),
      ...(text ? ['--', text] : []),
    ]
  if (op === 'ask') {
    if (!text?.trim()) throw new Bad('ask needs text: the question')
    const options = a.options === undefined ? [] : a.options
    if (!Array.isArray(options)) throw new Bad('options must be a list of answers')
    return [
      'ask',
      need(key, 'key', 'ask'),
      ...options.flatMap(o => {
        if (typeof o !== 'string' || !o.trim()) throw new Bad('an option is blank')
        return ['--option', o]
      }),
      ...(a.service_ok === true ? ['--service-ok'] : []),
      ...(a.service_confirm === true ? ['--service-confirm'] : []),
      ...(a.grant === undefined ? [] : ['--grant', String(a.grant)]),
      ...(a.grant_service === undefined ? [] : ['--grant-service', String(a.grant_service)]),
      '--',
      text,
    ]
  }
  if (op === 'set')
    return [
      'set',
      need(key, 'key', 'set'),
      ...(title !== undefined ? ['--title', title] : []),
      ...(to ? ['--assignee', to] : []),
      ...(parent ? ['--parent', parent] : []),
    ]
  if (op === 'watch') return ['watch', ...(key ? [key] : ['--mine'])]
  throw new Bad('op is new, post, ask, set or watch')
}

interface Request {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const PROTOCOL = '2025-06-18'

export type ToolAnswer = { content: { type: 'text'; text: string }[]; isError?: true }

export function toToolAnswer(r: ThreadRun): ToolAnswer {
  const text = [...r.out, ...r.err].join('\n').trim() || (r.code === 0 ? 'ok' : 'failed')
  return { content: [{ type: 'text', text }], ...(r.code !== 0 && { isError: true as const }) }
}

/** JSON-RPC 2.0 for MCP over one message at a time: the stdio servers here and the board's HTTP one (#813). */
export function jsonRpcServer(o: {
  version: string
  tools: readonly unknown[]
  call: (name: unknown, args: Record<string, unknown>) => Promise<ToolAnswer>
}): { handle(line: string): Promise<string | null> } {
  const reply = (id: unknown, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, result })
  const error = (id: unknown, code: number, message: string): string =>
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

  return {
    async handle(line) {
      if (!line.trim()) return null
      let req: Request
      try {
        req = JSON.parse(line) as Request
      } catch {
        return error(null, -32700, 'parse error')
      }
      if (!isObj(req) || typeof req.method !== 'string')
        return error(isObj(req) ? req.id : null, -32600, 'invalid request')
      const notification = !('id' in req)
      const id = req.id
      try {
        switch (req.method) {
          case 'initialize': {
            const asked = isObj(req.params) ? req.params.protocolVersion : undefined
            return reply(id, {
              protocolVersion: typeof asked === 'string' ? asked : PROTOCOL,
              capabilities: { tools: {} },
              serverInfo: { name: 'agent-board', version: o.version },
            })
          }
          case 'notifications/initialized':
          case 'notifications/cancelled':
            return null
          case 'ping':
            return notification ? null : reply(id, {})
          case 'tools/list':
            return reply(id, {
              tools: withoutServiceMarks(o.tools, anyAnswerGrant(), anyConfirmGrant(), ownerServices().length > 0),
            })
          case 'tools/call': {
            const p = isObj(req.params) ? req.params : {}
            const args = isObj(p.arguments) ? p.arguments : {}
            return reply(id, await o.call(p.name, args))
          }
          default:
            return notification ? null : error(id, -32601, `no method ${req.method}`)
        }
      } catch (err) {
        return error(id, -32603, err instanceof Error ? err.message : String(err))
      }
    },
  }
}

/** The server: one line in, the line to write back (null for a notification or nothing to say). */
export function createMcpServer(o: McpOptions): { handle(line: string): Promise<string | null> } {
  return jsonRpcServer({
    version: o.version,
    tools: TOOLS,
    async call(name, args) {
      let argv: string[]
      try {
        if (name === 'threads') argv = readArgv(args)
        else if (name === 'thread') argv = writeArgv(args)
        else throw new Bad(`no tool "${String(name)}": threads or thread`)
      } catch (err) {
        if (err instanceof Bad) return { content: [{ type: 'text', text: err.message }], isError: true }
        throw err
      }
      return toToolAnswer(await o.run(argv))
    },
  })
}

/** The agent-communication server (`board mcp --agents`, #628): `ListAgents` and `SendMessage`. */
export function createAgentsMcpServer(o: AgentsMcpOptions): { handle(line: string): Promise<string | null> } {
  return jsonRpcServer({
    version: o.version,
    tools: o.laneMaster ? [...AGENT_TOOLS, masterTool] : AGENT_TOOLS,
    async call(name, args) {
      try {
        if (name === 'LaneMaster' && o.laneMaster) return toToolAnswer(await o.laneMaster(masterArgs(args)))
        if (name === 'ListAgents') return toToolAnswer(await o.listAgents())
        if (name === 'SendMessage') {
          const to = str(args.to, 'to')?.trim()
          const message = str(args.message, 'message')
          if (args.now !== undefined && typeof args.now !== 'boolean') throw new Bad('now must be a boolean')
          const lane = str(args.lane, 'lane')?.trim()
          if (lane && args.now) throw new Bad('Category delivery is queued. Omit now.')
          if (lane && to) throw new Bad('Choose lane or to')
          if (lane && message?.trim()) return toToolAnswer(await o.sendMessage(lane, message, { lane: true }))
          if (!to) throw new Bad('SendMessage needs to: the target session name or key')
          if (!message?.trim()) throw new Bad('SendMessage needs message: the text to send')
          return toToolAnswer(
            args.now === true ? await o.sendMessage(to, message, { now: true }) : await o.sendMessage(to, message),
          )
        }
        throw new Bad(`no tool "${String(name)}": ListAgents or SendMessage`)
      } catch (err) {
        if (err instanceof Bad) return { content: [{ type: 'text', text: err.message }], isError: true }
        throw err
      }
    },
  })
}

/**
 * Serves the lines of `input` one by one, in order, writing each answer as one line. Ends when
 * the input does.
 */
export async function serve(
  server: { handle(line: string): Promise<string | null> },
  input: AsyncIterable<string | Uint8Array>,
  write: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder()
  let buf = ''
  const take = async (line: string): Promise<void> => {
    const answer = await server.handle(line.replace(/\r$/, ''))
    if (answer !== null) write(`${answer}\n`)
  }
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let i = buf.indexOf('\n')
    while (i >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      await take(line)
      i = buf.indexOf('\n')
    }
  }
  if (buf.trim()) await take(buf)
}

import { anyAnswerGrant, anyConfirmGrant, ownerServices } from '../adapters/owner-services.ts'
