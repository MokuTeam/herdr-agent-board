import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isProjectMaster } from '../adapters/cards.ts'
import type { LiveSession } from '../adapters/claude-home.ts'
import {
  agentGet,
  type HerdrPane,
  type HerdrSnapshot,
  herdr,
  herdrText,
  nativeBoardSid,
  quietEscape,
} from '../adapters/herdr.ts'
import { isRecord, updateJson } from '../adapters/json-store.ts'
import { pause } from '../adapters/pacing.ts'
import { stateDir } from '../adapters/paths.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { wakeLog } from '../adapters/wake-files.ts'
import { inputDraft, stripAnsi } from '../core/dialogs/input-box.ts'
import { itemProfile } from '../core/item-profile.ts'
import type { Item } from '../core/types.ts'
import type { Deps } from './deps.ts'

// The visible dialog ends in this exact control row. Match its full shape so a quotation,
// an old dialog above a newer prompt, or a different selector cannot be dismissed.
const TEACH_HEADER = 'Teach auto mode about your environment?'
const description =
  'Claude Code reads this project, your recent Claude sessions, and optionally your shell history and other repositories. Claude analyzes this data and customizes auto mode to make better decisions.'
const legacy =
  /^How you use Claude here +\w[\w -]*\nAlso scan shell history +(?:true|false)\nAlso scan your other repos +(?:true|false)\n❯ Continue\n←\/→ to change · Enter to continue · Esc to cancel$/
const current =
  /^How you use Claude here +Mixed\n❯ Also scan shell history +(?:on|off)\nAlso scan your other repos +(?:on|off)\nContinue\n↑\/↓ to navigate · Space to toggle · Esc to cancel$/

function teachPrompt(screen: string, automatic = false): { prefix: string; dialog: string } | null {
  const lines = screen.trimEnd().split(/\r?\n/)
  const plain = lines.map(l => stripAnsi(l).trim())
  const start = plain.indexOf(TEACH_HEADER)
  if (start < 0 || /esc to interrupt/i.test(stripAnsi(screen))) return null
  const rows = plain.slice(start + 1).filter(Boolean)
  const controls = rows.slice(-5).join('\n')
  if (rows.slice(0, -5).join(' ') !== description || !(legacy.test(controls) || current.test(controls))) return null
  const prefix = lines.slice(0, start).join('\n')
  const above = plain.slice(0, start).filter(Boolean)
  if (automatic && above.length) {
    if (above.some(line => /^(?:>|❯|│|\x60{3})/.test(line))) return null
    if (!/^[─━]{5,}$/.test(above.at(-1) ?? '')) {
      // Claude 2.1.331 draws this picker directly below ordinary output.
      // Require its native bold title and italic footer, never a partial input box.
      const title = lines[start] ?? ''
      const footer = lines.at(-1) ?? ''
      const titleAt = title.indexOf(TEACH_HEADER)
      const cancelAt = footer.indexOf('Esc to cancel')
      if (
        !current.test(controls) ||
        titleAt < 0 ||
        cancelAt < 0 ||
        above.some(line => /^[─━]{3}/.test(line)) ||
        !title.slice(0, titleAt).includes('\x1b[1m') ||
        !footer.slice(0, cancelAt).includes('\x1b[3m') ||
        inputDraft(screen) !== null
      )
        return null
    }
  }
  return { prefix, dialog: controls }
}

function instance(reg?: LiveSession): number {
  return reg?.status === 'waiting' &&
    reg.waitingFor === 'dialog open' &&
    typeof reg.statusUpdatedAt === 'number' &&
    Number.isSafeInteger(reg.statusUpdatedAt) &&
    reg.statusUpdatedAt > 0
    ? reg.statusUpdatedAt
    : 0
}

