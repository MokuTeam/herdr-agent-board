// An agy conversation database as the board writes one (#1108, #1116), and the gate in front of every
// read and write of agy's storage: agy's version, the schema of its conversation databases (taken from
// agy 1.5.24's own sqlite_master, never from a copy of a conversation) and the step types and fields
// the codec knows. agy keeps its storage to itself and an update can change it: the gate turns that
// into a refusal that names what it found, never into a broken conversation.
import { type AgySemver, agyVersionAtLeast, parseAgyVersion } from './agy-fork.ts'
import { KNOWN_STEP_TYPES, timestampField } from './agy-steps.ts'
import { bytesField, encodeFields, messageField, stringField } from './protobuf.ts'

/** The oldest agy a session moves with: 1.5.24 is the version the written conversations were proved on. */
export const MIN_AGY_MOVE_VERSION: AgySemver = [1, 5, 24]

/** The statements that make a conversation database, as agy 1.5.24's sqlite_master holds them, in its order. */
export const AGY_SCHEMA: readonly string[] = [
  'CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))',
  'CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE INDEX `idx_steps_status` ON `steps`(`status`)',
  'CREATE INDEX `idx_steps_step_type` ON `steps`(`step_type`)',
  'CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE TABLE `executor_metadata` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
  'CREATE TABLE `parent_references` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
  'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))',
  'CREATE TABLE `battle_mode_infos` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
]

/** PRAGMA user_version of agy's conversation databases. */
export const AGY_USER_VERSION = 1
/** PRAGMA page_size of agy's conversation databases. */
export const AGY_PAGE_SIZE = 32768

/** trajectory_meta of a conversation: trajectory_type and source, the same in every conversation agy 1.5.24 wrote. */
export const TRAJECTORY_TYPE = 4
export const TRAJECTORY_SOURCE = 17

/**
 * What the board knows of a conversation database: user_version, each table's columns ('<name>
 * <type> <notnull> <default> <pk>', as PRAGMA table_info gives them, the type in lower case) and the
 * step types it holds.
 */
export interface AgyFingerprint {
  userVersion: number
  tables: Record<string, string[]>
  stepTypes: number[]
}

/** The tables and columns of AGY_SCHEMA. */
export const AGY_TABLES: Readonly<Record<string, readonly string[]>> = {
  trajectory_meta: [
    'trajectory_id text 0 null 1',
    'cascade_id text 0 null 0',
    'trajectory_type integer 0 null 0',
    'source integer 0 null 0',
  ],
  steps: [
    'idx integer 0 null 1',
    'step_type integer 1 0 0',
    'status integer 1 0 0',
    'has_subtrajectory numeric 1 false 0',
    'metadata blob 0 null 0',
    'error_details blob 0 null 0',
    'permissions blob 0 null 0',
    'task_details blob 0 null 0',
    'render_info blob 0 null 0',
    'step_payload blob 0 null 0',
    'step_format integer 1 0 0',
  ],
  gen_metadata: ['idx integer 0 null 1', 'data blob 0 null 0', 'size integer 1 0 0'],
  executor_metadata: ['idx integer 0 null 1', 'data blob 0 null 0'],
  parent_references: ['idx integer 0 null 1', 'data blob 0 null 0'],
  trajectory_metadata_blob: ['id text 0 "main" 1', 'data blob 0 null 0'],
  battle_mode_infos: ['idx integer 0 null 1', 'data blob 0 null 0'],
}

/** A column as AgyFingerprint names it, from a row of PRAGMA table_info. */
export const columnPrint = (c: {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}): string => `${c.name} ${c.type.toLowerCase()} ${c.notnull} ${c.dflt_value ?? 'null'} ${c.pk}`

/** How `fp` differs from the schema and step types the board knows, in words; empty when it does not. */
export function fingerprintProblems(fp: AgyFingerprint): string[] {
  const out: string[] = []
  if (fp.userVersion !== AGY_USER_VERSION)
    out.push(`the conversation database has user_version ${fp.userVersion}, the board knows ${AGY_USER_VERSION}`)
  for (const [table, columns] of Object.entries(AGY_TABLES)) {
    const got = fp.tables[table]
    if (!got) out.push(`the conversation database has no table ${table}`)
    else if (got.join(',') !== columns.join(','))
      out.push(`table ${table} has the columns (${got.join(', ')}), the board knows (${columns.join(', ')})`)
  }
  for (const table of Object.keys(fp.tables))
    if (!AGY_TABLES[table]) out.push(`the conversation database has a table the board does not know: ${table}`)
  for (const type of fp.stepTypes)
    if (!KNOWN_STEP_TYPES.includes(type))
      out.push(`step type ${type} is unknown (the board knows ${KNOWN_STEP_TYPES.join(', ')})`)
  return out
}

/** What an import left out that the board does not know how to read, in words (unknown_field, unreadable_step). */
export function unknownLeft(left: Readonly<Record<string, number>>): string[] {
  const out: string[] = []
  for (const [key, n] of Object.entries(left)) {
    if (key.startsWith('unknown_field:'))
      out.push(`${n} step(s) hold the field ${key.slice(14)}, which the board does not know`)
    else if (key.startsWith('unknown_step:'))
      out.push(`${n} step(s) of type ${key.slice(13)}, which the board does not know`)
    else if (key === 'unreadable_step') out.push(`${n} step(s) could not be read`)
  }
  return out
}

export type AgyGate = { ok: true; version: AgySemver } | { ok: false; reasons: string[] }

/**
 * Whether the board may read or write agy's conversations: agy's version (what `agy --version`
 * printed) is MIN_AGY_MOVE_VERSION or newer, the fingerprint of the conversation database it reads
 * (or of the newest one agy wrote, for a move to agy) is one it knows, and an import left nothing it
 * cannot read. Each refusal names what it found.
 */
export function agyGate(o: {
  version: string | null
  fingerprint: AgyFingerprint
  left?: Readonly<Record<string, number>>
}): AgyGate {
  const reasons: string[] = []
  const version = o.version === null ? null : parseAgyVersion(o.version)
  const min = MIN_AGY_MOVE_VERSION.join('.')
  if (!version) reasons.push(`agy's version could not be read (${JSON.stringify(o.version ?? '')})`)
  else if (!agyVersionAtLeast(version, MIN_AGY_MOVE_VERSION))
    reasons.push(`agy ${version.join('.')} is older than ${min}, the first version a session moves with`)
  reasons.push(...fingerprintProblems(o.fingerprint), ...unknownLeft(o.left ?? {}))
  return version && !reasons.length ? { ok: true, version } : { ok: false, reasons }
}

/**
 * trajectory_metadata_blob 'main' of a conversation the board writes: the workspace (field 1 with an
 * empty field 3, and 7), when it was made (2), an id of its own (3), the conversation (6) and the
 * project (18). agy's opaque field 15 and its field 25 are left out: a third of agy's own conversations
 * have neither.
 */
export function trajectoryMetadataBlob(o: {
  cascade: string
  workspaceUri: string
  createdAt: number
  id: string
}): Uint8Array {
  return encodeFields([
    messageField(1, [stringField(1, o.workspaceUri), bytesField(3, new Uint8Array())]),
    timestampField(2, o.createdAt),
    stringField(3, o.id),
    stringField(6, o.cascade),
    stringField(7, o.workspaceUri),
    stringField(18, 'default-cli-project'),
  ])
}
