// Case files on the page (#488, components/threads/CaseHead.tsx): a case's reference, its state with
// the author's name as the board knows it, and its sessions with where they are; nothing for a thread
// that is no case, or while the route sends no case (case files off).
import { expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CaseSessionView, PinView } from '../../src/core/work-cases.ts'
import type { Party, ThreadRow } from '../../src/core/work-threads.ts'
import { CaseHead } from '../../web/src/components/threads/CaseHead.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { board } from './support/board.tsx'

const NOW = Date.parse('2026-11-20T14:00:00Z')
const ANNA = '0f8fad5b-d9cb-469f-a165-70867728950e'
const anna: Party = { kind: 'session', key: ANNA, name: '0f8fad5b' }

const row = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  id: 'atlas-1-id',
  key: 'atlas-1',
  lane: 'atlas',
  title: 'Import mapping',
  summary: '',
  status: 'doing',
  waitingOn: '',
  proposed: null,
  assignee: anna,
  parent: null,
  scope: 'local',
  createdBy: { kind: 'owner' },
  createdAt: NOW,
  updatedAt: NOW,
  doneAt: null,
  rev: 1,
  parentKey: null,
  children: { done: 0, all: 0 },
  ...fields,
})

const sessions: CaseSessionView[] = [
  {
    key: ANNA,
    name: 'anna',
    holds: true,
    held: true,
    created: false,
    wrote: 2,
    last: NOW,
    state: 'archived',
    cwd: '/work',
  },
  {
    key: 'pane-wA:p3',
    name: 'ben cooper',
    holds: false,
    held: false,
    created: false,
    wrote: 1,
    last: NOW,
    state: 'up',
  },
]

const render = (node: ReactNode): string =>
  renderToStaticMarkup(
    <I18nProvider lang="en">
      <BoardContext.Provider value={board()}>{node}</BoardContext.Provider>
    </I18nProvider>,
  )

test('a case: its reference as a link, its state with its author by name, its sessions with where they are', () => {
  const html = render(
    <CaseHead
      head={row({
        ref: 'https://tracker.example/browse/ABC-12',
        state: { text: 'Mapped.\nNext: prices.', at: NOW, by: anna },
      })}
      sessions={sessions}
    />,
  )
  expect(html).toContain('class="wt-case"')
  expect(html).toContain('href="https://tracker.example/browse/ABC-12"')
  expect(html).toContain('Where it stands')
  expect(html).toMatch(/· anna<\/span>/)
  expect(html).toContain('Mapped.\nNext: prices.')
  expect(html).toContain('data-state="archived"')
  expect(html).toContain('>archived<')
  expect(html).toContain('>holds it<')
  expect(html).toContain('data-state="up"')
  expect(html).toContain('>pane-wA:p3<')
  // A bare id as code, not a link.
  expect(render(<CaseHead head={row({ ref: 'ABC-12' })} sessions={[]} />)).toContain('<code>ABC-12</code>')
})

test("a node's session: up on its device, or on its device and not known here", () => {
  const html = render(
    <CaseHead
      head={row({ ref: 'ABC-12' })}
      sessions={[
        { ...sessions[1], key: '@server-1:s-1', state: 'unknown', device: 'server-1' } as CaseSessionView,
        { ...sessions[1], key: '@server-1:s-2', state: 'up', device: 'server-1' } as CaseSessionView,
      ]}
    />,
  )
  expect(html).toContain('>on server-1, state not known here<')
  expect(html).toContain('>up on server-1<')
  expect(html).not.toContain('>gone<')
  const seen = render(
    <CaseHead
      head={row({ ref: 'ABC-12' })}
      sessions={[
        { ...sessions[1], key: '@server-1:s-1', state: 'up', device: 'server-1', seenAt: NOW } as CaseSessionView,
      ]}
    />,
  )
  expect(seen).toMatch(/>last seen up on server-1, [^<]+</)
})

test('no case: nothing drawn, also while case files are off (no sessions sent)', () => {
  expect(render(<CaseHead head={row()} sessions={[]} />)).toBe('')
  expect(render(<CaseHead head={row({ ref: 'ABC-12' })} sessions={undefined} />)).toBe('')
})

const pin = (fields: Partial<PinView> & Pick<PinView, 'id' | 'title' | 'target'>): PinView => ({
  at: NOW,
  by: anna,
  ...fields,
})

