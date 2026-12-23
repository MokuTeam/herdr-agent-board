// A successful Herdr prompt RPC admits input. The intended Codex rollout is the submission receipt.
import { type FileHandle, open, readFile, stat } from 'node:fs/promises'
import { knobMs, pause } from '../adapters/pacing.ts'
import { cliWakeHerdr } from '../adapters/wake-herdr.ts'
import { CODEX_AGENT, codexUserEcho, sameCodexRun } from '../core/codex.ts'
import { t } from '../core/lang.ts'
import type { Item } from '../core/types.ts'
import type { ActionResult } from './actions.ts'
import type { Deps } from './deps.ts'

const CONFIRM_MS = 8000
/** The first prompt of a Codex also makes its rollout, once its SessionStart hooks have run. */
const FIRST_CONFIRM_MS = 15_000
const POLL_MS = 200
const MAX_APPEND = 2 << 20

async function readPart(file: FileHandle, offset: number, size: number): Promise<string> {
  const bytes = Buffer.alloc(size)
  const { bytesRead } = await file.read(bytes, 0, size, offset)
  return bytes.toString('utf8', 0, bytesRead)
}

async function rolloutStart(file: FileHandle, session: string) {
  try {
    const mark = await file.stat()
    if (!mark.isFile()) return null
    const [head] = (await readPart(file, 0, Math.min(mark.size, 64 << 10))).split('\n', 1)
    const meta = JSON.parse(head ?? '')
    return meta.type === 'session_meta' && meta.payload?.id === session ? mark : null
  } catch {
    return null
  }
}

/** Whether the rollout a Codex opened with its first prompt has that prompt; false while there is none. */
async function firstPromptIn(path: string | null, text: string): Promise<boolean> {
  if (!path || (await stat(path)).size > MAX_APPEND) return false
  const lines = (await readFile(path, 'utf8')).split('\n').slice(0, -1)
  return lines.some(line => codexUserEcho(line, text))
}

/**
 * Type a message into Codex and see it in the conversation's rollout. An item with no session is a Codex
 * that has had no prompt yet (#1342): it has no rollout before this one, and herdr names its session after it.
 * `codexRun` says which Codex that is; another one in the pane by now gets nothing.
 */
export async function submitCodexReminder(
  deps: Deps,
  item: Item,
  pane: string,
  text: string,
  free: boolean,
  permit?: () => boolean,
  codexRun = '',
): Promise<ActionResult> {
  const session = item.session ?? null
  const path = deps.codex.transcriptPath(session)
  const file = path ? await open(path, 'r').catch(() => null) : null
  if (session && !file) return { ok: false, error: t('err.codexDeliveryUnavailable') }
  try {
    const before = session && file ? await rolloutStart(file, session) : null
    if (session && !before) return { ok: false, error: t('err.codexDeliveryUnavailable') }

    const identity = () => cliWakeHerdr.pane(pane, { verifyCodexResume: true })
    const target = await identity()
    if (!target?.terminal_id || target.agent !== CODEX_AGENT || (target.agent_session?.value ?? null) !== session)
      return { ok: false, error: t('err.sessionChanged', { name: item.name }) }
    if (!session && !target.codex_run) return { ok: false, error: t('err.codexDeliveryUnavailable') }
    if (!session && !sameCodexRun(codexRun, target.codex_run ?? ''))
      return { ok: false, replaced: true, error: t('err.sessionChanged', { name: item.name }) }
    if (target.agent_status === 'blocked')
      return { ok: false, busy: true, dialog: true, error: t('err.blocked', { name: item.name }) }
    const status = target.agent_status
    if (status !== 'idle' && status !== 'done' && (free || !session || status !== 'working'))
      return { ok: false, busy: true, error: t('err.working', { name: item.name }) }

    if (permit && !permit()) return { ok: false, error: 'Thread continuation cancelled' }
    // Even an RPC error can arrive after typing. Confirm from the journal before deciding the outcome.
    await cliWakeHerdr.prompt(pane, text).catch(() => {})
    const unknown = { ok: false, deliveryUnknown: true, error: t('err.codexDeliveryUnknown') } as const
    try {
      const end = Date.now() + knobMs('BOARD_CODEX_DELIVERY_MS', session ? CONFIRM_MS : FIRST_CONFIRM_MS)
      do {
        const live = await identity()
        if (
          live?.terminal_id !== target.terminal_id ||
          live.agent !== CODEX_AGENT ||
          (session && live.agent_session?.value !== session)
        )
          return unknown
        if (!path || !file || !before) {
          if (await firstPromptIn(deps.codex.transcriptPath(live.agent_session?.value ?? null), text))
            return { ok: true, codexDeliveryConfirmed: true }
          await pause(POLL_MS)
          continue
        }
        const after = await stat(path)
        const size = after.size - before.size
        if (after.dev !== before.dev || after.ino !== before.ino || size < 0 || size > MAX_APPEND) return unknown
        if (size > 0) {
          const appended = await readPart(file, before.size, size)
          if (
            appended
              .split('\n')
              .slice(0, -1)
              .some(line => codexUserEcho(line, text))
          )
            return { ok: true, codexDeliveryConfirmed: true }
        }
        await pause(POLL_MS)
      } while (Date.now() < end)
    } catch {
      // A new rollout, an unreadable pane, or an interrupted read cannot prove non-delivery.
    }
    return unknown
  } finally {
    await file?.close().catch(() => {})
  }
}
