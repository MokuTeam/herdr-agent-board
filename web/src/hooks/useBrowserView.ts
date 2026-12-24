// Live browser viewer engine and React hook (#1185), modeled on web/src/hooks/useTerminal.ts.
// Manages tab discovery, SSE frame/meta/control streaming onto a fitted canvas, explicit Take over /
// Hand back control state, mouse/wheel/keyboard capture only while held, and release on close.
import { createRef, type RefObject, useEffect, useState } from 'react'
import {
  type BrowserInputMessage,
  type BrowserStreamEvent,
  type BrowserTab,
  letsGo,
} from '../../../src/core/browser-view.ts'
import type { Item, Translator } from '../../../src/core/types.ts'
import { type BrowserApi, type BrowserInputResult, type BrowserStreamHandle, browserApi } from '../api/browser.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import {
  type BrowserConnState,
  browserControlStatus,
  eventModifiers,
  mouseButtonName,
  pointerToViewport,
  scaleFrameToViewport,
  tabLabel,
} from '../models/browser.ts'
import { FROM_BELOW, type GrowFrom, paintWindow } from '../models/grow.ts'
import type { FocusScope } from '../models/modal-focus.ts'
import { Spring } from '../models/spring.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { Store, useStore } from '../state/store.ts'
import { useLatest } from './useLatest.ts'
import { useModalFocus } from './useModalFocus.ts'
import { measureFrom } from './useQuickLook.ts'

export interface BrowserViewRefs {
  layer: RefObject<HTMLDivElement | null>
  win: RefObject<HTMLDivElement | null>
  scrim: RefObject<HTMLDivElement | null>
  stage: RefObject<HTMLDivElement | null>
  canvas: RefObject<HTMLCanvasElement | null>
  input: RefObject<HTMLTextAreaElement | null>
}

export type FrameRenderer = (
  canvas: HTMLCanvasElement,
  dataUrl: string,
  fitW: number,
  fitH: number,
) => Promise<void> | void

export const HIDDEN_RELEASE_MS = 2 * 60_000

export interface BrowserViewDeps {
  refs: BrowserViewRefs
  focus(): FocusScope
  api: BrowserApi
  t(): Translator
  toast(text: string, error?: boolean): void
  canMutate(): boolean
  item(key: string): Item | undefined
  token(): string | null
  coarse(): boolean
  browserViewOn(): boolean
  /** Optional hook for non-browser DOM test environments without Image decode. */
  renderFrame?: FrameRenderer | undefined
  /** Delay before releasing a held tab while the page stays hidden; defaults to HIDDEN_RELEASE_MS (2 min). */
  hiddenReleaseMs?: number | undefined
}

export interface BrowserTabOption {
  profile: string
  tab_id: number
  label: string
  url: string
  title: string
}

export interface BrowserViewSnapshot {
  hidden: boolean
  open: boolean
  closing: boolean
  side: boolean
  key: string | null
  title: string
  sub: string
  tabs: BrowserTabOption[]
  activeProfile: string | null
  activeTabId: number | null
  activeUrl: string
  holder: 'agent' | 'person'
  connState: BrowserConnState
  error: string
  pendingControl: boolean
  canTake: boolean
  viewportW: number
  viewportH: number
  canvasW: number
  canvasH: number
  badge: string
  badgeHeld: boolean
  foot: string
  overlay: string
  canRetry: boolean
}

export interface BrowserViewEngine {
  view: Store<BrowserViewSnapshot>
  openNow: Store<boolean>
  refs: BrowserViewRefs
  open(key: string, from?: Element | null): void
  close(): void
  isOpen(): boolean
  setSide(side: boolean): void
  blocksBoardKeys(): boolean
  mount(): () => void
  boardChanged(): void
  selectTab(profile: string, tabId: number): void
  takeOver(): Promise<void>
  handBack(): Promise<void>
  retry(): void
  clickClose(): void
  focusInput(): void
  redrawCanvas(): void
  onPointerDown(e: {
    clientX: number
    clientY: number
    button: number
    detail?: number
    pointerId?: number
    currentTarget?: { setPointerCapture?(pointerId: number): void } | null
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
    preventDefault?(): void
  }): void
  onPointerUp(e: {
    clientX: number
    clientY: number
    button: number
    detail?: number
    pointerId?: number
    currentTarget?: { releasePointerCapture?(pointerId: number): void } | null
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
  }): void
  onPointerCancel(e: { pointerId?: number }): void
  onPointerMove(e: {
    clientX: number
    clientY: number
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
  }): void
  onWheel(e: {
    clientX: number
    clientY: number
    deltaX: number
    deltaY: number
    deltaMode?: number
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
    preventDefault?(): void
  }): void
  stop(): void
}

const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
])

interface FrameCache {
  dataUrl: string
  img?: HTMLImageElement | undefined
}

function drawImageToCanvas(canvas: HTMLCanvasElement, img: HTMLImageElement, fitW: number, fitH: number): void {
  const ctx = canvas.getContext?.('2d')
  if (!ctx) return
  if (canvas.width !== fitW) canvas.width = fitW
  if (canvas.height !== fitH) canvas.height = fitH
  ctx.clearRect(0, 0, fitW, fitH)
  ctx.drawImage(img, 0, 0, fitW, fitH)
}

function defaultRenderFrame(
  canvas: HTMLCanvasElement,
  frame: FrameCache,
  fitW: number,
  fitH: number,
  currentSeq: () => number,
  seq: number,
): void {
  if (typeof Image === 'undefined') return
  if (frame.img?.complete && frame.img.naturalWidth > 0) {
    drawImageToCanvas(canvas, frame.img, fitW, fitH)
    return
  }
  const img = new Image()
  frame.img = img
  img.onload = () => {
    if (currentSeq() !== seq) return
    drawImageToCanvas(canvas, img, fitW, fitH)
  }
  img.src = frame.dataUrl
}

