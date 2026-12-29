import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { type FormQuestion, questionsOf } from '../../src/core/dialogs/question-form.ts'
import {
  type AnswerPick,
  type Dialog,
  onQuestion,
  type PermissionDialog,
  parseDialog,
  publicDialog,
  type QuestionDialog,
  type ReviewDialog,
  resolveAnswers,
  reviewMatches,
  screenIndex,
  tooTall,
  typedOther,
} from '../../src/core/dialogs/questions.ts'
import { drivePermission, driveQuestions } from '../../src/services/answer.ts'
import { FakeAsk } from '../support/fake-ask.ts'

// The dialogs as Claude Code 2.1.354 draws them: the ask-* screens are captures of it. The older
// versions' are in questions.test.ts.
const screen = (name: string): string =>
  readFileSync(new URL(`../support/screens/${name}.txt`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const as =
  <K extends Dialog['kind']>(kind: K) =>
  (name: string): Extract<Dialog, { kind: K }> => {
    const d = parseDialog(screen(name), 'claude')
    expect([name, d?.kind]).toEqual([name, kind])
    return d as Extract<Dialog, { kind: K }>
  }
const question: (name: string) => QuestionDialog = as('question')
const review: (name: string) => ReviewDialog = as('review')
const permission: (name: string) => PermissionDialog = as('permission')

type Raw = { question: string; header: string; multiSelect?: boolean; options: [label: string, description?: string][] }
const form = (...questions: Raw[]): FormQuestion[] => {
  const qs = questionsOf({
    questions: questions.map(q => ({
      ...q,
      options: q.options.map(([label, description]) => ({ label, description })),
    })),
  })
  if (!qs) throw new Error('not a form')
  return qs
}
const picksOf = (qs: FormQuestion[], answers: unknown): AnswerPick[] => {
  const r = resolveAnswers(qs, answers)
  if ('error' in r) throw new Error(r.error)
  return r.picks
}

const COLOR = form({
  question: 'Which color?',
  header: 'Color',
  options: [
    ['Red', 'Pick red.'],
    ['Blue', 'Pick blue.'],
  ],
})
const ORDER = form(
  {
    question: 'Which size?',
    header: 'Size',
    options: [
      ['Small', 'Fits a phone'],
      ['Large', 'Fits a desktop'],
    ],
  },
  {
    question: 'Which toppings?',
    header: 'Toppings',
    multiSelect: true,
    options: [
      ['Cheese', 'Melted on top'],
      ['Olives', 'Black, sliced'],
      ['Basil', 'Fresh leaves'],
    ],
  },
  {
    question: 'Deliver when?',
    header: 'When',
    options: [
      ['Now', 'Right away'],
      ['Later', 'In the evening'],
    ],
  },
)
const PLATFORMS = form({
  question: 'Which platforms should the build target?',
  header: 'Platforms',
  multiSelect: true,
  options: [
    ['Windows', 'x64 installer'],
    ['macOS', 'Universal binary'],
    ['Linux', 'AppImage and deb'],
  ],
})
const PHOTOS = form({
  question:
    'Spring clean-up of the shared photo library (1300 pictures, all of them already in the family album). Cleo asked for a zip of the originals before anything is deleted, but the library is not mounted on this machine and the sync tool hands out one picture at a time. How do we keep a copy?',
  header: 'Photos',
  options: [
    ['Move them to an archive folder (Recommended)'],
    ['Delete them, keep a list'],
    ['A one-off export job for the zip'],
  ],
})
// Two of its headers are the same.
const CLUB = form(
  {
    question:
      'The reminder bot for the book club runs (both calendars look fine, nothing is overdue right now), but its message step has never fired yet. Check it with a test message?',
    header: 'Test message',
    options: [['Yes, send a test message to anna and wait for the answer (Recommended)'], ['Not needed']],
  },
  {
    question: 'Which calendars get the reminders?',
    header: 'Calendars',
    multiSelect: true,
    options: [['The main calendar, every morning at eight'], ['Trips, parties'], ['Birthdays']],
  },
  { question: 'Anything else?', header: 'Test message', options: [['No'], ['Yes: 1. Stop', '2. Later']] },
)
const LONG = Array.from({ length: 20 }, (_, i) => `part ${i + 1} of a long answer that goes on and on`).join(', ')

test('a lone question', () => {
  const d = question('ask-lone')
  expect(d.tabs).toEqual([{ header: 'Color', answered: false }])
  expect(d.question).toBe('Which color?')
  expect(d.options.map(o => o.label)).toEqual(['Red', 'Blue', 'Type something else'])
  expect(d.options[0]?.text).toBe('Red Pick red.')
  expect([d.cursor, d.editing, d.cut, d.next]).toEqual([1, false, false, null])
  expect(typedOther(d)).toBe('')
  expect(screenIndex(d, COLOR)).toBe(0)
  expect(publicDialog(d)).toEqual({ kind: 'question', question: 'Which color?' })
})

test('several questions: the tabs, a multiSelect, the own answer', () => {
  const one = question('ask-tabs-1')
  expect(one.tabs.map(t => t.header)).toEqual(['Size', 'Toppings', 'When'])
  expect(screenIndex(one, ORDER)).toBe(0)
  const two = question('ask-tabs-2-multi')
  expect(two.tabs.map(t => t.answered)).toEqual([true, false, false])
  expect(two.options.map(o => o.checked)).toEqual([false, false, false, false])
  expect(two.next).toEqual({ label: 'Next', cursor: false })
  expect(screenIndex(two, ORDER)).toBe(1)
  const other = question('ask-tabs-3-other')
  expect([other.cursor, other.editing, typedOther(other)]).toEqual([3, true, ''])
  expect(screenIndex(other, ORDER)).toBe(2)
  // Answered with it before: the mark after the text is not part of it.
  expect(typedOther(question('ask-tabs-3-typed'))).toBe('Tomorrow at noon')
})

test('a lone multiSelect question ends on a "Submit" row', () => {
  const d = question('ask-lone-multi')
  expect(screenIndex(d, PLATFORMS)).toBe(0)
  expect(d.options.map(o => o.checked)).toEqual([false, false, true, true])
  expect([d.cursor, d.editing, typedOther(d)]).toEqual([4, true, 'FreeBSD'])
  expect(d.next).toEqual({ label: 'Submit', cursor: false })
})

test('a narrow pane: the tabs and the footer wrap, the mark of the picked option sits inside its label', () => {
  const d = question('ask-picked-narrow')
  expect(d.tabs).toEqual([
    { header: 'Test message', answered: true },
    { header: 'Calendars', answered: false },
    { header: 'Test message', answered: true },
  ])
  expect(screenIndex(d, CLUB)).toBe(0)
})

test('a question whose previews were refused is asked again without, and read as any other', () => {
  const layout = (preview?: string) =>
    questionsOf({
      questions: [
        {
          question: 'Which layout for the settings page?',
          header: 'Layout',
          options: [{ label: 'Sidebar', ...(preview && { preview }) }, { label: 'Tabs' }],
        },
      ],
    }) as FormQuestion[]
  const d = question('ask-no-preview')
  expect(d.preview).toBe(false)
  expect(screenIndex(d, layout())).toBe(0)
  // The refused call itself is never taken for what the screen shows.
  expect(screenIndex(d, layout('| nav | main |'))).toBe(-1)
})

test('a dialog that lost only its rule is whole, a folded one counts the options it hides', () => {
  const long = question('ask-long-typed')
  expect(long.cut).toBe(false)
  expect(screenIndex(long, PHOTOS)).toBe(0)
  expect(typedOther(long)).toBe(
    'Zip only the pictures from this year, about 200 of them, and leave the older ones where they are until cleo is back from the trip in May',
  )
  const rows = (d: QuestionDialog) => d.options.map(o => [o.n, o.checked, !!o.hidden])
  const folded = question('ask-folded')
  expect(rows(folded)).toEqual([
    [1, null, true],
    [2, false, false],
    [3, true, false],
    [4, null, true],
  ])
  expect(folded.cursor).toBe(3)
  const next = question('ask-folded-next')
  expect(rows(next)).toEqual([
    [1, null, true],
    [2, null, true],
    [3, true, false],
    [4, true, false],
  ])
  expect(next.cursor).toBe('next')
  for (const d of [folded, next]) expect(screenIndex(d, ORDER)).toBe(1)
})

test('a dialog cut into its question is never taken for it, and tooTall says why', () => {
  const q = PHOTOS[0] as FormQuestion
  for (const name of ['ask-cut', 'ask-cut-options']) {
    const d = question(name)
    expect(d.cut).toBe(true)
    expect(d.options.map(o => !!o.hidden)).toEqual([false, true, true, true])
    expect(onQuestion(d, q)).toBe(false)
    expect(tooTall(d, q)).toBe(true)
  }
  expect(tooTall(question('ask-cut'), { ...q, question: 'Which pictures go to the archive folder?' })).toBe(false)
})

test('the review lists the answers by header: in the order ticked, quoted with a comma, stacked in a narrow pane', () => {
  const order = review('ask-review')
  expect(screenIndex(order, ORDER)).toBe(3)
  const answers = [
    { options: ['Large'] },
    { options: ['Cheese', 'Basil'], other: '-1 egg' },
    { other: 'Tomorrow at noon' },
  ]
  expect(reviewMatches(order, ORDER, picksOf(ORDER, answers))).toBe(true)
  for (const other of [
    [{ options: ['Small'] }, answers[1], answers[2]],
    [answers[0], { options: ['Cheese', 'Basil'] }, answers[2]],
    [answers[0], { options: ['Cheese', 'Basil', 'Olives'], other: '-1 egg' }, answers[2]],
    [answers[0], answers[1], { other: 'Tomorrow' }],
  ])
    expect(reviewMatches(order, ORDER, picksOf(ORDER, other))).toBe(false)
  const comma = picksOf(CLUB, [
    { options: ['Not needed'] },
    { options: ['Birthdays'], other: LONG },
    { options: ['No'] },
  ])
  expect(reviewMatches(review('ask-review-comma'), CLUB, comma)).toBe(true)
  // Not all of the list on the screen: not these answers, as far as anyone can tell.
  const cut = review('ask-review-cut')
  expect(cut.cut).toBe(true)
  expect(reviewMatches(cut, CLUB, comma)).toBe(false)
  // 30 cells wide: a header and its answer on lines of their own, and one question left out.
  const narrow = review('ask-review-narrow')
  const [yes, , stop] = [{ options: [CLUB[0]?.options[0]?.label] }, null, { options: ['Yes: 1. Stop'] }]
  expect(reviewMatches(narrow, CLUB, picksOf(CLUB, [yes, { options: ['Birthdays'] }, stop]))).toBe(false)
  const all = { ...narrow, listed: (narrow.listed ?? '').replace('Not answered', 'Birthdays') }
  expect(reviewMatches(all, CLUB, picksOf(CLUB, [yes, { options: ['Birthdays'] }, stop]))).toBe(true)
  // Nine lines high: no room for "2. Cancel".
  const small = picksOf(ORDER, [{ options: ['Small'] }, { options: ['Cheese'] }, { options: ['Now'] }])
  expect(reviewMatches(review('ask-review-short'), ORDER, small)).toBe(true)
  // A text that went along with the option is not what was picked.
  const later = picksOf(ORDER, [
    { options: ['Large'] },
    { options: ['Cheese', 'Olives', 'Basil'], other: '-1 egg' },
    { options: ['Later'] },
  ])
  expect(reviewMatches(review('ask-review-note'), ORDER, later)).toBe(false)
})

test('a permission prompt: the command, its options and where the cursor is', () => {
  const bash = permission('ask-permission-bash')
  expect(bash.title).toBe('Bash command')
  expect(bash.body).toEqual(['Run the exact probe command', '', 'touch /tmp/probe && curl -s http://127.0.0.1:9/'])
  expect(bash.prompt).toBe('Do you want to proceed?')
  expect(bash.options.map(o => o.text)).toEqual([
    'Yes',
    "Yes, and don't ask again for touch /tmp/probe and curl -s http://127.0.0.1:9/\ncommands in /work",
    'Yes, and switch to auto mode · auto mode handles these prompts for you',
    'No',
  ])
  expect(bash.cursor).toBe(1)
  expect(publicDialog(bash)).not.toHaveProperty('cut')
  const write = permission('ask-permission-write')
  expect([write.title, write.prompt]).toEqual(['Create file', 'Do you want to create notes.txt?'])
  expect(write.body.at(-1)).toBe('  3 Do you want to stop?'.slice(1))
  // The cursor on another option: the same prompt, though its footer has no "tab to amend" then.
  const text = screen('ask-permission-bash')
  const moved = text.replace(' ❯ 1. Yes', '   1. Yes').replace('   4. No', ' ❯ 4. No').replace(' tab to amend ·', '')
  expect(parseDialog(moved)).toMatchObject({ cursor: 4, fingerprint: bash.fingerprint })
  // Another command is another prompt.
  expect(parseDialog(text.replace('touch /tmp/probe &&', 'touch /tmp/probe* &&'))).not.toMatchObject({
    fingerprint: bash.fingerprint,
  })
  // An old dialog quoted in the conversation above is not what waits now.
  const quoted = `${screen('question-single')}\n${text}`
  expect(parseDialog(quoted)).toMatchObject({ kind: 'permission', fingerprint: bash.fingerprint })
})

test("a background helper's permission prompt, over the line that says the session waits for it", () => {
  const d = permission('ask-permission-helper')
  expect([d.title, d.prompt]).toEqual(['Bash command · from the general-purpose agent', 'Do you want to proceed?'])
  expect(d.body[2]).toBe('│ cd /work/shop;')
  expect(d.options.map(o => o.text)).toEqual(['Yes', 'No'])
  expect(d.cursor).toBe(1)
})

test('a permission prompt taller than its pane says so and offers its refusal alone; with no text left it is not read', () => {
  const text = screen('ask-permission-cut')
  const d = permission('ask-permission-cut')
  expect(d.title).toBe('')
  expect([d.body[0], d.body.at(-1)]).toEqual(['│ line 26', '│ EOF'])
  expect(publicDialog(d)).toMatchObject({ kind: 'permission', cut: true, options: [{ n: 4, label: 'No' }] })
  // The same end under another number of lines above: another prompt.
  expect(parseDialog(text.replace('↑ 31 more', '↑ 32 more'))).not.toMatchObject({ fingerprint: d.fingerprint })
  // The rule alone above the screen: everything shows.
  const bash = screen('ask-permission-bash').split('\n')
  const ruleless = bash.slice(bash.findIndex(l => l.startsWith('───')) + 1).join('\n')
  const whole = parseDialog(ruleless.replace('   4. No\n\n', '   4. No\n ↑ 1 more line\n'))
  expect(whole).toMatchObject({ title: 'Bash command', fingerprint: permission('ask-permission-bash').fingerprint })
  // No rule and no word of lines above: not a prompt that ends the screen.
  expect(parseDialog(ruleless)).toBeNull()
  // Only the question and its options, or not all of the options.
  expect(parseDialog(text.slice(text.indexOf(' Do you want')))).toBeNull()
  expect(parseDialog(text.replace('   3. Yes, and', ' ↓ 3. Yes, and').replace('   4. No\n', ''))).toBeNull()
})

test('a prompt that warns about its command and counts down to its refusal is one prompt all along', () => {
  const text = screen('ask-permission-unattended')
  const d = permission('ask-permission-unattended')
  expect([d.title, d.prompt]).toEqual(['Bash command', 'Do you want to proceed?'])
  expect(d.options.map(o => o.text)).toEqual(['Yes', 'No'])
  const notice =
    '⚠ Claude Code will automatically block this request in 1:49, to avoid holding up an unattended session'
  expect(d.body[2]).toStartWith("│ cd '/work/shop/")
  expect(d.body.slice(-2)).toEqual([
    "│ This command changes folder, so what it may create, change or delete can't be checked before it runs",
    notice,
  ])
  for (const same of [
    text.replace('in 1:49,', 'in 0:07,'),
    text.replace('block this request in 1:49, to', 'block this\n   request in 1:49, to'), // a narrow pane
    text.replace(` ${notice}\n`, ''), // before the countdown came up
  ]) {
    expect(same).not.toBe(text)
    expect(parseDialog(same)).toMatchObject({ kind: 'permission', fingerprint: d.fingerprint })
  }
  // The command, the warning, or a line that only looks like the notice: another prompt.
  for (const other of [
    text.replace('rm -rf out &&', 'rm -rf &&'),
    text.replace('Dangerous rm', 'Harmless rm'),
    text.replace('an unattended session', 'an unattended session, or not'),
  ]) {
    expect(other).not.toBe(text)
    expect(parseDialog(other)).not.toMatchObject({ fingerprint: d.fingerprint })
  }
  // The notice alone does not say what would be allowed.
  const alone = text.slice(text.indexOf(' ⚠ ')).replace('   2. No\n\n', '   2. No\n ↑ 13 more lines\n')
  expect(parseDialog(alone)).toBeNull()
})

test('a text that only begins and ends like the countdown notice is a part of the prompt', () => {
  const prompt = (dir: string) =>
    [
      '─'.repeat(60),
      ' Bash command',
      ' ⚠ Claude Code will automatically block this request in',
      '╌'.repeat(60),
      ` │ rm -rf ${dir} && echo Done, to avoid holding up an unattended session`,
      '╌'.repeat(60),
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      '',
      ' tab to amend · esc to cancel',
    ].join('\n')
  const [out, src] = [parseDialog(prompt('out')), parseDialog(prompt('src'))]
  if (out?.kind !== 'permission' || src?.kind !== 'permission') throw new Error('two prompts')
  expect(src.fingerprint).not.toBe(out.fingerprint)
})

test("a session's name under the footer changes nothing", () => {
  const named = (s: string) => `${s.trimEnd()}\n${'─'.repeat(20)} my session ─\n`
  for (const name of [
    'ask-lone',
    'ask-tabs-2-multi',
    'ask-tabs-3-typed',
    'ask-lone-multi',
    'ask-picked-narrow',
    'ask-folded',
    'ask-cut',
    'ask-review',
    'ask-review-short',
    'ask-permission-bash',
    'ask-permission-cut',
  ]) {
    const plain = parseDialog(screen(name))
    expect(plain).not.toBeNull()
    expect(parseDialog(named(screen(name)))).toEqual(plain)
  }
})

test('nothing else is read as one of these dialogs', () => {
  const lone = screen('ask-lone')
  for (const other of [
    lone.replace('  Ask · Color', '  Model · Color'), // another head
    `${lone}\n  ⏵⏵ auto mode on`, // something under the footer
    lone.replace('esc to cancel', 'esc to interrupt'),
    lone.slice(lone.indexOf('  Which color?')), // no head, and nothing says it is above the screen
  ])
    expect(parseDialog(other)).toBeNull()
})

// ---------------------------------------------------------------- driving the dialog

const fast = { timeout: 200, every: 1 }
const drive = (fake: FakeAsk, questions: FormQuestion[], answers: unknown) => {
  const io = fake.io()
  return driveQuestions({
    questions,
    picks: picksOf(questions, answers),
    // As paneIO types a leading dash.
    io: { ...io, text: t => io.text(/^-/.test(t) ? ` ${t}` : t) },
    timing: fast,
  })
}

test('the fake draws what the parser reads on the real screens', () => {
  const fake = new FakeAsk(ORDER, { fold: 2 })
  fake.key('2')
  const d = parseDialog(fake.render())
  expect(d).toMatchObject({ kind: 'question', ask: true, cursor: 1, tabs: question('ask-tabs-2-multi').tabs })
  expect(screenIndex(d, ORDER)).toBe(1)
})

test('a lone question: one digit, or the own answer by the arrows', async () => {
  for (const lag of [0, 2]) {
    const option = new FakeAsk(COLOR, { lag })
    expect(await drive(option, COLOR, [{ options: ['Blue'] }])).toEqual({ ok: true })
    expect(option.keysLog).toEqual(['2'])
    expect(option.submitted).toEqual(['Blue'])
    const own = new FakeAsk(COLOR, { lag })
    expect(await drive(own, COLOR, [{ other: '-1 shade' }])).toEqual({ ok: true })
    expect(own.keysLog).toEqual(['down', 'down', 'ctrl+u', 'ctrl+a', 'right', 'backspace', 'enter'])
    expect(own.submitted).toEqual(['-1 shade'])
  }
})

test('text left in the own answer is cleared, all its lines, before an option is picked', async () => {
  const fake = new FakeAsk(COLOR, { lag: 1 })
  fake.s.other = 'x'.repeat(100)
  expect(await drive(fake, COLOR, [{ options: ['Red'] }])).toEqual({ ok: true })
  expect(fake.keysLog).toEqual(['down', 'down', 'ctrl+u', 'ctrl+u', 'ctrl+u', 'up', '1'])
  expect(fake.submitted).toEqual(['Red'])
})

test('a lone multiSelect is submitted by its "Submit" row, with no review', async () => {
  const fake = new FakeAsk(PLATFORMS, { lag: 1 })
  expect(await drive(fake, PLATFORMS, [{ options: ['Linux', 'macOS'], other: 'FreeBSD' }])).toEqual({ ok: true })
  expect(fake.keysLog).toEqual(['2', '3', 'down', 'down', 'down', 'ctrl+u', 'down', 'enter'])
  expect(fake.submitted).toEqual(['macOS, Linux, FreeBSD'])
})

test('text left in the own answer of a multiSelect is cleared, ticked or not, and so is a tick with no text', async () => {
  for (const [other, ticked] of [
    ['leftover', false],
    ['leftover', true],
    ['', true],
  ] as const)
    for (const fold of [99, 2, 1]) {
      const fake = new FakeAsk(PLATFORMS, { lag: 1, fold })
      const { s } = fake
      s.other = other
      if (ticked) s.checked.add(4)
      expect(await drive(fake, PLATFORMS, [{ options: ['Linux'] }])).toEqual({ ok: true })
      expect(fake.submitted).toEqual(['Linux'])
      expect([s.other, s.checked.has(4)]).toEqual(['', false])
    }
})

test('several questions, the pane tall or short: ticks, own answers, the review', async () => {
  for (const fold of [99, 2, 1]) {
    const fake = new FakeAsk(ORDER, { lag: 1, fold })
    const answers = [{ options: ['Large'] }, { options: ['Cheese', 'Basil'], other: 'eggs, two' }, { other: 'At noon' }]
    expect(await drive(fake, ORDER, answers)).toEqual({ ok: true })
    expect(fake.submitted).toEqual(['Large', 'Cheese, Basil, "eggs, two"', 'At noon'])
  }
})

test('begun in the terminal: back from "Next", where digits and left do nothing', async () => {
  for (const fold of [99, 2]) {
    const fake = new FakeAsk(ORDER, { fold })
    const [size, toppings, when] = fake.state
    if (!size || !toppings || !when) throw new Error('three questions')
    size.answer = 'Small'
    size.other = 'Medium'
    toppings.checked = new Set([3, 2, 4])
    toppings.other = 'Ham'
    toppings.cursor = 5
    fake.tab = 1
    const r = await drive(fake, ORDER, [{ options: ['Large'] }, { options: ['Cheese', 'Basil'] }, { options: ['Now'] }])
    expect(r).toEqual({ ok: true })
    expect(fake.keysLog.slice(0, 3)).toEqual(['up', 'up', 'left'])
    expect(fake.submitted).toEqual(['Large', 'Basil, Cheese', 'Now'])
  }
})

test('a screen that shows too little of the dialog: no key, and the user is told why', async () => {
  const still = (name: string, questions: FormQuestion[], answers: unknown) => {
    const keys: string[] = []
    const io = {
      read: async () => screen(name),
      keys: async (...k: string[]) => void keys.push(...k),
      text: async () => {},
    }
    return driveQuestions({ questions, picks: picksOf(questions, answers), io, timing: fast }).then(r => ({ r, keys }))
  }
  const cut = await still('ask-cut', PHOTOS, [{ options: ['Delete them, keep a list'] }])
  expect(cut.r).toMatchObject({ ok: false, reason: 'cut' })
  expect(cut.keys).toEqual([])
  const other = await still('ask-lone', PLATFORMS, [{ options: ['Linux'] }])
  expect(other.r).toMatchObject({ ok: false, reason: 'changed' })
  expect(other.keys).toEqual([])
})

test('a review with other answers, or one cut into its list, is not submitted', async () => {
  const answers = [{ options: ['Large'] }, { options: ['Cheese'] }, { options: ['Now'] }]
  for (const [change, reason] of [
    [(s: string) => s.replace(/(Size: +)Large/, '$1Small'), 'review'],
    [
      (s: string) =>
        s.includes('1. Submit answers')
          ? s.slice(s.indexOf('  Toppings:')).replace('\n\n  enter', '\n ↑ 4 more lines\n  enter')
          : s,
      'cut',
    ],
  ] as const) {
    const fake = new FakeAsk(ORDER)
    const io = fake.io()
    const r = await driveQuestions({
      questions: ORDER,
      picks: picksOf(ORDER, answers),
      io: { ...io, read: async () => change(await io.read()) },
      timing: fast,
    })
    expect(r).toMatchObject({ ok: false, reason, step: { what: 'review' } })
    expect(fake.submitted).toBeNull()
  }
})

test('a permission prompt is answered by its digit, and only the one the user saw', async () => {
  const { fingerprint } = permission('ask-permission-bash')
  const keys: string[] = []
  let shown = screen('ask-permission-bash')
  const io = {
    read: async () => shown,
    keys: async (...k: string[]) => {
      keys.push(...k)
      shown = `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ⏸ manual mode on`
    },
    text: async () => {},
  }
  expect(await drivePermission({ fingerprint, n: 4, io, timing: fast })).toEqual({ ok: true })
  expect(keys).toEqual(['4'])
  shown = screen('ask-permission-write')
  expect(await drivePermission({ fingerprint, n: 1, io, timing: fast })).toMatchObject({ ok: false, reason: 'changed' })
  expect(keys).toEqual(['4'])
})

test('a prompt with its top off the screen can only be refused: what differs may be up there', async () => {
  const full = screen('ask-permission-unattended')
  const other = full.replace('rm -rf out &&', 'rm -rf src &&')
  // What a short pane leaves of it: the warning, the countdown and the choices.
  const low = (s: string) => s.slice(s.indexOf(' │ Dangerous')).replace('   2. No\n\n', '   2. No\n ↑ 10 more lines\n')
  const prints = [full, other, low(full)].map(s => {
    const d = parseDialog(s)
    return d?.kind === 'permission' ? d.fingerprint : null
  })
  expect(new Set(prints).size).toBe(3)
  expect(low(other)).toBe(low(full))
  expect(publicDialog(parseDialog(low(full)))).toMatchObject({ cut: true, options: [{ n: 2, label: 'No' }] })
  // Seen whole or cut, then found cut: no key but the refusal of the one seen cut.
  for (const [seen, n, pressed] of [
    [prints[0], 1, []],
    [prints[2], 1, []],
    [prints[2], 3, []],
    [prints[2], 2, ['2']],
  ] as const) {
    const keys: string[] = []
    const io = {
      read: async () => (keys.length ? `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ⏸ manual mode on` : low(other)),
      keys: async (...k: string[]) => void keys.push(...k),
      text: async () => {},
    }
    const r = await drivePermission({ fingerprint: seen ?? '', n, io, timing: fast })
    expect(r).toMatchObject(pressed.length ? { ok: true } : { ok: false, reason: 'changed', sent: 0 })
    expect(keys).toEqual([...pressed])
  }
})

test('a prompt that counts down is answered, and one whose key did not take is not done because a second passed', async () => {
  const { fingerprint } = permission('ask-permission-unattended')
  for (const takes of [true, false]) {
    const keys: string[] = []
    let left = 109
    const io = {
      read: async () => {
        if (takes && keys.length) return `${'─'.repeat(20)} my session ─\n❯ \n${'─'.repeat(33)}\n  ⏸ manual mode on`
        left--
        const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
        return screen('ask-permission-unattended').replace('1:49', time)
      },
      keys: async (...k: string[]) => void keys.push(...k),
      text: async () => {},
    }
    const r = await drivePermission({ fingerprint, n: 2, io, timing: { timeout: 60, every: 1 } })
    expect(r).toMatchObject(takes ? { ok: true } : { ok: false, reason: 'unconfirmed' })
    expect(keys).toEqual(['2'])
  }
})
