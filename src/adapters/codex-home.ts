// Find a Codex rollout by the session id herdr reports. Discovery is shared across cards;
// transcript reads are bounded and cached by size and mtime, as for pi.
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type CodexSessionMeta,
  isCodexSession,
  parseCodexConversation,
  parseCodexMeta,
  parseCodexTail,
} from '../core/codex.ts'
import { modelProblem } from '../core/launch/model.ts'
import type { TranscriptInfo } from '../core/types.ts'
import { cwdOf as readCwd, readTail, type SessionThread } from './claude-home.ts'
import { readConfigFile } from './config-file.ts'
import { isRecord } from './json-store.ts'

export interface CodexHome {
  /** Already discovered by collecting the session card; this lookup never scans. */
  knownRollout?(session: string): string | undefined
  quotaHomes?(): { profile: 'default' | 'dedicated'; path: string }[]
  /** The folder in the rollout header, rather than the enclosing shell's folder. */
  cwdOf(session: string): Promise<string | null>
  /** Parsed session_meta header of `session`'s rollout, or null when missing or unreadable. */
  sessionMeta?(session: string): CodexSessionMeta | null
  /** Path to the rollout file for `session`, or null when not found. */
  transcriptPath(session: string | null): string | null
  transcriptInfo(session: string | null): TranscriptInfo | null
  sessionThread(session: string, limit?: number, opts?: { textOnly?: boolean }): SessionThread
}

const DISCOVERY_MS = 1000
const META_HEAD_BYTES = 64 << 10
const CARD_WINDOWS = [256 << 10, 2 << 20]
const THREAD_WINDOWS = [2 << 20, 8 << 20]

/** Root of a rollout located under sessions/YYYY/MM/DD. */
export const codexHomeOf = (rollout: string): string => dirname(dirname(dirname(dirname(dirname(rollout)))))

const codexRoot = (): string => process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')

/** Codex asks about the main checkout even when the new tab opens in a linked worktree. */
export async function trustCodexProject(cwd: string, dir = codexRoot()): Promise<void> {
  const { repoRoot } = await import('./git.ts')
  const { editCodexConfig } = await import('./mcp-register.ts')
  const { codexSetting } = await import('../core/mcp-register.ts')
  const project = realpathSync((await repoRoot(cwd)) ?? cwd)
  editCodexConfig(join(dir, 'config.toml'), text => codexSetting(text, ['projects', project], 'trust_level', 'trusted'))
}

