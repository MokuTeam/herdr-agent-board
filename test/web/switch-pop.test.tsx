// The window that moves a session to the other agent (#1119, components/fork/SwitchPop.tsx) as it
// draws: a dialog named by its title and told by what a move does; the profile only for a Claude Code
// target with two profiles or more; the model; the trust box on; what will not travel; the move's
// answer line by line, a refusal as an alert, with "Move anyway" only for agy's view.
import { expect, test } from 'bun:test'
import { createRef } from 'react'
import { translator } from '../../src/core/i18n/translator.ts'
import { SwitchPop } from '../../web/src/components/fork/SwitchPop.tsx'
import { type Switcher, switchTo } from '../../web/src/hooks/useSwitch.ts'
import { movesIntoClosed } from '../../web/src/models/profiles.ts'
import { switchOutcome } from '../../web/src/models/switch.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { byId, type Element, findAll, type Node } from './support/markup.ts'

const NAME = 'Счёт 50% x'
const value = board({ data: payload({ items: [item({ key: 'k1', name: NAME, agent: 'claude', session: 'k1' })] }) })

const switcher = (fields: Partial<Switcher> = {}): Switcher => ({
  view: { id: 1, key: 'k1', name: NAME, to: 'agy', profiles: [] },
  open: true,
  hidden: false,
  busy: false,
  outcome: null,
  popRef: createRef(),
  show() {},
  close() {},
  submit: async () => {},
  giveUp: async () => {},
  armGiveUp() {},
  gaveUp: () => false,
  isOpen: () => true,
  ...fields,
})

const text = (nodes: Node[]): string => nodes.map(n => (n.kind === 'text' ? n.text : text(n.children))).join('')
const all = (nodes: Node[], match: (el: Element) => boolean) => findAll(nodes, match)
const named = (nodes: Node[], name: string) => all(nodes, el => el.attrs.get('name') === name)[0]
const buttons = (nodes: Node[]) => all(nodes, el => el.tag === 'button').map(b => text([b]).trim())
const outcome = (fields: Partial<NonNullable<Switcher['outcome']>>) => ({
  ok: false,
  kept: false,
  allowCut: false,
  lost: false,
  lines: [],
  ...fields,
})
const submitOf = (nodes: Node[]) => all(nodes, el => el.attrs.get('type') === 'submit')[0]

test('a dialog named by its title and told by what the move does: the model, trust on, what will not travel', () => {
  const nodes = renderInBoard(<SwitchPop switcher={switcher()} />, value)
  const pop = byId(nodes, 'switch-pop')
  expect([pop.attrs.get('role'), pop.attrs.get('aria-labelledby'), pop.attrs.get('aria-describedby')]).toEqual([
    'dialog',
    'switch-title',
    'switch-about',
  ])
  expect(pop.attrs.get('tabindex')).toBe('-1')
  expect(text([byId(nodes, 'switch-title')])).toBe(`Switch “${NAME}” to agy`)
  expect(text([byId(nodes, 'switch-about')]).length).toBeGreaterThan(0)
  // No profile to pick for agy; the model as typed, its placeholder the agent's default.
  expect(named(nodes, 'profile')).toBeUndefined()
  expect(named(nodes, 'model')?.attrs.get('value')).toBe('')
  const trust = named(nodes, 'trust')
  expect([trust?.attrs.get('type'), trust?.attrs.has('checked')]).toEqual(['checkbox', true])
  expect(trust?.attrs.get('aria-describedby')).toBe('switch-trust-note')
  expect(text(nodes)).toContain(translator('en')('switch.travel'))
  expect(text(nodes)).toContain('Answers Yes if agy asks whether to trust the session’s own folder or its repository')
  expect(buttons(nodes)).toEqual(['Cancel', 'Switch to agy'])
  // In Russian too.
  const ru = renderInBoard(<SwitchPop switcher={switcher()} />, value, 'ru')
  expect(text([byId(ru, 'switch-title')])).toBe(`Перенести «${NAME}» в agy`)
  // Closed: nothing in it.
  const closed = renderInBoard(<SwitchPop switcher={switcher({ view: null, hidden: true })} />, value)
  expect(all(closed, el => el.tag === 'form')).toEqual([])
  expect(byId(closed, 'switch-pop').attrs.has('hidden')).toBe(true)
})

