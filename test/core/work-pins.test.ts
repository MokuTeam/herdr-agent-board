// The top block of a case (herdr-7, core/work-cases.ts): a pin as given (title, target, kind, slot),
// the fold of pin, unpin and folder into the head, the folders read from the sessions, the lines
// show and the brief put, and that none of it goes to the peers of a shared thread.
import { expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  baseName,
  caseBriefText,
  caseFolders,
  caseHeadLines,
  caseOnly,
  cleanPin,
  cleanSlot,
  guessPinKind,
  isCase,
  PIN_MAX,
  pinTargetKind,
  type SessionLive,
} from '../../src/core/work-cases.ts'
import { blankHead, wireSet } from '../../src/core/work-share.ts'
import { applyEntry, type Party, type ThreadEntry, type ThreadHead } from '../../src/core/work-threads.ts'

const NOW = Date.parse('2026-12-21T14:00:00Z')
const anna: Party = { kind: 'session', key: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'anna' }
const ben: Party = { kind: 'session', key: 'pane-wA:p3', name: 'ben' }
const head = (o: Partial<ThreadHead> = {}): ThreadHead => ({
  id: '11111111-0000-4000-8000-000000000001',
  key: 'be-64',
  lane: 'be',
  title: 'EA-22002',
  summary: '',
  status: 'doing',
  waitingOn: '',
  proposed: null,
  assignee: null,
  parent: null,
  scope: 'local',
  createdBy: anna,
  createdAt: NOW - 86_400_000,
  updatedAt: NOW - 86_400_000,
  doneAt: null,
  rev: 1,
  ...o,
})
let n = 0
const entry = (o: Partial<ThreadEntry>): ThreadEntry => ({
  id: `e${++n}`,
  thread: '11111111-0000-4000-8000-000000000001',
  n,
  seq: n,
  at: NOW - 3_600_000,
  author: anna,
  type: 'note',
  text: '',
  ...o,
})

test('targets: an http(s) link, a thread key, an absolute path of either kind; nothing else', () => {
  expect(pinTargetKind('https://docs.google.com/document/d/1/edit')).toBe('url')
  expect(pinTargetKind('http://jira.local/browse/EA-1')).toBe('url')
  expect(pinTargetKind('be-64')).toBe('thread')
  expect(pinTargetKind('be-64@laptop')).toBe('thread')
  expect(pinTargetKind('/work/a b/Case.docx')).toBe('path')
  expect(pinTargetKind('C:\\Users\\a\\Case.docx')).toBe('path')
  expect(pinTargetKind('C:/Users/a/Case.docx')).toBe('path')
  for (const bad of [
    '',
    'ftp://x/f',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,x',
    'notes.docx',
    '../x',
    'https://',
    'http://',
  ]) {
    expect(pinTargetKind(bad), bad).toBeNull()
  }
})

test('kinds are guessed from the address and the extension; a slot defaults to the kind', () => {
  expect(guessPinKind('https://acme.atlassian.net/browse/EA-22002')).toBe('jira')
  expect(guessPinKind('https://tracker.example/browse/EA-22002')).toBe('jira')
  expect(guessPinKind('https://docs.google.com/document/d/1/edit')).toBe('gdoc')
  expect(guessPinKind('https://docs.google.com/spreadsheets/d/1/edit')).toBe('gsheet')
  expect(guessPinKind('https://example.com/page')).toBe('link')
  expect(guessPinKind('/w/Case.DOCX')).toBe('docx')
  expect(guessPinKind('/w/prices.xlsx')).toBe('xlsx')
  expect(guessPinKind('/w/report.pdf')).toBe('file')
  expect(guessPinKind('/w/folder/')).toBe('folder')
  expect(guessPinKind('be-12')).toBe('thread')
  const r = cleanPin({ title: 'Plan', target: 'https://docs.google.com/document/d/1/edit' })
  assert.ok(r.ok)
  expect(r.pin).toEqual({
    id: 'gdoc',
    title: 'Plan',
    target: 'https://docs.google.com/document/d/1/edit',
    kind: 'gdoc',
  })
})