function readFirstLine(file: string): string {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(META_HEAD_BYTES)
    const bytesRead = readSync(fd, buf, 0, buf.length, 0)
    const text = buf
      .subarray(0, bytesRead)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
    const nl = text.indexOf('\n')
    return (nl >= 0 ? text.slice(0, nl) : text).replace(/\r$/, '')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/**
 * Where rollouts are looked for: the folder Codex uses here, then the dedicated one for sessions
 * herdr runs (config.json `codexHome`, written by install.ts --codex-home). Without that key the
 * list is the one folder it always was.
 */
function codexRoots(first: string): string[] {
  const dedicated = dedicatedCodexHome()
  return dedicated && dedicated !== first ? [first, dedicated] : [first]
}

/** The dedicated CODEX_HOME for sessions herdr runs (config.json `codexHome`); null when none is set. */
export function dedicatedCodexHome(): string | null {
  const dedicated = readConfigFile()?.codexHome
  return typeof dedicated === 'string' && dedicated ? dedicated : null
}

export async function cachedCodexModels(root = codexRoot()): Promise<Record<string, string[]>> {
  try {
    const cache: unknown = await Bun.file(join(root, 'models_cache.json')).json()
    if (!isRecord(cache) || !Array.isArray(cache.models)) return {}
    return Object.fromEntries(
      cache.models.flatMap(model => {
        if (
          !isRecord(model) ||
          model.visibility !== 'list' ||
          typeof model.slug !== 'string' ||
          modelProblem(model.slug)
        )
          return []
        const levels: unknown[] = Array.isArray(model.supported_reasoning_levels)
          ? model.supported_reasoning_levels
          : []
        return [
          [
            model.slug,
            [
              ...new Set(
                levels.flatMap(level =>
                  isRecord(level) && typeof level.effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(level.effort)
                    ? [level.effort]
                    : [],
                ),
              ),
            ],
          ],
        ]
      }),
    )
  } catch {
    return {}
  }
}

export function createCodexHome(root = codexRoot()): CodexHome {
  const files = new Map<string, string>()
  const cache = new Map<string, { mtimeMs: number; size: number; info: TranscriptInfo }>()
  const metaCache = new Map<string, { size: number; meta: CodexSessionMeta | null }>()
  let scannedAt = -Infinity

  function discover(dir: string, depth = 0): void {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
        try {
          discover(join(dir, entry.name), depth + 1)
        } catch {} // An unreadable date folder does not hide the others.
      } else if (depth === 3 && entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        const id = entry.name.slice(-42, -6)
        if (isCodexSession(id)) files.set(id.toLowerCase(), join(dir, entry.name))
      }
    }
  }

  function locate(session: string | null) {
    if (!session || !isCodexSession(session)) return null
    const id = session.toLowerCase()
    try {
      let file = files.get(id)
      let st = file ? statSync(file, { throwIfNoEntry: false }) : null
      if (!st?.isFile() && Date.now() - scannedAt >= DISCOVERY_MS) {
        scannedAt = Date.now()
        files.clear()
        for (const base of codexRoots(root))
          try {
            discover(join(base, 'sessions'))
          } catch {} // A folder that is not there hides no other.
        file = files.get(id)
        st = file ? statSync(file, { throwIfNoEntry: false }) : null
      }
      return file && st?.isFile() ? { file, st } : null
    } catch {
      return null // A removed or unreadable rollout leaves a bare card.
    }
  }

  function transcriptInfo(session: string | null): TranscriptInfo | null {
    const found = locate(session)
    if (!found) return null
    const { file, st } = found
    const hit = cache.get(file)
    if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.info
    try {
      let info: TranscriptInfo = {}
      for (const bytes of CARD_WINDOWS) {
        info = parseCodexTail(readTail(file, st.size, bytes).split('\n'))
        if ((info.prompt && info.lastText) || bytes >= st.size) break
      }
      // A long tool result can move the last user turn outside the bounded tail.
      if (!info.prompt && hit?.info.prompt && st.size >= hit.size) info.prompt = hit.info.prompt
      info.activity = st.mtimeMs
      cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info })
      return info
    } catch {
      return null
    }
  }

  function sessionThread(session: string, limit = 40, opts?: { textOnly?: boolean }): SessionThread {
    const found = locate(session)
    if (!found) return { conversation: [], queued: [] }
    const { file, st } = found
    const textOnly = opts?.textOnly === true
    const need = textOnly ? limit : limit / 3
    try {
      let conversation = parseCodexConversation([], limit, textOnly)
      for (const bytes of THREAD_WINDOWS) {
        conversation = parseCodexConversation(readTail(file, st.size, bytes).split('\n'), limit, textOnly)
        const count = textOnly ? conversation.length : conversation.filter(t => t.role !== 'tool').length
        if (count >= need || bytes >= st.size) break
      }
      return { conversation, queued: [] }
    } catch {
      return { conversation: [], queued: [] }
    }
  }

  function sessionMeta(session: string): CodexSessionMeta | null {
    const found = locate(session)
    if (!found) return null
    const { file, st } = found
    const hit = metaCache.get(file)
    // Line 1 (session_meta) is immutable once written; only re-read if truncated or previously null and now larger.
    if (hit && st.size >= hit.size && (hit.meta !== null || st.size === hit.size)) return hit.meta
    const meta = parseCodexMeta(readFirstLine(file))
    metaCache.set(file, { size: st.size, meta })
    return meta
  }

  return {
    knownRollout: session => files.get(session.toLowerCase()),
    quotaHomes: () => codexRoots(root).map((path, i) => ({ profile: i === 0 ? 'default' : 'dedicated', path })),
    transcriptPath: session => locate(session)?.file ?? null,
    sessionMeta,
    transcriptInfo,
    sessionThread,
    async cwdOf(session) {
      const found = locate(session)
      return found ? readCwd(found.file) : null
    },
  }
}
