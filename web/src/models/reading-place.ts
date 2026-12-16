// What the reader is looking at in the conversation, held while turns come in above it: the first
// part of the thread in sight that is still there after the draw is put back where it was. By its
// foot: a run of calls can get earlier ones at its head. The browser's own scroll anchoring is not
// enough: Safari has none, and Chrome's does nothing at the very top, where older turns come in.

/** The parts of the conversation, without the lines for what is not read yet. */
const PARTS = '.thread > :not([data-older])'

/** Holds the place in the scroll box `box`; the function returned puts it back once the draw is done. */
export function holdPlace(box: HTMLElement): () => void {
  const { top, bottom } = box.getBoundingClientRect()
  const seen: { el: Element; foot: number }[] = []
  for (const el of box.querySelectorAll(PARTS)) {
    const r = el.getBoundingClientRect()
    if (r.top >= bottom) break
    if (r.bottom > top) seen.push({ el, foot: r.bottom - top })
  }
  return () => {
    const kept = seen.find(s => s.el.isConnected)
    if (!kept) return
    const foot = kept.el.getBoundingClientRect().bottom - box.getBoundingClientRect().top
    if (foot !== kept.foot) box.scrollTop += foot - kept.foot
  }
}

/**
 * The offset of the gap (data-older, components/sheet/Thread.tsx) to read now: one in sight, or
 * within a screen of it on the side the reader scrolls to (`towards`: up, down or neither). The
 * nearest to the newest turns first; null when none is, or the box is not on the page.
 */
export function gapNear(box: HTMLElement, towards: 'up' | 'down' | null): number | null {
  const screen = box.clientHeight
  if (!screen) return null
  const { top, bottom } = box.getBoundingClientRect()
  const from = towards === 'up' ? top - screen : top
  const to = towards === 'down' ? bottom + screen : bottom
  for (const el of [...box.querySelectorAll<HTMLElement>('[data-older]')].reverse()) {
    const r = el.getBoundingClientRect()
    if (r.bottom > from && r.top < to) return Number(el.dataset.older)
  }
  return null
}
