// Safety net for Claude's large-session resume question (#1293, #1228): answers it once per
// appearance by config.json's `wake.resumeLarge` on paths that skip wake/launch waits (herdr
// restarts, manual resumes). Piggybacks on board refreshes and reuses `board.ts`'s startup-dialog
// probes so steady-state idle panes, non-Claude panes, and `ask` mode add zero screen reads.
import { asPane, type HerdrPane, type HerdrSnapshot, herdr, herdrText, quietPaneInput } from '../adapters/herdr.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { resumeQuestion } from '../core/dialogs/claude-resume.ts'
import { inputDraft } from '../core/dialogs/input-box.ts'
import type { Item } from '../core/types.ts'
import { wakeConfig } from '../core/wake/config.ts'
import { invalidateStartupDialog } from './board.ts'
import type { Deps } from './deps.ts'
import { paneBusy } from './wake/pane-ops.ts'
import {
  isResumeAnswerMode,
  logResumeAnswer,
  type ResumeAction,
  type ResumeAnswerMode,
  resumeAnswerAction,
} from './wake/resume-large.ts'

const STARTUP_WINDOW_MS = 15_000
const MAX_STARTUP_PROBES = 5
const ACTIVE_STATUSES = new Set(['idle', 'done', 'blocked'])

type PanePhase = 'starting' | 'settled' | 'answered'

interface PaneState {
  terminal: string
  phase: PanePhase
  startedAt: number
  probes: number
  inFlight: boolean
}

export interface ResumeObserverIo {
  read(pane: string): Promise<string>
  pane(pane: string): Promise<HerdrPane | null>
  quietSend(pane: string, choose: () => Promise<ResumeAction | null>): Promise<boolean>
  paneBusy(pane: string): boolean
  switchUnderWay(key: string): boolean
  invalidateDialog(pane: string): void
  now(): number
}

const defaultIo: ResumeObserverIo = {
  read: pane => herdrText(['pane', 'read', pane, '--source', 'visible'], 5000),
  pane: pane =>
    herdr<{ pane?: unknown } | null>(['pane', 'get', pane], 5000).then(
      res => (res ? asPane(res.pane) : null),
      () => null,
    ),
  quietSend: (pane, choose) =>
    quietPaneInput(pane, async () => {
      const action = await choose()
      if (!action) return null
      return action.kind === 'keys'
        ? ['pane', 'send-keys', pane, action.value]
        : ['pane', 'send-text', pane, action.value]
    }),
  paneBusy,
  switchUnderWay,
  invalidateDialog: invalidateStartupDialog,
  now: () => Date.now(),
}

/**
 * Observes local Claude panes on each board collect and answers an active large-session resume
 * question once per appearance when `wake.resumeLarge` is `summary` or `full`.
 */
export function resumeLargeObserver(deps: Pick<Deps, 'cfg'>, ports: ResumeObserverIo = defaultIo) {
  let primed = false
  const states = new Map<string, PaneState>()

  async function handlePane(
    pane: HerdrPane,
    st: PaneState,
    item: Item | undefined,
    confirmedByBoard: boolean,
  ): Promise<void> {
    try {
      if (!confirmedByBoard) {
        const screen = await ports.read(pane.pane_id)
        if (states.get(pane.pane_id) !== st) return
        if (resumeQuestion(screen) === null) {
          if (
            inputDraft(screen) !== null ||
            pane.agent_session?.value ||
            ++st.probes >= MAX_STARTUP_PROBES ||
            ports.now() - st.startedAt >= STARTUP_WINDOW_MS
          ) {
            st.phase = 'settled'
          }
          return
        }
      }
      let usedMode: ResumeAnswerMode | null = null
      const sent = await ports.quietSend(pane.pane_id, async () => {
        if (states.get(pane.pane_id) !== st || st.phase === 'answered') return null
        const { resumeLarge: mode } = wakeConfig(deps.cfg.wake)
        if (!isResumeAnswerMode(mode)) return null
        const live = await ports.pane(pane.pane_id)
        if (
          live?.pane_id !== pane.pane_id ||
          live.agent !== 'claude' ||
          (live.terminal_id ?? '') !== st.terminal ||
          !ACTIVE_STATUSES.has(live.agent_status ?? '')
        )
          return null
        const screen = await ports.read(pane.pane_id)
        const cursor = resumeQuestion(screen)
        if (cursor === null) return null
        usedMode = mode
        return resumeAnswerAction(mode, cursor)
      })
      if (sent && usedMode && states.get(pane.pane_id) === st) {
        st.phase = 'answered'
        const name = item?.name || pane.terminal_title_stripped || pane.label || undefined
        logResumeAnswer(pane.pane_id, usedMode, name)
        ports.invalidateDialog(pane.pane_id)
      }
    } catch {
      // Never let a transient herdr read/write failure break the board refresh.
    } finally {
      st.inFlight = false
    }
  }

  return (
    snap: HerdrSnapshot,
    items: readonly Item[],
    _live?: unknown,
    startupResume?: ReadonlyMap<string, number | null>,
  ): void => {
    const answering = isResumeAnswerMode(wakeConfig(deps.cfg.wake).resumeLarge)
    const present = new Set<string>()
    for (const p of snap.panes) {
      if (p.agent !== 'claude' || present.has(p.pane_id)) continue
      present.add(p.pane_id)
      const terminal = p.terminal_id ?? ''
      let st = states.get(p.pane_id)
      if (!st || st.terminal !== terminal) {
        st = {
          terminal,
          phase: primed ? 'starting' : 'settled',
          startedAt: ports.now(),
          probes: 0,
          inFlight: false,
        }
        states.set(p.pane_id, st)
      }
      const hint = startupResume?.has(p.pane_id) ? startupResume.get(p.pane_id) : undefined
      if (hint === null && st.phase === 'answered') st.phase = 'settled'
      if (!answering || st.inFlight || st.phase === 'answered') continue
      if (!ACTIVE_STATUSES.has(p.agent_status ?? '')) continue
      const item = items.find(i => !i.device && i.pane === p.pane_id && i.agent === 'claude' && !i.sleeping)
      if (ports.paneBusy(p.pane_id) || (item?.session && ports.switchUnderWay(item.session))) continue
      const confirmedByBoard = typeof hint === 'number'
      const probeStartup = st.phase === 'starting' && hint === undefined
      if (!confirmedByBoard && !probeStartup) continue
      st.inFlight = true
      void handlePane(p, st, item, confirmedByBoard)
    }
    for (const key of states.keys()) if (!present.has(key)) states.delete(key)
    primed = true
  }
}
