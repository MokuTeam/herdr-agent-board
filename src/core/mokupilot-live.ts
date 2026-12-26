type Source = 'mic' | 'system'
type Line = { id: string; rev: number; start: number; source: Source; text: string; voice: string | null }
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function source(v: unknown): v is Source {
  return v === 'mic' || v === 'system'
}
function invalid(): never {
  throw Error('Invalid core event')
}
export function liveCall() {
  let instance = '',
    seq = -1,
    id = '',
    phase: string | null = null
  let fault = false
  let quiet: Partial<Record<Source, number>> = {}
  function input(key: Source, health: unknown) {
    if (health === 'unproven' || health === 'silent') quiet[key] ??= Date.now() + 10000
    else if (['no_right', 'device_gone'].includes(String(health))) quiet[key] = 0
    else delete quiet[key]
  }
  let partials: Partial<Record<Source, string>> = {}
  const lines = new Map<string, Line>(),
    revisions = new Map<string, number>()
  function line(v: unknown) {
    if (
      !record(v) ||
      typeof v.id !== 'string' ||
      typeof v.rev !== 'number' ||
      !Number.isSafeInteger(v.rev) ||
      v.rev < 1
    )
      return invalid()
    if ((revisions.get(v.id) ?? 0) >= v.rev) return
    if (v.removed === true) lines.delete(v.id)
    else {
      if (!source(v.source) || typeof v.start !== 'number' || typeof v.text !== 'string') return invalid()
      lines.set(v.id, {
        id: v.id,
        rev: v.rev,
        start: v.start,
        source: v.source,
        text: v.text,
        voice: typeof v.voice === 'string' ? v.voice : null,
      })
      if (v.rev === 1) delete partials[v.source]
    }
    revisions.set(v.id, v.rev)
  }
  function call(v: unknown) {
    if (v !== null && (!record(v) || typeof v.id !== 'string' || typeof v.phase !== 'string')) return invalid()
    const next = v?.phase === 'ended' ? '' : String(v?.id ?? '')
    if (next !== id) {
      quiet = {}
      fault = false
      lines.clear()
      revisions.clear()
      partials = {}
    }
    id = next
    phase = id ? (v?.paused ? 'paused' : String(v?.phase)) : null
    if (phase !== 'recording') partials = {}
  }
  function apply(e: unknown) {
    if (!record(e)) return invalid()
    if (e.type === 'resume') {
      if (!instance || instance !== e.instance || seq !== e.after) invalid()
      return
    }
    if (typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq) || e.seq < 0) return invalid()
    if (e.type === 'state') {
      if (typeof e.instance !== 'string' || !e.instance || !Array.isArray(e.lines)) return invalid()
      call(e.call)
      lines.clear()
      revisions.clear()
      partials = {}
      fault = false
      quiet = {}
      if (id && record(e.inputs))
        for (const k of ['mic', 'system'] as const) {
          const v = e.inputs[k]
          if (record(v)) input(k, v.health)
        }
      if (id) for (const l of e.lines) line(l)
      instance = e.instance
    } else {
      if (!instance) return invalid()
      // Replay omits partials and live streams filter blocks by reader.
      if (e.seq <= seq) return
      if (e.type === 'call') call(e.call)
      else if (e.type === 'error') fault = true
      else if (id && (e.call === id || e.type === 'input')) {
        if (e.type === 'line') line(e.line)
        if (e.type === 'partial' && phase === 'recording') {
          if (!source(e.source) || typeof e.stable !== 'string' || typeof e.open !== 'string') return invalid()
          partials[e.source] = [e.stable, e.open].filter(Boolean).join(' ')
        }
        if (e.type === 'input' && source(e.source)) input(e.source, e.health)
        if (e.type === 'input' && source(e.source) && ['off', 'no_right', 'device_gone'].includes(String(e.health)))
          delete partials[e.source]
      }
    }
    seq = e.seq
  }
  return {
    apply,
    cursor: () => (instance ? `?${new URLSearchParams({ instance, after: String(seq) })}` : ''),
    snapshot: () => ({
      phase,
      fault,
      quiet: { ...quiet },
      partials: { ...partials },
      lines: [...lines.values()].sort(
        (a, b) => a.start - b.start || a.source.localeCompare(b.source) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    }),
  }
}
export type LiveSnapshot = ReturnType<ReturnType<typeof liveCall>['snapshot']>
