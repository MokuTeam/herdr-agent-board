// The frog's log (#1495): what was found around the tree, in her words, with the day and the hour. It says
// nothing of what is still to be found.
import type { Tree } from '../../../../src/core/winter-tree.ts'
import { GREW } from '../../models/tree-size.ts'
import { make } from './dom.ts'
import type { Task, TaskHost } from './host.ts'

/** How a find is called among what is done. */
export const FOUND = 'egg-'
/** All that is in her log: the finds, and every time the tree has grown. */
export const logged = ({ done }: Tree): Tree['done'] =>
  done.filter(d => d.id.startsWith(FOUND) || d.id.startsWith(GREW))

export function log(host: TaskHost): Task {
  const { t, room } = host
  const when = new Intl.DateTimeFormat(host.lang, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
  const entries = logged(host.tree()).sort((a, b) => a.at - b.at)
  room.replaceChildren(
    make(
      'div',
      'tree-log-book',
      {},
      {},
      make('p', 'log-motto', {}, {}, t('tree.log.do')),
      make(
        'ol',
        '',
        {},
        {},
        ...entries.map(({ id, at }) => {
          const key = `tree.log.${id.startsWith(FOUND) ? id.slice(FOUND.length) : id}`
          const text = t(key)
          return make(
            'li',
            '',
            {},
            {},
            make('time', '', {}, {}, when.format(at)),
            // Found with a newer version of the board, on another device.
            make('p', text === key ? 'strange' : '', {}, {}, text === key ? t('tree.log.other') : text),
          )
        }),
      ),
      make('div', 'tree-asker', { 'aria-hidden': 'true' }, {}, host.frog()),
    ),
  )
  return { destroy() {} }
}
