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
import { lanesText } from '../models/lane-picks.ts'
import { sayMissing } from '../parts.ts'
import { type BoardAction, type BoardUi, boardUi, initialUi, type ToastOptions } from './board-ui.ts'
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

// Retain only committed lane picks, never drafts or arbitrary actions.
function pendingUi(state: BoardUi, action: BoardAction): BoardUi {
  const next = boardUi(state, action)
  return next.filter !== state.filter && 'id' in action && typeof action.id === 'string' && action.id !== 'all'
    ? { ...next, interim: [...(state.interim ?? []), [action.id, next.filter]] }
    : next
}

export function BoardProvider({ children }: { children: ReactNode }) {
  const source = useBoard()
  const [memory, setMemory] = useState<typeof import('../parts/lane-choices.ts') | null>()
  const grouped = source.data?.categories.some(c => c.group && !c.nodeOnly)
  const waiting = grouped && memory === undefined
  // A cold start waits for its saved filter. Once drawn, a board stays
  // interactive as groups appear. Never unmount its cards or terminal.
  const [settled, setSettled] = useState<typeof source.data>(null)
  const live = waiting && !settled ? { ...source, data: null, canMutate: false, canEdit: false } : source
  const [ui, dispatch] = useReducer(memory?.boardUi ?? (waiting ? pendingUi : boardUi), storage.get, read =>
    initialUi((key, fallback) => read(key === 'board.filter' ? laneStorageKey(key) : key, fallback)),
  )
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (!waiting) return
    // A dropped connection must not strand the board. Keep the plain reducer
    // until reload rather than applying a late saved choice over a user's click.
    let active = true
    const finish = (part: typeof import('../parts/lane-choices.ts') | null) => {
      if (active) setMemory(part)
      active = false
    }
    const timer = setTimeout(() => finish(null), 4000)
    void import('../parts/lane-choices.ts').then(finish, () => finish(null))
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [waiting])
  const { t, follow, missing } = useLanguage()
  const tick = useTick(TICK_MS)

  // Every board settles the user's moves the server now shows, before it is drawn.
  const restore = memory && !loaded && grouped && live.data && !live.data.stale
  if (settled !== live.data || restore) {
    setSettled(live.data)
    if (live.data) {
      const fresh = !live.data.stale && live.data.categories.length > 0
      if (restore) setLoaded(true)
      dispatch({
        ...(restore && { saved: memory.savedChoices() }),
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
  usePersisted('board.laneRows', ui.twoLaneRows ? '2' : '1')
  usePersisted('board.profile', ui.profile)
  usePersisted('board.sleepers', ui.sleepers ? '1' : '0')
  usePersisted('board.viewed', JSON.stringify(ui.viewed))

  const toast = useCallback((text: string, error = false, options: ToastOptions = {}) => {
    if (text) dispatch({ type: 'toast', text, error, ...options })
  }, [])
  // A language that did not come: the page stays in the one it has, and says why.
  useEffect(() => {
    if (missing || memory === null) sayMissing(missing ?? 'offline', t, toast)
  }, [missing, memory, t, toast])
  // Read at every draw (a new board, the connection, the page state, the tick), as the old page's
  // render() read the clock.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are when to read the clock, not what it reads
  const now = useMemo(() => Date.now(), [tick, live, ui])
  // The board as the page shows it: with its own edits (lanes reordered, reminders cancelled or switched).
  const data = useMemo(() => live.data && withEdits(live.data, ui.edits), [live.data, ui.edits])
  const value = useMemo<Board>(() => ({ ...live, data, ui, dispatch, toast, now }), [live, data, ui, toast, now])
  return (
    <BoardContext.Provider value={value}>
      {memory && loaded && <memory.Save ui={ui} />}
      {children}
    </BoardContext.Provider>
  )
}

export function useBoardContext(): Board {
  const value = useContext(BoardContext)
  if (!value) throw new Error('useBoardContext outside BoardProvider')
  return value
}
