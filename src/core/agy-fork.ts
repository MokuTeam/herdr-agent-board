// Pure helpers for Antigravity CLI (`agy`) conversation forks:
// version gating, ParentReference protobuf wire encoding/decoding, and CLI argument building.
import { isAgySession } from './agy.ts'
import { modelArgs } from './launch/model.ts'

export type AgySemver = readonly [number, number, number]

export const MIN_AGY_FORK_VERSION: AgySemver = [1, 5, 18]
export const MIN_AGY_FORK_VERSION_TEXT = '1.5.18'

/** Parse `agy --version` output (e.g. `1.5.19` or `agy 1.5.19`) into `[major, minor, patch]`. */
export function parseAgyVersion(raw: string): AgySemver | null {
  const m = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw.trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  return [major, minor, patch]
}

/** Whether `version` is `min` or newer. */
export function agyVersionAtLeast(version: AgySemver | null, min: AgySemver): boolean {
  if (!version) return false
  const [a, b, c] = version
  const [ma, mb, mc] = min
  if (a !== ma) return a > ma
  if (b !== mb) return b > mb
  return c >= mc
}

/** Whether `version` is `1.5.18` or newer (where `/fork` and `parent_references` are supported). */
export function agyVersionSupportsFork(version: AgySemver | null): boolean {
  return agyVersionAtLeast(version, MIN_AGY_FORK_VERSION)
}

function encodeVarint(n: number): number[] {
  const out: number[] = []
  let v = Math.max(0, Math.floor(n)) >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}

function encodeStringField(field: number, value: string): number[] {
  const bytes = Buffer.from(value, 'utf8')
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes]
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(value)]
}

/**
 * Encode `ParentReference` protobuf bytes matching what `agy /fork` stores in `parent_references`:
 * - field 1: source `trajectory_id`
 * - field 2: `1` (reference type)
 * - field 3: `4` (source trajectory type)
 * - field 4: `15` (source type)
 * - field 5: source `stepCount`
 * - field 6: source `cascade_id` (conversation UUID)
 */
export function encodeParentReference(o: {
  sourceTrajectoryId: string
  sourceCascadeId: string
  stepCount: number
}): Buffer {
  return Buffer.from([
    ...encodeStringField(1, o.sourceTrajectoryId),
    ...encodeVarintField(2, 1),
    ...encodeVarintField(3, 4),
    ...encodeVarintField(4, 15),
    ...encodeVarintField(5, o.stepCount),
    ...encodeStringField(6, o.sourceCascadeId),
  ])
}

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0
  let shift = 0
  let pos = offset
  while (pos < buf.length && shift <= 35) {
    const byte = buf[pos] as number
    pos++
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: pos }
    shift += 7
  }
  return null
}

/** Decode field 6 (`cascade_id` UUID) from an `agy` `parent_references.data` protobuf blob, or null. */
export function decodeParentReferenceCascadeId(buf: Uint8Array): string | null {
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (!tag) return null
    pos = tag.next
    const field = Math.floor(tag.value / 8)
    const wire = tag.value & 0x07
    if (wire === 0) {
      const v = readVarint(buf, pos)
      if (!v) return null
      pos = v.next
    } else if (wire === 1) {
      pos += 8
      if (pos > buf.length) return null
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      if (!len) return null
      pos = len.next
      const end = pos + len.value
      if (end > buf.length) return null
      if (field === 6) {
        const val = Buffer.from(buf.subarray(pos, end)).toString('utf8').trim()
        return isAgySession(val) ? val : null
      }
      pos = end
    } else if (wire === 5) {
      pos += 4
      if (pos > buf.length) return null
    } else {
      return null
    }
  }
  return null
}

/** Build the interactive `agy` argv to open a cloned conversation. */
export function agyForkArgs(program: readonly string[], conversationId: string, model?: string | null): string[] {
  return [...program, ...modelArgs(model ?? null), '--conversation', conversationId]
}

/** Quote a string as a SQLite single-quoted literal for `VACUUM INTO`. */
export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}
