// Safety net for Claude's large-session resume question (#1293, #1228): answers it once per
// appearance by config.json's `wake.resumeLarge` on paths that skip wake/launch waits (herdr
// restarts, manual resumes). Piggybacks on board refreshes and reuses `board.ts`'s startup-dialog
// probes so steady-state idle panes, non-Claude panes, and `ask` mode add zero screen reads.
import { asPane, type HerdrPane, type HerdrSnapshot, herdr, herdrText, quietPaneInput } from '../adapters/herdr.ts'
import { knobMs } from '../adapters/pacing.ts'
import type { LiveHit } from '../adapters/profile-homes.ts'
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

/** Longer than MAX_KEYS * (SETTLE_MS + 1.5 s) so active wake/spawn waits answer before the safety net keys. */
export const RESUME_STAND_MS = 20_000
const STARTUP_WINDOW_MS = 15_000
const PROBE_INTERVAL_MS = 3_000
const MAX_STARTUP_PROBES = 5
const MAX_IN_FLIGHT = 4
const CONFIRM_WINDOW_MS = 15_000
const ACTIVE_STATUSES = new Set(['idle', 'done', 'blocked'])

type PanePhase = 'starting' | 'settled' | 'confirm' | 'answered'

interface PaneState {
  terminal: string
  phase: PanePhase
  startedAt: number
  probes: number
  lastProbeAt: number | null
  maxProbes: number
  questionSince: number | null
  confirmAt: number
  inFlight: boolean
}

export interface ResumeObserverIo {
  read(pane: string): Promise<string>
  pane(pane: string): Promise<HerdrPane | null>
  quietSend(pane: string, choose: () => Promise<ResumeAction | null>): Promise<boolean>
  paneBusy(pane: string): boolean
  launchBusy(pane: string): boolean
  switchUnderWay(key: string): boolean
  invalidateDialog(pane: string): void
  standMs(): number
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
  launchBusy: () => false,
  switchUnderWay,
  invalidateDialog: invalidateStartupDialog,
  standMs: () => knobMs('BOARD_RESUME_SAFETY_MS', RESUME_STAND_MS),
  now: () => Date.now(),
}

/**
 * Observes local Claude panes on each board collect and answers an active large-session resume
 * question once per appearance when `wake.resumeLarge` is `summary` or `full`.
 */
