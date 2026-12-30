// The session sheet's rules (web/app.js renderSheetHead, syncAvailability, renderDetailState,
// renderSheetBody's question box, onData's detail stamp), as pure functions.
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { DetailValue } from '../../web/src/models/detail-resource.ts'
import {
  askedView,
  clockText,
  contextText,
  detailNotice,
  detailOnBoard,
  detailStamp,
  doingLabel,
  draftKey,
  foldLine,
  headButtons,
  liveEdit,
  matchesDetail,
  NO_HEAD_BUTTONS,
  NODE_LIVE_MS,
  NODE_TURN_MS,
  nodeLivePoll,
  sameTarget,
  sessionMissing,
  sheetAvailability,
  sheetHead,
  threadPlaceholder,
  typing,
} from '../../web/src/models/sheet.ts'
import { item } from './support/board.tsx'

const t = translator('en')
const NOW = Date.UTC(2026, 9, 17, 12, 0)

test('a session is missing only while one is open: off the board, or its detail says so', () => {
  expect(sessionMissing(null, false, 'missing')).toBe(false)
  expect(sessionMissing('a', true, 'ready')).toBe(false)
  expect(sessionMissing('a', false, 'ready')).toBe(true)
  expect(sessionMissing('a', true, 'missing')).toBe(true)
  expect(sessionMissing('a', true, undefined)).toBe(false)
})

test('drafts go by the Claude session, else by the card', () => {
  expect(draftKey(item({ key: 'k', session: 's' }))).toBe('s')
  expect(draftKey(item({ key: 'k', session: null }))).toBe('k')
  expect(draftKey(null)).toBe(null)
})

test('the detail is read again when what the card says changes', () => {
  const a = item({ key: 'a', activity: 5, status: 'working', column: 'work', doing: 'x' })
  expect(detailStamp(a)).toBe('[null,"a"]|5|working|work|undefined|x|other||')
  expect(detailStamp({ ...a, wait: 'review' })).not.toBe(detailStamp(a))
  expect(detailStamp({ ...a, name: 'renamed' })).toBe(detailStamp(a))
  // A helper at work changes the sheet too, while the session itself may wait for it.
  const helping = { ...a, helpers: { running: 1, total: 1, workflows: 0, live: [], at: 9 } }
  expect(detailStamp(helping)).toBe('[null,"a"]|5|working|work|undefined|x|other|9|1')
  expect(detailStamp({ ...helping, helpers: { ...helping.helpers, at: 10 } })).not.toBe(detailStamp(helping))
})

describe('a new board and the open session’s detail', () => {
  const a = item({ key: 'a', activity: 5, status: 'working', column: 'work' })
  const fresh = { stale: false, items: [a] }
  const turn = { before: { stale: false }, board: fresh, key: 'a', stamp: detailStamp(a), status: 'ready' as const }
  test('a reused key and its restoration reload detail even with an unchanged status (#1764)', () => {
    for (const replacement of [
      { ...a, session: 'other' },
      { ...a, device: 'node' },
    ]) {
      const board = { ...fresh, items: [replacement] }
      expect(detailOnBoard({ ...turn, board })?.kind).toBe('load')
      expect(detailOnBoard({ ...turn, stamp: detailStamp(replacement) })?.kind).toBe('load')
    }
  })
  test('nothing new on its card: nothing to read', () => {
    expect(detailOnBoard(turn)).toBe(null)
  })
  test('its card says something new, or the sheet just opened it: read again, at that stamp', () => {
    const moved = { ...a, column: 'done' as const, status: 'done' as const }
    expect(detailOnBoard({ ...turn, board: { stale: false, items: [moved] } })).toEqual({
      kind: 'load',
      stamp: detailStamp(moved),
    })
    expect(detailOnBoard({ ...turn, stamp: '' })).toEqual({ kind: 'load', stamp: detailStamp(a) })
  })
  test('fresh again after out-of-date data (the page starts so), or back after it was gone: read again', () => {
    expect(detailOnBoard({ ...turn, before: { stale: true } })?.kind).toBe('load')
    expect(detailOnBoard({ ...turn, before: null })?.kind).toBe('load')
    expect(detailOnBoard({ ...turn, status: 'missing' })?.kind).toBe('load')
    expect(detailOnBoard({ ...turn, before: { stale: true }, board: { stale: true, items: [a] } })).toBe(null)
  })
  test('off a fresh board it is gone; off an out-of-date one it may only be late', () => {
    expect(detailOnBoard({ ...turn, board: { stale: false, items: [] } })).toEqual({ kind: 'missing' })
    expect(detailOnBoard({ ...turn, board: { stale: true, items: [] } })).toBe(null)
  })
})

