// A session that comes back after herdr restarts, in its own Claude profile. herdr restores each
// pane with a new shell in its folder and types the session's resume command into it: by default
// its own `claude --resume <id>`, which runs in the shell's profile. The env the board gave a
// profile's tab (CLAUDE_CONFIG_DIR through herdr's --env) is not restored, nor is the folder an
// alias set for one Claude (cld-work), so a session in another profile than the default one is not
// found there. Such a session reports `board resume <id> --profile <id>` to herdr instead (the
// SessionStart hook, entrypoints/resume-report.ts): a command on PATH, which every shell runs, that
// sets the profile's folder and resumes the session with what the board starts sessions with. So
// does one in the default profile while wake's Telegram router is on and the board starts sessions
// through a launcher (claude-tg), which herdr's own resume would leave out. A Codex session always
// does (codexResumeCommand, from entrypoints/codex-hook.ts).
//
// What herdr 0.9.5 takes (`herdr pane report-agent-session … -- <command>`): a plain command name
// first (letters, digits, `_`, `-`, `.`; no path), no apostrophe or control character in any
// word, at most 64 words; it quotes the words POSIX-style when it types them. A report from the
// same source with a newer --seq and no command leaves the command as it is.
//
// Pure: the hook and `board resume` read the env, the card and the files, and hand them in.
import { COMPACT_WINDOW_ENV, compactWindowTokens } from './compact.ts'
import { commandsOf } from './install-plan.ts'
import { modelProblem } from './launch/model.ts'
import { sameDir } from './launch/names.ts'
import { choosesSession, claudeCommand } from './launch/spawn-args.ts'
import { modelFamily } from './model-check.ts'
import {
  absoluteProfileDir,
  DEFAULT_PROFILE,
  defaultProfileDir,
  type Profile,
  profileForDir,
  resolveProfileDir,
} from './profiles.ts'
import type { Card, LaunchSpec } from './types.ts'

type Env = Record<string, string | undefined>

/** A Claude session id. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A word herdr takes as a command's first word, and types as it is; a profile id the wake line carries (core/wake/rules.ts).
export const PLAIN = /^[A-Za-z0-9_.-]+$/
// A model name a resume line may carry (#1117): typed into a pane as one word, so letters, digits,
// `.`, `_`, `:` and `-` only, and not a dash first, which would read as an option.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/

/** Whether `model` is a model name `board resume --model` takes and a wake line carries as it is. */
export const plainModel = (model: string): boolean => MODEL.test(model)

/** The usage's words for a model name that is not one. */
export const MODEL_NEEDED = '--model needs a model name (letters, digits, . _ : -)'

/** The agents whose resume command the board gives herdr. */
export type ResumeAgent = 'claude' | 'codex'

/** herdr's own integration of the agent: the board's report stands in for it, with the command added. */
const resumeSource = (agent: ResumeAgent): string => `herdr:${agent}`

/** Whose session a resume command brings back. */
export const resumeAgentOf = (command: readonly string[]): ResumeAgent =>
  command.includes('--codex') ? 'codex' : 'claude'

/**
 * When the reporter tries, after the hook started it (ms, one after the other): herdr takes the
 * command only once it holds the session (its own hook reported it, it sees Claude in the pane).
 */
export const REPORT_DELAYS_MS: readonly number[] = [1000, 2000, 3000, 5000, 8000]

export const RESUME_USAGE = 'board resume <session id> [--profile <id>] [--model <name>]'

/** What the SessionStart hook knows of the session that starts. */
export interface ResumeFacts {
  event: string | undefined
  session: string
  /** A subagent's SessionStart: not the pane's session. */
  agentId?: unknown
  /** The folder the session runs in: its CLAUDE_CONFIG_DIR, read by resolveProfileDir. */
  dir: string
  home: string
  platform?: string
  profiles: readonly Profile[]
  env: Env
  /** Wake is on and its Telegram router is `auto` (config.json's `wake` section). */
  wakeTelegram?: boolean
  /** The program the board starts Claude with (claudeProgram of `launch.claude`); unset: `claude`. */
  launchProgram?: string
  /** The owner set secrets on this computer (adapters/secret-store.ts): Claude's start is to have them. */
  secrets?: boolean
}

/**
 * Whether `program` is a launcher of its own, as herdr-wake took one for its wakeCommand: a
 * command name (no path, no shell syntax) other than `claude` (`claude.exe` on Windows too).
 */
