import { blocked, unavailable } from '../core/agent-policy.ts'
// `board switch [<session>] --to agy|claude[:<profile>] [--model <name>] [--trust] [--json]` (#1117):
// moves a live session to the other agent in its own pane, with its whole conversation
// (services/session-switch.ts). The move runs here, in the command's own process: a session file
// can be hundreds of megabytes and is never read in the web board's. The web board takes the card
// along (POST /api/switch/commit) and finishes or undoes a move cut short (POST /api/switch/recover),
// so the command needs it running. With --json (the web board's own run of it, POST
// /api/session/<key>/switch) the outcome is one JSON line.

import { probeAgyForkSync, resolveAgyExecutable } from '../adapters/agy-fork.ts'
import { createAgyHome, defaultAgyRoot } from '../adapters/agy-home.ts'
import { readCard } from '../adapters/cards.ts'
import { createClaudeHome } from '../adapters/claude-home.ts'
import { fullCollection } from '../adapters/file-lines.ts'
import { herdr } from '../adapters/herdr.ts'
import { type LocalFetch, localFetch } from '../adapters/local-key.ts'
import { boardOnPath } from '../adapters/resume-report.ts'
import { listEntries } from '../adapters/schedule-store.ts'
import { findCommand } from '../adapters/setup-facts.ts'
import { findMoveRecords, moveRecordUnreadable, readMoveRecord } from '../adapters/switch-records.ts'
import { cliWakeHerdr } from '../adapters/wake-herdr.ts'
import { t } from '../core/lang.ts'
import { agyCommand, CLAUDE_AGENT } from '../core/launch/agents.ts'
import { claudeCommand } from '../core/launch/spawn-args.ts'
import { nodeConfig, nodeErrorLine, parseNodeKey } from '../core/nodes.ts'
import { parseSwitchArgs, type SwitchTarget } from '../core/session-switch.ts'
import type { Config, Item } from '../core/types.ts'
import { wakeConfig } from '../core/wake/config.ts'
import { readyToSleep } from '../services/actions.ts'
import type { Deps } from '../services/deps.ts'
import {
  type CommitAnswer,
  moveRuns,
  paneShows,
  type SwitchPorts,
  type SwitchResult,
  switchMaster,
  switchRunMs,
  switchSession,
  wakeForSwitch,
  whichMove,
} from '../services/session-switch.ts'
import { defaultAgyOps } from '../services/wake/agy.ts'
import { currentWakeMode } from '../services/wake/mode.ts'
import { oldPluginInstalled } from '../services/wake/start.ts'

export interface SwitchCliContext {
  cfg: Config
  deps: Deps
  /** The words after `switch`. */
  words: readonly string[]
  /** The global --session. */
  target: string | undefined
  collect(): Promise<Item[]>
  /**
   * On a master: another device's session by the name or key given, its board key; null for none.
   * `giveUp`: for --give-up (masterRemote).
   */
  remote?(word: string, giveUp: boolean): Promise<string | null>
}

/**
 * `board switch`'s word on a master: the key of another device's session the master's board finds
 * for it (`resolve`); for --give-up only, also a node's key in this board's form (@<device>:<key>) the
 * board does not show, as a kept move's card is on no board. Null on a node, on a board with no
 * nodes (`ownId` null), and for a key of this board's own device.
 */
