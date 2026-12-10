// Live browser tab polling, WebSocket stream proxying, backpressure-gated frame acks,
// ordered input, periodic ownership checks, and takeover recording (#1185).
import { updateCard } from '../adapters/cards.ts'
import {
  type BridgeStreamHandle,
  createMokutabViewerClient,
  type MokutabViewerClient,
  mokutabDataDir,
} from '../adapters/mokutab-viewer.ts'
import { knobMs } from '../adapters/pacing.ts'
import {
  appendTakeoverEntry,
  type BrowserStreamEvent,
  type BrowserStreamParams,
  type BrowserTab,
  type BrowserTakeoverEntry,
  browserViewConfig,
  browserViewOn,
  DEFAULT_POLL_MS,
  type ItemBrowserView,
  matchTabsToItems,
  parseBrowserInput,
  summarizeBrowserTabs,
} from '../core/browser-view.ts'
import { t } from '../core/lang.ts'
import type { Config, Item } from '../core/types.ts'

const CONTROL_WAIT_MS = 3000
const MAX_ORDER_STATES = 64

export interface BrowserViewOptions {
  cfg: Config
  items: () => readonly Item[]
  viewers: () => number
  onChange: () => void
  log?: (line: string) => void
  pollMs?: number
  now?: () => number
  recordCard?: (key: string, entry: BrowserTakeoverEntry) => void
  client?: MokutabViewerClient
}

export interface BrowserInputOrder {
  client: string
  seq: number
}

export type OpenBrowserStreamResult =
  | { ok: true; stop(): void }
  | { ok: false; status: number; error: string; why?: string }

export type BrowserInputResult =
  | { ok: true; holder?: 'agent' | 'person' }
  | { ok: false; status?: number; code?: string; error: string; why?: string }

export interface BrowserViewService {
  syncPolling(): void
  summaryFor(key: string): ItemBrowserView | undefined
  tabsFor(item: Item): Promise<{ tabs: BrowserTab[]; supported: boolean }>
  openStream(
    item: Item,
    params: BrowserStreamParams,
    sendSse: (ev: BrowserStreamEvent, onAck?: () => void) => boolean,
    onEnd: () => void,
  ): Promise<OpenBrowserStreamResult>
  sendInput(
    item: Item,
    body: unknown,
    opts?: { order?: BrowserInputOrder; signal?: AbortSignal },
  ): Promise<BrowserInputResult>
  stopAll(): void
}

type ReleaseReason = 'close' | 'bridge' | 'ownership'

interface ActiveStream {
  id: number
  key: string
  profile: string
  tabId: number
  held: boolean
  stopped: boolean
  handle: BridgeStreamHandle | null
  sendSse: (ev: BrowserStreamEvent, onAck?: () => void) => boolean
  onEnd: () => void
  waitControl:
    | ((res: { ok: true; holder: 'agent' | 'person' } | { ok: false; code: string; message: string }) => void)
    | null
  stop(reason?: ReleaseReason): void
}

interface OrderState {
  next: number
  failed: boolean
  touchedAt: number
  waiting: Map<number, { wake(): void; timer: ReturnType<typeof setTimeout> }>
}

function defaultRecordCard(key: string, entry: BrowserTakeoverEntry): void {
  updateCard(key, saved => ({
    ...(saved ?? { key }),
    browserLog: appendTakeoverEntry(saved?.browserLog, entry),
  }))
}

function sameSummaries(a: ReadonlyMap<string, ItemBrowserView>, b: ReadonlyMap<string, ItemBrowserView>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) {
    const o = b.get(k)
    if (!o || o.count !== v.count || o.holder !== v.holder) return false
  }
  return true
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const orderKey = (key: string, client: string): string => `${key}\0${client}`

