// What the old toolbar's setup, backup and wake notes, its presence switch and its usage pill said
// (the header of #651 replaced them), on today's Status button (components/StatusControl.tsx) and in
// the popover it opens (components/LimitsPop.tsx): each warning counted, in its own words, and where
// a press on it goes; presence with detection's offer and a call by hand, and what a press sends.
// The usage of each profile is in limits-profiles.test.tsx, Gemini's in limits-agy.test.tsx.
import { afterEach, expect, test } from 'bun:test'
import { createRef, type ReactElement } from 'react'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { PresenceView } from '../../src/core/presence.ts'
import { LimitsPop, type LimitsPopProps } from '../../web/src/components/LimitsPop.tsx'
import { Toolbar } from '../../web/src/components/Toolbar.tsx'
import type { SetupNoteState } from '../../web/src/hooks/useSetupNote.ts'
import type { Board } from '../../web/src/state/BoardProvider.tsx'
import type { BoardAction } from '../../web/src/state/board-ui.ts'
import { board, payload, renderInBoard } from './support/board.tsx'
import { type FakeElement, FakeWorld } from './support/fake-dom.ts'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'
import { byId, type Element, findAll, hasClass, type Node } from './support/markup.ts'
import { first } from './support/react-commit.ts'
import { type Host, hostElements, listenLikeReact } from './support/react-events.ts'

const NOW = Date.now()
const anchor = createRef<HTMLButtonElement>()
const textOf = (n: Node): string => (n.kind === 'text' ? n.text : n.children.map(textOf).join(''))
const classed = (nodes: Node[], name: string): Element[] => findAll(nodes, el => hasClass(el, name))

const setup = (fields: Partial<SetupNoteState> = {}): SetupNoteState => ({
  open: false,
  opened: false,
  shown: true,
  hidden: true,
  checks: null,
  loadFailed: false,
  loading: false,
  busy: false,
  summary: { todo: 2, sig: 'hooks:error:x|key:warn:y' },
  copied: new Set(),
  noteRef: createRef(),
  popRef: createRef(),
  toggle() {},
  close() {},
  recheck() {},
  hide() {},
  copy() {},
  ...fields,
})

/** Setup, the backup and wake all with something wrong. */
const WRONG: Partial<BoardPayload> = {
  backup: { last: null, problem: { kind: 'failing', target: 'server' } },
  wake: { on: true, state: 'crashed', since: null, asleep: 0, port: 12421, downSince: NOW - 120_000 },
}

const context = (data: Partial<BoardPayload>, over: Partial<Board> = {}): Board =>
  board({ data: payload(data), now: NOW, ui: { limitsOpen: true }, ...over })
/** The Status button, as the toolbar draws it. */
const button = (data: Partial<BoardPayload>, note?: SetupNoteState, lang = 'en'): Element =>
  byId(
    renderInBoard(
      <Toolbar limitsAnchor={anchor} onWake={() => {}} {...(note && { setup: note })} />,
      context(data),
      lang,
    ),
    'limits',
  )
/** Its popover, open. */
const popover = (data: Partial<BoardPayload>, props: Partial<LimitsPopProps> = {}, lang = 'en'): Node[] =>
  renderInBoard(<LimitsPop anchor={anchor} unified onWake={() => {}} {...props} />, context(data), lang)

/** `node` live in a fake DOM with React's handlers on it (as test/web/wake-panel.test.tsx). */
function live(node: ReactElement, value: Board) {
  let hosts: Host[] = []
  function Probe() {
    hosts = hostElements(node)
    return null
  }
  renderInBoard(<Probe />, value)
  const world = new FakeWorld({ viewport: { w: 1600, h: 1000 } })
  const el = world.mount(first(renderInBoard(node, value)))
  listenLikeReact(
    world.wrap(world.body),
    () => el,
    () => hosts,
  )
  /** Presses the button that says `text`, and lets what it sent come back. */
  const press = async (text: string) => {
    const found = [...el.querySelectorAll('button')].find((b: FakeElement) => b.textContent === text)
    if (!found) throw new Error(`no button "${text}"`)
    await world.fire(found, 'click')
    for (let i = 0; i < 4; i++) await world.flush()
  }
  return { press }
}