// Shared by CLI, server and explicit archive under quietEscape's pane claim. Even
// after a restart never retry the same dialog or send a rapid second Escape.
type Attempt = { event: number; at: number }
function reserve(sid: string, event: number) {
  const file = join(stateDir(), `teach-${createHash('sha256').update(sid).digest('hex')}.json`)
  return updateJson<Attempt>(
    file,
    last => {
      const at = Date.now()
      if (last && (last.event >= event || at - last.at < 3 * 60_000)) return undefined
      return { event, at }
    },
    (v): v is Attempt => isRecord(v) && typeof v.event === 'number' && typeof v.at === 'number',
  )
}

type Probe = { terminal: string; event: number; pid: number; valid: () => boolean; mark: boolean }
export function teachObserver(deps: Deps) {
  const active = new Map<string, Probe>()
  return (snap: HerdrSnapshot, items: readonly Item[], live: ReturnType<Deps['homes']['liveSessions']>) => {
    if (deps.cfg.autoCancelTeach === false) {
      active.clear()
      return
    }
    const seen = new Set<string>()
    for (const p of snap.panes) {
      if (p.agent !== 'claude' || !p.terminal_id || !['idle', 'done', 'blocked'].includes(p.agent_status ?? ''))
        continue
      const sid = nativeBoardSid(p)
      if (!sid) continue
      const reg = live.get(sid)?.session
      const event = instance(reg)
      if (!reg || !event) continue
      const item = items.find(i => i.key === sid && i.session === sid && i.pane === p.pane_id)
      if (
        !item ||
        item.device ||
        item.agent !== 'claude' ||
        item.sleeping ||
        item.projectMaster ||
        item.helpers?.running ||
        item.helpers?.workflows ||
        item.bgTasks?.count ||
        item.status !== p.agent_status ||
        snap.panes.some(
          other =>
            other !== p &&
            (other.agent_session?.value === sid || other.terminal_id === p.terminal_id || other.pane_id === p.pane_id),
        )
      )
        continue
      const key = JSON.stringify([sid, event, reg.pid, p.pane_id, p.terminal_id])
      seen.add(key)
      const prior = active.get(key)
      if (prior) {
        if (prior.mark && !item.question) {
          item.question = TEACH_HEADER
          item.attention = 'question'
          item.column = 'me'
        }
        continue
      }
      const probe: Probe = {
        event,
        pid: reg.pid,
        terminal: p.terminal_id,
        valid: () => active.get(key) === probe,
        mark: false,
      }
      active.set(key, probe)
      void cancelTeachDialog(deps, item, probe).catch(() => null)
    }
    for (const key of active.keys()) if (!seen.has(key)) active.delete(key)
  }
}

/**
 * Manual actions and the server observer share the same quiet input claim. All reads and the
 * key run through this device's Herdr. The caller must rerun the ordinary action gates.
 */
