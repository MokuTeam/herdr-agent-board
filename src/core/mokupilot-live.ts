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
function checkModel(v: unknown) {
  if (record(v) && 'phase' in v && !['missing', 'downloading', 'loading', 'ready', 'error'].some(p => p === v.phase))
    invalid()
}
function checkSource(v: unknown) {
  if (record(v) && 'source' in v && !source(v.source)) invalid()
}
function checkSources(items: unknown) {
  if (Array.isArray(items)) for (const item of items) checkSource(item)
}
export function liveCall() {
  let instance = '',
    seq = -1,
    id = '',
    phase: string | null = null
  let fault: 'disk' | 'other' | null = null
  let quiet: Partial<Record<Source, number | 'no_right' | 'device_gone'>> = {}
  function input(key: Source, health: unknown) {
    if (health === 'unproven' || health === 'silent') {
      if (typeof quiet[key] !== 'number') quiet[key] = Date.now() + 10000
    } else if (health === 'no_right' || health === 'device_gone') quiet[key] = health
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
    if (fault === 'disk') fault = null
  }
  function call(v: unknown) {
    if (
      v !== null &&
      (!record(v) ||
        typeof v.id !== 'string' ||
        !['recording', 'ending', 'ended', 'interrupted'].some(p => p === v.phase))
    )
      return invalid()
    const next = v?.phase === 'ended' ? '' : String(v?.id ?? '')
    if (next !== id) {
      quiet = {}
      fault = null
      lines.clear()
      revisions.clear()
      partials = {}
    }
    id = next
    phase = id ? (v?.phase === 'recording' && v.paused === true ? 'paused' : String(v?.phase)) : null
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
      checkModel(e.model)
      checkSources(e.lines)
      checkSources(e.gaps)
      call(e.call)
      lines.clear()
      revisions.clear()
      partials = {}
      fault = null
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
      // Check closed values even when the view filters out the call or revision.
      if (e.type === 'model') checkModel(e)
      if (e.type === 'partial' || e.type === 'input' || e.type === 'gap') checkSource(e)
      if (e.type === 'line') checkSource(e.line)
      if (e.type === 'block') {
        checkSources(e.lines)
        checkSources(e.corrections)
      }
      if (e.type === 'call') call(e.call)
      else if (e.type === 'error') {
        const code = record(e.error) ? e.error.code : null
        if (code !== 'voices' && fault !== 'other') fault = code === 'disk' ? 'disk' : 'other'
      } else if (id && (e.call === id || e.type === 'input')) {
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
      fault: fault !== null,
      quiet: { ...quiet },
      partials: { ...partials },
      lines: [...lines.values()].sort(
        (a, b) => a.start - b.start || a.source.localeCompare(b.source) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    }),
  }
}
export type LiveSnapshot = ReturnType<ReturnType<typeof liveCall>['snapshot']>