export function createBrowserView({
  cfg,
  items,
  viewers,
  onChange,
  log = () => {},
  pollMs = knobMs('BOARD_BROWSER_POLL_MS', DEFAULT_POLL_MS),
  now = () => Date.now(),
  recordCard = defaultRecordCard,
  client: injectedClient,
}: BrowserViewOptions): BrowserViewService {
  const client =
    injectedClient ??
    createMokutabViewerClient({
      url: () => browserViewConfig(cfg).url,
      dataDir: () => mokutabDataDir(browserViewConfig(cfg).dataDir),
    })

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let pollAgain = false
  let supported = true
  let haveAuthoritative = false
  let summaries = new Map<string, ItemBrowserView>()
  let lastMatched = new Map<string, BrowserTab[]>()
  let streamSeq = 0
  const streams = new Set<ActiveStream>()
  const orders = new Map<string, OrderState>()

  const isOwned = (key: string, profile: string, tabId: number): boolean =>
    lastMatched.get(key)?.some(tb => tb.profile === profile && tb.tab_id === tabId) ?? false

  function dropUnownedStreams(): void {
    for (const s of [...streams]) {
      if (isOwned(s.key, s.profile, s.tabId)) continue
      s.sendSse({ type: 'error', code: 'tab_closed', message: t('browser.err.noTab') })
      s.stop('ownership')
      s.onEnd()
    }
  }

  function applyTabs(
    tabs: readonly BrowserTab[] | null,
    nextSupported: boolean,
    authoritative: boolean,
  ): Map<string, BrowserTab[]> {
    supported = nextSupported
    const next = new Map<string, ItemBrowserView>()
    let matched = new Map<string, BrowserTab[]>()
    if (tabs && browserViewOn(cfg)) {
      matched = matchTabsToItems(tabs, items())
      for (const [key, list] of matched) {
        const s = summarizeBrowserTabs(list)
        if (s) next.set(key, s)
      }
    }
    if (authoritative) {
      haveAuthoritative = true
      lastMatched = matched
      dropUnownedStreams()
    }
    if (!sameSummaries(summaries, next)) {
      summaries = next
      onChange()
    }
    return matched
  }

  async function pollOnce(): Promise<Map<string, BrowserTab[]> | null> {
    if (!browserViewOn(cfg)) {
      applyTabs(null, true, true)
      return null
    }
    if (polling) {
      pollAgain = true
      return null
    }
    polling = true
    try {
      const res = await client.fetchTabs()
      if (res.kind === 'ok') return applyTabs(res.tabs, true, true)
      if (res.kind === 'old-bridge') applyTabs(null, false, true)
      else applyTabs(null, true, false)
      return null
    } finally {
      polling = false
      if (pollAgain) {
        pollAgain = false
        if (pollTimer && viewers() > 0 && browserViewOn(cfg)) void pollOnce()
      }
    }
  }

  function syncPolling(): void {
    const want = browserViewOn(cfg) && viewers() > 0
    if (!want) {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (!browserViewOn(cfg)) {
        stopAll()
        applyTabs(null, true, true)
      }
      return
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (viewers() <= 0 || !browserViewOn(cfg)) return syncPolling()
        void pollOnce()
      }, pollMs)
      pollTimer.unref?.()
      void pollOnce()
    }
  }

  function recordSafe(key: string, entry: BrowserTakeoverEntry): void {
    try {
      recordCard(key, entry)
    } catch (err) {
      log(`browser view: failed to record card entry: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function tabsFor(item: Item): Promise<{ tabs: BrowserTab[]; supported: boolean }> {
    if (!browserViewOn(cfg) || item.device) return { tabs: [], supported: false }
    const res = await client.fetchTabs()
    if (res.kind === 'old-bridge') {
      applyTabs(null, false, true)
      return { tabs: [], supported: false }
    }
    if (res.kind !== 'ok') {
      return { tabs: [], supported: true }
    }
    const matched = applyTabs(res.tabs, true, true)
    return { tabs: matched.get(item.key) ?? [], supported: true }
  }

  async function openStream(
    item: Item,
    params: BrowserStreamParams,
    sendSse: (ev: BrowserStreamEvent, onAck?: () => void) => boolean,
    onEnd: () => void,
  ): Promise<OpenBrowserStreamResult> {
    if (!browserViewOn(cfg)) return { ok: false, status: 404, error: t('browser.off') }
    const found = await tabsFor(item)
    if (!found.supported) return { ok: false, status: 404, error: t('browser.err.oldBridge') }
    if (!found.tabs.some(tb => tb.profile === params.profile && tb.tab_id === params.tab_id)) {
      return { ok: false, status: 404, error: t('browser.err.noTab') }
    }

    const stream: ActiveStream = {
      id: ++streamSeq,
      key: item.key,
      profile: params.profile,
      tabId: params.tab_id,
      held: false,
      stopped: false,
      handle: null,
      sendSse,
      onEnd,
      waitControl: null,
      stop(reason = 'close') {
        if (stream.stopped) return
        stream.stopped = true
        streams.delete(stream)
        if (stream.waitControl) {
          const resolve = stream.waitControl
          stream.waitControl = null
          resolve({ ok: false, code: 'closed', message: 'stream closed' })
        }
        if (stream.held) {
          stream.held = false
          stream.handle?.send({ type: 'release' })
          recordSafe(stream.key, {
            op: 'release',
            profile: stream.profile,
            tabId: stream.tabId,
            at: now(),
            by: 'owner',
            reason,
          })
          void pollOnce()
        }
        stream.handle?.close()
        stream.handle = null
      },
    }

    const opened = await client.openStream(params, {
      onOpen(handle) {
        if (stream.stopped) {
          handle.close()
          return
        }
        stream.handle = handle
        streams.add(stream)
      },
      onEvent(ev) {
        if (stream.stopped) return
        if (ev.type === 'frame') {
          stream.sendSse(ev, () => {
            if (!stream.stopped) stream.handle?.send({ type: 'ack', ts: ev.ts })
          })
          return
        }
        if (ev.type === 'control') {
          const wasHeld = stream.held
          stream.held = ev.holder === 'person'
          if (stream.waitControl) {
            const resolve = stream.waitControl
            stream.waitControl = null
            resolve({ ok: true, holder: ev.holder })
          } else if (wasHeld && ev.holder === 'agent') {
            recordSafe(stream.key, {
              op: 'release',
              profile: stream.profile,
              tabId: stream.tabId,
              at: now(),
              by: 'owner',
              reason: 'bridge',
            })
            void pollOnce()
          }
          stream.sendSse(ev)
          return
        }
        if (ev.type === 'error') {
          if (stream.waitControl) {
            const resolve = stream.waitControl
            stream.waitControl = null
            resolve({ ok: false, code: ev.code, message: ev.message })
          }
          stream.sendSse(ev)
          if (
            ev.code === 'tab_closed' ||
            ev.code === 'no_tab' ||
            ev.code === 'no_profile' ||
            ev.code === 'profile_gone'
          ) {
            stream.stop('bridge')
            stream.onEnd()
          }
          return
        }
        stream.sendSse(ev)
      },
      onClose() {
        if (stream.stopped) return
        stream.stopped = true
        streams.delete(stream)
        if (stream.waitControl) {
          const resolve = stream.waitControl
          stream.waitControl = null
          resolve({ ok: false, code: 'closed', message: 'bridge closed' })
        }
        if (stream.held) {
          stream.held = false
          recordSafe(stream.key, {
            op: 'release',
            profile: stream.profile,
            tabId: stream.tabId,
            at: now(),
            by: 'owner',
            reason: 'bridge',
          })
          void pollOnce()
        }
        stream.onEnd()
      },
    })

    if (!opened.ok) {
      return { ok: false, status: opened.status, error: t(opened.error) }
    }
    if (stream.stopped) {
      opened.close()
      return { ok: true, stop: () => {} }
    }
    stream.handle = opened
    streams.add(stream)
    return {
      ok: true,
      stop: () => stream.stop('close'),
    }
  }

  function findStream(key: string, body: Record<string, unknown>): ActiveStream | null {
    const profile = typeof body.profile === 'string' ? body.profile : undefined
    const tabId = typeof body.tab_id === 'number' ? body.tab_id : undefined
    const matching = [...streams].filter(s => s.key === key && !s.stopped)
    if (profile !== undefined || tabId !== undefined) {
      return matching.find(s => s.profile === profile && s.tabId === tabId) ?? null
    }
    return matching.length === 1 ? (matching[0] ?? null) : null
  }

  async function waitForControl(
    stream: ActiveStream,
    want: 'person' | 'agent',
  ): Promise<{ ok: true; holder: 'agent' | 'person' } | { ok: false; code: string; message: string }> {
    if (stream.waitControl) {
      return { ok: false, code: 'busy', message: 'another control change is pending' }
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (stream.waitControl === finish) stream.waitControl = null
        resolve({ ok: false, code: 'timeout', message: 'bridge timed out' })
      }, CONTROL_WAIT_MS)
      timer.unref?.()
      const finish = (res: { ok: true; holder: 'agent' | 'person' } | { ok: false; code: string; message: string }) => {
        clearTimeout(timer)
        if (res.ok && res.holder !== want) {
          resolve({ ok: false, code: 'rejected', message: `holder stayed ${res.holder}` })
          return
        }
        resolve(res)
      }
      stream.waitControl = finish
      stream.handle?.send({ type: want === 'person' ? 'take' : 'release' })
    })
  }

  function orderStateFor(itemKey: string, clientId: string): OrderState {
    const tNow = now()
    const k = orderKey(itemKey, clientId)
    let state = orders.get(k)
    if (!state) {
      while (orders.size >= MAX_ORDER_STATES) {
        let oldestKey: string | null = null
        let oldestAt = Number.POSITIVE_INFINITY
        for (const [entryKey, st] of orders) {
          if (st.waiting.size === 0 && st.touchedAt < oldestAt) {
            oldestAt = st.touchedAt
            oldestKey = entryKey
          }
        }
        if (!oldestKey) break
        orders.delete(oldestKey)
      }
      state = { next: 1, failed: false, touchedAt: tNow, waiting: new Map() }
      orders.set(k, state)
    }
    state.touchedAt = tNow
    return state
  }

  function failOrderState(state: OrderState): void {
    state.failed = true
    for (const w of [...state.waiting.values()]) {
      clearTimeout(w.timer)
      w.wake()
    }
  }

  async function sendInput(
    item: Item,
    body: unknown,
    opts?: { order?: BrowserInputOrder; signal?: AbortSignal },
  ): Promise<BrowserInputResult> {
    if (!browserViewOn(cfg)) return { ok: false, status: 404, error: t('browser.off') }
    if (!isRecord(body)) return { ok: false, status: 409, error: t('browser.err.input', { why: 'body' }) }
    if (!('session' in body) || (body.session ?? null) !== (item.session ?? null)) {
      return { ok: false, status: 409, error: t('browser.err.sessionChanged') }
    }

    const order = opts?.order
    const validOrder = !!order && !!order.client && Number.isInteger(order.seq) && order.seq >= 1
    const state = validOrder ? orderStateFor(item.key, order.client) : undefined

    const parsed = parseBrowserInput(body)
    if (!parsed.ok) {
      if (state && order && order.seq >= state.next) failOrderState(state)
      return { ok: false, status: 409, error: t('browser.err.input', { why: parsed.error }) }
    }

    if (state && order) {
      if (state.failed || order.seq < state.next || state.waiting.has(order.seq)) {
        return { ok: false, status: 409, error: t('browser.err.late'), why: 'order' }
      }
      if (order.seq > state.next) {
        let timedOut = false
        const lateMs = knobMs('BOARD_BROWSER_ORDER_MS', 5000)
        await new Promise<void>(resolve => {
          const seq = order.seq
          const doneWait = () => {
            const w = state.waiting.get(seq)
            if (w) {
              clearTimeout(w.timer)
              state.waiting.delete(seq)
            }
            opts?.signal?.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = () => doneWait()
          if (opts?.signal?.aborted) return resolve()
          opts?.signal?.addEventListener('abort', onAbort, { once: true })
          const timer = setTimeout(() => {
            timedOut = true
            doneWait()
          }, lateMs)
          timer.unref?.()
          state.waiting.set(seq, { wake: doneWait, timer })
        })
        if (state.failed || opts?.signal?.aborted || timedOut || state.next !== order.seq) {
          if (timedOut || opts?.signal?.aborted) failOrderState(state)
          return { ok: false, status: 409, error: t('browser.err.late'), why: 'order' }
        }
      }
    }

    let okResult = false
    try {
      const stream = findStream(item.key, body)
      if (!stream?.handle) return { ok: false, status: 409, error: t('browser.err.noStream') }

      if (haveAuthoritative && !isOwned(item.key, stream.profile, stream.tabId)) {
        stream.sendSse({ type: 'error', code: 'tab_closed', message: t('browser.err.noTab') })
        stream.stop('ownership')
        stream.onEnd()
        return { ok: false, status: 409, error: t('browser.err.noTab') }
      }

      if (parsed.msg.type === 'take') {
        if (stream.held) {
          okResult = true
          return { ok: true, holder: 'person' }
        }
        const res = await waitForControl(stream, 'person')
        if (!res.ok) {
          return {
            ok: false,
            status: 409,
            code: res.code,
            error:
              res.code === 'held_by_other_viewer'
                ? t('browser.err.heldOther')
                : t('browser.error', { why: res.message }),
          }
        }
        recordSafe(item.key, {
          op: 'take',
          profile: stream.profile,
          tabId: stream.tabId,
          at: now(),
          by: 'owner',
        })
        void pollOnce()
        okResult = true
        return { ok: true, holder: 'person' }
      }

      if (parsed.msg.type === 'release') {
        const wasHeld = stream.held
        if (!wasHeld) {
          okResult = true
          return { ok: true, holder: 'agent' }
        }
        const res = await waitForControl(stream, 'agent')
        if (!res.ok) {
          return { ok: false, status: 409, code: res.code, error: t('browser.error', { why: res.message }) }
        }
        recordSafe(item.key, {
          op: 'release',
          profile: stream.profile,
          tabId: stream.tabId,
          at: now(),
          by: 'owner',
          reason: 'owner',
        })
        void pollOnce()
        okResult = true
        return { ok: true, holder: 'agent' }
      }

      if (!stream.held) return { ok: false, status: 409, code: 'not_held', error: t('browser.err.notHeld') }
      stream.handle.send(parsed.msg)
      okResult = true
      return { ok: true }
    } finally {
      if (state && order && state.next === order.seq) {
        if (okResult) {
          state.next = order.seq + 1
          const next = state.waiting.get(state.next)
          if (next) {
            clearTimeout(next.timer)
            state.waiting.delete(state.next)
            next.wake()
          }
        } else {
          failOrderState(state)
        }
      }
    }
  }

  function stopAll(): void {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const s of [...streams]) s.stop('close')
  }

  return {
    syncPolling,
    summaryFor: key => (browserViewOn(cfg) && supported ? summaries.get(key) : undefined),
    tabsFor,
    openStream,
    sendInput,
    stopAll,
  }
}