test('a pin as given: lines folded, caps, bad kind, slot rules, object-key names are plain slots', () => {
  const ok = cleanPin({ slot: ' Doc ', title: 'A  B\nC', target: ' https://x.example/ ', note: 'n\n2', kind: 'docx' })
  assert.ok(ok.ok)
  expect(ok.pin).toEqual({ id: 'doc', title: 'A B C', target: 'https://x.example/', kind: 'docx', note: 'n 2' })
  for (const slot of ['__proto__', 'a b', '-x', 'ы', 'x'.repeat(33), '.']) expect(cleanSlot(slot), slot).toBeNull()
  for (const slot of ['constructor', 'tostring', 'a_b-1', 'x'.repeat(32)]) expect(cleanSlot(slot), slot).toBe(slot)
  const bad = (v: Parameters<typeof cleanPin>[0]) => {
    const r = cleanPin(v)
    assert.equal(r.ok, false)
    return (r as { why: string }).why
  }
  expect(bad({ title: '  ', target: 'https://x.example/' })).toMatch(/needs a title/)
  expect(bad({ title: 'T', target: '' })).toMatch(/needs a target/)
  expect(bad({ title: 'T', target: 'https://x.example/', kind: 'x' })).toMatch(/kind is one of/)
  expect(bad({ title: 'T'.repeat(81), target: 'https://x.example/' })).toMatch(/80 at most/)
  expect(bad({ title: 'T', target: `https://x.example/${'a'.repeat(1000)}` })).toMatch(/1000 at most/)
  expect(bad({ title: 'T', target: 'https://x.example/', slot: 'Ы' })).toMatch(/slot is lower case/)
  // Cyrillic in a title and a note is plain text.
  assert.ok(cleanPin({ title: 'Таблица цен', target: 'https://x.example/', note: 'версия 2' }).ok)
  expect(PIN_MAX).toBe(5)
})

test('the fold: a slot is added at the end, replaced in place with its new time and author, removed; the folder set and cleared', () => {
  let h = head()
  expect(isCase(h)).toBe(false)
  h = applyEntry(
    h,
    entry({
      at: NOW - 5000,
      set: { pin: { id: 'jira', title: 'Jira', target: 'https://j.example/EA-1', kind: 'jira' } },
    }),
  )
  h = applyEntry(
    h,
    entry({
      at: NOW - 4000,
      author: ben,
      set: { pin: { id: 'doc', title: 'Doc v1', target: '/w/doc.docx', kind: 'docx' } },
    }),
  )
  expect(isCase(h)).toBe(true)
  expect(h.pins?.map(p => p.id)).toEqual(['jira', 'doc'])
  h = applyEntry(
    h,
    entry({ at: NOW - 3000, set: { pin: { id: 'doc', title: 'Doc v2', target: '/w/doc-v2.docx', kind: 'docx' } } }),
  )
  expect(h.pins?.map(p => [p.id, p.title, p.at, p.by])).toEqual([
    ['jira', 'Jira', NOW - 5000, anna],
    ['doc', 'Doc v2', NOW - 3000, anna],
  ])
  const before = h.pins
  h = applyEntry(h, entry({ set: { unpin: 'jira' } }))
  expect(h.pins?.map(p => p.id)).toEqual(['doc'])
  // The earlier head is not changed by the later entry.
  expect(before?.map(p => p.id)).toEqual(['jira', 'doc'])
  h = applyEntry(h, entry({ set: { unpin: 'doc' } }))
  expect('pins' in h).toBe(false)
  h = applyEntry(h, entry({ set: { unpin: 'nothing' } }))
  expect('pins' in h).toBe(false)
  h = applyEntry(h, entry({ set: { folder: '/work/be-64' } }))
  expect(h.folder).toBe('/work/be-64')
  expect(isCase(h)).toBe(true)
  h = applyEntry(h, entry({ set: { folder: null } }))
  expect('folder' in h).toBe(false)
  // A head that never had them has no such keys at all.
  expect(Object.keys(applyEntry(head(), entry({ set: { status: 'waiting' } }))).sort()).toEqual(
    Object.keys(head()).sort(),
  )
})

test('folders: the one given, then the holder’s, then the others; each once; a node’s is told apart from the same path here', () => {
  const sessions = [
    { key: 'a', name: 'a', holds: false, held: true, created: false, wrote: 1, last: 5 },
    { key: 'b', name: 'b', holds: true, held: true, created: false, wrote: 1, last: 1 },
    { key: 'c', name: 'c', holds: false, held: false, created: false, wrote: 1, last: 3 },
    { key: 'd', name: 'd', holds: false, held: false, created: false, wrote: 1, last: 2 },
  ]
  const live = new Map<string, SessionLive>([
    ['a', { state: 'up', cwd: '/work/x' }],
    ['b', { state: 'up', cwd: '/work/be-64' }],
    ['c', { state: 'up', cwd: '/work/x', device: 'server-1' }],
    ['d', { state: 'gone' }],
  ])
  const f = caseFolders({ folder: '/work/given' }, sessions, live)
  expect(f.map(x => [x.path, x.name, x.device, x.given])).toEqual([
    ['/work/given', 'given', undefined, true],
    ['/work/be-64', 'be-64', undefined, undefined],
    ['/work/x', 'x', undefined, undefined],
    ['/work/x', 'x', 'server-1', undefined],
  ])
  expect(caseFolders({}, [], undefined)).toEqual([])
  expect(baseName('C:\\Work\\Case 1\\')).toBe('Case 1')
  expect(baseName('/')).toBe('/')
})