const isLauncher = (program: string): boolean =>
  PLAIN.test(program) && program.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase() !== 'claude'

/**
 * The command herdr is to resume the session with after it restarts, or null where herdr's own
 * `claude --resume <id>` stays: a SessionStart of a pane's own Claude session (no subagent) in
 * herdr (HERDR_ENV=1), not a pi session through its bridge (pi reports its own), in a folder named
 * in full that is not the default one (`~/.claude`, the profile a restored shell is taken to have,
 * as for the board's starts). `--profile <id>` when a profile has the folder and its id is a plain
 * word; `board resume` takes the folder from the card first anyway. In the default folder only
 * while wake's Telegram router is on and the board starts Claude through a launcher (claude-tg):
 * `board resume <id>`, which runs it, as herdr-wake's own hook reported its wakeCommand (call 21).
 * Also while the owner has secrets here and the board starts plain `claude`: `board resume <id>`
 * starts it with the session's secrets in its env (services/secret-store.ts), for its MCP servers;
 * without secrets, herdr's own resume stays.
 */
export function resumeCommand(f: ResumeFacts): string[] | null {
  if (f.event !== 'SessionStart' || f.agentId || f.env.HERDR_ENV !== '1' || f.env.PI_CODING_AGENT) return null
  if (!SESSION_ID.test(f.session)) return null
  const platform = f.platform ?? process.platform
  const dir = absoluteProfileDir(f.dir, f.home, platform)
  if (!dir) return null
  if (sameDir(dir, defaultProfileDir(f.home, platform))) {
    const launcher = isLauncher(f.launchProgram ?? 'claude')
    return (f.wakeTelegram && launcher) || (f.secrets && !launcher) ? ['board', 'resume', f.session] : null
  }
  const id = profileForDir(f.profiles, dir)?.id
  return ['board', 'resume', f.session, ...(id && PLAIN.test(id) ? ['--profile', id] : [])]
}

/**
 * The command herdr is to resume a Codex session in its pane with (#1795). herdr's own `codex resume <id>`
 * has no `--no-daemon`: after a reboot every Codex would join the shared server, in the env of the pane
 * that started it, and be one session to the board (adapters/codex-flags.ts).
 */
export const codexResumeCommand = (session: string, env: Env): string[] | null =>
  env.HERDR_ENV === '1' && SESSION_ID.test(session) ? ['board', 'resume', '--codex', session] : null

/** From the year 1, where .NET counts from, to 1970 (ms). */
const UNIX_EPOCH_MS = 62_135_596_800_000

/**
 * The --seq of a report made at `at` (ms). herdr takes a report for a pane only when its seq is greater
 * than the last one's from the same source, and says nothing when it is not, so the board counts as
 * herdr's own hooks do there: nanoseconds in their sh (Linux, macOS), milliseconds in the PowerShell of
 * Claude's and agy's (#1511), .NET ticks (100 ns since the year 1) in that of Codex's (#1795).
 */
export const reportSeq = (
  at: number = Date.now(),
  platform: string = process.platform,
  agent: ResumeAgent = 'claude',
): number => {
  if (platform !== 'win32') return at * 1_000_000
  return agent === 'codex' ? (at + UNIX_EPOCH_MS) * 10_000 : at
}

/** The herdr command that reports a session id for `pane` (when herdr's own hook has not), Claude's unless `agent` says. */
export function sessionReportArgs(pane: string, session: string, seq: number, agent: ResumeAgent = 'claude'): string[] {
  return [
    'pane',
    'report-agent-session',
    pane,
    '--source',
    resumeSource(agent),
    '--agent',
    agent,
    '--seq',
    String(seq),
    '--agent-session-id',
    session,
  ]
}

/**
 * The herdr command that gives `pane` back to the session that runs in it, after another one's start
 * took it (#1496). herdr changes the session of a pane whose Claude goes on only for a start by
 * `resume`, `clear` or `compact`. `at`: when herdr was asked who is there, so a session that started
 * in the pane since then keeps it (#1511). No command goes with it: herdr holds the pane's own beside
 * the session and drops it when Claude ends there or another agent comes, not when the session changes.
 */
export function giveBackArgs(pane: string, session: string, at: number, platform: string = process.platform): string[] {
  return [...sessionReportArgs(pane, session, reportSeq(at, platform)), '--session-start-source', 'resume']
}