const isEditableOutsideViewer = (el: Element | null, ownInput: Element | null): boolean => {
  if (!el || el === ownInput) return false
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
}

let orderEpoch = 0
const newOrderClient = () => `b${++orderEpoch}_${Math.random().toString(36).slice(2, 8)}`

export function browserViewEngine(deps: BrowserViewDeps): BrowserViewEngine {
  const { refs, api } = deps
  const t = () => deps.t()
  const it = (key = s.key) => (key ? deps.item(key) : undefined)
  const sessionOf = (key = s.key) => it(key)?.session ?? null

  type MouseButton = 'left' | 'middle' | 'right'
  type BrowserInputPayload = { profile: string; tab_id: number } & BrowserInputMessage
  type InputOf<T extends BrowserInputMessage['type']> = Extract<BrowserInputPayload, { type: T }>
  /** A button that is down on the tab, or may be, and the mouse-up that lifts it; `lifted`: that one is on its way. */
  type HeldButton = { up: InputOf<'mouse'>; pointerId?: number | undefined; lifted?: boolean }
  type WheelPayload = {
    profile: string
    tab_id: number
    x: number
    y: number
    delta_x: number
    delta_y: number
    modifiers: number
  }

  const s = {
    open: false,
    closing: false,
    key: null as string | null,
    tabs: [] as BrowserTab[],
    activeTab: null as BrowserTab | null,
    holder: 'agent' as 'agent' | 'person',
    connState: 'idle' as BrowserConnState,
    error: '',
    pendingControl: false,
    viewportW: 1280,
    viewportH: 800,
    pageScale: 1,
    offsetTop: 0,
    canvasW: 640,
    canvasH: 400,
    stream: null as BrowserStreamHandle | null,
    loadSeq: 0,
    streamSeq: 0,
    frameSeq: 0,
    composing: false,
    /** Keys the person holds down, by code, each with the key-up that lifts it. */
    keysDown: new Map<string, InputOf<'key'>>(),
    /** The same for the keys whose key-down went to the server, until their key-up does and is not refused. */
    keysSent: new Map<string, InputOf<'key'>>(),
    buttonsDown: new Map<MouseButton, HeldButton>(),
    /** The buttons whose mouse-down went to the server, until their mouse-up is done. */
    buttonsSent: new Set<MouseButton>(),
    lastClick: { at: 0, x: 0, y: 0, button: '', count: 0 },
    pendingMove: null as BrowserInputPayload | null,
    moveScheduled: false,
    pendingWheel: null as WheelPayload | null,
    wheelScheduled: false,
    queueTail: Promise.resolve(),
    abortQueue: null as AbortController | null,
    /** How many inputs were queued, and up to which one they are dropped, but for what lets go (skipLate). */
    queued: 0,
    skipTo: 0,
    toldLate: false,
    orderClient: newOrderClient(),
    orderSeq: 0,
  }

  let side = false
  let origin: Element | null = null
  let from: GrowFrom = FROM_BELOW
  let lastFrame: FrameCache | null = null
  let pageHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null

  function clearHiddenTimer(): void {
    if (!hiddenTimer) return
    clearTimeout(hiddenTimer)
    hiddenTimer = null
  }

  /** A held tab on a hidden page goes back after a while, whichever of the two came first (#1193). */
  function startHiddenTimer(): void {
    if (!pageHidden || !s.open || s.holder !== 'person' || hiddenTimer) return
    hiddenTimer = setTimeout(() => {
      hiddenTimer = null
      if (!pageHidden || !s.open || s.holder !== 'person') return
      void releaseTab(s.activeTab, s.key, 'hidden')
      changed()
    }, deps.hiddenReleaseMs ?? HIDDEN_RELEASE_MS)
  }

  const snap = (): BrowserViewSnapshot => {
    const item = it()
    const tab = s.activeTab
    const profiles = new Set(s.tabs.map(x => x.profile))
    const multiProfile = profiles.size > 1
    const tr = t()
    const ctrl = browserControlStatus(
      s.holder,
      s.connState,
      s.error,
      { mobile: deps.coarse(), readOnly: !deps.canMutate(), pendingControl: s.pendingControl },
      tr,
    )
    return {
      hidden: !s.open && !s.closing,
      open: s.open,
      closing: s.closing,
      side,
      key: s.key,
      title: item?.name ?? s.key ?? '',
      sub: tab ? tr('browser.sub', { profile: tab.profile, id: tab.tab_id }) : '',
      tabs: s.tabs.map(x => ({
        profile: x.profile,
        tab_id: x.tab_id,
        label: tabLabel(x, multiProfile),
        url: x.url,
        title: x.title,
      })),
      activeProfile: tab?.profile ?? null,
      activeTabId: tab?.tab_id ?? null,
      activeUrl: tab?.url ?? '',
      holder: s.holder,
      connState: s.connState,
      error: s.error,
      pendingControl: s.pendingControl,
      canTake: !!tab && deps.canMutate() && s.connState === 'live' && !s.pendingControl,
      viewportW: s.viewportW,
      viewportH: s.viewportH,
      canvasW: s.canvasW,
      canvasH: s.canvasH,
      ...ctrl,
    }
  }

  const view = new Store<BrowserViewSnapshot>(snap())
  const openNow = new Store(false)
  const changed = () => {
    openNow.set(s.open)
    view.set(snap())
  }

  const paint = (p: number) => paintWindow(refs.win.current, refs.scrim.current, p, from)
  const motion = new Spring({
    value: 0,
    damping: 1,
    response: 0.34,
    onUpdate: paint,
    onRest: () => {
      if (!s.open && s.closing) {
        s.closing = false
        changed()
      }
    },
  })

  function fitCanvas(): { width: number; height: number } {
    const stage = refs.stage.current
    let boxW = stage?.clientWidth && stage.clientWidth > 0 ? stage.clientWidth : 960
    let boxH = stage?.clientHeight && stage.clientHeight > 0 ? stage.clientHeight : 600
    if (stage && typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(stage)
      const px = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0)
      const py = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0)
      if (boxW > px) boxW -= px
      if (boxH > py) boxH -= py
    }
    const fitted = scaleFrameToViewport(s.viewportW, s.viewportH, boxW, boxH)
    if (fitted.width > 0 && fitted.height > 0) {
      s.canvasW = fitted.width
      s.canvasH = fitted.height
    }
    return { width: s.canvasW, height: s.canvasH }
  }

  function clearCanvas(): void {
    lastFrame = null
    ++s.frameSeq
    const canvas = refs.canvas.current
    if (!canvas) return
    canvas.getContext?.('2d')?.clearRect(0, 0, canvas.width, canvas.height)
  }

  function redrawCanvas(): void {
    if (!s.open || pageHidden || !lastFrame) return
    const canvas = refs.canvas.current
    if (!canvas) return
    const seq = ++s.frameSeq
    if (deps.renderFrame) {
      if (canvas.width !== s.canvasW) canvas.width = s.canvasW
      if (canvas.height !== s.canvasH) canvas.height = s.canvasH
      void deps.renderFrame(canvas, lastFrame.dataUrl, s.canvasW, s.canvasH)
    } else {
      defaultRenderFrame(canvas, lastFrame, s.canvasW, s.canvasH, () => s.frameSeq, seq)
    }
  }

  /** Streams of tabs being released, by tab: each closes when its release is answered. */
  const leaving = new Map<string, () => void>()
  const tabKey = (tab: BrowserTab) => `${tab.profile}\0${tab.tab_id}`

  /**
   * Leaves the stream and forgets its input. With `released` (from releaseTab) the server still needs the stream
   * for the mouse-ups and the release, so it closes only after them (#1193); its events count for nothing from now on.
   */
  function disconnect(released?: Promise<void>): void {
    clearHiddenTimer()
    const { stream, activeTab } = s
    s.stream = null
    ++s.streamSeq
    if (stream && released && activeTab) {
      const at = tabKey(activeTab)
      const end = () => {
        stream.close()
        if (leaving.get(at) === end) leaving.delete(at)
      }
      leaving.set(at, end)
      void released.then(end)
    } else stream?.close()
    s.abortQueue?.abort()
    s.abortQueue = null
    s.queueTail = Promise.resolve()
    s.orderClient = newOrderClient()
    s.orderSeq = 0
    forgetInput()
    s.moveScheduled = false
    s.wheelScheduled = false
    s.toldLate = false
  }

  function forgetInput(): void {
    s.keysDown.clear()
    s.keysSent.clear()
    s.buttonsDown.clear()
    s.buttonsSent.clear()
    s.pendingMove = null
    s.pendingWheel = null
  }

  /** What the person still holds down is let go on the tab, after the ups already queued. */
  function liftAll(): void {
    for (const [button, held] of pressed()) liftButton(button, held.up, false)
    for (const up of s.keysDown.values()) void enqueueInput(up, false)
    s.keysDown.clear()
  }

  /**
   * An input came too late to be done (#1605): the link stood still, and so did the picture. The tab stays held.
   * What was queued meanwhile is not sent, as the third click without the first is worse than none; every button
   * and key that is down on the tab goes up before anything new.
   */
  function skipLate(): void {
    s.skipTo = s.queued
    s.pendingMove = null
    s.pendingWheel = null
    liftAll()
    // Once for all that comes late until the link is well again.
    if (!s.toldLate) deps.toast(t()('term.err.held'), true)
    s.toldLate = true
  }

  /** Notes what goes to the tab as down there; false for an up of what is not. */
  function noteSent(body: BrowserInputPayload): boolean {
    if (body.type === 'key') {
      if (body.event === 'up') return s.keysSent.delete(keyId(body))
      s.keysSent.set(keyId(body), keyUp(body))
    } else if (body.type === 'mouse' && body.button !== 'none') {
      if (body.event === 'up') return s.buttonsSent.has(body.button)
      if (body.event === 'down') s.buttonsSent.add(body.button)
    }
    return true
  }

  const isDown = (body: BrowserInputPayload): boolean =>
    body.type === 'key'
      ? s.keysSent.has(keyId(body))
      : body.type === 'mouse' && body.button !== 'none' && s.buttonsSent.has(body.button)

  /** The answer to a button or a key: a down that was not done holds nothing, an up that was not is still to be sent. */
  function noteAnswer(body: BrowserInputPayload, res: BrowserInputResult, wasDown: boolean): void {
    if (body.type === 'mouse' && body.button !== 'none') {
      if (body.event === 'up' ? res.ok : body.event === 'down' && res.code === 'late' && !wasDown)
        s.buttonsSent.delete(body.button)
    } else if (body.type === 'key') {
      const id = keyId(body)
      if (body.event === 'down') {
        if (res.code === 'late' && !wasDown) s.keysSent.delete(id)
      } else if (!res.ok) {
        s.keysSent.set(id, body)
        if (!s.keysDown.has(id)) s.keysDown.set(id, body)
      }
    }
  }

  function resetHeldState(): void {
    s.holder = 'agent'
    s.pendingControl = false
    forgetInput()
  }

  function enqueueInput(body: BrowserInputPayload, notifyConflict = true): Promise<BrowserInputResult | null> {
    const key = s.key
    if (!key || !s.open) return Promise.resolve(null)
    if (!s.abortQueue) s.abortQueue = new AbortController()
    const { signal } = s.abortQueue
    const full = { session: sessionOf(key), ...body }
    const nth = ++s.queued
    const task = s.queueTail.then(async (): Promise<BrowserInputResult | null> => {
      if (signal.aborted || s.key !== key) return null
      if (nth <= s.skipTo && !letsGo(body) && body.type !== 'take') return null
      const wasDown = isDown(body)
      if (!noteSent(body)) return null
      // Allocate sequence when this serialized step fires; on refusal reset so later calls retry cleanly.
      const order = `${s.orderClient}:${++s.orderSeq}`
      const res = await api.sendInput(key, full, { signal, order })
      if (!signal.aborted) noteAnswer(body, res, wasDown)
      if (res.ok && !letsGo(body)) s.toldLate = false
      if (!res.ok && !signal.aborted) {
        s.orderClient = newOrderClient()
        s.orderSeq = 0
        if (res.code === 'late') {
          if (!letsGo(body) && body.type !== 'take') skipLate()
          return res
        }
        if (
          body.type !== 'take' &&
          body.type !== 'release' &&
          (res.status === 409 || res.code === 'held_by_other_viewer')
        ) {
          const plainNotHeld =
            res.code === 'not_held' ||
            res.code === 'held_by_other_viewer' ||
            (!res.code && res.error === t()('browser.err.notHeld'))
          const wasHeld = s.holder === 'person'
          resetHeldState()
          if (wasHeld) {
            deps.toast(
              res.code === 'held_by_other_viewer'
                ? t()('browser.err.heldOther')
                : res.error || t()('browser.err.notHeld'),
              true,
            )
            if (!plainNotHeld) connect()
            else changed()
          }
          return res
        }
      }
      if (notifyConflict && !res.ok && !signal.aborted && res.code === 'held_by_other_viewer') {
        resetHeldState()
        deps.toast(t()('browser.err.heldOther'), true)
        changed()
      }
      return res
    })
    s.queueTail = task.then(
      () => {},
      () => {},
    )
    return task
  }

  const keyId = (key: { code: string; key: string }) => key.code || key.key

  function keyUp({ text: _, ...down }: InputOf<'key'>): InputOf<'key'> {
    return { ...down, event: 'up', modifiers: 0 }
  }

  /**
   * Queues a mouse-up. The button may be down on the tab until that is answered: when the tab is left before, the
   * queue is dropped, and releaseTab sends the mouse-up again (#1193).
   */
  function liftButton(button: MouseButton, up: InputOf<'mouse'>, notifyConflict = true): void {
    const held = s.buttonsDown.get(button)
    if (held) Object.assign(held, { up, lifted: true })
    void enqueueInput(up, notifyConflict).then(res => {
      if (!held || s.buttonsDown.get(button) !== held) return
      if (!s.buttonsSent.has(button)) s.buttonsDown.delete(button)
      else if (res) held.lifted = false
    })
  }

  /** The buttons still pressed: the mouse-up of the others is on its way. */
  const pressed = () => [...s.buttonsDown].filter(([, held]) => !held.lifted)

  /**
   * Gives a held tab back: an up for each button and key that is down there or may be, then the release. The extension
   * lifts neither at a release. A second mouse-up does nothing on the page, but a second key-up could (a form that
   * submits on it), so one that went out is not sent again. Settles when all are answered; undefined when the tab was
   * not held. One waits for the other, but not on `pagehide`: the page may be gone before the first answer, so there
   * they all go out at once and the server puts them in order (#1193).
   */
  function releaseTab(tab: BrowserTab | null, key = s.key, away?: 'hidden' | 'pagehide'): Promise<void> | undefined {
    if (!key || !tab || s.holder !== 'person') return undefined
    clearHiddenTimer()
    const bodies: BrowserInputPayload[] = [
      ...[...s.buttonsDown.values()].map(held => held.up),
      ...s.keysSent.values(),
      { profile: tab.profile, tab_id: tab.tab_id, type: 'release' },
    ]
    resetHeldState()
    const session = sessionOf(key)
    if (away === 'pagehide') {
      const client = newOrderClient()
      const sent = bodies.map((body, i) =>
        api.sendInput(key, { session, ...body }, { keepalive: true, order: `${client}:${i + 1}` }),
      )
      return Promise.all(sent).then(() => {})
    }
    return (async () => {
      for (const body of bodies) {
        await api.sendInput(key, { session, ...body }, away && { keepalive: true })
      }
    })()
  }

  function handleStreamEvent(seq: number, ev: BrowserStreamEvent): void {
    if (!s.open || s.streamSeq !== seq) return
    if (ev.type === 'frame') {
      const nextW = ev.viewport_width ?? ev.width
      const nextH = ev.viewport_height ?? ev.height
      const prevW = s.viewportW
      const prevH = s.viewportH
      const prevCW = s.canvasW
      const prevCH = s.canvasH
      const prevConn = s.connState
      const prevErr = s.error
      s.viewportW = nextW
      s.viewportH = nextH
      s.pageScale = ev.page_scale_factor && ev.page_scale_factor > 0 ? ev.page_scale_factor : 1
      s.offsetTop = ev.offset_top !== undefined && Number.isFinite(ev.offset_top) ? ev.offset_top : 0
      fitCanvas()
      s.connState = 'live'
      s.error = ''
      lastFrame = { dataUrl: `data:image/jpeg;base64,${ev.data}` }
      if (!pageHidden) redrawCanvas()
      if (
        prevConn !== s.connState ||
        prevErr !== s.error ||
        prevW !== s.viewportW ||
        prevH !== s.viewportH ||
        prevCW !== s.canvasW ||
        prevCH !== s.canvasH
      ) {
        changed()
      }
      return
    }
    if (ev.type === 'meta') {
      if (s.activeTab) {
        s.activeTab = { ...s.activeTab, url: ev.url, title: ev.title }
        s.tabs = s.tabs.map(tab =>
          tab.profile === s.activeTab?.profile && tab.tab_id === s.activeTab.tab_id
            ? { ...tab, url: ev.url, title: ev.title }
            : tab,
        )
      }
      changed()
      return
    }
    if (ev.type === 'control') {
      s.holder = ev.holder
      s.pendingControl = false
      if (ev.holder !== 'person') forgetInput()
      changed()
      if (ev.holder === 'person') {
        startHiddenTimer()
        queueMicrotask(() => refs.input.current?.focus({ preventScroll: true }))
      } else if (document.activeElement === refs.input.current) {
        refs.input.current?.blur()
      }
      return
    }
    if (ev.type === 'error') {
      s.pendingControl = false
      if (ev.code === 'held_by_other_viewer') {
        resetHeldState()
        deps.toast(t()('browser.err.heldOther'), true)
        changed()
        return
      }
      if (ev.code === 'tab_closed' || ev.code === 'profile_gone') {
        resetHeldState()
        s.connState = 'closed'
        s.error = ev.code === 'profile_gone' ? ev.message || t()('browser.tabClosed') : t()('browser.tabClosed')
        disconnect()
        changed()
        return
      }
      s.error = ev.message || t()('browser.error', { why: ev.code })
      if (s.connState !== 'live') s.connState = 'error'
      changed()
    }
  }

  function connect(): void {
    disconnect()
    const key = s.key
    const tab = s.activeTab
    const token = deps.token()
    if (!key || !tab || !token) {
      if (key && tab && !token) {
        s.connState = 'error'
        s.error = t()('err.net')
        changed()
      }
      return
    }
    // The server takes input by tab: an old stream of this one, still waiting for its release, would get it.
    leaving.get(tabKey(tab))?.()
    const seq = s.streamSeq
    let openedOnce = false
    s.holder = 'agent'
    s.connState = 'connecting'
    s.error = ''
    changed()
    s.stream = api.openStream(key, { profile: tab.profile, tab_id: tab.tab_id, quality: 75 }, token, {
      onOpen() {
        if (s.streamSeq !== seq) return
        if (openedOnce) {
          resetHeldState()
          changed()
        }
        openedOnce = true
      },
      onDrop() {
        if (!s.open || s.streamSeq !== seq) return
        resetHeldState()
        if (s.connState === 'live') s.connState = 'connecting'
        changed()
      },
      onEvent(ev) {
        handleStreamEvent(seq, ev)
      },
      onEnd() {
        if (!s.open || s.streamSeq !== seq) return
        resetHeldState()
        if (s.connState !== 'error') {
          s.connState = 'closed'
          if (!s.error) s.error = t()('browser.tabClosed')
        }
        s.stream = null
        changed()
      },
    })
  }

  async function loadTabs(): Promise<void> {
    const key = s.key
    if (!key) return
    const seq = ++s.loadSeq
    disconnect()
    const token = deps.token()
    if (!token) {
      s.connState = 'error'
      s.error = t()('err.net')
      changed()
      return
    }
    s.connState = 'loading'
    s.error = ''
    changed()
    const res = await api.fetchTabs(key, token)
    if (!s.open || s.key !== key || s.loadSeq !== seq) return
    if (!res.ok) {
      s.tabs = []
      s.activeTab = null
      s.connState = res.status === 404 && !res.far ? 'empty' : 'error'
      s.error = res.error ?? t()('browser.err.unavailable')
      changed()
      return
    }
    if (!res.supported) {
      s.tabs = []
      s.activeTab = null
      s.connState = 'old'
      changed()
      return
    }
    s.tabs = res.tabs
    if (res.tabs.length === 0) {
      s.activeTab = null
      s.connState = 'empty'
      changed()
      return
    }
    const kept = s.activeTab
      ? res.tabs.find(x => x.profile === s.activeTab?.profile && x.tab_id === s.activeTab.tab_id)
      : undefined
    const next = kept ?? res.tabs[0] ?? null
    s.activeTab = next
    s.holder = 'agent'
    connect()
  }

  function open(key: string, fromEl?: Element | null): void {
    if (!deps.browserViewOn() || !it(key)) return
    const switching = s.open && s.key !== key
    if (switching) disconnect(releaseTab(s.activeTab, s.key))
    origin = fromEl ?? (document.activeElement instanceof Element ? document.activeElement : null)
    s.key = key
    s.open = true
    s.closing = false
    s.tabs = []
    s.activeTab = null
    s.holder = 'agent'
    s.pendingControl = false
    s.error = ''
    clearCanvas()
    from = FROM_BELOW
    changed()
    queueMicrotask(() => {
      const win = refs.win.current
      if (win) from = measureFrom(win, origin)
      if (!side) deps.focus().open(origin)
      motion.set(0)
      motion.to(1, { damping: 1, response: 0.34 })
      void loadTabs()
    })
  }

  function close(): void {
    if (!s.open) return
    disconnect(releaseTab(s.activeTab, s.key))
    s.open = false
    s.closing = true
    s.pendingControl = false
    deps.focus().close()
    changed()
    motion.to(0, { damping: 1, response: 0.28 })
  }

  async function takeOver(): Promise<void> {
    const key = s.key
    const tab = s.activeTab
    if (!s.open || !key || !tab || s.pendingControl) return
    if (s.holder === 'person') {
      refs.input.current?.focus({ preventScroll: true })
      return
    }
    if (!deps.canMutate()) {
      deps.toast(t()('browser.readOnly'), true)
      return
    }
    s.pendingControl = true
    changed()
    const res = await enqueueInput({ profile: tab.profile, tab_id: tab.tab_id, type: 'take' }, false)
    if (!res || !s.open || s.key !== key || s.activeTab?.profile !== tab.profile || s.activeTab?.tab_id !== tab.tab_id)
      return
    s.pendingControl = false
    if (res.ok) {
      s.holder = res.holder ?? 'person'
      startHiddenTimer()
      changed()
      refs.input.current?.focus({ preventScroll: true })
      return
    }
    deps.toast(
      res.code === 'held_by_other_viewer'
        ? t()('browser.err.heldOther')
        : (res.error ?? t()('browser.error', { why: String(res.status) })),
      true,
    )
    changed()
  }

  async function handBack(): Promise<void> {
    const key = s.key
    const tab = s.activeTab
    if (!s.open || !key || !tab || s.pendingControl || s.holder !== 'person') return
    s.pendingControl = true
    changed()
    liftAll()
    const res = await enqueueInput({ profile: tab.profile, tab_id: tab.tab_id, type: 'release' }, false)
    if (!res || !s.open || s.key !== key || s.activeTab?.profile !== tab.profile || s.activeTab?.tab_id !== tab.tab_id)
      return
    s.pendingControl = false
    if (res.ok) {
      resetHeldState()
      s.holder = res.holder ?? 'agent'
      changed()
      return
    }
    deps.toast(res.error ?? t()('browser.error', { why: String(res.status) }), true)
    resetHeldState()
    connect()
  }

  function selectTab(profile: string, tabId: number): void {
    if (!s.open) return
    const next = s.tabs.find(x => x.profile === profile && x.tab_id === tabId)
    if (!next || (next.profile === s.activeTab?.profile && next.tab_id === s.activeTab?.tab_id)) return
    disconnect(releaseTab(s.activeTab, s.key))
    s.activeTab = next
    s.holder = 'agent'
    s.pendingControl = false
    s.error = ''
    clearCanvas()
    connect()
  }

  function pointerPoint(clientX: number, clientY: number, clamp = false) {
    const canvas = refs.canvas.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    return pointerToViewport(clientX, clientY, rect, s.viewportW, s.viewportH, {
      pageScale: s.pageScale,
      offsetTop: s.offsetTop,
      clamp,
    })
  }

  function flushMoveQueue(): void {
    if (s.moveScheduled) return
    s.moveScheduled = true
    const nextMove = s.pendingMove
    s.pendingMove = null
    if (!nextMove || !s.open || s.holder !== 'person') {
      s.moveScheduled = false
      return
    }
    void enqueueInput(nextMove).finally(() => {
      s.moveScheduled = false
      if (s.pendingMove && s.open && s.holder === 'person') flushMoveQueue()
    })
  }

  function flushWheelQueue(): void {
    if (s.wheelScheduled) return
    s.wheelScheduled = true
    const nextWheel = s.pendingWheel
    s.pendingWheel = null
    if (!nextWheel || !s.open || s.holder !== 'person') {
      s.wheelScheduled = false
      return
    }
    void enqueueInput({ type: 'wheel', ...nextWheel }).finally(() => {
      s.wheelScheduled = false
      if (s.pendingWheel && s.open && s.holder === 'person') flushWheelQueue()
    })
  }

  function sendKeyEvent(event: 'down' | 'up', e: KeyboardEvent): void {
    const tab = s.activeTab
    if (!tab || s.holder !== 'person') return
    const body: InputOf<'key'> = {
      profile: tab.profile,
      tab_id: tab.tab_id,
      type: 'key',
      event,
      key: e.key,
      code: e.code,
      ...(event === 'down' && e.key === 'Enter' && { text: '\r' }),
      key_code: e.keyCode || 0,
      modifiers: eventModifiers(e),
    }
    if (event === 'down' && !e.repeat) s.keysDown.set(keyId(body), keyUp(body))
    enqueueInput(body)
  }

  function sendText(text: string): void {
    const tab = s.activeTab
    if (!tab || s.holder !== 'person' || !text) return
    enqueueInput({ profile: tab.profile, tab_id: tab.tab_id, type: 'text', text })
  }

  const sideHasFocus = () =>
    side && refs.win.current?.contains(document.activeElement) && document.activeElement !== document.body

  function mount(): () => void {
    const offs: (() => void)[] = []
    const input = refs.input.current

    const onKeydown = (e: KeyboardEvent) => {
      if (!s.open || s.holder !== 'person') return
      // Let IME dead keys and macOS Cmd shortcuts stay with the browser (matching terminal keyStep).
      if (e.isComposing || s.composing || e.key === 'Process' || e.key === 'Dead' || e.metaKey) return
      const own = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : null
      const letter = own ?? /^Key([A-Z])$/.exec(e.code)?.[1]?.toLowerCase()
      if (e.ctrlKey && !e.altKey) {
        if (e.code === 'BracketRight' || e.key === ']') {
          e.preventDefault()
          void handBack()
          return
        }
        // Leave paste shortcuts to the browser so the paste event fires and sends text via input.
        if (letter === 'v' || e.key === 'Insert' || e.key === 'Shift') return
      }
      if (e.shiftKey && e.key === 'Insert') return
      // AltGr types characters (Ctrl+Alt on Windows); leave it to the browser so text input fires.
      if (
        e.getModifierState?.('AltGraph') ||
        (e.ctrlKey && e.altKey && e.key.length === 1 && e.key.toLowerCase() !== letter && !/\p{L}/u.test(e.key))
      )
        return
      const modCombo = e.ctrlKey || e.altKey
      if (modCombo || SPECIAL_KEYS.has(e.key)) {
        e.preventDefault()
        // Lifted on the tab while the person held on (skipLate): it is down there again at the next press.
        if (e.repeat && !s.keysDown.has(e.code || e.key)) return
        sendKeyEvent('down', e)
      }
    }

    const onKeyup = (e: KeyboardEvent) => {
      if (!s.open || s.holder !== 'person') return
      const id = e.code || e.key
      if (s.keysDown.has(id)) {
        s.keysDown.delete(id)
        e.preventDefault()
        sendKeyEvent('up', e)
      }
    }

    const onCompositionStart = () => {
      s.composing = true
    }

    const onCompositionEnd = (e: CompositionEvent) => {
      s.composing = false
      if (e.data) sendText(e.data)
      if (input) input.value = ''
    }

    const onInput = (e: Event) => {
      if (!s.open || s.holder !== 'person' || s.composing) return
      const ie = e as InputEvent
      if (ie.isComposing) return
      const text = ie.data ?? input?.value ?? ''
      if (input) input.value = ''
      if (text) sendText(text)
    }

    const onPaste = (e: ClipboardEvent) => {
      if (!s.open || s.holder !== 'person') return
      const text = e.clipboardData?.getData('text/plain')
      if (text) {
        e.preventDefault()
        sendText(text)
      }
    }

    const onWindowKey = (e: KeyboardEvent) => {
      if (!s.open) return
      if (
        s.holder === 'person' &&
        e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.code === 'BracketRight' || e.key === ']')
      ) {
        e.preventDefault()
        e.stopPropagation()
        void handBack()
        return
      }
      if (
        s.holder === 'agent' &&
        e.key === 'Escape' &&
        (!side || sideHasFocus() || !isEditableOutsideViewer(document.activeElement, input))
      ) {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }

    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      input?.addEventListener(type, fn)
      offs.push(() => input?.removeEventListener(type, fn))
    }
    on('keydown', onKeydown)
    on('keyup', onKeyup)
    on('compositionstart', onCompositionStart)
    on('compositionend', onCompositionEnd)
    on('input', onInput)
    on('paste', onPaste)

    const onVisibility = () => {
      pageHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      if (pageHidden) {
        startHiddenTimer()
        return
      }
      clearHiddenTimer()
      if (s.open) redrawCanvas()
    }

    const onPagehide = () => {
      clearHiddenTimer()
      if (s.open && s.holder === 'person') {
        void releaseTab(s.activeTab, s.key, 'pagehide')
      }
    }

    const resize =
      refs.stage.current && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (!s.open) return
            const prevW = s.canvasW
            const prevH = s.canvasH
            fitCanvas()
            if (s.canvasW !== prevW || s.canvasH !== prevH) {
              redrawCanvas()
              changed()
            }
          })
        : null
    if (refs.stage.current) resize?.observe(refs.stage.current)

    addEventListener('keydown', onWindowKey, true)
    addEventListener('pagehide', onPagehide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      for (const off of offs) off()
      resize?.disconnect()
      removeEventListener('keydown', onWindowKey, true)
      removeEventListener('pagehide', onPagehide)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }

  return {
    view,
    openNow,
    refs,
    open,
    close,
    isOpen: () => s.open,
    setSide(next) {
      if (side === next) return
      side = next
      if (!s.open) return
      if (side) deps.focus().close()
      else deps.focus().open(origin)
      fitCanvas()
      redrawCanvas()
      changed()
    },
    blocksBoardKeys: () => s.open && (!side || deps.focus().isTop() || !!sideHasFocus()),
    mount,
    boardChanged() {
      if (!s.open) return
      const item = it()
      if (!item && s.connState !== 'gone') {
        disconnect(releaseTab(s.activeTab, s.key))
        s.connState = 'gone'
      } else if (item && s.connState === 'gone') {
        void loadTabs()
      }
      changed()
    },
    selectTab,
    takeOver,
    handBack,
    retry() {
      if (!s.open) return
      if (s.activeTab && (s.connState === 'closed' || s.connState === 'error')) connect()
      else void loadTabs()
    },
    clickClose: close,
    focusInput() {
      if (s.open && s.holder === 'person') refs.input.current?.focus({ preventScroll: true })
    },
    redrawCanvas,
    onPointerDown(e) {
      if (!s.open || s.holder !== 'person' || !s.activeTab) return
      const button = mouseButtonName(e.button)
      const pt = pointerPoint(e.clientX, e.clientY)
      if (!button || !pt) return
      e.preventDefault?.()
      if (typeof e.pointerId === 'number') {
        try {
          e.currentTarget?.setPointerCapture?.(e.pointerId)
        } catch {}
      }
      refs.input.current?.focus({ preventScroll: true })
      const now = Date.now()
      let clickCount: number
      if (e.detail && e.detail > 0) {
        clickCount = Math.min(3, e.detail)
      } else {
        const repeat =
          now - s.lastClick.at <= 500 &&
          s.lastClick.button === button &&
          Math.hypot(pt.x - s.lastClick.x, pt.y - s.lastClick.y) <= 8
        clickCount = repeat ? Math.min(3, s.lastClick.count + 1) : 1
      }
      s.lastClick = { at: now, x: pt.x, y: pt.y, button, count: clickCount }
      const down: InputOf<'mouse'> = {
        profile: s.activeTab.profile,
        tab_id: s.activeTab.tab_id,
        type: 'mouse',
        event: 'down',
        x: pt.x,
        y: pt.y,
        button,
        click_count: clickCount,
        modifiers: eventModifiers(e),
      }
      s.buttonsDown.set(button, {
        up: { ...down, event: 'up', modifiers: 0 },
        ...(e.pointerId !== undefined && { pointerId: e.pointerId }),
      })
      s.pendingMove = null
      enqueueInput(down)
    },
    onPointerUp(e) {
      if (!s.open || s.holder !== 'person' || !s.activeTab) return
      const button = mouseButtonName(e.button)
      const pt = pointerPoint(e.clientX, e.clientY, true)
      if (typeof e.pointerId === 'number') {
        try {
          e.currentTarget?.releasePointerCapture?.(e.pointerId)
        } catch {}
      }
      if (!button || !pt) return
      const tracked = s.buttonsDown.get(button)
      const clickCount = e.detail && e.detail > 0 ? Math.min(3, e.detail) : (tracked?.up.click_count ?? 1)
      s.pendingMove = null
      liftButton(button, {
        profile: s.activeTab.profile,
        tab_id: s.activeTab.tab_id,
        type: 'mouse',
        event: 'up',
        x: pt.x,
        y: pt.y,
        button,
        click_count: clickCount,
        modifiers: eventModifiers(e),
      })
    },
    onPointerCancel(e) {
      if (!s.open || s.holder !== 'person' || !s.activeTab) return
      for (const [button, held] of pressed()) {
        if (e.pointerId !== undefined && held.pointerId !== undefined && held.pointerId !== e.pointerId) continue
        liftButton(button, held.up)
      }
    },
    onPointerMove(e) {
      if (!s.open || s.holder !== 'person' || !s.activeTab) return
      const pt = pointerPoint(e.clientX, e.clientY, pressed().length > 0)
      if (!pt) return
      s.pendingMove = {
        profile: s.activeTab.profile,
        tab_id: s.activeTab.tab_id,
        type: 'mouse',
        event: 'move',
        x: pt.x,
        y: pt.y,
        button: 'none',
        click_count: 0,
        modifiers: eventModifiers(e),
      }
      flushMoveQueue()
    },
    onWheel(e) {
      if (!s.open || s.holder !== 'person' || !s.activeTab) return
      const pt = pointerPoint(e.clientX, e.clientY)
      if (!pt) return
      e.preventDefault?.()
      const factor = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? s.viewportH : 1
      const dx = Math.round(e.deltaX * factor)
      const dy = Math.round(e.deltaY * factor)
      const mods = eventModifiers(e)
      const sameTarget =
        s.pendingWheel && s.pendingWheel.profile === s.activeTab.profile && s.pendingWheel.tab_id === s.activeTab.tab_id
      s.pendingWheel =
        sameTarget && s.pendingWheel
          ? {
              profile: s.activeTab.profile,
              tab_id: s.activeTab.tab_id,
              x: pt.x,
              y: pt.y,
              delta_x: s.pendingWheel.delta_x + dx,
              delta_y: s.pendingWheel.delta_y + dy,
              modifiers: mods,
            }
          : {
              profile: s.activeTab.profile,
              tab_id: s.activeTab.tab_id,
              x: pt.x,
              y: pt.y,
              delta_x: dx,
              delta_y: dy,
              modifiers: mods,
            }
      flushWheelQueue()
    },
    stop() {
      motion.stop()
      disconnect(releaseTab(s.activeTab, s.key))
    },
  }
}