test('a sleeper (#1129): the window says the move does not wake it, and where the target starts', () => {
  const en = translator('en')
  const view = { id: 1, key: 'k1', name: NAME, to: 'agy', asleep: true, profiles: [] } as const
  const asleep = renderInBoard(<SwitchPop switcher={switcher({ view: { ...view, profiles: [] } })} />, value)
  expect(text([byId(asleep, 'switch-about')])).toBe(
    `${en('switch.about', { target: 'agy' })} ${en('switch.aboutAsleep', { target: 'agy' })}`,
  )
  const awake = renderInBoard(<SwitchPop switcher={switcher()} />, value)
  expect(text([byId(awake, 'switch-about')])).toBe(en('switch.about', { target: 'agy' }))
})

test('to Claude Code: the profile to pick when two or more are shown, the service’s pick first', () => {
  const profiles = [
    { id: 'default', title: 'Personal' },
    { id: 'work', title: 'Work 50%' },
  ]
  const nodes = renderInBoard(
    <SwitchPop switcher={switcher({ view: { id: 2, key: 'k1', name: NAME, to: 'claude', profiles } })} />,
    value,
  )
  expect(text([byId(nodes, 'switch-title')])).toBe(`Switch “${NAME}” to Claude Code`)
  const options = all(nodes, el => el.tag === 'option')
  expect(options.map(o => [o.attrs.get('value'), text([o])])).toEqual([
    ['', 'Its last one in Claude Code, else the default'],
    ['default', 'Personal'],
    ['work', 'Work 50%'],
  ])
  expect(buttons(nodes).at(-1)).toBe('Switch to Claude Code')
})

test('while it moves: Switch waits, and the window says the move goes on without it', () => {
  const nodes = renderInBoard(<SwitchPop switcher={switcher({ busy: true })} />, value)
  const start = all(nodes, el => el.attrs.get('type') === 'submit')[0]
  expect([start?.attrs.has('disabled'), start?.attrs.get('aria-busy')]).toEqual([true, 'true'])
  const status = all(nodes, el => el.attrs.get('role') === 'status')
  expect(text(status)).toContain('It goes on if you close this window or reload the page')
})

test('a refusal as the move words it, line by line, as an alert; agy’s view refused: Move anyway, saying plainly what it costs', () => {
  const refused = renderInBoard(
    <SwitchPop switcher={switcher({ outcome: outcome({ lines: ['Refused: “x” is mid-turn', 'Wait for it'] }) })} />,
    value,
  )
  const alert = all(refused, el => el.attrs.get('role') === 'alert')
  expect(alert.length).toBe(1)
  // The live region wraps the list, which keeps its own list semantics (review point 8).
  expect([alert[0]?.tag, all(alert, el => el.tag === 'ul')[0]?.attrs.has('role')]).toEqual(['div', false])
  expect(all(alert, el => el.tag === 'li').map(li => text([li]))).toEqual(['Refused: “x” is mid-turn', 'Wait for it'])
  expect(buttons(refused)).toEqual(['Cancel', 'Switch to agy'])
  expect(submitOf(refused)?.attrs.has('disabled')).toBe(false)
  const cut = renderInBoard(
    <SwitchPop switcher={switcher({ outcome: outcome({ allowCut: true, lines: ['Refused: too big for agy'] }) })} />,
    value,
  )
  expect(buttons(cut)).toEqual(['Cancel', 'Move anyway', 'Switch to agy'])
  expect(text(cut)).toContain('If you move it anyway, agy’s model will not see the start of the conversation.')
  // Kept as it is: its lines, as an alert too; Switch gray (the card offers Give up), Close in place of Cancel.
  const kept = renderInBoard(
    <SwitchPop
      switcher={switcher({ outcome: outcome({ kept: true, lines: ['Kept as it is', 'board switch k1 --give-up'] }) })}
    />,
    value,
  )
  expect(text(all(kept, el => el.attrs.get('role') === 'alert'))).toBe('Kept as it isboard switch k1 --give-up')
  expect([buttons(kept), submitOf(kept)?.attrs.has('disabled')]).toEqual([['Close', 'Switch to agy'], true])
})