/** The herdr command that reports `command` as the pane's resume command for the session. */
export function reportArgs(pane: string, session: string, seq: number, command: readonly string[]): string[] {
  return [...sessionReportArgs(pane, session, seq, resumeAgentOf(command)), '--', ...command]
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
// herdr-wake's SessionStart hook (herdr-wake/src/install-hooks.mjs), and the wakeCommand it reports
// (herdr-wake/src/hook.mjs resumeArgs).
const WAKE_HOOK = /herdr-wake.*hook\.mjs"?\s+session-start\s*$/
const WAKE_COMMAND = /^[\w.-]+(\s+[\w./\\:+={}-]+)*$/

/**
 * Whether herdr-wake reports a resume command of its own for the sessions of this profile: its
 * SessionStart hook is in the profile's settings.json and its config.json has a wakeCommand other
 * than `claude --resume {session}` that it reports. The board then leaves the report to it, so
 * herdr keeps herdr-wake's command, as before.
 */
export function herdrWakeResumes(settings: unknown, wakeConfig: unknown): boolean {
  if (!commandsOf(settings, 'SessionStart').some(c => WAKE_HOOK.test(c.command))) return false
  const command =
    isRecord(wakeConfig) && typeof wakeConfig.wakeCommand === 'string' ? wakeConfig.wakeCommand.trim() : ''
  return !!command && command !== 'claude --resume {session}' && WAKE_COMMAND.test(command)
}

/** `board resume`'s arguments; throws with the usage. */
export function parseResume(args: readonly string[]): { session: string; profile?: string; model?: string } {
  let session: string | undefined
  let profile: string | undefined
  let model: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i])
    if (arg === '--profile') {
      const value = args[++i]
      if (value === undefined) throw new Error(`--profile needs a profile id. ${RESUME_USAGE}`)
      profile = value
    } else if (arg === '--model') {
      const value = args[++i]
      if (value === undefined || !plainModel(value)) throw new Error(`${MODEL_NEEDED}. ${RESUME_USAGE}`)
      model = value
    } else if (arg.startsWith('-') || session !== undefined) throw new Error(`unexpected "${arg}". ${RESUME_USAGE}`)
    else session = arg
  }
  if (!session) throw new Error(`which session? ${RESUME_USAGE}`)
  if (!SESSION_ID.test(session)) throw new Error(`"${session}" is not a session id. ${RESUME_USAGE}`)
  return { session, ...(profile !== undefined && { profile }), ...(model !== undefined && { model }) }
}

/** What `board resume` is asked, and what it finds. */
export interface ResumeInput {
  session: string
  /** The profile the report named. */
  profile?: string
  /** Explicit --model (#1117), a plainModel. Only this one goes through the pane's shell. */
  model?: string
  /** The last status line or transcript model, and the session profile's settings.json model. */
  runningModel?: string | null
  profileModel?: unknown
  card: Pick<Card, 'profileDir' | 'compactAt' | 'modelWant'> | null
  profiles: readonly Profile[]
  launch: LaunchSpec | undefined
  /** config.json `compact`: default CLAUDE_CODE_AUTO_COMPACT_WINDOW when the card has none. */
  compact?: unknown
  /** The env `board resume` runs in: the restored pane's shell's. */
  env: Env
  home: string
  platform?: string
}

// modelFamily recognises a family even inside another provider's name. Only take Claude ids
// (including Bedrock's anthropic.claude-...), bare aliases and Claude's status line labels.
const CLAUDE_ID = /^(?:(?:[\w-]+\.)?anthropic\.)?claude-(?:\d+-)*/i

function claudeFamily(name: string): string | null {
  const family = modelFamily(name)
  if (!family) return null
  const lower = name.toLowerCase()
  if (CLAUDE_ID.test(lower)) return lower.replace(CLAUDE_ID, '').startsWith(`${family}-`) ? family : null
  const first = lower.replace(/^claude /, '').split(' ', 1)[0]
  return first === family || first === `${family}[1m]` ? family : null
}

/** A full Claude name pinned by a launch or a switch, as opposed to a family alias. */
export const pinnedClaudeModel = (name: unknown): name is string =>
  typeof name === 'string' && !modelProblem(name) && CLAUDE_ID.test(name) && !!claudeFamily(name)