/** Draws on a phone's page: the server marks it (models/remote-page.ts). */
function onPhone<T>(draw: () => T): T {
  const doc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { hasAttribute: (name: string) => name === 'data-remote' }, querySelector: () => null },
  })
  try {
    return draw()
  } finally {
    if (doc) Object.defineProperty(globalThis, 'document', doc)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

afterEach(restoreFetch)

// ---------------------------------------------------------------- the warnings

test('the warnings: counted on the button, each in its own words in the popover; none, no mark', () => {
  const quiet = button({}, setup({ shown: false }))
  expect(hasClass(quiet, 'alert')).toBe(false)
  expect(classed([quiet], 'status-alert')).toEqual([])
  expect(classed(popover({}, { setup: setup({ shown: false }) }), 'status-pop-alerts')).toEqual([])

  const marked = button(WRONG, setup())
  expect(hasClass(marked, 'alert')).toBe(true)
  const [mark] = classed([marked], 'status-alert')
  expect([mark && textOf(mark), mark?.attrs.get('title')]).toEqual(['3', translator('en')('tb.statusAlerts', { n: 3 })])
  expect(classed(popover(WRONG, { setup: setup() }), 'status-pop-alert').map(textOf)).toEqual([
    'Setup incomplete',
    'Backup: the last one to the server failed',
    'Wake stopped',
  ])
  // Each alone, and in Russian.
  expect(textOf(classed([button({}, setup())], 'status-alert')[0] as Element)).toBe('1')
  const reset = { ...WRONG, backup: { last: null, problem: { kind: 'reset' as const } } }
  expect(classed(popover(reset, { setup: setup() }, 'ru'), 'status-pop-alert').map(textOf)).toEqual([
    'Настроено не всё',
    'Бэкап: в базе меньше, чем в последнем бэкапе',
    'Пробуждение остановлено',
  ])
})

test('a press on a warning closes the popover and opens what puts it right', async () => {
  const opened: string[] = []
  const actions: BoardAction[] = []
  const side = live(
    <LimitsPop
      anchor={anchor}
      unified
      setup={setup({ toggle: () => void opened.push('setup') })}
      onBackup={() => void opened.push('backup')}
      onWake={() => void opened.push('wake')}
    />,
    context(WRONG, { dispatch: a => void actions.push(a) }),
  )
  await side.press('Setup incomplete')
  await side.press('Backup: the last one to the server failed')
  await side.press('Wake stopped')
  expect(opened).toEqual(['setup', 'backup', 'wake'])
  expect(actions).toEqual(Array(3).fill({ type: 'limits', open: false }))
})

test('on a phone: no wake warning, which it cannot act on; the backup’s says in a toast what is wrong', async () => {
  onPhone(() => {
    expect(textOf(classed([button(WRONG)], 'status-alert')[0] as Element)).toBe('1')
    expect(classed(popover(WRONG), 'status-pop-alert').map(textOf)).toEqual([
      'Backup: the last one to the server failed',
    ])
  })
  // Settings → Backup… is not offered there (App.tsx gives no `onBackup`).
  const toasts: [string, boolean | undefined][] = []
  const side = live(
    <LimitsPop anchor={anchor} unified />,
    context(WRONG, { toast: (text, error) => void toasts.push([text, error]) }),
  )
  await side.press('Backup: the last one to the server failed')
  expect(toasts).toEqual([['Backup: the last one to the server failed', true]])
})

// ---------------------------------------------------------------- presence

const presence = (fields: Partial<PresenceView> = {}): Partial<BoardPayload> => ({
  presence: {
    state: 'here',
    since: 1,
    by: 'auto',
    mode: 'auto',
    idleMinutes: 15,
    hint: null,
    detects: true,
    ...fields,
  },
})
/** The popover's presence buttons: their words, and whether each is the state now. */
const states = (nodes: Node[]) =>
  classed(nodes, 'status-seg-btn').map(b => [textOf(b), b.attrs.get('aria-pressed') === 'true'])

test('presence: its state on the button, a switch and detection’s offer in the popover; none while it is off', () => {
  const said = (data: Partial<BoardPayload>, lang = 'en') =>
    classed([button(data, undefined, lang)], 'status-presence').map(textOf)
  expect(said({})).toEqual([])
  expect(states(popover({}))).toEqual([])
  expect(said(presence())).toEqual(['At the computer'])
  expect(said(presence({ state: 'away' }))).toEqual(['Away'])
  expect(said(presence({ state: 'call', calls: true }), 'ru')).toEqual(['На звонке'])

  expect(states(popover(presence()))).toEqual([
    ['Here', true],
    ['Away', false],
  ])
  expect(states(popover(presence({ state: 'away' }), {}, 'ru'))).toEqual([
    ['На месте', false],
    ['Отошёл', true],
  ])
  // "On a call" by hand only where MokuPilot runs (#276).
  expect(states(popover(presence({ calls: true }))).map(s => s[0])).toEqual(['Here', 'Away', 'Call'])

  const offers = (data: Partial<BoardPayload>, lang = 'en') =>
    classed(popover(data, {}, lang), 'status-pop-offer').map(textOf)
  expect(offers(presence())).toEqual([])
  expect(offers(presence({ mode: 'suggest', hint: 'away' }))).toEqual(['Looks like you are away: switch?'])
  expect(offers(presence({ mode: 'suggest', state: 'away', hint: 'here' }), 'ru')).toEqual([
    'Похоже, вы вернулись: переключить?',
  ])
  // It offers what already is: nothing.
  expect(offers(presence({ mode: 'suggest', state: 'away', hint: 'away' }))).toEqual([])
})

test('a press sends the state it names, the offer’s its own; a refusal is said in a toast', async () => {
  const toasts: [string, boolean | undefined][] = []
  const calls = answers(
    [200, { ok: true }],
    [200, { ok: true }],
    [200, { ok: true }],
    [409, { ok: false, error: 'off' }],
  )
  const side = live(
    <LimitsPop anchor={anchor} unified />,
    context(presence({ mode: 'suggest', hint: 'away', calls: true }), {
      toast: (text, error) => void toasts.push([text, error]),
    }),
  )
  await side.press('Away')
  await side.press('Call')
  await side.press('Looks like you are away: switch?')
  expect(toasts).toEqual([])
  await side.press('Here')
  expect(toasts).toEqual([['off', true]])
  expect(sent(calls).map(([url, , , body]) => [url, body])).toEqual([
    ['/api/presence', { state: 'away', from: 'web' }],
    ['/api/presence', { state: 'call', from: 'web' }],
    ['/api/presence', { state: 'away', from: 'web' }],
    ['/api/presence', { state: 'here', from: 'web' }],
  ])
})
