// Moving a live session to the other agent in its own pane, with its whole conversation (#1117,
// `board switch`): Claude Code to Antigravity (`agy`) and back. Here the command's arguments, why a
// session cannot move now, and what to do with a move a stopped board left half done. Texts are
// i18n keys (i18n/switch-strings.ts).
//
// Pure: the service reads herdr, the card, the registries and the files, and hands them in.
import { AGY_AGENT } from './agy.ts'
import { CODEX_AGENT } from './codex.ts'
import { t } from './lang.ts'
import { CLAUDE_AGENT } from './launch/agents.ts'
import { nodeKey } from './nodes.ts'
import { PI_AGENT } from './pi.ts'
import { MODEL_NEEDED, plainModel, SESSION_ID } from './resume.ts'
import { type ItemSwitching, type SwitchAgent, type SwitchPhase, type SwitchTarget, same } from './switch-block.ts'

export {
  SWITCH_PHASES,
  type SwitchAgent,
  type SwitchCaller,
  type SwitchCandidate,
  type SwitchPhase,
  type SwitchTarget,
  switchAgentOf,
  switchBlock,
} from './switch-block.ts'

export const SWITCH_USAGE =
  'board switch [<session>] --to agy|claude[:<profile>] [--model <name>] [--trust] [--allow-cut], or board switch [<session>] --give-up'

/**
 * `--to`'s value (the body's `to`): agy, or claude with a profile or none. pi and Codex are refused
 * with the key that points to board handoff, anything else with the usage.
 */
export function parseSwitchTarget(
  raw: unknown,
): { ok: true; target: SwitchTarget } | { ok: false; error: string; why?: string; agent?: string } {
  const s = typeof raw === 'string' ? raw.trim() : ''
  const colon = s.indexOf(':')
  const agent = (colon < 0 ? s : s.slice(0, colon)).trim().toLowerCase()
  const profile = colon < 0 ? undefined : s.slice(colon + 1).trim()
  if (agent === AGY_AGENT && profile === undefined) return { ok: true, target: { agent } }
  if (agent === CLAUDE_AGENT && profile !== '') return { ok: true, target: { agent, ...(profile && { profile }) } }
  if (agent === PI_AGENT || agent === CODEX_AGENT)
    return {
      ok: false,
      why: 'switch.err.otherTarget',
      agent,
      error: `board switch moves a session to Claude Code or agy; for ${agent}, use board handoff`,
    }
  return { ok: false, error: `--to takes agy or claude[:<profile>], not "${s}". ${SWITCH_USAGE}` }
}

export type ParsedSwitchArgs =
  | {
      ok: true
      session?: string
      to: SwitchTarget
      model?: string
      trust: boolean
      json: boolean
      giveUp?: false
      /** --allow-cut: a move to agy goes through though agy may not show its model the start (AGY_VIEW_LIMIT). */
      allowCut?: true
    }
  | { ok: true; session?: string; giveUp: true; json: boolean }
  | { ok: false; error: string }

/**
 * `board switch [<session>] --to agy|claude[:<profile>] [--model <name>] [--trust] [--allow-cut]`, or
 * `board switch [<session>] --give-up` (a move kept as it is given up); the global --session wins.
 * `--json`: the outcome as one JSON line, for the web board that runs the command.
 */
export function parseSwitchArgs(words: readonly string[], globalSession?: string): ParsedSwitchArgs {
  let to: string | undefined
  let model: string | undefined
  let trust = false
  let json = false
  let giveUp = false
  let allowCut = false
  const rest: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = String(words[i])
    const eq = w.startsWith('--') ? w.indexOf('=') : -1
    const name = eq > 0 ? w.slice(0, eq) : w
    if (name === '--to' || name === '--model') {
      const value = eq > 0 ? w.slice(eq + 1) : words[++i]
      if (!value || value.startsWith('-'))
        return {
          ok: false,
          error:
            name === '--to'
              ? `--to needs agy or claude[:<profile>]. ${SWITCH_USAGE}`
              : `${MODEL_NEEDED}. ${SWITCH_USAGE}`,
        }
      if (name === '--to') to = value
      else if (plainModel(value)) model = value
      else return { ok: false, error: `${MODEL_NEEDED}. ${SWITCH_USAGE}` }
    } else if (w === '--trust') trust = true
    else if (w === '--json') json = true
    else if (w === '--give-up') giveUp = true
    else if (w === '--allow-cut') allowCut = true
    else if (w.startsWith('-')) return { ok: false, error: `unknown option "${w}". ${SWITCH_USAGE}` }
    else rest.push(w)
  }
  if (rest.length > 1 || (globalSession && rest.length))
    return { ok: false, error: `one session at a time: "${rest.join(' ')}". ${SWITCH_USAGE}` }
  const session = globalSession || rest[0]
  if (giveUp) {
    if (to !== undefined || model !== undefined || trust || allowCut)
      return { ok: false, error: `--give-up takes no --to, --model, --trust or --allow-cut. ${SWITCH_USAGE}` }
    return { ok: true, ...(session && { session }), giveUp: true, json }
  }
  if (to === undefined) return { ok: false, error: `where to? ${SWITCH_USAGE}` }
  const target = parseSwitchTarget(to)
  if (!target.ok) return { ok: false, error: target.error }
  return {
    ok: true,
    ...(session && { session }),
    to: target.target,
    ...(model !== undefined && { model }),
    trust,
    json,
    ...(allowCut && { allowCut: true as const }),
  }
}