/** A model from a local file goes straight into argv, so [1m] never has to survive shell globbing. */
function resumeModel(
  o: Pick<ResumeInput, 'model' | 'runningModel'> & { card: Pick<Card, 'modelWant'> | null },
  setting: unknown,
): string | undefined {
  if (o.model !== undefined) {
    if (!plainModel(o.model)) throw new Error(`"${o.model}" is not a model name`)
    return o.model
  }
  const want = o.card?.modelWant
  if (pinnedClaudeModel(want)) return want
  const running = o.runningModel
  if (!running) return undefined
  const family = claudeFamily(running)
  if (!family) return undefined
  if (setting === 'opusplan' && (family === 'opus' || family === 'sonnet')) return setting
  if (typeof setting === 'string' && !modelProblem(setting) && claudeFamily(setting) === family) return setting
  // Plain aliases can report a million tokens too. Only the name identifies the variant.
  return /\b1m\b/i.test(running) ? `${family}[1m]` : family
}

/**
 * How `board resume` runs Claude: `argv`, and the env, with CLAUDE_CONFIG_DIR for the session's
 * folder. The folder is the one the card says the session ran in, else the folder of the profile
 * named; neither (no card, no such profile): the env as it is, as herdr's own resume. A folder the
 * env points to already leaves it as it is (`~/.claude` as the owner's shell spells it); the
 * default folder otherwise unsets it, any other sets it, spelled as its profile has it. Claude is
 * what the board starts sessions with (`launch.claude`, default `claude`) and the profile's `args`,
 * then the explicit model, a pinned name or the session's family (#1353) in place of any --model,
 * then `--resume <id>`. The profile's own start command is not run, as it may be an alias that
 * only a shell knows, and its folder is the one set here. Throws when `launch.claude` is not valid
 * or picks its own session, and when an explicit model is not a plainModel.
 */
export function resumePlan(o: ResumeInput): { argv: string[]; env: Env; dir: string | null } {
  const platform = o.platform ?? process.platform
  const { profile, dir } = resumeProfileOf(o)
  const program = [...claudeCommand(o.launch?.claude, o.launch?.args), ...(profile?.args ?? [])]
  if (choosesSession(program))
    throw new Error(`launch.claude picks its own session (${program.join(' ')}), so it cannot resume ${o.session}`)
  const argv = [...withResumeModel(program, o), '--resume', o.session]
  const compactTokens = compactWindowTokens(o.card, o.compact)
  const dropCompact = compactTokens === null && Object.hasOwn(o.env, COMPACT_WINDOW_ENV)
  const dirChanged = !!dir && !sameDir(resolveProfileDir(o.env.CLAUDE_CONFIG_DIR, o.home, platform), dir)
  if (!dirChanged && compactTokens === null && !dropCompact) return { argv, env: o.env, dir }
  const env: Env = { ...o.env }
  if (dirChanged && dir) {
    if (sameDir(dir, defaultProfileDir(o.home, platform))) delete env.CLAUDE_CONFIG_DIR
    else env.CLAUDE_CONFIG_DIR = dir
  }
  // A pane opened with --env keeps CLAUDE_CODE_AUTO_COMPACT_WINDOW in its shell across sleep/wake;
  // deleting it when unset or "never" drops the old limit so profile settings.json applies.
  if (compactTokens !== null) env[COMPACT_WINDOW_ENV] = String(compactTokens)
  else delete env[COMPACT_WINDOW_ENV]
  return { argv, env, dir }
}

/** Claude takes the last --model (profile args after launch args) ahead of settings.json: it, and the words without any. */
function splitModel(program: readonly string[], profileModel: unknown): { kept: string[]; setting: unknown } {
  let setting = profileModel
  const kept: string[] = []
  for (let i = 0; i < program.length; i++) {
    const word = String(program[i])
    if (word === '--model') setting = program[++i]
    else if (word.startsWith('--model=')) setting = word.slice('--model='.length)
    else kept.push(word)
  }
  return { kept, setting }
}

function withResumeModel(program: readonly string[], o: ResumeInput): readonly string[] {
  const { kept, setting } = splitModel(program, o.profileModel)
  const model = resumeModel(o, setting)
  return model === undefined ? program : [...kept, '--model', model]
}

/** A model name that asks for the 1M window by its `[1m]`. */
const asks1M = (name: string | undefined): boolean => /\[1m\]$/i.test(name ?? '')

