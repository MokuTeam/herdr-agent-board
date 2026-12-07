// Pure model for the browser viewer button, canvas viewport geometry, coordinate mapping, and
// control/takeover presentation (#1185). Kept DOM-free so tests exercise it directly.
import type { BrowserTab } from '../../../src/core/browser-view.ts'
import type { Item, Translator } from '../../../src/core/types.ts'

export type BrowserConnState =
  | 'idle'
  | 'loading'
  | 'connecting'
  | 'live'
  | 'closed'
  | 'error'
  | 'empty'
  | 'gone'
  | 'old'

export interface BrowserButtonView {
  show: boolean
  active: boolean
  count: number
  label: string
  title: string
}

export function browserButton(
  item: Pick<Item, 'browser'> | null | undefined,
  data: { browserView?: boolean | undefined } | null | undefined,
  t: Translator,
): BrowserButtonView {
  const count = item?.browser?.count ?? 0
  const show = data?.browserView !== false && count > 0
  const active = show && item?.browser?.holder === 'person'
  const title = active ? t('browser.hintHeld') : count > 1 ? t('browser.hintTabs', { n: count }) : t('browser.hint')
  return { show, active, count, label: t('browser.open'), title }
}

export interface FittedFrame {
  width: number
  height: number
  scale: number
}

/** Fit a frame (`frameW` x `frameH`) inside (`boxW` x `boxH`), preserving aspect ratio without upscaling unless tiny. */
export function scaleFrameToViewport(frameW: number, frameH: number, boxW: number, boxH: number): FittedFrame {
  if (frameW <= 0 || frameH <= 0 || boxW <= 0 || boxH <= 0) return { width: 0, height: 0, scale: 1 }
  const scale = Math.min(boxW / frameW, boxH / frameH)
  return {
    width: Math.max(1, Math.round(frameW * scale)),
    height: Math.max(1, Math.round(frameH * scale)),
    scale,
  }
}

export interface ViewportPoint {
  x: number
  y: number
}

/** Map client coordinates on the canvas bounding rect to integer CSS viewport coordinates. */
export function pointerToViewport(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  viewportW: number,
  viewportH: number,
  opts?: { pageScale?: number; offsetTop?: number; clamp?: boolean },
): ViewportPoint | null {
  if (rect.width <= 0 || rect.height <= 0 || viewportW <= 0 || viewportH <= 0) return null
  let rx = (clientX - rect.left) / rect.width
  let ry = (clientY - rect.top) / rect.height
  if (!opts?.clamp && (rx < 0 || rx > 1 || ry < 0 || ry > 1)) return null
  rx = Math.min(1, Math.max(0, rx))
  ry = Math.min(1, Math.max(0, ry))
  const scale = opts?.pageScale && Number.isFinite(opts.pageScale) && opts.pageScale > 0 ? opts.pageScale : 1
  const offsetTop = opts?.offsetTop && Number.isFinite(opts.offsetTop) ? opts.offsetTop : 0
  return {
    x: Math.min(viewportW - 1, Math.max(0, Math.round((rx * (viewportW - 1)) / scale))),
    y: Math.min(viewportH - 1, Math.max(0, Math.round((ry * (viewportH - 1) - offsetTop) / scale))),
  }
}

/** Modifier bitmask matching MokuTab viewer contract (1=Alt, 2=Ctrl, 4=Meta, 8=Shift). */
export function eventModifiers(e: {
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)
}

export function mouseButtonName(button: number): 'left' | 'middle' | 'right' | null {
  if (button === 0) return 'left'
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return null
}

/** Concise label for the multi-tab picker; appends profile only when multiple profiles exist. */
export function tabLabel(tab: Pick<BrowserTab, 'profile' | 'title' | 'url'>, multiProfile: boolean): string {
  const base = tab.title.trim() || tab.url
  return multiProfile ? `${tab.profile}: ${base}` : base
}

/** Text for the control pill and status bar. */
export function browserControlStatus(
  holder: 'agent' | 'person',
  connState: BrowserConnState,
  error: string,
  opts: { mobile?: boolean; readOnly?: boolean; pendingControl?: boolean },
  t: Translator,
): { badge: string; badgeHeld: boolean; foot: string; overlay: string; canRetry: boolean } {
  const badgeHeld = holder === 'person'
  const badge = badgeHeld ? t('browser.youHaveInput') : t('browser.agentHasInput')
  let foot = ''
  if (opts.pendingControl) foot = t('browser.waitingControl')
  else if (badgeHeld) foot = opts.mobile ? t('browser.holdingMobile') : t('browser.holding')
  else if (opts.readOnly) foot = t('browser.readOnly')
  else foot = t('browser.viewing')

  let overlay = ''
  let canRetry = false
  if (connState === 'loading') overlay = t('browser.loading')
  else if (connState === 'connecting') overlay = t('browser.connecting')
  else if (connState === 'empty') {
    overlay = t('browser.empty')
    canRetry = true
  } else if (connState === 'old') overlay = t('browser.err.oldBridge')
  else if (connState === 'gone') overlay = t('browser.gone')
  else if (connState === 'closed') {
    overlay = error || t('browser.tabClosed')
    canRetry = true
  } else if (connState === 'error') {
    overlay = error || t('browser.err.unavailable')
    canRetry = true
  }

  return { badge, badgeHeld, foot, overlay, canRetry }
}
