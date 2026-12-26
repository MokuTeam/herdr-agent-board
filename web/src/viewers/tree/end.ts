// How a task ends: what was said last, what it gave, and the ways on.
import { button, make, toySprite } from './dom.ts'
import type { TaskHost } from './host.ts'

export interface Ending {
  title: string
  note?: string
  /** What is new in the box. */
  won: readonly string[]
  /** Between the words and the buttons. */
  extra?: HTMLElement | undefined
  again?: (() => void) | undefined
}

export function ending(host: TaskHost, { title, note, won, extra, again }: Ending): HTMLElement {
  const { t } = host
  const { next } = host
  const go = button(t('tree.toTree'), 'button primary', host.leave)
  const onward = next && button(t('tree.next'), 'button', next)
  const el = make(
    'div',
    'tree-end',
    { role: 'status' },
    {},
    make('h4', '', {}, {}, title),
    note && make('p', '', {}, {}, note),
    extra,
    won.length > 0 && make('div', 'tree-prizes', {}, {}, ...won.map(id => toySprite(id))),
    won.length > 0 &&
      make('p', 'tree-won', {}, {}, t('tree.won', { toys: won.map(id => t(`tree.toy.${id}`)).join(', ') })),
    make('div', 'tree-ways', {}, {}, again && button(t('tree.again'), 'button', again), onward, go),
  )
  // The way back is under the finger that has just finished, not the one more click.
  requestAnimationFrame(() => go.isConnected && go.focus({ preventScroll: true }))
  return el
}
