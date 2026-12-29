// herdr accepts an agy prompt before the terminal has necessarily taken it (#1725).
import { createHash } from 'node:crypto'
import { agentGet, type HerdrAgent, herdr, herdrText } from '../adapters/herdr.ts'
import { knobMs, pause } from '../adapters/pacing.ts'
import { cliWakeHerdr } from '../adapters/wake-herdr.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { agyDraft } from '../core/dialogs/agy-dialogs.ts'
import { t } from '../core/lang.ts'
import type { ActionResult } from './actions.ts'
import type { Deps } from './deps.ts'

const visible = async (pane: string) =>
  agyDraft(await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000))

/** Wake can report idle while the startup banner is still being painted. Never use scrollback. */
export async function readyAgyDraft(pane: string, waking: boolean): Promise<string | null> {
  if (!waking) return visible(pane)
  let empty = 0
  for (const end = Date.now() + knobMs('BOARD_AGY_READY_MS', 15_000); Date.now() < end; await pause(500)) {
    const draft = await visible(pane).catch(() => null)
    if (draft) return draft
    empty = draft === '' ? empty + 1 : 0
    if (empty === 3) return ''
  }
  return null
}

// A terminal wrap can split a word or take the space between words. Keep all other characters.
function heldLine(draft: string, text: string): 'whole' | 'part' | 'other' {
  const lines = draft.split(/[ \t]*\n[ \t]*/)
  const shown = [draft, lines.join(' '), lines.join('')]
  if (shown.includes(text)) return 'whole'
  // shortcut: leave short fragments or ambiguous wrapping alone until agy exposes its editor buffer.
  return shown.some(s => s.trim().length >= 8 && (text.endsWith(s) || text.startsWith(s))) ? 'part' : 'other'
}

/** Only an uninterrupted view of our own unsent text permits another keystroke. */
export async function submitAgy(
  deps: Deps,
  pane: string,
  session: string | null,
  before: HerdrAgent,
  text: string,
  mayEdit: () => boolean | Promise<boolean>,
): Promise<ActionResult> {
  const unknown = { ok: false, deliveryUnknown: true, error: t('err.agyDeliveryUnknown') } as const
  const digest = createHash('sha256').update(text).digest('hex')
  const since = Date.now()
  const received = () => session && deps.agy.userInputAt(session, digest, since) !== undefined
  const anyway = before.status === 'blocked'
  const idle = before.status === 'idle' || before.status === 'done'
  let canEdit = idle || anyway
  let nextRead = 0
  let retyped = false
  let last = ''
  let seen = 0
  try {
    // "Send anyway" is restricted by send() to one printable line. It still needs Enter.
    if (anyway) await cliWakeHerdr.sendText(pane, /^-/.test(text) ? ` ${text}` : text)
    else
      await cliWakeHerdr.prompt(pane, text).catch(err => {
        if (err?.code !== 'agent_prompt_stalled') canEdit = false
      })
    const end = Date.now() + knobMs('BOARD_AGY_DELIVERY_MS', 8000)
    for (; Date.now() < end; await pause(250)) {
      if (canEdit && seen === 2 && !(await mayEdit())) return unknown
      const live = await agentGet(pane)
      if (live?.kind !== AGY_AGENT || live.session !== before.session) break
      // A turn already in progress before the paste cannot acknowledge another message.
      if ((idle || anyway) && live.status === 'working') return { ok: true }
      if (live.status !== 'idle' && live.status !== 'done' && !(anyway && live.status === 'blocked')) canEdit = false
      // Reading a live WAL may copy the conversation. Always check before editing, otherwise at most once a second.
      if ((canEdit && seen === 2) || Date.now() >= nextRead) {
        if (received()) return { ok: true }
        nextRead = Date.now() + 1000
      }
      if (!canEdit) continue
      const draft = await visible(pane)
      // A disappearing box or a change could mean the first turn ran and somebody started typing.
      if (!draft || (last && last !== draft)) {
        canEdit = false
        continue
      }
      last = draft
      if (++seen < 3) continue
      const held = heldLine(draft, text)
      canEdit = false
      if (held === 'whole') {
        await herdr(['agent', 'send-keys', pane, 'enter'], 10_000)
        continue
      }
      if (held !== 'part' || anyway || retyped) continue
      await herdr(['agent', 'send-keys', pane, 'ctrl+u'], 10_000)
      await pause(250)
      if (!(await mayEdit())) return unknown
      const fresh = await agentGet(pane)
      if (fresh?.kind !== AGY_AGENT || fresh.session !== before.session) return unknown
      if (received() || fresh.status === 'working') return { ok: true }
      if ((fresh.status !== 'idle' && fresh.status !== 'done') || (await visible(pane)) !== '') return unknown
      await cliWakeHerdr.prompt(pane, text)
      retyped = true
      canEdit = true
      last = ''
      seen = 0
    }
  } catch {
    // Even a failed RPC may have reached the pane.
  }
  return received() ? { ok: true } : unknown
}