export async function cancelTeachDialog(
  deps: Deps,
  item: Item,
  auto?: Probe,
): Promise<(() => Promise<boolean>) | null> {
  const { pane, session } = item
  if (item.device || item.agent !== 'claude' || !pane || !session || item.sleeping || item.status === 'working')
    return null
  if (item.projectMaster || item.helpers?.running || item.helpers?.workflows) return null
  const dir = itemProfile(item, deps.profiles().list)?.dir ?? item.profileFolder
  if (!dir) return null
  const read = (source: 'visible' | 'recent') =>
    herdrText(['agent', 'read', pane, '--source', source, '--lines', '40', '--ansi'], 10_000)
  let event = 0
  const identify = async (after = false): Promise<string | null> => {
    if (isProjectMaster(item.key) || switchUnderWay(item.key)) return null
    const { pane: live } = (await herdr<{ pane?: HerdrPane } | null>(['pane', 'get', pane], 10_000)) ?? {}
    if (
      live?.pane_id !== pane ||
      (auto && (live.terminal_id !== auto.terminal || (!after && live.agent_status !== item.status))) ||
      live.agent !== 'claude' ||
      live.agent_status === 'working' ||
      live.agent_session?.value !== session ||
      (live.agent_session.kind !== undefined && live.agent_session.kind !== 'id') ||
      (live.agent_session.agent !== undefined && live.agent_session.agent !== 'claude') ||
      (live.agent_session.source !== undefined && live.agent_session.source !== 'herdr:claude')
    )
      return null
    const agent = await agentGet(pane, 10_000, true)
    if (
      agent?.kind !== 'claude' ||
      agent.session !== session ||
      (auto && (agent.terminal !== auto.terminal || (!after && agent.status !== item.status))) ||
      !['idle', 'done', 'blocked'].includes(agent.status) ||
      (after && agent.status === 'blocked') ||
      (live.terminal_id && agent.terminal && live.terminal_id !== agent.terminal)
    )
      return null
    const reg = deps.homes.forDir(dir).liveSessions().get(session)
    event = instance(reg)
    if (auto && (reg?.pid !== auto.pid || (after ? reg.status !== 'idle' : event !== auto.event))) return null
    const status = reg?.status
    if (status === 'busy' || status === 'shell') return null
    return JSON.stringify([live.terminal_id, live.workspace_id, live.tab_id, agent.terminal])
  }
  let attempted = false
  let format = ''
  let cleared = false
  try {
    const first = auto ? teachPrompt(await read('visible'), true) : null
    if (auto && (!first || !auto.valid())) return null
    const identity = await identify()
    const samePane = async (after = false) => (await identify(after).catch(() => null)) === identity
    if (identity === null) return null
    const initial = first ?? teachPrompt(await read('visible'))
    if (!initial) return null
    if (auto) auto.mark = true
    format = current.test(initial.dialog) ? 'on/off' : 'true/false'
    const sent = await quietEscape(pane, async () => {
      const visible = teachPrompt(await read('visible'), !!auto)
      if (!visible || visible.dialog !== initial.dialog || visible.prefix !== initial.prefix) return false
      const recent = teachPrompt(await read('recent'), !!auto)
      if (!recent || recent.dialog !== visible.dialog) return false
      // Recent output can retain the input box hidden above the dialog. Protect it as well as a
      // box still visible on screen. An incomplete box is ambiguous.
      for (const prefix of [visible.prefix, recent.prefix]) {
        if (inputDraft(prefix) !== '' && /^\s*❯/m.test(stripAnsi(prefix))) return false
      }
      if ((await identify()) !== identity) return false
      // Reserve before the final screen read: a contended file lock must never
      // leave us sending against an old screen. A failed last check consumes the event.
      if (event && !reserve(session, event)) return false
      const last = teachPrompt(await read('visible'), !!auto)
      if (!last || last.dialog !== visible.dialog || last.prefix !== visible.prefix) return false
      // Both the reservation and the last read can outlive a pane's occupant.
      if (!(await samePane())) return false
      if (
        auto &&
        (!auto.valid() || deps.cfg.autoCancelTeach === false || isProjectMaster(item.key) || switchUnderWay(item.key))
      )
        return false
      attempted = true
      return true
    })
    if (!sent) return null
    if (auto) {
      const shown = await read('visible')
      cleared = inputDraft(shown) === '' && (await samePane(true))
      auto.mark = !cleared
      return null
    }
    for (let i = 0; i < 5; i++) {
      if (!(await samePane())) return null
      const shown = await read('visible')
      if (!teachPrompt(shown)) {
        cleared = inputDraft(shown) === '' && !/esc to interrupt/i.test(stripAnsi(shown)) && (await samePane(true))
        return cleared ? () => samePane(true) : null
      }
      await pause(100)
    }
    return null
  } catch {
    return null
  } finally {
    if (attempted)
      wakeLog(`Teach auto mode Escape ${format}: pane ${pane}, SID ${session}, ${cleared ? 'cleared' : 'refused'}`)
  }
}