test('no answer came back: said so, the move may still run and its card shows how it ends; nothing to try again', () => {
  const nodes = renderInBoard(
    <SwitchPop switcher={switcher({ outcome: outcome({ lost: true, lines: ['Not connected: Failed to fetch'] }) })} />,
    value,
  )
  const alert = all(nodes, el => el.attrs.get('role') === 'alert')
  expect(text(alert)).toBe(
    'The board’s answer did not come back (the connection dropped, or something on the way answered in its place). The move may still be running: the card shows how it ends.Not connected: Failed to fetch',
  )
  expect([buttons(nodes), submitOf(nodes)?.attrs.has('disabled')]).toEqual([['Close', 'Switch to agy'], true])
})

test('moved: its lines as a status, Close in place of Cancel, no Switch', () => {
  const nodes = renderInBoard(
    <SwitchPop
      switcher={switcher({ outcome: outcome({ ok: true, lines: ['Moved to agy', 'Not carried: 2 images'] }) })}
    />,
    value,
  )
  const status = all(nodes, el => el.attrs.get('role') === 'status')
  expect(all(status, el => el.tag === 'li').map(li => text([li]))).toEqual(['Moved to agy', 'Not carried: 2 images'])
  expect(all(nodes, el => el.attrs.get('role') === 'alert')).toEqual([])
  expect(buttons(nodes)).toEqual(['Close'])
})

test('what the route is asked, and how its answer reads (hooks/useSwitch.ts, models/switch.ts)', () => {
  expect([switchTo('agy', 'work'), switchTo('claude', ''), switchTo('claude', 'Тест 50%')]).toEqual([
    'agy',
    'claude',
    'claude:Тест 50%',
  ])
  expect(switchOutcome({ ok: true, text: 'Moved\n\nNot carried: x\n' })).toEqual({
    ok: true,
    kept: false,
    allowCut: false,
    lost: false,
    lines: ['Moved', 'Not carried: x'],
  })
  expect(switchOutcome({ ok: false, error: 'Refused: big', allowCut: true })).toEqual({
    ok: false,
    kept: false,
    allowCut: true,
    lost: false,
    lines: ['Refused: big'],
  })
  // No answer of the board's (hooks/useSessionActions.ts act, api/client.ts answerLost): only that.
  expect(switchOutcome({ ok: false, lost: true, kept: true, error: 'Not connected: x' })).toEqual({
    ok: false,
    kept: false,
    allowCut: false,
    lost: true,
    lines: ['Not connected: x'],
  })
  expect(switchOutcome({ ok: false, kept: true, error: 'open' })).toMatchObject({ kept: true, lines: ['open'] })
  // An answer with no words: no lines, never a throw.
  expect(switchOutcome({ ok: false, error: 5 }).lines).toEqual([])
})

test('#1642 a move into a closed profile says the conversation goes there whole', () => {
  const profiles = [{ id: 'shut', title: 'Sub', closed: true }]
  const moving = board({ data: payload({ items: [item({ key: 'k1', profile: 'default' })], profiles } as never) })
  const view = { id: 1, key: 'k1', name: NAME, to: 'claude' as const, profiles }
  // Nothing picked yet: no warning.
  const pop = renderInBoard(<SwitchPop switcher={switcher({ view })} />, moving)
  expect(text(pop)).not.toContain('closed profile')
  expect(movesIntoClosed(profiles as never, 'shut', 'default')?.title).toBe('Sub')
  // Its own profile, one that is open, or none picked: nothing to warn of.
  expect(movesIntoClosed(profiles as never, 'shut', 'shut')).toBeUndefined()
  expect(movesIntoClosed(profiles as never, 'default', 'work')).toBeUndefined()
  expect(movesIntoClosed(profiles as never, '', 'work')).toBeUndefined()
})
