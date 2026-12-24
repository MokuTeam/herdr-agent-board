// The suitcase off the top of the cupboard (#1495): a parcel in old newspaper for each day. The twine comes
// off with a pull, the paper in pieces, each torn by the hand that has it; or a click, or Enter. What was
// in it stays to be looked at again, with the front page it came in.
import { winterOf } from '../../../../src/core/winter.ts'
import { MAX_HOW, type MadeThing, madeAs } from '../../../../src/core/winter-tree.ts'
import { type PointerSample, velocityOf } from '../../models/spring.ts'
import { isDone, PARCEL_DAY, parcelId, parcelsOpen } from '../../models/tree.ts'
import { button, make, toySprite } from './dom.ts'
import type { Say, Task, TaskHost } from './host.ts'
import { rags } from './rags.ts'

const COUSIN = 'cousin'
const LETTER = 'letter'
/** The postcard that is a telegram. */
const WIRE = 6

/**
 * What is in each: a decoration, a postcard by its number, and at the end somebody and something else: the
 * frog's cousin, and a sheet of paper.
 */
export const PACKED: readonly (string | number)[] = [
  'mandarin',
  'cat',
  'candy',
  'globe',
  'receipt',
  1,
  'mitten',
  'house',
  'walnut',
  'sparkler',
  2,
  'nutcracker',
  'radio',
  3,
  'icicle',
  'astronaut',
  'mitten-2',
  4,
  'button',
  'hedgehog',
  5,
  6,
  COUSIN,
  LETTER,
]

/** What a parcel gives: a postcard hangs nowhere, and neither do these two. */
export const givenBy = (n: number): string[] => {
  const what = PACKED[n]
  return typeof what === 'string' && what !== COUSIN && what !== LETTER ? [what] : []
}

/** The day a parcel is from, as it is said: "22 December". */
export function parcelDate(n: number, lang: string): string {
  const day = new Date(Number(winterOf(Date.now())), 11, 14 + PARCEL_DAY + n)
  return new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long' }).format(day)
}

/** The next one that is still wrapped, after `n` and then from the start; -1: none. */
export function nextParcel(host: Pick<TaskHost, 'tree'>, n = -1): number {
  const open = parcelsOpen(Date.now())
  const wrapped = Array.from({ length: open }, (_, i) => (n + 1 + i) % open)
  return wrapped.find(i => !isDone(host.tree(), parcelId(i))) ?? -1
}

const lines = (text: string): (Node | string)[] =>
  text.split('\n').flatMap((line, i) => (i ? [document.createElement('br'), line] : [line]))

/** The thing itself, as it lies there. */
function thing(host: TaskHost, n: number, small = false): HTMLElement {
  const { t } = host
  const what = PACKED[n]
  if (what === COUSIN) return make('div', 'cousin', { 'aria-hidden': 'true' }, {}, host.frog())
  if (what === LETTER) return small ? make('span', 'letter-small', { 'aria-hidden': 'true' }) : letter(host)
  if (typeof what === 'string') return toySprite(what)
  if (small) return make('span', 'post-small', { 'aria-hidden': 'true' })
  if (what === WIRE)
    return make(
      'div',
      'post wire',
      {},
      {},
      make('b', '', {}, {}, t('tree.wire')),
      make('p', '', {}, {}, ...lines(t(`tree.post.${what}`))),
    )
  return make(
    'div',
    'post',
    {},
    {},
    make('p', 'post-text', {}, {}, ...lines(t(`tree.post.${what}`)), make('em', '', {}, {}, t('tree.post.by'))),
    make(
      'div',
      'post-to',
      {},
      {},
      make('i', 'post-stamp', { 'aria-hidden': 'true' }, {}, host.frog()),
      make('p', '', {}, {}, ...lines(t('tree.post.to'))),
    ),
  )
}

/** A letter somebody was called away from, and the sealed one it was to replace. */
let draft = ''
let draftOf: MadeThing | undefined

