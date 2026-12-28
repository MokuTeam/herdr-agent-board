// Sub-lanes (#1251): an optional grouping inside a lane, off by default. A lane in config.json may
// list sub-lanes (`subLanes: [{ id, title?, color?, paths? }]`), a card may name one beside its lane
// (`subLane`), and "lane/sub" names one where a lane id is typed (board cat, spawn-agent --lane).
// The lane stays the lane everywhere: card.category, time, billing, threads and Team never carry the
// sub-lane, so a board with the switch off reads every config, card and node exactly as before.
// No I/O and no imports: the page uses these too.

/** A sub-lane id: the shape of a lane id (core/categories.ts LANE_ID). */
export const SUB_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/

/**
 * config.json's `subLanes` switch: `true` or an object turns sub-lanes on;
 * absent, `"on": false` or anything else, off.
 */
export function subLanesOn(cfg: { subLanes?: unknown } | null | undefined): boolean {
  const raw = cfg?.subLanes
  if (raw === true) return true
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) && (raw as { on?: unknown }).on !== false
}

/** Only an absent key can be enabled by adding a part. Keep explicit opt-outs and unknown values. */
export const partsDisabled = (cfg: { subLanes?: unknown }) => cfg.subLanes !== undefined && !subLanesOn(cfg)

/**
 * "lane/sub" split at its first slash: the lane as typed and the sub-lane, or no sub-lane when there
 * is no slash or nothing after it. Neither part is checked here: each edge checks its lane as it did.
 */
export function splitLane(text: string): { lane: string; sub?: string } {
  const at = text.indexOf('/')
  if (at < 0) return { lane: text }
  const sub = text.slice(at + 1).trim()
  return { lane: text.slice(0, at), ...(sub && { sub }) }
}

/** A sub-lane id as a card or a request gives it, lower case, or undefined when it is none. */
export function subId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim().toLowerCase()
  return SUB_ID.test(id) ? id : undefined
}

/**
 * The sub-lane a card gets beside a write of its lane (#1251): `sub`, that sub-lane; '' (sub-lanes on,
 * none named), a clear of one the card keeps from another lane; undefined (off), nothing at all.
 */
export function subLanePatch(
  sub: string | undefined,
  lane: string,
  card: { category?: unknown; subLane?: unknown } | null | undefined,
): { subLane?: string } {
  if (sub) return { subLane: sub }
  if (sub === '' && card?.subLane && card.category !== lane) return { subLane: '' }
  return {}
}

/** "lane/sub" for display, the lane alone without a sub-lane. */
export const laneLabel = (lane: string, sub?: string | null): string => (sub ? `${lane}/${sub}` : lane)