test("a node session's thread reads itself again while live: a message sent, a turn of late, a turn waiting (#938)", () => {
  const node = { device: 'win-laptop' }
  const at = (fields: Partial<Parameters<typeof nodeLivePoll>[0]>) =>
    nodeLivePoll({ item: node, nudgedAt: 0, newest: 0, lastRole: 'assistant', now: NOW, ...fields })
  expect(at({ nudgedAt: NOW - 1000, newest: NOW - 3_600_000 })).toBe(true)
  expect(at({ newest: NOW - 10_000 })).toBe(true)
  expect(at({ newest: NOW - NODE_LIVE_MS })).toBe(false)
  expect(at({})).toBe(false)
  // A reply after 3 min: while its last turn waits (a user line, a tool at work), up to 30 min.
  expect(at({ nudgedAt: NOW - 10 * 60_000, newest: NOW - 5 * 60_000, lastRole: 'tool' })).toBe(true)
  expect(at({ nudgedAt: NOW - 10 * 60_000, lastRole: 'user' })).toBe(true)
  expect(at({ newest: NOW - NODE_TURN_MS, lastRole: 'tool' })).toBe(false)
  // A card of this computer, or one gone: never.
  expect(at({ item: {}, nudgedAt: NOW, newest: NOW })).toBe(false)
  expect(at({ item: undefined, nudgedAt: NOW, newest: NOW })).toBe(false)
})

describe('the head', () => {
  test('context: percent and rounded thousands, raw tokens, nothing; unknown size reads as before', () => {
    expect(contextText({ context: 85_400, contextPct: 42.4 }, t)).toBe('context 42% · 85k')
    expect(contextText({ context: 640 }, t)).toBe('context 640')
    expect(contextText({ context: null }, t)).toBe('')
    expect(contextText({ contextPct: 10 }, t)).toBe('context 10% · undefined')
  })
  test('pill, name and the line under it (the lane has a pill of its own)', () => {
    const a = item({ key: 'a', name: 'Alpha', workspace: 'web', activity: NOW - 5 * 60_000, context: 2000 })
    expect(sheetHead(a, { missing: false, now: NOW, t })).toEqual({
      pill: { kind: 'column' },
      name: 'Alpha',
      // The workspace's name apart from the words around it: the name alone renames the workspace.
      meta: [{ before: 'workspace ', name: 'web', after: '' }, 'active 5 min ago', 'context 2k'],
      metaTitle: 'Tokens its last request carried',
    })
    expect(sheetHead(a, { missing: false, now: NOW, t: translator('ru') }).meta[0]).toEqual({
      before: 'workspace ',
      name: 'web',
      after: '',
    })
    const now = sheetHead(
      { ...a, activity: NOW - 10_000, workspace: null, context: null },
      { missing: false, now: NOW, t },
    )
    expect([now.meta, now.metaTitle]).toEqual([['active now'], ''])
    expect(sheetHead({ ...a, sleeping: true }, { missing: false, now: NOW, t }).pill.kind).toBe('asleep')
    expect(sheetHead({ ...a, sleeping: true }, { missing: true, now: NOW, t }).pill.kind).toBe('missing')
  })
  test('History needs a Claude project, Wake a sleeper, sleep an awake Claude session; the hint says when it cannot', () => {
    const a = item({ key: 'a', status: 'working' })
    expect(headButtons(a, t)).toEqual({
      historyHidden: false,
      wakeHidden: true,
      sleepHidden: false,
      sleepTitle: t('sheet.sleepBusy'),
      restartHidden: true,
      restartTitle: t('sheet.restartHint'),
      mokupilotHidden: true,
      forkHidden: true,
      archiveHidden: true,
      archiveTitle: t('archive.why.notClaude'),
    })
    expect(headButtons({ ...a, status: 'idle', session: null }, t)).toEqual({
      historyHidden: true,
      wakeHidden: true,
      sleepHidden: true,
      sleepTitle: t('sheet.sleepHint'),
      restartHidden: true,
      restartTitle: t('sheet.restartHint'),
      mokupilotHidden: true,
      forkHidden: true,
      archiveHidden: true,
      archiveTitle: t('archive.why.notClaude'),
    })
    // A pane-only Claude session shows Archive with the no-return hint (or why it cannot go now).
    expect(headButtons({ ...a, agent: 'claude', status: 'idle', session: null }, t)).toMatchObject({
      archiveHidden: false,
      archiveTitle: t('archive.sheetHintNoReturn'),
    })
    expect(headButtons({ ...a, agent: 'claude', status: 'working', session: null }, t)).toMatchObject({
      archiveHidden: false,
      archiveTitle: t('archive.why.working'),
    })
    // A MokuPilot call: with MokuPilot here, for a Claude session with an id.
    expect(headButtons({ ...a, agent: 'claude' }, t, true).mokupilotHidden).toBe(false)
    expect(headButtons({ ...a, agent: 'codex' }, t, true).mokupilotHidden).toBe(true)
    expect(headButtons({ ...a, agent: 'claude', session: null }, t, true).mokupilotHidden).toBe(true)
    expect(headButtons({ ...a, agent: 'claude' }, t, false).mokupilotHidden).toBe(true)
    // A fork: where the board can fork, for a Claude session with an id, MokuPilot or not.
    expect(headButtons({ ...a, agent: 'claude' }, t, false, [], true).forkHidden).toBe(false)
    expect(headButtons({ ...a, agent: 'claude' }, t, true, [], false).forkHidden).toBe(true)
    expect(headButtons({ ...a, agent: 'codex' }, t, false, [], true).forkHidden).toBe(true)
    expect(headButtons({ ...a, agent: 'claude', session: null }, t, false, [], true).forkHidden).toBe(true)
    expect(headButtons({ ...a, sleeping: true }, t).wakeHidden).toBe(false)
    expect(headButtons({ ...a, sleeping: true }, t).sleepHidden).toBe(true)
    expect(NO_HEAD_BUTTONS).toEqual({
      historyHidden: false,
      wakeHidden: true,
      sleepHidden: false,
      sleepTitle: undefined,
      restartHidden: true,
      restartTitle: undefined,
      mokupilotHidden: true,
      forkHidden: true,
      archiveHidden: true,
      archiveTitle: undefined,
    })
  })

  test('Restart for a Claude session in herdr that is awake, also mid-turn; one on its way says so and how it stands', () => {
    const a = item({ key: 'a', status: 'working', agent: 'claude' })
    expect(headButtons(a, t)).toMatchObject({ restartHidden: false, restartTitle: t('sheet.restartHint') })
    expect(headButtons({ ...a, sleeping: true }, t).restartHidden).toBe(true)
    expect(headButtons({ ...a, agent: 'pi' }, t).restartHidden).toBe(true)
    expect(headButtons({ ...a, session: null }, t).restartHidden).toBe(true)
    const restart = { id: 'r1', key: 'a', kind: 'restart', text: '', next: NOW, why: 'tasks' }
    expect(headButtons(a, t, false, [restart]).restartTitle).toBe(
      `${t('sheet.restartPending')}. ${t('restart.title.wait')}. ${t('sched.tasks')}`,
    )
    // One that gave up does not stop another being asked for.
    expect(headButtons(a, t, false, [{ ...restart, failed: 'herdr-wake is down' }]).restartTitle).toBe(
      t('sheet.restartHint'),
    )
  })
})