export function resumeLargeObserver(deps: Pick<Deps, 'cfg'>, overrides: Partial<ResumeObserverIo> = {}) {
  const ports: ResumeObserverIo = { ...defaultIo, ...overrides }
  let primed = false
  let inFlightCount = 0
  const states = new Map<string, PaneState>()

  const stillFree = (pane: string, item: Item | undefined): boolean =>
    !ports.paneBusy(pane) && !ports.launchBusy(pane) && !(item?.session && ports.switchUnderWay(item.session))

  const liveActive = (live: HerdrPane | null, paneId: string, terminal: string): boolean =>
    live?.pane_id === paneId &&
    live.agent === 'claude' &&
    (live.terminal_id ?? '') === terminal &&
    ACTIVE_STATUSES.has(live.agent_status ?? '')

  const verifiedMode = async (
    paneId: string,
    terminal: string,
    item: Item | undefined,
  ): Promise<ResumeAnswerMode | null> => {
    if (!stillFree(paneId, item)) return null
    const { resumeLarge: mode } = wakeConfig(deps.cfg.wake)
    if (!isResumeAnswerMode(mode)) return null
    return liveActive(await ports.pane(paneId), paneId, terminal) ? mode : null
  }

  async function confirmEnter(pane: HerdrPane, st: PaneState, item: Item | undefined): Promise<void> {
    if (ports.now() - st.confirmAt >= CONFIRM_WINDOW_MS) {
      st.phase = 'answered'
      st.questionSince = null
      return
    }
    const screen = await ports.read(pane.pane_id)
    if (states.get(pane.pane_id) !== st || st.phase !== 'confirm') return
    const { resumeLarge: mode } = wakeConfig(deps.cfg.wake)
    if (!isResumeAnswerMode(mode)) {
      st.phase = 'answered'
      st.questionSince = null
      return
    }
    const want = mode === 'summary' ? 1 : 2
    if (resumeQuestion(screen) !== want) {
      st.phase = 'answered'
      st.questionSince = null
      return
    }
    let checked = false
    const sent = await ports.quietSend(pane.pane_id, async () => {
      checked = true
      if (states.get(pane.pane_id) !== st || st.phase !== 'confirm') return null
      const freshMode = await verifiedMode(pane.pane_id, st.terminal, item)
      if (!freshMode) return null
      const freshWant = freshMode === 'summary' ? 1 : 2
      const freshScreen = await ports.read(pane.pane_id)
      if (resumeQuestion(freshScreen) !== freshWant) return null
      return { kind: 'keys', value: 'enter' }
    })
    if (states.get(pane.pane_id) !== st) return
    if (sent) {
      st.phase = 'answered'
      st.questionSince = null
      ports.invalidateDialog(pane.pane_id)
    } else if (checked) {
      st.phase = 'answered'
      st.questionSince = null
    }
  }

  async function answerOnce(pane: HerdrPane, st: PaneState, item: Item | undefined): Promise<void> {
    const picked: { mode?: ResumeAnswerMode; action?: ResumeAction } = {}
    const sent = await ports.quietSend(pane.pane_id, async () => {
      if (states.get(pane.pane_id) !== st || st.phase === 'answered' || st.phase === 'confirm') return null
      const mode = await verifiedMode(pane.pane_id, st.terminal, item)
      if (!mode) return null
      const screen = await ports.read(pane.pane_id)
      const cursor = resumeQuestion(screen)
      if (cursor === null) return null
      picked.mode = mode
      picked.action = resumeAnswerAction(mode, cursor)
      return picked.action
    })
    if (sent && picked.mode && picked.action && states.get(pane.pane_id) === st) {
      if (picked.action.kind === 'text') {
        st.phase = 'confirm'
        st.confirmAt = ports.now()
      } else {
        st.phase = 'answered'
        st.questionSince = null
      }
      const name = item?.name || pane.terminal_title_stripped || pane.label || undefined
      logResumeAnswer(pane.pane_id, picked.mode, name)
      ports.invalidateDialog(pane.pane_id)
    }
  }

  async function handlePane(
    pane: HerdrPane,
    st: PaneState,
    item: Item | undefined,
    confirming: boolean,
    readyToAnswer: boolean,
  ): Promise<void> {
    try {
      if (confirming) {
        await confirmEnter(pane, st, item)
        return
      }
      if (!readyToAnswer) {
        st.probes++
        st.lastProbeAt = ports.now()
        const screen = await ports.read(pane.pane_id)
        if (states.get(pane.pane_id) !== st) return
        if (resumeQuestion(screen) === null) {
          if (
            inputDraft(screen) !== null ||
            st.probes >= st.maxProbes ||
            ports.now() - st.startedAt >= STARTUP_WINDOW_MS
          ) {
            st.phase = 'settled'
          }
          return
        }
        st.questionSince = ports.now()
        if (ports.standMs() > 0) return
      } else {
        const preScreen = await ports.read(pane.pane_id)
        if (states.get(pane.pane_id) !== st) return
        if (resumeQuestion(preScreen) === null) {
          st.questionSince = null
          st.phase = 'settled'
          return
        }
      }
      await answerOnce(pane, st, item)
    } catch {
      if (
        states.get(pane.pane_id) === st &&
        !confirming &&
        !readyToAnswer &&
        (st.probes >= st.maxProbes || ports.now() - st.startedAt >= STARTUP_WINDOW_MS)
      )
        st.phase = 'settled'
    } finally {
      st.inFlight = false
      inFlightCount = Math.max(0, inFlightCount - 1)
    }
  }

  return (
    snap: HerdrSnapshot,
    items: readonly Item[],
    live?: ReadonlyMap<string, LiveHit>,
    startupResume?: ReadonlyMap<string, number | null>,
  ): void => {
    const answering = isResumeAnswerMode(wakeConfig(deps.cfg.wake).resumeLarge)
    const standMs = ports.standMs()
    const now = ports.now()
    const present = new Set<string>()
    for (const p of snap.panes) {
      if (p.agent !== 'claude' || present.has(p.pane_id)) continue
      present.add(p.pane_id)
      const terminal = p.terminal_id ?? ''
      let st = states.get(p.pane_id)
      if (!st || st.terminal !== terminal) {
        const sid = p.agent_session?.value
        const alreadyRunning = !primed && !!sid && !!live?.has(sid)
        st = {
          terminal,
          phase: alreadyRunning ? 'settled' : 'starting',
          startedAt: now,
          probes: 0,
          lastProbeAt: null,
          maxProbes: primed ? MAX_STARTUP_PROBES : 1,
          questionSince: null,
          confirmAt: 0,
          inFlight: false,
        }
        states.set(p.pane_id, st)
      }
      const hint = startupResume?.has(p.pane_id) ? startupResume.get(p.pane_id) : undefined
      if (hint === null) {
        st.questionSince = null
        if (st.phase === 'answered') st.phase = 'settled'
      }
      if (!answering || st.inFlight || st.phase === 'answered') continue
      if (p.agent_status === 'working' && st.questionSince !== null && st.phase !== 'confirm') {
        st.questionSince = null
        st.phase = 'settled'
        continue
      }
      if (!ACTIVE_STATUSES.has(p.agent_status ?? '')) continue
      const confirmedByBoard = typeof hint === 'number'
      if (confirmedByBoard && st.questionSince === null && st.phase !== 'confirm') st.questionSince = now
      const confirming = st.phase === 'confirm'
      const readyToAnswer = !confirming && st.questionSince !== null && now - st.questionSince >= standMs
      const probeDue = st.lastProbeAt === null || now - st.lastProbeAt >= PROBE_INTERVAL_MS
      const needsInitialProbe =
        !confirming && st.questionSince === null && st.phase === 'starting' && hint === undefined && probeDue
      if (!confirming && !readyToAnswer && !needsInitialProbe) continue
      if (inFlightCount >= MAX_IN_FLIGHT) continue
      if (ports.paneBusy(p.pane_id) || ports.launchBusy(p.pane_id)) continue
      const item = items.find(i => !i.device && i.pane === p.pane_id && i.agent === 'claude' && !i.sleeping)
      if (item?.session && ports.switchUnderWay(item.session)) continue
      st.inFlight = true
      inFlightCount++
      void handlePane(p, st, item, confirming, readyToAnswer)
    }
    for (const key of states.keys()) if (!present.has(key)) states.delete(key)
    primed = true
  }
}