test('show and the brief: folders and pins before the state and the feed, the rule for keeping them current', () => {
  const h = head({
    pins: [
      {
        id: 'jira',
        title: 'Jira EA-22002',
        target: 'https://j.example/EA-22002',
        kind: 'jira',
        at: NOW - 60_000,
        by: anna,
      },
      { id: 'xlsx', title: 'Prices', target: '/w/prices.xlsx', kind: 'xlsx', at: NOW - 60_000, by: anna, note: 'v3' },
    ],
    state: { text: 'Mapped.', at: NOW - 1000, by: anna },
  })
  const folders = [
    { path: '/w', name: 'w', exists: true },
    { path: '/srv/w', name: 'w', device: 'server-1' },
  ]
  const pinLive = (p: { target: string }) => (p.target === '/w/prices.xlsx' ? { exists: true, mtime: NOW - 1000 } : {})
  const text = caseBriefText({
    head: h,
    entries: [entry({ text: 'started' })],
    sessions: [],
    now: NOW,
    folders,
    pinLive,
  })
  const at = (s: string) => text.indexOf(s)
  expect(at('Folder:')).toBeGreaterThan(0)
  expect(text).toContain('- /w\n- /srv/w (on server-1)')
  expect(at('Pinned:')).toBeGreaterThan(at('Folder:'))
  expect(text).toContain('- jira: Jira EA-22002 · https://j.example/EA-22002 · (jira) · set ')
  expect(text).toContain('· file changed ')
  expect(text).toContain('· v3')
  expect(at('Keep the thread')).toBeGreaterThan(at('Pinned:'))
  expect(at('State, ')).toBeGreaterThan(at('Keep the thread'))
  expect(at('Last entries')).toBeGreaterThan(at('State, '))
  expect(text).toContain('--slot <the same slot>; keep 3 to 5 important items')
  // A missing file is said, never dropped.
  const gone = caseBriefText({ head: h, entries: [], sessions: [], now: NOW, pinLive: () => ({ exists: false }) })
  expect(gone).toContain('MISSING on disk')
  expect(gone.match(/MISSING on disk/g)?.length).toBe(2)
  // show's head lines.
  const lines = caseHeadLines(h, [], undefined, NOW, { folders, pinLive })
  expect(lines[0]).toBe('folder: /w')
  expect(lines[1]).toBe('folder: /srv/w (on server-1)')
  expect(lines[2]).toBe('Pinned:')
  expect(lines[3]).toMatch(/^ {2}jira: Jira EA-22002/)
  expect(caseHeadLines(head(), [], undefined, NOW)).toEqual([])
})

test('nothing of a case’s top block goes to the peers of a shared thread', () => {
  expect(wireSet({ pin: { id: 'a', title: 'T', target: 'https://x.example/' } }, 'me')).toBeUndefined()
  expect(wireSet({ unpin: 'a', folder: '/w' }, 'me')).toBeUndefined()
  expect(
    wireSet({ pin: { id: 'a', title: 'T', target: 'https://x.example/' }, status: 'done', summary: 's' }, 'me'),
  ).toEqual({
    status: 'done',
    summary: 's',
  })
  const h = head({
    pins: [{ id: 'a', title: 'T', target: 'https://x.example/', at: 1, by: anna }],
    folder: '/w',
  })
  const blank = blankHead(h)
  expect('pins' in blank).toBe(false)
  expect('folder' in blank).toBe(false)
  // An entry with only the top block's fields stays on this board, shared thread or not.
  expect(caseOnly({ set: { pin: { id: 'a' } } })).toBe(true)
  expect(caseOnly({ set: { unpin: 'a' } })).toBe(true)
  expect(caseOnly({ set: { folder: '/w', state: 's' } })).toBe(true)
  expect(caseOnly({ set: { pin: { id: 'a' }, status: 'done' } })).toBe(false)
})
