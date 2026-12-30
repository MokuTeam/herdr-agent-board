// One context for the whole board: the live data, what the page can do with it, the page's own
// state, the toasts and the board's clock.
import {
  createContext,
  type Dispatch,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
} from 'react'
import { type LiveBoard, useBoard } from '../api/useBoard.ts'
import { useLanguage } from '../i18n/I18nProvider.tsx'
import { withEdits } from '../models/board-edits.ts'
import { knowDevices } from '../models/devices.ts'
import { type LaneChoices, lanesText } from '../models/lane-picks.ts'
import { sayMissing } from '../parts.ts'
import { type BoardAction, type BoardUi, boardUi, initialUi, savedChoices, type ToastOptions } from './board-ui.ts'
import { laneStorageKey, storage } from './storage.ts'
import { usePersisted } from './usePersisted.ts'

export interface Board extends LiveBoard {
  ui: BoardUi
  dispatch: Dispatch<BoardAction>
  /**
   * A short note at the bottom of the page; errors stay longer. `options`: a button in it (Return,
   * after an archive), which also closes it, how long it stays, and the token that hides it early.
   */
  toast(text: string, error?: boolean, options?: ToastOptions): void
  /** The time the page was drawn at: card ages and due alarms are against it. */
  now: number
}

export const BoardContext = createContext<Board | null>(null)

/** Ages ("5 min") and due alarms move on without new data: the page draws again this often. */
const TICK_MS = 30_000

function useTick(ms: number): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick(n => n + 1), ms)
    return () => clearInterval(timer)
  }, [ms])
  return tick
}

// Preferences load after the first render. Pruning the last missing lane
// can yield the initial {} again, so compare with storage, not that render.
function useChoiceStorage(key: string, choices: LaneChoices, loaded: boolean) {
  const value = JSON.stringify(choices)
  useEffect(() => {
    if (loaded && storage.get(key, '{}') !== value) storage.set(key, value)
  }, [key, value, loaded])
}

export function BoardProvider({ children }: { children: ReactNode }) {
  const live = useBoard()
  const [ui, dispatch] = useReducer(boardUi, storage.get, read =>
    initialUi((key, fallback) => read(key === 'board.filter' ? laneStorageKey(key) : key, fallback), false),
  )
  // A board without groups never reads the extra preferences.
  const [loaded, setLoaded] = useState(false)
  const { t, follow, missing } = useLanguage()
  const tick = useTick(TICK_MS)

  // Every board settles the user's moves the server now shows, before it is drawn.
  const [settled, setSettled] = useState(live.data)
  if (settled !== live.data) {
    setSettled(live.data)
    if (live.data) {
      const fresh = !live.data.stale && live.data.categories.length > 0
      const restore = !loaded && fresh && live.data.categories.some(c => c.group && !c.nodeOnly)
      if (restore) setLoaded(true)
      dispatch({
        ...(restore && { saved: savedChoices((key, fallback) => storage.get(laneStorageKey(key), fallback)) }),
        type: 'settle',
        fresh,
        subLanes: live.data.subLanes === true && fresh,
        categories: live.data.categories,
        items: live.data.items,
        launches: live.data.launches,
        now: Date.now(),
      })
    }
    // A master's devices (#502): their titles, for the words of a node-offline answer.
    if (live.data?.devices) knowDevices(live.data.devices)
  }

  // Before the paint, so a board in another language does not flash in the old one.
  useLayoutEffect(() => {
    if (live.data) follow(live.data.lang)
  }, [live.data, follow])
  usePersisted(laneStorageKey('board.filter'), lanesText(ui.filter))
  useChoiceStorage(laneStorageKey('board.parentChoices'), ui.parentChoices, loaded)
  useChoiceStorage(laneStorageKey('board.laneChoices'), ui.laneChoices, loaded)
  usePersisted('board.laneRows', ui.twoLaneRows ? '2' : '1')
  usePersisted('board.profile', ui.profile)
  usePersisted('board.sleepers', ui.sleepers ? '1' : '0')
  usePersisted('board.viewed', JSON.stringify(ui.viewed))

  const toast = useCallback((text: string, error = false, options: ToastOptions = {}) => {
    if (text) dispatch({ type: 'toast', text, error, ...options })
  }, [])
  // A language that did not come: the page stays in the one it has, and says why.
  useEffect(() => {
    if (missing) sayMissing(missing, t, toast)
  }, [missing, t, toast])
  // Read at every draw (a new board, the connection, the page state, the tick), as the old page's
  // render() read the clock.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are when to read the clock, not what it reads
  const now = useMemo(() => Date.now(), [tick, live, ui])
  // The board as the page shows it: with its own edits (lanes reordered, reminders cancelled or switched).
  const data = useMemo(() => live.data && withEdits(live.data, ui.edits), [live.data, ui.edits])
  const value = useMemo<Board>(() => ({ ...live, data, ui, dispatch, toast, now }), [live, data, ui, toast, now])
  return <BoardContext.Provider value={value}>{children}</BoardContext.Provider>
}

export function useBoardContext(): Board {
  const value = useContext(BoardContext)
  if (!value) throw new Error('useBoardContext outside BoardProvider')
  return value
}