/**
 * The model a session that moves back to Claude Code starts on when none is asked for (#1178), by the
 * rule a wake follows (resumeModel): the full name its card pins (`want`), else the family of `ran`,
 * the model of its last Claude Code turn, as the profile sets it or by its alias, which names the
 * family's current model. `model`: what its line names. `pin`: `want` when a pane's shell could take
 * it apart (`[1m]`): not on the line, `board resume` reads it from the move's record. Neither: the
 * profile (`program`'s --model, else `profileModel`) starts it, with `setting` its own model.
 * `last`: the model it does not go back to, for the owner to pick. A profile set to a `[1m]` model is
 * not left for one without it unless the conversation `fits` any window: an alias can name a model
 * with 200k tokens (`haiku` on Bedrock).
 */
export function modelBack(o: {
  program: readonly string[]
  profileModel: unknown
  want: string | undefined
  ran: string | undefined
  fits: boolean
}): { model?: string; pin?: string; setting?: string; last?: string } {
  const { setting } = splitModel(o.program, o.profileModel)
  const own = typeof setting === 'string' && !modelProblem(setting) ? setting : undefined
  const model = resumeModel({ card: o.want ? { modelWant: o.want } : null, runningModel: o.ran ?? null }, own)
  const stay = own !== undefined ? { setting: own } : {}
  if (model === undefined || model === own) return stay
  if (asks1M(own) && !asks1M(model) && !o.fits) return { ...stay, last: model }
  if (plainModel(model)) return { model }
  return model === o.want ? { pin: model } : { ...stay, last: model }
}

/** The profile a resume runs in, and the folder the card names: the card decides, else the profile named. */
export function resumeProfileOf(o: ResumeInput): { profile: Profile | null; dir: string | null } {
  const carded = absoluteProfileDir(o.card?.profileDir, o.home, o.platform)
  const named = o.profile === undefined ? null : (o.profiles.find(p => p.id === o.profile) ?? null)
  const profile = carded ? profileForDir(o.profiles, carded) : named
  return { profile, dir: profile?.dir ?? carded }
}

/**
 * The id of the profile `board resume` runs the session in, for a node's env file (#507): the one
 * resumePlan picks, else the one the env points to, else the default. A card folder no profile has
 * reads the env file of that fallback: on a node every folder the board sets is a profile's.
 */
export function resumeProfileId(o: ResumeInput): string {
  const platform = o.platform ?? process.platform
  const { profile } = resumeProfileOf(o)
  if (profile) return profile.id
  const inherited = profileForDir(o.profiles, resolveProfileDir(o.env.CLAUDE_CONFIG_DIR, o.home, platform))
  return inherited?.id ?? DEFAULT_PROFILE
}

/**
 * The env of a resume on a node (#507): the plan's, with the env file's variables added. None of
 * them names CLAUDE_CONFIG_DIR, which the plan has set (core/node-env.ts boardOwnsName).
 */
export const withNodeEnv = (env: Env, vars: Readonly<Record<string, string>> | null): Env =>
  vars && Object.keys(vars).length ? { ...env, ...vars } : env

/** The root of a disk: its separator is the folder's own name, not a trailing one. */
const ROOT_DIR = /^(?:[A-Za-z]:)?[\\/]$/

/**
 * The folder Claude keeps a project's transcripts in under projects/: the cwd without trailing
 * separators, every other character than A-Z a-z 0-9 a dash; a root keeps its own (`/` is `-`, `C:\` is `C--`).
 */
export const projectFolderName = (cwd: string): string =>
  (ROOT_DIR.test(cwd) ? cwd : cwd.replace(/[\\/]+$/, '')).replace(/[^a-zA-Z0-9]/g, '-')

/** Where `board resume` looks for the project folder to resume the session in. */
export interface ResumeDirFacts {
  /** The pane's current folder: herdr restores it. */
  cwd: string
  /** The session's transcript is under the profile's projects/ folder for `cwd`. */
  transcriptHere: boolean
  /** The cwd recorded in the session's transcript (`<id>.jsonl`), if one was found. */
  recorded: string | null
  recordedExists: boolean
}

/**
 * Call 29: null stays in `cwd` (its transcript is there, or nothing better is found); else the
 * folder the transcript recorded, when it still exists and is another folder than `cwd`.
 */
export function resumeDir(f: ResumeDirFacts): string | null {
  if (f.transcriptHere) return null
  return f.recorded && f.recordedExists && !sameDir(f.recorded, f.cwd) ? f.recorded : null
}