test('the top block: the folder chip opens the folder, the pins keep their order, each opens as its kind does', () => {
  const html = render(
    <CaseHead
      head={row()}
      sessions={[]}
      folders={[
        { path: '/work/be-64', name: 'be-64', exists: true },
        { path: '/srv/be', name: 'be', device: 'server-1' },
      ]}
      pins={[
        pin({ id: 'jira', title: 'Jira EA-22002', target: 'https://acme.atlassian.net/browse/EA-22002', kind: 'jira' }),
        pin({
          id: 'docx',
          title: 'Case v3',
          target: '/work/be-64/Case v3.docx',
          kind: 'docx',
          exists: true,
          mtime: NOW,
        }),
        pin({ id: 'old', title: 'Old sheet', target: '/work/be-64/old.xlsx', kind: 'xlsx', exists: false }),
        pin({ id: 'sub', title: 'Subthread', target: 'be-65', kind: 'thread' }),
      ]}
    />,
  )
  // Shown as a case with nothing but its top block.
  expect(html).toContain('class="wt-case"')
  // The folder: Quick Look's own chip, the full path in data-abs; a node's says its device and copies instead.
  expect(html).toContain('data-fs="dir" data-abs="/work/be-64"')
  expect(html).toContain('title="/work/be-64"')
  expect(html).toMatch(/class="fs-chip wt-top-folder" data-remote="" title="On server-1: \/srv\/be[^"]*"/)
  expect(html).not.toContain('data-abs="/srv/be"')
  // The pins, in the order given.
  const order = ['Jira EA-22002', 'Case v3', 'Old sheet', 'Subthread'].map(t => html.indexOf(`>${t}<`))
  expect(order.every(i => i > 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  // A link opens in a new tab as the feed's links do; a local file in Quick Look by its path.
  expect(html).toMatch(
    /<a class="fs-chip wt-top-pin ext" href="https:\/\/acme\.atlassian\.net\/browse\/EA-22002" target="_blank" rel="noopener noreferrer"/,
  )
  expect(html).toContain('data-fs="file" data-abs="/work/be-64/Case v3.docx"')
  // Its time comes from the disk; a missing file is marked, never left out.
  expect(html).toMatch(/Case v3<\/span><span class="wt-top-meta">changed /)
  expect(html).toMatch(/data-pin="old" data-fs="file" data-abs="\/work\/be-64\/old\.xlsx" data-missing=""/)
  expect(html).toContain('>missing<')
  // A pin without a file on disk to look at says when it was set.
  expect(html).toMatch(/Jira EA-22002<\/span><span class="wt-top-meta">set /)
  // A thread key is a button, not a link.
  expect(html).toMatch(/<button type="button" class="fs-chip wt-top-pin" title="be-65" data-pin="sub"/)
})

test('the top block: a missing folder is struck by its mark, none of it without a case, and no sessions sent means nothing', () => {
  const missing = render(
    <CaseHead head={row()} sessions={[]} folders={[{ path: '/gone', name: 'gone', exists: false }]} />,
  )
  expect(missing).toContain('data-missing=""')
  expect(missing).toContain('title="Not there: /gone"')
  expect(render(<CaseHead head={row()} sessions={[]} folders={[]} pins={[]} />)).toBe('')
  expect(
    render(
      <CaseHead
        head={row()}
        sessions={undefined}
        pins={[pin({ id: 'a', title: 'A', target: 'https://x.example/' })]}
      />,
    ),
  ).toBe('')
})

test('the top block’s chips are what the page’s file and link clicks already handle', async () => {
  const { webLinkOf } = await import('../../web/src/hooks/useFileLinks.ts')
  const html = render(
    <CaseHead
      head={row()}
      sessions={[]}
      pins={[pin({ id: 'a', title: 'A', target: 'https://docs.google.com/document/d/1/edit' })]}
    />,
  )
  const href = /href="([^"]+)"/.exec(html)?.[1] ?? ''
  const a = {
    href,
    getAttribute: (k: string) => (k === 'href' ? href : null),
    hasAttribute: () => false,
    matches: () => false,
    classList: { contains: () => false },
  }
  expect(
    webLinkOf(a as never, { href: 'http://localhost:12422/', origin: 'http://localhost:12422', pathname: '/' }),
  ).toBe(href)
})
