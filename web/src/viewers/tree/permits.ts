// Permissions (#1415): the frog is to hang one carrot and asks before every step of it. Whatever is
// answered, she gets there; what "don't ask again" was worth is told at the end.
import { riddlesOpen, TOYS } from '../../models/tree.ts'
import { button, make, sprite } from './dom.ts'
import { ending } from './end.ts'
import { type Task, type TaskHost, timers } from './host.ts'

type Choice = 1 | 2 | 3

interface Question {
  title: string
  tool: string
  what: string
  ask: string
  options: [string, string, string]
}

/** She minds being kept waiting only a little, ms. */
const PATIENCE = 14_000
const MODES = 4

export function permits(host: TaskHost): Task {
  const { t, room } = host
  const wait = timers()
  const pause = (ms: number) => new Promise<void>(done => wait.after(host.still() ? Math.min(ms, 500) : ms, done))
  let onKey: ((e: KeyboardEvent) => boolean) | null = null
  /** The last key was an Esc. */
  let escaped = false
  let mode = 0
  let asked = 0
  let wishes = 0
  let rules: string[] = []

  // ---------------------------------------------------------------- the scene

  const frog = make('div', 'climb-frog', {}, {}, host.frog())
  const carrot = sprite(TOYS.carrot?.cell ?? 0, 'climb-carrot')
  const scene = make('div', 'tree-climb', { 'aria-hidden': 'true', 'data-rung': '0' })
  for (const [name, className] of [
    ['tree-big.webp', 'climb-tree'],
    ['tree-stick.webp', 'climb-stick'],
    ['tree-ladder.webp', 'climb-ladder'],
  ] as const)
    scene.append(make('img', className, { src: host.asset(name), alt: '', draggable: 'false' }))
  frog.append(carrot)
  scene.append(frog, sprite(TOYS.carrot?.cell ?? 0, 'climb-hung'))

  const log = make('div', 'climb-log', { role: 'log' })
  const talk = make(
    'div',
    'climb-talk',
    {},
    {
      pointerdown() {
        escaped = false
      },
    },
  )
  room.append(make('div', 'tree-permits', {}, {}, scene, make('div', 'climb-term', {}, {}, log, talk)))

  /** A step that is over, as a line of what was called and what came of it. */
  function wrote(tool: string, line: string): void {
    log.append(make('p', '', {}, {}, make('b', '', {}, {}, tool), make('span', '', {}, {}, line)))
    log.scrollTop = log.scrollHeight
  }

  // ---------------------------------------------------------------- asking

  function footer(redraw: () => void): HTMLElement {
    const turn = () => {
      mode = (mode + 1) % MODES
      redraw()
    }
    const el = button('', 'climb-mode', turn)
    el.append(t(`tree.p.mode.${mode}`), make('kbd', '', {}, {}, t('tree.p.mode.key')))
    return el
  }

  /** Her words in the mode she is in. */
  function inMode(what: string): string {
    if (mode === 1) return t('tree.p.polite', { what: what.charAt(0).toLowerCase() + what.slice(1) })
    return mode === 2 ? t('tree.p.silent') : what
  }

  function ask(q: Question): Promise<Choice> {
    asked++
    let at = 0
    let answered = false
    let waited = false
    return new Promise(done => {
      const pick = (n: number) => {
        if (answered) return
        answered = true
        at = n
        draw()
        onKey = null
        // Long enough to see what was chosen.
        wait.after(host.still() ? 0 : 130, () => done((n + 1) as Choice))
      }
      let options: HTMLButtonElement[] = []
      const mark = (n: number) => {
        if (answered) return
        at = n
        for (const [i, o] of options.entries()) {
          if (i === n) o.dataset.at = '1'
          else delete o.dataset.at
          if (o.firstElementChild) o.firstElementChild.textContent = i === n ? '❯' : ''
        }
      }
      const draw = () => {
        // Whoever is on another button, the mode's or one of the window's, stays there.
        const held = document.activeElement
        const onMode = !!held?.matches('.climb-mode')
        const elsewhere = !!held?.matches('button') && !talk.contains(held) && !held.closest('[hidden]')
        options = q.options.map((label, n) => {
          const el = button('', 'climb-option', () => pick(n))
          el.append(make('span', '', { 'aria-hidden': 'true' }, {}, n === at ? '❯' : ''), `${n + 1}. ${label}`)
          if (n === at) el.dataset.at = '1'
          el.addEventListener('focus', () => mark(n))
          // The mark and the focus are one thing, or Enter would take another one than is marked.
          el.addEventListener('pointerenter', () =>
            talk.contains(document.activeElement) ? el.focus({ preventScroll: true }) : mark(n),
          )
          return el
        })
        talk.replaceChildren(
          make(
            'div',
            'climb-dialog',
            { role: 'group', 'aria-label': q.title },
            {},
            make('h4', '', {}, {}, q.title),
            make('code', '', {}, {}, q.tool),
            make('p', '', {}, {}, inMode(q.what)),
            waited && make('p', 'climb-waited', {}, {}, t('tree.p.wait')),
            make('p', 'climb-ask', {}, {}, q.ask),
            ...options,
          ),
          make('div', 'climb-foot', {}, {}, make('span', '', {}, {}, t('tree.p.keys')), footer(draw)),
        )
        if (elsewhere) return
        const mine = onMode ? talk.querySelector<HTMLElement>('.climb-mode') : options[at]
        mine?.focus({ preventScroll: true })
      }
      // Enter is the browser's: it presses what has the focus, here and on the window's own buttons.
      onKey = e => {
        if (e.key === 'Tab' && e.shiftKey && document.activeElement?.matches('.climb-option, .climb-mode')) {
          mode = (mode + 1) % MODES
          draw()
        } else if (e.key === '1' || e.key === '2' || e.key === '3') pick(Number(e.key) - 1)
        else if (e.key === 'Escape') pick(2)
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          options[(at + (e.key === 'ArrowDown' ? 1 : 2)) % 3]?.focus({ preventScroll: true })
        } else return false
        return true
      }
      draw()
      wait.after(PATIENCE, () => {
        if (answered) return
        waited = true
        draw()
      })
    })
  }

  /** "No, and tell the frog what to do differently." */
  function differently(): Promise<string> {
    return new Promise(done => {
      const input = make('input', 'tree-answer', {
        type: 'text',
        placeholder: t('tree.p.how'),
        'aria-label': t('tree.p.how'),
        autocomplete: 'off',
        maxlength: '80',
      })
      const say = (text: string) => {
        onKey = null
        done(text.trim())
      }
      const form = make(
        'form',
        'climb-dialog climb-how',
        {},
        {
          submit(e) {
            e.preventDefault()
            say(input.value)
          },
        },
        make('h4', '', {}, {}, t('tree.p.how')),
        make(
          'div',
          'tree-ask',
          {},
          {},
          input,
          make('button', 'button primary', { type: 'submit' }, {}, t('tree.p.send')),
        ),
      )
      talk.replaceChildren(form)
      input.focus({ preventScroll: true })
      onKey = e => {
        if (e.key !== 'Escape') return false
        say('')
        return true
      }
    })
  }

  async function busy(text: string, ms: number): Promise<void> {
    talk.replaceChildren(make('p', 'climb-busy', {}, {}, make('span', 'tree-mark', {}, {}, '❄'), text))
    await pause(ms)
  }

  /** One step of hers: asked for, talked over if need be, and done in the end. */
  async function step(id: string, own: Partial<Question> & { after3?: string } = {}): Promise<Choice> {
    const tool = own.tool ?? t(`tree.p.tool.${id}`)
    let what = own.what ?? t(`tree.p.${id}.what`)
    for (;;) {
      const choice = await ask({
        title: own.title ?? t('tree.p.title'),
        tool,
        what,
        ask: own.ask ?? t('tree.p.ask'),
        options: own.options ?? [t('tree.p.1'), t(`tree.p.${id}.2`), t('tree.p.3')],
      })
      if (choice === 3 && !own.after3) {
        const text = await differently()
        wishes++
        if (wishes < 3) {
          what = text ? (wishes === 1 ? t('tree.p.how.1', { text }) : t('tree.p.how.2')) : t('tree.p.how.none')
          continue
        }
        wrote(tool, t('tree.p.how.3'))
        return 3
      }
      if (choice === 2) rules.push(id)
      const line = choice === 3 ? own.after3 : t(`tree.p.${id}.after${choice === 2 && id !== 'sure' ? 2 : 1}`)
      wrote(tool, line ?? '')
      return choice
    }
  }

  const rung = (n: number) => {
    scene.dataset.rung = String(n)
  }

  async function play(): Promise<void> {
    asked = 0
    wishes = 0
    rules = []
    log.replaceChildren(
      make('p', 'climb-order', {}, {}, `❯ ${t('tree.p.order')}`),
      make('p', '', {}, {}, t('tree.p.order.reply')),
    )
    delete scene.dataset.summary
    delete scene.dataset.hung
    rung(0)

    const first = await step('rung1')
    rung(1)
    await busy(t('tree.p.busy.1'), 900)
    await step('rung2', first === 1 ? { what: t('tree.p.rung2.what1') } : {})
    rung(2)
    await busy(t('tree.p.busy.2'), 900)
    await step('cd')
    await busy(t('tree.p.busy.3'), 800)
    await step('rung3')
    rung(3)
    await busy(t('tree.p.busy.4'), 1100)
    await step('branch')
    rung(4)
    await busy(t('tree.p.busy.2'), 800)
    await summary()
    await step('reread')
    delete scene.dataset.summary
    await busy(t('tree.p.busy.1'), 900)
    await step('carrot')
    scene.dataset.hung = '1'
    await pause(900)
    if ((await step('down')) !== 1)
      await step('sure', {
        options: [t('tree.p.sure.1'), t('tree.p.sure.2'), t('tree.p.sure.3')],
        after3: t('tree.p.sure.after3'),
      })
    rung(0)
    await busy(t('tree.p.busy.1'), 700)
    const kept = rules.filter(id => id !== 'sure')
    const list = make('div', 'climb-rules', {}, {}, make('small', '', {}, {}, t('tree.p.rules')))
    for (const id of kept.length ? kept : ['none']) list.append(make('code', '', {}, {}, t(`tree.p.rule.${id}`)))
    const won = host.done()
    talk.replaceChildren(
      ending(host, { title: t('tree.p.end', { n: asked }), won, extra: list, again: () => void play() }),
    )
    log.scrollTop = log.scrollHeight
  }

  /** The big one. All three answers end in the same stick. */
  async function summary(): Promise<void> {
    const tool = t('tree.p.tool.big')
    const choice = await ask({
      title: t('tree.p.big.title'),
      tool,
      what: t('tree.p.big.what', { n: riddlesOpen(Date.now()) }),
      ask: t('tree.p.big.ask'),
      options: [t('tree.p.big.1'), t('tree.p.big.2'), t('tree.p.big.3')],
    })
    if (choice === 2) await busy(t('tree.p.big.full'), 2600)
    else if (choice === 3) await busy(t('tree.p.big.never'), 1700)
    scene.dataset.summary = '1'
    await busy(t('tree.p.big.busy'), 1500)
    wrote(tool, t('tree.p.big.done'))
    await pause(700)
  }

  void play()
  return {
    key(e) {
      // Esc says no, as one is used to. Twice in a row it means it: the window takes that one, and leaves.
      const again = escaped && e.key === 'Escape'
      escaped = e.key === 'Escape'
      return again ? false : (onKey?.(e) ?? false)
    },
    destroy() {
      onKey = null
      wait.clear()
    },
  }
}