/** To oneself, a year from now: a sheet, a pencil, and an envelope that this board opens in December. */
function letter(host: TaskHost): HTMLElement {
  const { t } = host
  const holder = make('div', 'letter')
  const written = () => madeAs(host.tree(), LETTER).at(-1)
  function sealed(): void {
    const again = button(t('tree.letter.again'), 'button', () => write(written()))
    holder.replaceChildren(
      make('div', 'letter-envelope', { role: 'status' }, {}, make('b', '', {}, {}, t('tree.letter.sealed')), make('i')),
      again,
    )
  }
  function write(sealedOne?: MadeThing): void {
    if (!draft) draftOf = sealedOne
    const old = draftOf
    const sheet = make('textarea', '', {
      rows: '6',
      maxlength: String(MAX_HOW),
      'aria-label': t('tree.letter.write'),
      placeholder: t('tree.letter.hint'),
    })
    sheet.value = draft || (old?.how ?? '')
    sheet.addEventListener('input', () => {
      draft = sheet.value
    })
    const seal = button(t('tree.letter.seal'), 'button primary', () => {
      const how = sheet.value.trim()
      if (!how) return sheet.focus()
      host.change({ op: 'tree-made', id: old?.id ?? LETTER, how, over: old?.how ?? '' })
      draft = ''
      sealed()
      holder.querySelector('button')?.focus({ preventScroll: true })
    })
    holder.replaceChildren(sheet, seal)
  }
  if (written()) sealed()
  else write()
  return holder
}

/** Last winter's letter, as it was sealed then. */
export function mail(host: TaskHost): Task {
  const { t, room } = host
  const text = host.letter()
  room.replaceChildren(
    make(
      'div',
      'tree-mail',
      {},
      {},
      make('p', 'tree-reply', {}, {}, t('tree.mail.do')),
      make('div', 'letter-open', {}, {}, make('p', '', {}, {}, ...lines(text))),
      button(t('tree.toTree'), 'button primary', host.leave),
    ),
  )
  host.done()
  return { destroy() {} }
}

/** The suitcase: what is still wrapped lies in it, what is not is pinned to its lid. */
export function suitcase(host: TaskHost, open: (n: number) => void): Task {
  const { t, room } = host
  const all = Array.from({ length: parcelsOpen(Date.now()) }, (_, n) => n)
  const wrapped = all.filter(n => !isDone(host.tree(), parcelId(n)))
  const reply = make('p', 'tree-reply', { role: 'status' })
  const idle = !wrapped.length ? 'tree.case.empty' : 'tree.case.do'
  const rest = () => {
    reply.textContent = t(idle)
  }
  rest()
  const one = (n: number, inside: boolean): HTMLElement => {
    const date = parcelDate(n, host.lang)
    const feel = () => {
      reply.textContent = t(`tree.day.${PARCEL_DAY + n}.${inside ? 'feel' : 'head'}`)
    }
    const name = t(inside ? 'tree.parcel' : 'tree.parcel.open', { date })
    return make(
      'button',
      inside ? 'case-parcel' : 'case-pinned',
      // Not two of them lie the same way.
      {
        type: 'button',
        'aria-label': name,
        title: date,
        style: `--turn: ${((n * 47) % 23) - 11}deg; --size: ${0.88 + ((n * 7) % 5) * 0.05}`,
      },
      { click: () => open(n), pointerenter: feel, focus: feel, pointerleave: rest, blur: rest },
      inside
        ? make('span', `parcel-tied${PACKED[n] === COUSIN ? ' alive' : ''}`, { 'aria-hidden': 'true' })
        : thing(host, n, true),
    )
  }
  const later = all.length < PACKED.length ? 'tree.case.later' : 'tree.case.last'
  room.replaceChildren(
    make(
      'div',
      'tree-case',
      {},
      {},
      make(
        'div',
        'case',
        {},
        {},
        make('div', 'case-lid', {}, {}, ...all.filter(n => !wrapped.includes(n)).map(n => one(n, false))),
        make('div', 'case-in', {}, {}, ...wrapped.map(n => one(n, true))),
      ),
      reply,
      make('p', 'tree-later', {}, {}, t(later)),
    ),
  )
  requestAnimationFrame(() => {
    const first = room.querySelector<HTMLElement>('.case-parcel, .case-pinned')
    // Only what the keys are on is told at once, and with a mouse nothing is touched yet.
    if (first?.isConnected && !room.contains(document.activeElement)) first.focus({ preventScroll: true })
    rest()
  })
  return { destroy() {} }
}

/** So far a piece of paper is pulled before it gives, px, and what is left of the way until then. */
const GIVES = 46
const STIFF = 0.42
/** With so few pieces left the rest comes off by itself. */
const ENOUGH = 2
const GRAVITY = 2600

