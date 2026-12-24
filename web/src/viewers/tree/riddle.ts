// A riddle from the frog (#1415): answered in one's own words, typos and all. A wrong answer gets a
// line, the third one a hint and, for who has had enough of guessing, four answers to pick from.
import { choices, judge, RIDDLES } from '../../models/riddles.ts'
import { button, make } from './dom.ts'
import { ending } from './end.ts'
import type { Task, TaskHost } from './host.ts'

const WRONG = 6

export function riddle(host: TaskHost, toy: string): Task {
  const { t, room } = host
  const about = RIDDLES.find(r => r.toy === toy)
  if (!about) return { destroy() {} }
  const key = (name: string) => `tree.r.${toy}.${name}`
  let tries = 0
  // Another line each time, and another order for each riddle.
  let line = RIDDLES.indexOf(about)

  const input = make('input', 'tree-answer', {
    type: 'text',
    placeholder: t('tree.r.answer'),
    'aria-label': t('tree.r.answer'),
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    maxlength: '60',
  })
  const reply = make('p', 'tree-reply', { role: 'status' })
  const picks = make('div', 'tree-picks', { hidden: '' })
  const form = make(
    'form',
    'tree-ask',
    {},
    {
      submit(e) {
        e.preventDefault()
        answer(input.value)
      },
    },
    input,
    make('button', 'button primary', { type: 'submit' }, {}, t('tree.r.send')),
  )
  const card = make('div', 'tree-card', {}, {}, make('p', 'tree-q', {}, {}, t(key('q'))), form, picks, reply)
  room.append(
    make('div', 'tree-riddle', {}, {}, make('div', 'tree-asker', { 'aria-hidden': 'true' }, {}, host.frog()), card),
  )
  if (window.matchMedia?.('(hover: hover)').matches) input.focus({ preventScroll: true })

  function answer(text: string): void {
    const verdict = about ? judge(about, text) : 'wrong'
    if (verdict === 'right') {
      const won = host.done()
      card.replaceChildren(ending(host, { title: t(key('yes')), won }))
      room.dataset.right = '1'
      return
    }
    if (verdict !== 'empty') tries++
    const said =
      verdict === 'empty'
        ? t('tree.r.empty')
        : verdict === 'near'
          ? t(key('near'))
          : t(`tree.r.wrong.${(line++ % WRONG) + 1}`)
    reply.replaceChildren(said)
    // The same words again must be told again.
    reply.animate?.([{ transform: 'translateX(-5px)' }, { transform: 'translateX(4px)' }, { transform: 'none' }], {
      duration: host.still() ? 0 : 220,
    })
    if (tries >= 3) {
      reply.append(make('b', '', {}, {}, t('tree.r.hint', { hint: t(key('hint')) })))
      if (picks.hidden && about) {
        picks.hidden = false
        picks.append(
          ...choices(about).map(id => button(t(`tree.r.${id}.pick`), 'button', () => answer(t(`tree.r.${id}.pick`)))),
        )
      }
    }
    input.select()
  }

  return {
    destroy() {
      delete room.dataset.right
    },
  }
}
