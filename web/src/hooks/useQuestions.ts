// The page's question forms (models/question-desk.ts): one desk for every session, so a
// form keeps what was picked on it while the sheet shows another session. The sheet asks it for
// the open session's form; digits 1 to 9 pick on it (useBoardKeys). Answers go through
// useSessionActions (POST /api/session/<key>/answer or /permit with X-Board; the browser's Origin
// is what the server checks).
import { useCallback, useState, useSyncExternalStore } from 'react'
import { sameCodexRun } from '../../../src/core/codex.ts'
import type { Item } from '../../../src/core/types.ts'
import type { SessionDetail } from '../api/client.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { nodeOffline } from '../models/devices.ts'
import { digitFocus, type FormView, type QuestionDesk, questionDesk } from '../models/question-desk.ts'
import { codexDetailTarget } from '../models/sheet.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { Store } from '../state/store.ts'
import { useHoldReload } from './useHoldReload.ts'
import { useLatest } from './useLatest.ts'
import { useSessionActions } from './useSessionActions.ts'

export interface Questions {
  desk: QuestionDesk
  startupWarning(item: Item): { fingerprint: string; dismiss(): void } | null
  /** Counts the desk's changes: its form draws again on each. */
  version: Store<number>
  /** The sheet draws `item`: its form, or null when it has none. */
  mount(item: Item, detail: SessionDetail | null): FormView | null
  /** A digit while the sheet or the session's card has the focus; true when it took it. */
  pickOption(e: KeyboardEvent): boolean
}

// A resumed session may have no registered run yet. Its node supplies the process in the dialog.
const validRun = (run: string | undefined, terminal: string) =>
  typeof run === 'string' && /^\d+(,\d+)*@/.test(run) && run.slice(run.indexOf('@') + 1) === terminal

// Both a pane and an already named session can outlive a Codex process.
const startupTarget = (it: Item, run = it.session ? it.startupRun : it.codexRun) => {
  const localKey = it.session || `pane-${it.pane}`
  if (run && it.terminal && it.pane && (it.key === localKey || (it.device && it.key === `@${it.device}:${localKey}`)))
    return JSON.stringify([it.device, it.pane, it.terminal, run])
  return JSON.stringify([it.device, it.key, it.session, it.pane, it.terminal, run])
}

export function useQuestions(): Questions {
  const t = useT()
  const board = useBoardContext()
  const actions = useSessionActions()
  const latest = useLatest({ t, board, actions })
  const [warnings, setWarnings] = useState(
    () => new Map<string, { fingerprint: string; session: Item['session']; run: Item['codexRun'] }>(),
  )
  const startupWarning: Questions['startupWarning'] = item => {
    if (item.agent !== 'codex' || !warnings.size) return null
    let key = startupTarget(item)
    let warning = warnings.get(key)
    // Only the warning may follow a helper change. Compare against the original
    // process set every time, never a chain of overlapping snapshots.
    if (!warning && !item.session && item.codexRun && item.terminal && item.pane) {
      for (const [source, candidate] of warnings) {
        if (
          !candidate.session &&
          candidate.run &&
          source === startupTarget(item, candidate.run) &&
          sameCodexRun(candidate.run, item.codexRun)
        ) {
          key = source
          warning = candidate
          break
        }
      }
    }
    // Only a choice made before registration may follow the process into a named session.
    if (!warning || (warning.session && warning.session !== item.session)) return null
    return {
      fingerprint: warning.fingerprint,
      dismiss: () =>
        setWarnings(previous => {
          if (previous.get(key) !== warning) return previous
          const next = new Map(previous)
          next.delete(key)
          return next
        }),
    }
  }
  const [version] = useState(() => new Store(0))
  const [desk] = useState(() =>
    questionDesk({
      now: Date.now,
      clock: () => performance.now(),
      t: () => latest.current.t,
      canMutate: () => latest.current.board.canMutate,
      act: (key, action, body) => latest.current.actions.act(key, action, body),
      startupUnknown: (item, fingerprint) =>
        setWarnings(previous =>
          new Map(previous).set(startupTarget(item), { fingerprint, session: item.session, run: item.codexRun }),
        ),
      toast: (text, error) => latest.current.board.toast(text, error),
      focusSession: key => void latest.current.actions.focusSession(key),
      focus: ({ q, n }) =>
        document
          .querySelector<HTMLElement>(
            n === 'other'
              ? `#sheet-question .qa-input[data-q="${q}"]`
              : `#sheet-question .qa-opt[data-q="${q}"][data-n="${n}"]`,
          )
          ?.focus(),
      changed: () => version.set(version.get() + 1),
    }),
  )
  // An own answer typed for a session not on show, or with the sheet closed, is only in the desk (#451).
  const unsent = () => desk.unsent(board.data?.items ?? [])
  useHoldReload(useSyncExternalStore(version.subscribe, unsent, unsent))
  const mount = useCallback(
    (item: Item, detail: SessionDetail | null) => {
      if (!detail) return desk.mount(item, null)
      const d = detail.dialog
      const hide =
        d?.kind === 'permission' &&
        d.fingerprint.startsWith('startup:') &&
        (board.data?.terminal === false ||
          nodeOffline(item, board.data?.devices) ||
          item.agent !== 'codex' ||
          !item.pane ||
          !item.terminal ||
          (!item.session && !item.codexRun) ||
          (item.device &&
            (!validRun(item.session ? d.startupRun : item.codexRun, item.terminal) ||
              (item.startupRun && item.startupRun !== d.startupRun))) ||
          codexDetailTarget(item) !== codexDetailTarget(detail.item))
      return desk.mount(item, hide ? null : detail)
    },
    [desk, board.data],
  )
  const pickOption = useCallback((e: KeyboardEvent) => desk.key(e, digitFocus(document.activeElement)), [desk])
  return { desk, version, mount, pickOption, startupWarning }
}
