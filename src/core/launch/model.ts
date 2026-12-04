// The model a start asks for (#380): spawn-agent's --model, the launch request's `model`. It goes
// on the agent's command line, `--model <id>` for Claude and pi alike, after the profile's own
// arguments (Claude takes the last of two --model), and never into the profile's settings: a
// `/model` typed into the session would save it as the default of every later session there.
// The card keeps it (`modelWant`), so the session sheet can say the session runs on a model of its own.

/** The longest model name taken: a Bedrock ARN is about 100 characters. */
export const MODEL_MAX = 200

// An alias (opus, sonnet[1m]), a full name (claude-opus-5-5, a Vertex one with @, a Bedrock id or
// ARN with : and /), pi's provider/id: one word that starts with a letter or digit, so it is never
// read as an option, and nothing a shell or herdr would take apart.
const MODEL = /^[A-Za-z0-9][\w.:/@+[\]-]*$/

/** What is wrong with a model name: 'long', 'chars', or null when it can go on a command line. */
export function modelProblem(value: string): 'long' | 'chars' | null {
  if (value.length > MODEL_MAX) return 'long'
  return MODEL.test(value) ? null : 'chars'
}

/**
 * A model as a start gives it: blank (or none) is the profile's default, null; a string is trimmed
 * and must be a model name (modelProblem); anything else is no model name.
 */
export function readModel(value: unknown): { ok: true; model: string | null } | { ok: false; why: 'long' | 'chars' } {
  if (value === undefined || value === null) return { ok: true, model: null }
  if (typeof value !== 'string') return { ok: false, why: 'chars' }
  const model = value.trim()
  if (!model) return { ok: true, model: null }
  const why = modelProblem(model)
  return why ? { ok: false, why } : { ok: true, model }
}

/** The arguments that start an agent on `model`: none for none. */
export const modelArgs = (model: string | null | undefined): string[] => (model ? ['--model', model] : [])

/** Claude Code's model aliases, the newest of each family: the new-session window suggests them. */
export const CLAUDE_MODEL_ALIASES: readonly string[] = ['fable', 'opus', 'sonnet', 'haiku']

// The advisor a start asks for (#1110): Claude Code's advisor tool, the stronger model the session's
// own model consults at key moments. `--advisor <id>` on Claude Code's command line after the model,
// for that one session, and never into the profile's settings: an `/advisor` typed into the session
// would save it as the default of every later session there. Claude Code only. Its name follows the
// model's rules (readModel). The card keeps it (`advisorWant`).

/** The arguments that give a Claude Code start `advisor`: none for none. */
export const advisorArgs = (advisor: string | null | undefined): string[] => (advisor ? ['--advisor', advisor] : [])

/** The advisors Claude Code offers by alias (its `/advisor`): the new-session window suggests them. */
export const CLAUDE_ADVISOR_ALIASES: readonly string[] = ['opus', 'fable', 'sonnet']