describe('what works now', () => {
  const scene = { canMutate: true, canEdit: true, missing: false, turn: false }
  test('fresh and present: everything; in a turn, no sleep', () => {
    expect(sheetAvailability(scene, t)).toEqual({
      blocked: false,
      banner: t('mobile.readOnly'),
      focus: false,
      wake: false,
      sleep: false,
      edit: false,
      dismiss: false,
      newHere: false,
      newHereTitle: t('launch.hereHint'),
      files: false,
      restart: false,
      archive: false,
      held: '',
    })
    expect(sheetAvailability({ ...scene, turn: true }, t).sleep).toBe(true)
    // A turn does not gray Restart (it waits for the turn by itself); a restart on its way does.
    expect(sheetAvailability({ ...scene, turn: true }, t).restart).toBe(false)
    expect(sheetAvailability({ ...scene, restarting: true }, t).restart).toBe(true)
    expect(sheetAvailability({ ...scene, canMutate: false }, t).restart).toBe(true)
    expect(sheetAvailability({ ...scene, missing: true }, t).restart).toBe(true)
  })
  test('a move to the other agent holds it: what types into its pane, ends or wakes it waits, saying why (#1119)', () => {
    const held = t('switch.moving', { name: 'x' })
    const av = sheetAvailability({ ...scene, held }, t)
    expect([av.wake, av.sleep, av.restart, av.archive, av.held]).toEqual([true, true, true, true, held])
    // Looking, its fields, a new session beside it: as before.
    expect([av.focus, av.edit, av.dismiss, av.newHere, av.files, av.blocked]).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ])
  })

  test('without fresh herdr data the herdr actions stop; without the board the edits too', () => {
    const stale = sheetAvailability({ ...scene, canMutate: false }, t)
    expect([stale.blocked, stale.focus, stale.wake, stale.sleep, stale.newHere, stale.edit, stale.files]).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ])
    expect(stale.newHereTitle).toBe(t('mobile.readOnly'))
    const off = sheetAvailability({ ...scene, canMutate: false, canEdit: false }, t)
    expect([off.banner, off.edit, off.dismiss]).toEqual([t('live.off'), true, true])
  })
  test('a session that is gone takes every session action with it', () => {
    const gone = sheetAvailability({ ...scene, missing: true }, t)
    expect([gone.focus, gone.wake, gone.sleep, gone.edit, gone.dismiss, gone.newHere, gone.files]).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ])
    expect([gone.blocked, gone.newHereTitle]).toEqual([false, t('launch.hereHint')])
  })
})

