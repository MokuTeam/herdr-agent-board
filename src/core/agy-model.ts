// The model an Antigravity (`agy`) conversation is on, from what agy tells its status line: agy keeps it
// nowhere else before the next answer, and a conversation it resumes opens on the default model (#1792).
import type { LostAccess } from './lost-access.ts'
import { plainModel } from './resume.ts'

/** What agy-statusline.ts keeps of a conversation. */
export interface AgyModel {
  /** The model's id, as `--model` takes it. */
  model: string
  /** What its quota is counted in: `gemini`, `3p`. Absent while agy has not said. */
  group?: string
  /** When `group` last became another one (ms); absent when it has not. */
  since?: number
  /** It is not the default model of agy's settings: a wake has to name it. */
  own?: true
}

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** `gemini-weekly`, `gemini-5h` -> `gemini`: the buckets of one quota, whatever their window. */
const groupOf = (bucket: string): string => bucket.toLowerCase().replace(/[-_](?:5h|weekly|week|7d)$/, '')

export function asAgyModel(value: unknown): AgyModel | null {
  const v = record(value)
  const model = text(v?.model)
  if (!v || !plainModel(model)) return null
  return {
    model,
    ...(text(v.group) && { group: text(v.group) }),
    ...(typeof v.since === 'number' && Number.isFinite(v.since) && { since: v.since }),
    ...(v.own === true && { own: true as const }),
  }
}

/**
 * The conversation agy's status line input is of, and its model; null without one (before the first
 * prompt, an agy that does not say). `settings`: agy's own, whose `model` is a label or an id.
 */
export function digestAgyModel(
  input: unknown,
  settings: unknown,
  before: (session: string) => AgyModel | null,
  now: number,
): { session: string; model: AgyModel } | null {
  const root = record(input)
  const said = record(root?.model)
  const session = text(root?.conversation_id)
  const model = text(said?.id)
  if (!session || !plainModel(model)) return null
  const was = before(session)
  const group = groupOf(text(said?.quota_bucket)) || was?.group
  const since = was?.group && group !== was.group ? now : was?.since
  const byDefault = text(record(settings)?.model).toLowerCase()
  const own = !!byDefault && byDefault !== model.toLowerCase() && byDefault !== text(said?.display_name).toLowerCase()
  return {
    session,
    model: {
      model,
      ...(group && { group }),
      ...(since !== undefined && { since }),
      ...(own && { own: true as const }),
    },
  }
}

/**
 * The `--model` a wake names so that the conversation comes back on the model it was on (#1792), undefined to
 * leave it to agy: it was on the default one, which may have changed since, or agy has not said. One started
 * with a `--model` of its own (`argv`) would come back on that.
 */
export function agyWakeModel(model: AgyModel | null, argv: readonly string[]): string | undefined {
  return model && (model.own || argv.some(a => a === '--model' || a.startsWith('--model='))) ? model.model : undefined
}

/**
 * Whether a quota stop is over though the quota has not been reset (#1791): the conversation has an
 * answer newer than the error (`answeredAt`), or it is on a model of another quota since.
 */
export const agyQuotaOver = (stop: LostAccess, answeredAt: number | undefined, model: AgyModel | null): boolean =>
  (answeredAt ?? 0) > stop.at || (model?.since ?? 0) > stop.at