/**
 * readyToSleep's why (services/actions.ts), read in the pane just before the move, as an i18n key;
 * '' for a why that is a text of its own (a profile the board does not know, herdr's error).
 */
export function liveBlock(why: string): string {
  switch (why) {
    case 'busy':
      return 'switch.err.working'
    case 'dialog':
      return 'switch.err.dialog'
    case 'tasks':
      return 'switch.err.helpers'
    case 'draft':
      return 'switch.err.draft'
    case 'gone':
      return 'switch.err.gone'
    default:
      return ''
  }
}

/** What the service finds of the target on this computer. */
export interface TargetFacts {
  /** The program that starts it (`launch.agy`'s or `launch.claude`'s first word) is on PATH. */
  program: boolean
  /** `board` is on PATH: the line typed into the pane runs it. */
  board: boolean
  /** Claude: the profile is one the board knows, its folder is there, its id a plain word. */
  profile?: { known: boolean; folder: boolean; plain: boolean }
}

/** Why the target cannot be started here, as an i18n key, or ''. */
export function targetBlock(to: SwitchTarget, facts: TargetFacts): string {
  if (!facts.program) return to.agent === AGY_AGENT ? 'switch.err.noAgy' : 'switch.err.noClaude'
  if (!facts.board) return 'switch.err.noBoard'
  const p = facts.profile
  if (to.agent === CLAUDE_AGENT && p) {
    if (!p.known || !p.folder) return 'switch.err.noProfile'
    if (!p.plain) return 'switch.err.profileNotPlain'
  }
  return ''
}

/** What runs in the move's pane now, as herdr shows it. */
export interface PaneNow {
  /** herdr has no such pane any more. */
  gone: boolean
  /** The agent in it and its session id (none: herdr does not know it yet); null when herdr names none. */
  runs: { agent: string; session?: string | undefined } | null
  /** Phase starting with no agent named: whether the pane is at its shell's prompt (nothing in front of it). */
  shell?: boolean
}

/** A move that a stopped board left half done, as its record and the pane tell it. */
export interface UnfinishedMove {
  phase: SwitchPhase
  source: { agent: SwitchAgent; session: string }
  target: { agent: SwitchAgent; session: string }
  pane: PaneNow
  /** The target's files are not what the move wrote: it ran there and took turns. */
  targetUsed: boolean
  /** Phase starting: how long ago the target's line was typed, and how long its start may take. */
  typed?: { ago: number; readyMs: number }
}

/**
 * What to do with it: drop (nothing to undo), rollback (the target's files removed; wake: the
 * source woken in its pane, which shows a shell), commit (the target runs: the card and wake follow
 * it), keep (nothing touched, the record kept, the owner told `why`).
 */
export type Recovery =
  | { do: 'drop' }
  | { do: 'rollback'; wake: boolean }
  | { do: 'commit' }
  | { do: 'keep'; why: string }

/**
 * The decision for a move left half done, from what is there before what the record says (a stop
 * between typing the target's line and recording it is enough for the two to differ): the target
 * runs in the pane, or the target was up (committing): finish forward; the target was used: keep it,
 * as its turns are the user's; only then the phase's own answer. The source's own files are never
 * changed either way.
 */
export function recoverMove(m: UnfinishedMove): Recovery {
  if (m.phase === 'checked') return { do: 'drop' }
  const runs = m.pane.runs
  if (runs?.agent === m.target.agent && same(runs.session, m.target.session)) return { do: 'commit' }
  if (m.phase === 'committing') return { do: 'commit' }
  if (m.targetUsed) return { do: 'keep', why: 'switch.recover.targetUsed' }
  if (runs?.agent === m.source.agent && same(runs.session, m.source.session)) return { do: 'rollback', wake: false }
  // An agent of the target's kind whose session herdr does not name yet: told apart at the next look.
  if (m.phase === 'starting' && runs && !runs.session && runs.agent === m.target.agent)
    return { do: 'keep', why: 'switch.recover.unsure' }
  if (runs) return { do: 'keep', why: 'switch.recover.paneTaken' }
  // A shell in the pane while the target may still be starting (herdr shows no agent yet): not yet.
  if (m.phase === 'starting' && !m.pane.gone && m.typed && m.typed.ago < m.typed.readyMs)
    return { do: 'keep', why: 'switch.recover.notYet' }
  // Its line was typed and something still runs in front of the shell (an agy that is only slow):
  // its files are not removed from under it.
  if (m.phase === 'starting' && !m.pane.gone && m.pane.shell === false)
    return { do: 'keep', why: 'switch.recover.slow' }
  return { do: 'rollback', wake: !m.pane.gone }
}