describe('over the conversation', () => {
  const value = (fields: Partial<DetailValue<object>>): DetailValue<object> => ({
    key: 'a',
    data: null,
    status: 'idle',
    error: '',
    at: null,
    ...fields,
  })
  const scene = { missing: false, onBoard: true, outdated: false, canEdit: true }
  test('missing, an error, out of date, refreshing — or nothing', () => {
    expect(detailNotice(value({}), { ...scene, missing: true }, t).text).toBe(t('detail.missing'))
    expect(detailNotice(value({ status: 'error', error: 'offline' }), scene, t).text).toBe(
      'Could not read the conversation: offline',
    )
    expect(detailNotice(value({ status: 'ready', data: {} }), { ...scene, outdated: true }, t).text).toBe(
      t('detail.stale'),
    )
    expect(detailNotice(value({ status: 'ready' }), { ...scene, outdated: true }, t).text).toBe('')
    expect(detailNotice(value({ status: 'loading', data: {} }), scene, t).text).toBe(t('detail.refreshing'))
    expect(detailNotice(value({ status: 'loading' }), scene, t).text).toBe('')
  })
  test('when it was read, and Retry only when it can be asked again', () => {
    const at = Date.UTC(2026, 9, 17, 9, 5)
    const read = detailNotice(value({ status: 'ready', data: {}, at }), scene, t)
    expect(read.stamp).toBe(`Last read at ${clockText(at, t)}`)
    expect(read.retryDisabled).toBe(false)
    expect(detailNotice(value({ status: 'loading' }), scene, t).retryDisabled).toBe(true)
    expect(detailNotice(value({}), { ...scene, canEdit: false }, t).retryDisabled).toBe(true)
    expect(detailNotice(value({}), { ...scene, onBoard: false }, t).retryDisabled).toBe(true)
    expect(clockText(0, t)).toBe('')
  })
  test('no conversation yet: loading, or why it could not load; an empty one says so', () => {
    expect(threadPlaceholder(null, 'idle', t)).toBe(t('loading'))
    expect(threadPlaceholder(undefined, 'error', t)).toBe(t('detail.noTranscript'))
    expect(threadPlaceholder(null, 'missing', t)).toBe(t('detail.noTranscript'))
    expect(threadPlaceholder([], 'ready', t)).toBe(t('thread.empty'))
    expect(threadPlaceholder([{}], 'ready', t)).toBe(null)
  })
})

test('what it asks under "Needs me": why, the question, and whether it can be waved off', () => {
  expect(askedView(item({ key: 'a', column: 'me', attention: 'ask', question: 'Proceed?' }), t)).toEqual({
    why: 'ASKS',
    text: 'Proceed?',
    dismiss: 'No reply needed',
  })
  expect(askedView(item({ key: 'a', column: 'me', attention: 'later', question: 'x' }), t)).toEqual({
    why: 'PARKED BY YOU',
    text: t('asked.later'),
    dismiss: 'Seen',
  })
  expect(askedView(item({ key: 'a', column: 'me', attention: 'decision' }), t)).toEqual({
    why: 'NEEDS A DECISION IN THE TERMINAL',
    text: t('asked.terminal'),
    dismiss: null,
  })
  expect(askedView(item({ key: 'a', column: 'me', attention: '' }), t).why).toBe('WAITS FOR YOU')
})