export async function masterRemote(
  word: string,
  giveUp: boolean,
  m: { onNode: boolean; ownId: string | null; resolve(word: string): Promise<string | null> },
): Promise<string | null> {
  if (m.onNode || m.ownId === null) return null
  const key = await m.resolve(word)
  if (key !== null || !giveUp) return key
  const at = parseNodeKey(word.trim())
  return at && at.device !== m.ownId ? word.trim() : null
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The web board on this computer: its port, and the fetch for it (adapters/local-key.ts localFetch:
 * with the board's local key on its own server, fetch itself on a PC).
 */
interface Web {
  port: number
  ask: LocalFetch
}

/** A POST to the web board on this computer; null when it does not answer. */
async function post(web: Web, path: string, body: unknown, ms = 30_000): Promise<Record<string, unknown> | null> {
  const res = await web
    .ask(`http://127.0.0.1:${web.port}${path}`, {
      method: 'POST',
      headers: { 'X-Board': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
      // Bun's own limit, 5 minutes without a byte, would end it before a node's move does (#1522).
      timeout: false,
    } as RequestInit)
    .catch(() => null)
  if (!res) return null
  const answer: unknown = await res.json().catch(() => null)
  return isRecord(answer) ? answer : { ok: false, error: `the web board answered ${res.status}` }
}

/**
 * A node's session moved by its own board switch, asked through this board's
 * POST /api/session/<key>/switch (server/routes/node-proxy.ts). The master's door and the node
 * answer a node's trouble in codes (node-offline and the like): put into words.
 */
async function viaBoard(
  web: Web,
  key: string,
  p: { to: SwitchTarget; model?: string; trust: boolean; allowCut?: true } | { giveUp: true },
): Promise<SwitchOutcome> {
  const body =
    'giveUp' in p
      ? { giveUp: true }
      : {
          to: p.to.profile ? `${p.to.agent}:${p.to.profile}` : p.to.agent,
          ...(p.model !== undefined && { model: p.model }),
          ...(p.trust && { trust: true }),
          ...(p.allowCut && { allowCut: true }),
        }
  const r = await post(web, `/api/session/${encodeURIComponent(key)}/switch`, body, switchRunMs() + 60_000)
  if (!r) return { ok: false, error: t('switch.err.webDown') }
  if (r.ok === true && typeof r.text === 'string') return r as unknown as SwitchOutcome
  const device = parseNodeKey(key)?.device ?? key
  // This board's link to the node dropped once it had asked (server/routes/node-proxy.ts): the move
  // may run on there, so it is not said to have failed, and the page reads it as a lost answer.
  if (r.deliveryUnknown === true)
    return { ok: false, deliveryUnknown: true, error: t('switch.err.nodeLost', { device }) }
  const error = nodeErrorLine(String(r.error ?? 'refused'), device)
  return {
    ok: false,
    error,
    ...(r.kept === true && { kept: true as const }),
    ...(r.allowCut === true && { allowCut: true as const }),
    ...(r.begun === true && { begun: true as const }),
  }
}

/** Whether the web board on this computer answers (GET /api/process names it). */
async function webUp(web: Web): Promise<boolean> {
  const res = await web
    .ask(`http://127.0.0.1:${web.port}/api/process`, { signal: AbortSignal.timeout(5_000) })
    .catch(() => null)
  const body: unknown = res?.ok ? await res.json().catch(() => null) : null
  return isRecord(body) && body.board === 'agent-board'
}

/** The session the command names (or the global --session), else the one that runs it. */
function findItem(items: readonly Item[], wanted: string | undefined, own: string | undefined): Item | undefined {
  const want = (wanted ?? own ?? '').toLowerCase()
  if (!want) return undefined
  return (
    items.find(i => i.key.toLowerCase() === want) ??
    items.find(i => [i.name, i.autoName, i.pane, i.session].some(v => v && v.toLowerCase() === want))
  )
}

/** What `board switch` ends with: a move's outcome, or a move given up (--give-up). */
export type SwitchOutcome =
  | SwitchResult
  | { ok: true; gaveUp: true; text: string }
  /** Through a master: the node's answer was lost on the way, and the move may still run there. */
  | { ok: false; deliveryUnknown: true; error: string }

/**
 * The card follows the move: the web board's commit (POST /api/switch/commit), its refusal as it is,
 * one for good (the new key holds something of its own) said so, which keeps the move as it is.
 */
export async function commitThrough(
  port: number,
  m: { from: string; to: string },
  ask: LocalFetch = fetch,
): Promise<CommitAnswer> {
  const r = await post({ port, ask }, '/api/switch/commit', { from: m.from, to: m.to })
  if (!r) return { ok: false, error: t('switch.err.webDown') }
  if (r.ok === true) return { ok: true }
  return { ok: false, error: String(r.error ?? 'refused'), ...(r.forGood === true && { forGood: true as const }) }
}

/** `board switch --give-up`: the web board gives up the card's move kept as it is (services/session-switch.ts giveUpMove). */
async function giveUp(web: Web, key: string): Promise<SwitchOutcome> {
  const r = await post(web, '/api/switch/recover', { key, giveUp: true }, 120_000)
  if (!r) return { ok: false, error: t('switch.err.webDown') }
  const lines = (Array.isArray(r.lines) ? r.lines : []).map(String)
  if (r.ok === true) return { ok: true, gaveUp: true, text: lines.join('\n') }
  return { ok: false, error: lines.join('\n') || String(r.error ?? 'refused') }
}

export async function runSwitch(c: SwitchCliContext): Promise<SwitchOutcome> {
  const parsed = parseSwitchArgs(c.words, c.target)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  if (!parsed.giveUp && blocked(c.cfg.codexOnly, parsed.to.agent)) return { ok: false, error: unavailable }
  // A node a master claimed: its sessions move only through the master's door, whose request runs
  // this command with BOARD_SWITCH_FROM_MASTER (server/routes/switch.ts).
  const master = process.env.BOARD_SWITCH_FROM_MASTER === '1' ? null : switchMaster(c.cfg)
  if (master !== null) return { ok: false, error: t('switch.err.node', { master }) }
  if (c.cfg.web === false) return { ok: false, error: t('switch.err.noWeb') }
  const web: Web = { port: typeof c.cfg.port === 'number' ? c.cfg.port : 12422, ask: localFetch(c.cfg) }
  const own = process.env.CLAUDE_CODE_SESSION_ID || undefined
  if (!(await webUp(web))) return { ok: false, error: t('switch.err.webDown') }
  const items = await c.collect()
  const self = own ?? (process.env.HERDR_PANE_ID || undefined)
  const word = parsed.session ?? self
  const item = findItem(items, parsed.session, self)
  if (!word) return { ok: false, error: 'no session "" on the board' }
  if (parsed.giveUp) {
    // By the move's record: while it is kept, herdr shows the card that moved nowhere (its source
    // runs nowhere; only the web board draws it, from the record); a session on the board, by its
    // card or its pane. A word that names more than one
    // move is refused with each one's key.
    const inPane = paneShows(cliWakeHerdr)
    let asked = word
    let recs = await findMoveRecords(word, inPane)
    if (!recs.length && item) {
      const mine = readMoveRecord(item.key)
      if (mine) recs = [mine]
      else if (item.pane) {
        asked = String(item.pane)
        recs = await findMoveRecords(asked, inPane)
      }
    }
    if (recs.length > 1) return { ok: false, error: whichMove(asked, recs) }
    const rec = recs[0]
    if (rec) return giveUp(web, rec.key)
    // A record that does not read is found by its card's key alone: the web board removes it.
    const broken = [word, item?.key].find((k): k is string => !!k && moveRecordUnreadable(k))
    if (broken) return giveUp(web, broken)
    const at = parsed.session && c.remote ? await c.remote(parsed.session, true) : null
    if (at) return viaBoard(web, at, { giveUp: true })
    return { ok: true, gaveUp: true, text: t('switch.giveUp.none', { key: word }) }
  }
  if (!item) {
    // Another device's session, on a master: the move runs there, asked through this board.
    const at = parsed.session && c.remote ? await c.remote(parsed.session, false) : null
    if (at) return viaBoard(web, at, parsed)
    return { ok: false, error: `no session "${word}" on the board` }
  }
  // A move of this card cut short: the web board finishes or undoes it first. With none, the call
  // tells it a move begins, so the card shows the move from the web board's next refresh (#1119).
  const earlier = readMoveRecord(item.key)
  if (!earlier || !(await moveRuns(earlier))) {
    const r = await post(web, '/api/switch/recover', { key: item.key }, 120_000)
    if (!r) return { ok: false, error: t('switch.err.webDown') }
    for (const line of Array.isArray(r.lines) ? r.lines : []) console.error(String(line))
  }

  const agyHome = createAgyHome(defaultAgyRoot())
  const agyProgram = agyCommand(c.cfg.launch?.agy)
  const ports: SwitchPorts = {
    // This command's own short process reads the session file: it can stop for a full collection
    // every 16 MB read, which keeps a 580 MB file's import near 300 MB instead of 890 MB.
    reading: { collect: fullCollection },
    io: cliWakeHerdr,
    resumeLarge: wakeConfig(c.cfg.wake).resumeLarge,
    agyRoot: agyHome.root,
    agyProgram,
    commit: m => commitThrough(web.port, m, web.ask),
    log: line => console.error(line),
    now: Date.now,
    agyOps: defaultAgyOps(cliWakeHerdr, agyHome),
    readCard,
    claudeHome: dir => createClaudeHome(dir),
    profiles: () => c.deps.profiles().list,
    claudeProgram: () => claudeCommand(c.cfg.launch?.claude, c.cfg.launch?.args),
    ready: async () => {
      const r = await readyToSleep(c.deps, item)
      return r.ok ? { ok: true } : { ok: false, why: r.why }
    },
    schedule: () => listEntries(),
    // The same question as before the move: a move whose process runs, this one, it leaves alone.
    leaving: async key => {
      const r = await post(web, '/api/switch/recover', { key }, 120_000)
      return r && r.leaving === true
    },
    program: agent =>
      agent === CLAUDE_AGENT
        ? (() => {
            const found = findCommand('claude')
            return !!(found.sh?.file ?? found.ps?.file)
          })()
        : !!resolveAgyExecutable(agyProgram[0] ?? 'agy'),
    boardOnPath: () => boardOnPath(),
    agyVersion: () => probeAgyForkSync(c.cfg.launch).version ?? null,
    wakeFor: () => wakeForSwitch(currentWakeMode(c.cfg), c.deps.wake, () => oldPluginInstalled({ herdr })),
  }
  return switchSession(ports, {
    item,
    to: parsed.to,
    model: parsed.model,
    trust: parsed.trust,
    caller: { by: own, pane: process.env.HERDR_PANE_ID || undefined },
    giveUpAt: giveUpAtOf(c.cfg, item.key),
    allowCut: parsed.allowCut === true,
  })
}

/**
 * On a node a master claimed (a move asked through its door), a kept move is given up on the master,
 * under the key the master shows the card by; undefined on any other board.
 */
export function giveUpAtOf(cfg: Config, key: string): { key: string; master: string } | undefined {
  const master = switchMaster(cfg)
  const node = nodeConfig(cfg.node)
  return master && node ? { key: `@${node.id}:${key}`, master } : undefined
}

/** `board switch`: the outcome as a line, or as one JSON line with --json; a refusal is an error. */
export async function switchCli(c: SwitchCliContext): Promise<void> {
  const json = c.words.includes('--json')
  const out = await runSwitch(c)
  if (json) {
    console.log(JSON.stringify(out))
    if (!out.ok) process.exitCode = 1
    return
  }
  if (!out.ok) throw new Error(out.error)
  console.log(out.text)
}