/** A herdr pane's card key: `pane-` and the pane's id as herdr writes it (no space, quote or shell character). */
const PANE_KEY = /^pane-[\w:.-]+$/

/**
 * A key a move's card can have, as board switch writes it: a session id, or a pane's key. Only such a
 * key goes into a command the board offers to run (giveUpHow from another board's payload).
 */
export const isMoveKey = (key: string): boolean => SESSION_ID.test(key) || PANE_KEY.test(key)

/**
 * The command that gives a move kept as it is up, as the owner types it where it works: the card's
 * key here, or, on a node a master claimed, the node's session as the master knows it, on the master.
 */
export function giveUpHow(rec: { key: string; giveUpAt?: { key: string; master?: string } | undefined }): string {
  const cmd = `board switch ${rec.giveUpAt?.key ?? rec.key} --give-up`
  return rec.giveUpAt?.master ? t('switch.giveUp.onMaster', { cmd, master: rec.giveUpAt.master }) : cmd
}

/** A node's card as the node's payload shows it: its key, its name, the native sessions it was the card of. */
export interface NodeMoveItem {
  key: string
  name?: string | null | undefined
  chain?: readonly { session: string }[] | undefined
}

/**
 * The moves a node's payload shows (#1117): a card whose chain ends at its own key was the card of
 * each earlier session in it, which the master keeps under `@<device>:<session>`. Every earlier
 * one, not the last hop only, so a master that missed a hop (its request stopped, a move the node
 * finished later) still ends at the card's key.
 */
export function nodeMoves(
  device: string,
  items: readonly NodeMoveItem[],
): { from: string; to: string; name: string }[] {
  const out: { from: string; to: string; name: string }[] = []
  for (const it of items) {
    const chain = it.chain
    if (!it.key || !Array.isArray(chain) || chain.length < 2 || chain.at(-1)?.session !== it.key) continue
    const to = nodeKey(device, it.key)
    for (const link of chain.slice(0, -1))
      if (link.session && link.session !== it.key)
        out.push({ from: nodeKey(device, link.session), to, name: it.name ?? '' })
  }
  return out
}

/**
 * A move's record as the board's look at its sessions reads it (adapters/switch-records.ts
 * MoveRecord), a move kept as it is with why and the command that gives it up.
 */
export interface MoveView {
  /** The card's key before the move. */
  key: string
  name: string
  pane: string
  cwd: string
  at: number
  phase: SwitchPhase
  /** herdr's terminal in the pane when the move began. */
  terminal?: string | undefined
  source: { agent: SwitchAgent; session: string }
  target: { agent: SwitchAgent; session: string }
  kept?: { why: string; how: string } | undefined
}

/** What the board collected, as movesOnBoard reads it. */
export interface MoveCandidate {
  key: string
  session: string | null
  pane: string | null
  sleeping?: boolean | undefined
}

/**
 * What the board shows of moves under way or kept as they are (#1119): the card that moves carries
 * its move (`marks`, by key), and is drawn from its record (`draw`) where herdr shows its session
 * nowhere (its source left the pane; a kept move's card is on no board otherwise). While a move is
 * under way, what else runs in its pane (the target starting, under a key of its own) is not a card
 * of its own (`hide`): a pane herdr gave out again (it shows another terminal than the move's) and
 * a sleeper that only remembers the pane are left alone, and a sleeper's move with no pane yet
 * (#1129) hides by the target's session alone. Once the card followed the target (the
 * source is an earlier session of a chain, `earlier`), the target's card carries the move until its
 * record goes. A kept move hides nothing: the target that runs is a session of its own.
 */
export function movesOnBoard(
  moves: readonly MoveView[],
  items: readonly MoveCandidate[],
  earlier: ReadonlySet<string>,
  terminalOf: (pane: string) => string | null | undefined,
): { draw: MoveView[]; hide: Set<string>; marks: Map<string, ItemSwitching> } {
  const draw: MoveView[] = []
  const hide = new Set<string>()
  const marks = new Map<string, ItemSwitching>()
  for (const m of moves) {
    const view: ItemSwitching = { to: m.target.agent, phase: m.phase, at: m.at, ...(m.kept && { kept: m.kept }) }
    if (earlier.has(m.source.session)) {
      // Moved, and its record holds no pane: a sleeper's move that waits for wake to forget (#1129).
      marks.set(m.target.session, m.pane ? view : { ...view, waitsForWake: true })
      continue
    }
    marks.set(m.key, view)
    if (!items.some(i => i.key === m.key)) draw.push(m)
    if (m.kept) continue
    const now = terminalOf(m.pane)
    const ownPane = !m.terminal || !now || now === m.terminal
    for (const i of items)
      if (
        i.key !== m.key &&
        (same(i.session, m.target.session) || (ownPane && !i.sleeping && !!m.pane && i.pane === m.pane))
      )
        hide.add(i.key)
  }
  return { draw, hide, marks }
}