interface Piece {
  el: HTMLElement
  /** From where it was, px, and how fast it goes. */
  x: number
  y: number
  vx: number
  vy: number
  turn: number
  spin: number
  /** Where the hand has it; null: on its own. */
  to: { x: number; y: number } | null
  off: boolean
  /** With reduced motion it goes where it is. */
  fades: boolean
}

/** One parcel: tied, wrapped, open. */
export function parcel(host: TaskHost, n: number, back: () => void): Task {
  const { t, room } = host
  const day = `tree.day.${PARCEL_DAY + n}`
  const seen = isDone(host.tree(), parcelId(n))
  let frame = 0
  let last = 0
  let open = false
  let held: { id: number; piece: Piece; x: number; y: number; moved: boolean; trail: PointerSample[] } | null = null

  const inside = make('div', 'parcel-inside', {}, {}, thing(host, n))
  const wrap = make('div', `parcel${PACKED[n] === COUSIN ? ' alive' : ''}`, {}, {}, inside)
  const feel = make('p', 'parcel-feel', {}, {}, t(`${day}.feel`))
  const tear = button(t('tree.tear'), 'button', () => next())
  const foot = make('div', 'parcel-foot', {}, {}, make('p', 'tree-reply', {}, {}, t('tree.tear.do')), tear)
  const table = make('div', 'tree-parcel', {}, {}, feel, wrap, foot)
  room.replaceChildren(table)

  const piece = (el: HTMLElement): Piece => {
    const made: Piece = { el, x: 0, y: 0, vx: 0, vy: 0, turn: 0, spin: 0, to: null, off: false, fades: false }
    el.addEventListener('pointerdown', e => grab(e, made))
    return made
  }
  // From the bottom up: the newspaper, and the twine over all of it.
  const paper = seen ? [] : rags(9).map(shape => piece(make('div', 'rag', {}, {}, make('i', '', { style: shape }))))
  const twine = seen ? null : piece(make('div', 'twine'))
  wrap.append(...paper.map(p => p.el))
  if (twine) wrap.append(twine.el)

  const left = () => paper.filter(p => !p.off)
  const free = (p: Piece) => p === twine || !twine || twine.off

  function wake(): void {
    if (frame) return
    last = performance.now()
    frame = requestAnimationFrame(step)
  }

  function step(now: number): void {
    const dt = Math.min(0.034, (now - last) / 1000)
    last = now
    let busy = false
    for (const p of twine ? [twine, ...paper] : paper) {
      if (!p.el.isConnected || p.fades) continue
      if (p.to) {
        // On the paper it gives way a little; off it, it is in the hand.
        const k = p.off ? 1 : STIFF
        const by = 1 - Math.exp(-dt * 38)
        p.x += (p.to.x * k - p.x) * by
        p.y += (p.to.y * k - p.y) * by
        p.turn += ((p.off ? p.to.x * 0.05 : p.to.x * 0.03) - p.turn) * by
        busy = true
      } else if (p.off) {
        p.vy += GRAVITY * dt
        p.vx *= 1 - 1.6 * dt
        p.x += p.vx * dt
        p.y += p.vy * dt
        p.turn += p.spin * dt
        if (p.y > 1400) p.el.remove()
        else busy = true
      } else if (Math.hypot(p.x, p.y) > 0.3 || Math.hypot(p.vx, p.vy) > 4) {
        // Let go too early: back it goes, and rustles once.
        p.vx += (-p.x * 420 - p.vx * 30) * dt
        p.vy += (-p.y * 420 - p.vy * 30) * dt
        p.x += p.vx * dt
        p.y += p.vy * dt
        p.turn *= 1 - Math.min(1, dt * 16)
        busy = true
      } else p.x = p.y = p.vx = p.vy = p.turn = 0
      p.el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) rotate(${p.turn.toFixed(2)}deg)`
    }
    frame = busy ? requestAnimationFrame(step) : 0
  }

  function grab(e: PointerEvent, p: Piece): void {
    if (e.button || held || p.off || !free(p)) return
    e.preventDefault()
    p.el.setPointerCapture(e.pointerId)
    held = { id: e.pointerId, piece: p, x: e.clientX, y: e.clientY, moved: false, trail: [] }
    p.to = { x: 0, y: 0 }
    p.el.classList.add('held')
    wake()
  }

  const move = (e: PointerEvent) => {
    if (e.pointerId !== held?.id) return
    const { piece: p, x, y, trail } = held
    p.to = { x: e.clientX - x, y: e.clientY - y }
    trail.push({ x: e.clientX, y: e.clientY, t: performance.now() })
    if (trail.length > 6) trail.shift()
    const far = Math.hypot(p.to.x, p.to.y)
    if (far > 6) held.moved = true
    if (far > GIVES && !p.off) rip(p)
  }
  const up = (e: PointerEvent) => {
    if (e.pointerId !== held?.id) return
    const { piece: p, moved, trail } = held
    held = null
    p.to = null
    p.el.classList.remove('held')
    if (!moved) flick(p)
    else if (p.off && host.still()) fade(p)
    else if (p.off) {
      const v = velocityOf([...trail, { x: e.clientX, y: e.clientY, t: performance.now() }])
      p.vx = v.x
      p.vy = v.y
      p.spin = v.x * 0.12
    }
    settle()
    wake()
  }
  room.addEventListener('pointermove', move)
  room.addEventListener('pointerup', up)
  room.addEventListener('pointercancel', up)

  /** It is off, and in the hand or falling. */
  function rip(p: Piece): void {
    p.off = true
    p.el.classList.add('off')
    if (p === twine) wrap.classList.add('untied')
  }

  function fade(p: Piece): void {
    p.fades = true
    p.el.classList.add('fades')
    p.el.addEventListener('transitionend', () => p.el.remove(), { once: true })
  }

  /** Off without a hand on it: up a little and away. */
  function flick(p: Piece): void {
    if (p.off) return
    rip(p)
    if (host.still()) {
      fade(p)
      return
    }
    const side = Math.random() < 0.5 ? -1 : 1
    p.vx = side * (120 + Math.random() * 260)
    p.vy = -420 - Math.random() * 260
    p.spin = side * (60 + Math.random() * 200)
    wake()
  }

  function next(): void {
    const p = twine && !twine.off ? twine : left()[0]
    if (p) flick(p)
    settle()
  }

  function settle(): void {
    if (open || (twine && !twine.off) || left().length > ENOUGH || held) return
    for (const p of left()) flick(p)
    reveal(host.done())
  }

  /** What it was, the page it came in, and the ways on. */
  function reveal(won: readonly string[]): void {
    open = true
    const what = PACKED[n]
    const post = typeof what === 'number'
    const stays = post || !givenBy(n).length
    const ways: HTMLElement[] = [button(t('tree.case.back'), 'button', back)]
    if (host.next) ways.push(button(t('tree.case.next'), 'button', host.next))
    if (!post && what !== LETTER) ways.push(button(t('tree.toTree'), 'button primary', host.leave))
    ways.at(-1)?.classList.add('primary')
    table.classList.add('open')
    feel.replaceWith(
      make(
        'h4',
        'parcel-name',
        {},
        {},
        t(post ? (what === WIRE ? 'tree.wire.name' : 'tree.post.name') : `tree.toy.${what}`),
      ),
    )
    foot.replaceChildren(
      ...(stays || won.length
        ? [
            make(
              'p',
              'tree-won',
              { role: 'status' },
              {},
              post ? t('tree.post.kept') : stays ? t(`tree.${what}.kept`) : wonLine(t, won),
            ),
          ]
        : []),
      make('div', 'tree-ways', {}, {}, ...ways),
    )
    table.append(front(t, day, parcelDate(n, host.lang)))
    requestAnimationFrame(() => ways.at(-1)?.focus({ preventScroll: true }))
  }

  if (seen) reveal([])
  else requestAnimationFrame(() => tear.focus({ preventScroll: true }))

  return {
    destroy() {
      cancelAnimationFrame(frame)
      room.removeEventListener('pointermove', move)
      room.removeEventListener('pointerup', up)
      room.removeEventListener('pointercancel', up)
    },
  }
}

const wonLine = (t: Say, won: readonly string[]) =>
  t('tree.won', { toys: won.map(id => t(`tree.toy.${id}`)).join(', ') })

/** The front page of the old newspaper it was wrapped in. */
const front = (t: Say, day: string, date: string): HTMLElement =>
  make(
    'div',
    'front',
    {},
    {},
    make('b', '', {}, {}, t('tree.paper')),
    make('small', '', {}, {}, make('span', '', {}, {}, date), make('span', '', {}, {}, t('tree.paper.price'))),
    make('strong', '', {}, {}, t(`${day}.head`)),
    make('p', '', {}, {}, t(`${day}.sub`)),
  )