describe('a card field being edited', () => {
  const at = (focused: boolean, saved: string, session = 'a') => ({ focused, saved, session })

  test('keeps what is typed while focused, then until the card moves on; Escape is the caller’s', () => {
    let edit = typing(null, at(true, 'old'), 'new')
    expect(edit).toEqual({ text: 'new', from: 'old', session: 'a' })
    expect(liveEdit(edit, at(true, 'server changed it'))?.text).toBe('new')
    expect(liveEdit(edit, at(false, 'old'))?.text).toBe('new')
    expect(liveEdit(edit, at(false, 'server changed it'))).toBe(null)
    // Still typing while the card moved on: the typing goes on from where it began, and goes once left.
    expect(typing(edit, at(true, 'server changed it'), 'newer')).toEqual({ text: 'newer', from: 'old', session: 'a' })
    // Typing again after that starts from the card's new value.
    edit = typing(edit, at(false, 'server changed it'), 'again')
    expect(edit).toEqual({ text: 'again', from: 'server changed it', session: 'a' })
    expect(liveEdit(null, at(true, 'x'))).toBe(null)
  })

  test('saved, then the value goes back: the field shows the card’s value, not the old typing', () => {
    // Waits for '' → "review", Enter: the field is left, the board then shows the saved value.
    const edit = typing(null, at(true, ''), 'review')
    const saved = liveEdit(edit, at(false, 'review'))
    expect(saved).toBe(null)
    // The edit was dropped then (the field keeps what liveEdit leaves), so clearing the note later shows ''.
    expect(liveEdit(saved, at(false, ''))).toBe(null)
    // A save that did not go through keeps the typing until the card's value moves on.
    expect(liveEdit(edit, at(false, ''))?.text).toBe('review')
  })

  test('another session with the same value: nothing typed for one shows in the other', () => {
    const edit = typing(null, at(true, '', 'a'), 'for A only')
    expect(liveEdit(edit, at(false, '', 'b'))).toBe(null)
    expect(liveEdit(edit, at(true, '', 'b'))).toBe(null)
    expect(typing(edit, at(true, '', 'b'), 'x')).toEqual({ text: 'x', from: '', session: 'b' })
  })
})

test("a phone's folded head: what it waits for, else what it does, else its sessions, else its reminders (#100)", () => {
  const t = translator('ru')
  const none = { sessions: [], reminders: 0 }
  expect(foldLine({ wait: 'ответа Bruce', doing: 'утро' }, none, t)).toEqual({ label: 'Ждёт', text: 'ответа Bruce' })
  expect(foldLine({ doing: 'утро: обновляю доску', status: 'working' }, none, t)).toEqual({
    label: 'Делает',
    text: 'утро: обновляю доску',
  })
  // Its turn over (it asks you, say): the task it stopped in, not what it does now (#113).
  expect(foldLine({ doing: '#112: ревью и мёрж', status: 'idle' }, none, t)).toEqual({
    label: 'Задача',
    text: '#112: ревью и мёрж',
  })
  expect(foldLine({}, { sessions: ['board-pwa', 'Billing-master'], reminders: 1 }, t)).toEqual({
    label: 'Сессии',
    text: 'board-pwa, Billing-master',
  })
  expect(foldLine({}, { sessions: [], reminders: 2 }, t)).toEqual({ label: 'Расписание', text: '2' })
  expect(foldLine({}, none, t)).toBeNull()
})

test("the card's doing is what it does while a turn is on, else the task it stopped in under a newer ask or wait (#113)", () => {
  const ru = translator('ru')
  expect((['working', 'blocked'] as const).map(status => doingLabel({ status }, ru))).toEqual(['Делает', 'Делает'])
  expect((['idle', 'done', 'sleeping'] as const).map(status => doingLabel({ status }, ru))).toEqual([
    'Задача',
    'Задача',
    'Задача',
  ])
  expect(doingLabel({ status: 'working' }, t)).toBe('Doing')
  expect(doingLabel({ status: 'idle' }, t)).toBe('Task')
})

test('chat identity survives card moves and sleep, validates node-local replies and rejects a neighbour (#1764)', () => {
  const local = item({ key: 'pane-a', session: 's', name: 'Same' })
  const node = { ...local, key: '@one:pane-a', device: 'one' }
  const other = { ...node, key: '@two:pane-a', device: 'two' }
  expect(sameTarget(node, { ...node, column: 'done', sleeping: true })).toBe(true)
  expect(sameTarget(node, other)).toBe(false)
  expect(matchesDetail(node, local)).toBe(true)
  expect(matchesDetail(node, other)).toBe(false)
  expect(matchesDetail(node, { ...local, session: 'changed' })).toBe(false)
  expect(matchesDetail(node, { ...local, key: 'pane-b' })).toBe(false)
  expect(draftKey(node)).not.toBe(draftKey(other))
  expect(draftKey(node)).not.toBe(draftKey(local))
})
