// What the board types into a pane waits while its session is being moved to the other agent
// (#1117, services/session-switch.ts): one guard where every write into a pane passes (adapters/
// herdr.ts run), whoever writes (the page, the board command, the scheduler, wake, a tell, the TUI).
// The herdr adapter loads it only for a command that types into a pane or closes it, so a hook and
// every read pay nothing; a write pays one look at a folder on a board that moves nothing. A record
// holds its pane only while the pane shows the move's terminal: herdr gives a pane's id out again.
// The move's own writes pass (asMove).
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../core/lang.ts'
import { giveUpHow } from '../core/session-switch.ts'
import { herdr } from './herdr.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { stateDir, switchesDir } from './paths.ts'

const own = new AsyncLocalStorage<{ pane: string }>()

/** `fn` as the move of the session in `pane`: its own writes into that pane pass the guard. */
export const asMove = <T>(pane: string, fn: () => T): T => own.run({ pane }, fn)

/**
 * The pane of the move `asMove` runs from now on: a sleeper's own pane, or the tab opened for it
 * where wake closed its pane (#1129). Outside a move, nothing.
 */
export const moveRunsIn = (pane: string): void => {
  const store = own.getStore()
  if (store) store.pane = pane
}

/** A move's record as the guard reads it (adapters/switch-records.ts MoveRecord). */
export interface PaneHolder {
  key: string
  name?: unknown
  pane: string
  terminal?: unknown
  kept?: unknown
  ended?: unknown
  giveUpAt?: { key: string; master?: string }
}

/** Whether herdr's pane still holds `terminal`; true when herdr does not say (the move keeps it). */
async function holds(pane: string, terminal: string): Promise<boolean> {
  try {
    const r = await herdr<{ pane?: { terminal_id?: unknown } } | null>(['pane', 'get', pane], 10_000)
    const now = r?.pane?.terminal_id
    return typeof now !== 'string' || now === terminal
  } catch (err) {
    return (err as { code?: unknown }).code !== 'pane_not_found'
  }
}

/**
 * The move whose record holds `pane`, which a herdr command would type into or close: the pane
 * still shows the move's terminal, and the command is not the move's own. Null when it may run.
 */
export async function paneHolder(pane: string): Promise<PaneHolder | null> {
  const dir = switchesDir()
  if (!existsSync(dir) || own.getStore()?.pane === pane) return null
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    let r: PaneHolder | null = null
    try {
      r = JSON.parse(readFileSync(join(dir, n), 'utf8')) as PaneHolder
    } catch {}
    if (r?.pane !== pane || typeof r.key !== 'string') continue
    if (typeof r.terminal === 'string' && !(await holds(pane, r.terminal))) continue
    return r
  }
  return null
}

/** The refusal of a write into `pane` while a move holds it, with the way out of a kept one; null when it may go. */
export async function paneHeld(pane: string): Promise<string | null> {
  const r = await paneHolder(pane)
  if (!r) return null
  const name = typeof r.name === 'string' ? r.name : ''
  return r.kept || r.ended !== undefined
    ? t('switch.paneKept', { name, pane, how: giveUpHow(r) })
    : t('switch.moving', { name })
}

type InputClaim = { token: string; pid: number; until: number; quiet: boolean }
type PaneInput = { until: number; pending?: InputClaim[] }
const COOLDOWN_MS = 2000

const isInputClaim = (v: unknown): v is InputClaim =>
  isRecord(v) &&
  typeof v.token === 'string' &&
  typeof v.pid === 'number' &&
  typeof v.until === 'number' &&
  typeof v.quiet === 'boolean'

const isPaneInput = (v: unknown): v is PaneInput =>
  isRecord(v) &&
  typeof v.until === 'number' &&
  (v.pending === undefined || (Array.isArray(v.pending) && v.pending.every(isInputClaim)))

/**
 * Register each command separately so overlapping ordinary input can run without waiting.
 * The file lock protects the claim and completion updates across Board processes.
 */
export function beginPaneInput(
  pane: string,
  timeout: number,
  quiet: boolean,
  socket = process.env.HERDR_SOCKET_PATH ?? process.env.FAKE_HERDR_STATE ?? '',
): { finish: () => void; held: () => boolean } | null {
  const root = stateDir()
  const dir = join(root, 'pane-input')
  const id = createHash('sha256')
    .update(JSON.stringify([socket, pane]))
    .digest('hex')
  const file = join(dir, id)
  const fallback = join(root, `pane-input-${id}.json`)
  const fallbackIdle = () => {
    const last = readPaneInput(fallback)
    return !last || (last.until <= Date.now() && !liveClaims(last).length)
  }
  try {
    mkdirSync(dir, { recursive: true })
    if (quiet && !fallbackIdle()) return null
    const claim = claimPaneInput(file, timeout, quiet)
    if (!claim || !quiet) return claim
    return {
      finish: claim.finish,
      held: () => {
        try {
          return claim.held() && fallbackIdle()
        } catch {
          return false
        }
      },
    }
  } catch {
    if (quiet) return null
    let backup: ReturnType<typeof claimPaneInput> = null
    try {
      backup = claimPaneInput(fallback, timeout, false)
    } catch {
      // The input itself does not depend on Board storage.
    }
    // A readable, active Escape reservation is an explicit refusal, even if its lock failed.
    if (liveClaims(readJson(file, isPaneInput)).some(claim => claim.quiet)) {
      backup?.finish()
      return null
    }
    return backup ?? { finish: () => {}, held: () => false }
  }
}

function readPaneInput(file: string): PaneInput | null {
  const last = readJson(file, isPaneInput)
  if (!last && lstatSync(file, { throwIfNoEntry: false })) throw new Error('Cannot read the pane input reservation')
  return last
}

const liveClaims = (last: PaneInput | null): InputClaim[] =>
  (last?.pending ?? []).filter(claim => claim.until > Date.now())

function claimPaneInput(file: string, timeout: number, quiet: boolean) {
  const token = randomUUID()
  const marked = updateJson(
    file,
    last => {
      if (!last) readPaneInput(file)
      const now = Date.now()
      const pending = liveClaims(last)
      const until = last?.until ?? 0
      if ((quiet && until > now) || pending.some(claim => quiet || claim.quiet)) return undefined
      pending.push({ token, pid: process.pid, until: now + timeout + COOLDOWN_MS, quiet })
      return { until, pending }
    },
    isPaneInput,
    { sync: false },
  )
  if (!marked) return null
  return {
    held: () => liveClaims(readPaneInput(file)).some(claim => claim.token === token),
    finish: () => {
      try {
        updateJson(
          file,
          last =>
            last?.pending?.some(claim => claim.token === token)
              ? {
                  until: Math.max(last?.until ?? 0, Date.now() + COOLDOWN_MS),
                  pending: last?.pending?.filter(claim => claim.token !== token) ?? [],
                }
              : undefined,
          isPaneInput,
          { sync: false },
        )
      } catch {
        // Keep the claim if completion cannot be recorded.
      }
    },
  }
}