export interface BrowserViewUI {
  open: boolean
  isOpen(): boolean
  openBrowser(key: string, from?: Element | null): void
  close(): void
  engine: BrowserViewEngine
}

export function useBrowserView(): BrowserViewUI {
  const t = useT()
  const board = useBoardContext()
  const latest = useLatest({ t, board })
  const [refs] = useState<BrowserViewRefs>(() => ({
    layer: createRef(),
    win: createRef(),
    scrim: createRef(),
    stage: createRef(),
    canvas: createRef(),
    input: createRef(),
  }))
  const focus = useModalFocus(refs.layer, refs.win)
  const focusRef = useLatest(focus)
  const [engine] = useState(() => {
    const page = () => latest.current
    return browserViewEngine({
      refs,
      focus: () => focusRef.current,
      api: browserApi(() => page().t),
      t: () => page().t,
      toast: (text, error) => page().board.toast(text, error),
      canMutate: () => page().board.canMutate,
      item: key => page().board.data?.items.find(i => i.key === key),
      token: () => page().board.data?.fsToken ?? null,
      coarse: () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
      browserViewOn: () => page().board.data?.browserView !== false,
    })
  })

  useEffect(() => {
    const unmount = engine.mount()
    return () => {
      unmount()
      engine.stop()
    }
  }, [engine])

  useEffect(() => {
    void board.data
    void board.canMutate
    engine.boardChanged()
  }, [engine, board.data, board.canMutate])

  const open = useStore(engine.openNow)
  return {
    open,
    isOpen: engine.isOpen,
    openBrowser(key, from) {
      const data = latest.current.board.data
      if (data?.browserView === false || !data?.items.some(i => i.key === key)) return
      engine.open(key, from ?? null)
    },
    close: engine.close,
    engine,
  }
}
