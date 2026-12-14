import { isProjectMaster } from '../adapters/cards.ts'
import { agentGet, type HerdrPane, herdr, herdrText, quietEscape } from '../adapters/herdr.ts'
import { pause } from '../adapters/pacing.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { wakeLog } from '../adapters/wake-files.ts'
import { inputDraft, stripAnsi } from '../core/dialogs/input-box.ts'
import { itemProfile } from '../core/item-profile.ts'
import type { Item } from '../core/types.ts'
import type { Deps } from './deps.ts'

// The visible dialog ends in this exact control row. Match its full shape so a quotation,
// an old dialog above a newer prompt, or a different selector cannot be dismissed.
const TEACH_HEADER = 'Teach auto mode about your environment?'
const TEACH_FOOTER = '←/→ to change · Enter to continue · Esc to cancel'
const teachRows = [
  /^Teach auto mode about your environment\?$/,
  /^Claude Code reads this project, your recent Claude sessions, and optionally your shell history and other repositories\.$/,
  /^Claude analyzes this data and customizes auto mode to make better decisions\.$/,
  /^How you use Claude here +\w[\w -]*$/,
  /^Also scan shell history +(?:true|false)$/,
  /^Also scan your other repos +(?:true|false)$/,
  /^❯ Continue$/,
  /^←\/→ to change · Enter to continue · Esc to cancel$/,
]

function teachPrompt(screen: string): { prefix: string; dialog: string } | null {
  const lines = screen.trimEnd().split(/\r?\n/)
  const plain = lines.map(l => stripAnsi(l).trim())
  if (plain.at(-1) !== TEACH_FOOTER || /esc to interrupt/i.test(stripAnsi(screen))) return null
  const start = plain.lastIndexOf(TEACH_HEADER)
  if (start < 0) return null
  const rows = plain.slice(start).filter(Boolean)
  if (rows.length !== teachRows.length || !teachRows.every((pattern, i) => pattern.test(rows[i] ?? ''))) return null
  return { prefix: lines.slice(0, start).join('\n'), dialog: rows.join('\n') }
}

/**
 * An explicit action may try this once, after its normal refusal for a dialog. All reads and the
 * key run through this device's Herdr. The caller must rerun the ordinary action gates.
 */
export async function cancelTeachDialog(deps: Deps, item: Item): Promise<(() => Promise<boolean>) | null> {
  const { pane, session } = item
  if (item.agent !== 'claude' || !pane || !session || item.sleeping || item.status === 'working') return null
  if (item.projectMaster || item.helpers?.running || item.helpers?.workflows) return null
  const dir = itemProfile(item, deps.profiles().list)?.dir ?? item.profileFolder
  if (!dir) return null
  const read = (source: 'visible' | 'recent') =>
    herdrText(['agent', 'read', pane, '--source', source, '--lines', '40', '--ansi'], 10_000)
  const identify = async (after = false): Promise<string | null> => {
    if (isProjectMaster(item.key) || switchUnderWay(item.key)) return null
    const { pane: live } = (await herdr<{ pane?: HerdrPane } | null>(['pane', 'get', pane], 10_000)) ?? {}
    if (
      live?.pane_id !== pane ||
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
      !['idle', 'done', 'blocked'].includes(agent.status) ||
      (after && agent.status === 'blocked') ||
      (live.terminal_id && agent.terminal && live.terminal_id !== agent.terminal)
    )
      return null
    const status = deps.homes.forDir(dir).liveSessions().get(session)?.status
    if (status === 'busy' || status === 'shell') return null
    return JSON.stringify([live.terminal_id, live.workspace_id, live.tab_id, agent.terminal])
  }
  let attempted = false
  let cleared = false
  try {
    const identity = await identify()
    const samePane = async (after = false) => (await identify(after).catch(() => null)) === identity
    if (identity === null || !teachPrompt(await read('visible'))) return null
    const sent = await quietEscape(pane, async () => {
      const visible = teachPrompt(await read('visible'))
      if (!visible) return false
      const recent = teachPrompt(await read('recent'))
      if (!recent || recent.dialog !== visible.dialog) return false
      // Recent output can retain the input box hidden above the dialog. Protect it as well as a
      // box still visible on screen. An incomplete box is ambiguous.
      for (const prefix of [visible.prefix, recent.prefix]) {
        if (inputDraft(prefix) !== '' && /^\s*❯/m.test(stripAnsi(prefix))) return false
      }
      attempted = (await identify()) === identity
      return attempted
    })
    if (!sent) return null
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
    if (attempted) wakeLog(`Teach auto mode Escape: pane ${pane}, SID ${session}, ${cleared ? 'cleared' : 'refused'}`)
  }
}
