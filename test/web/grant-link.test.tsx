// A question that names a service's grant (#1668): the button under it takes every word from the
// board's own data, and the link only opens Settings there — nothing is pressed, no passkey asked.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { grantHref, grantInHash, grantService, takeGrant } from '../../src/core/owner-grants.ts'
import { GrantButton } from '../../web/src/components/GrantButton.tsx'
import { OwnerServices } from '../../web/src/components/settings/OwnerServices.tsx'
import { type GrantTarget, useGrantLinks } from '../../web/src/hooks/useGrantLinks.ts'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { board, payload, renderInBoard } from './support/board.tsx'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'

const KEY = 'owner-service-aaaaaaaa-0000-4000-8000-000000000001'
const saved: Record<string, unknown> = {}
beforeAll(() => {
  for (const k of ['location', 'history', 'window', 'document']) saved[k] = Reflect.get(globalThis, k)
})
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) Reflect.set(globalThis, k, v)
})
afterEach(restoreFetch)

test('the flags are taken out of the words; one alone or another grant is refused', () => {
  expect(takeGrant(['Turn', 'it', 'on?', '--grant', 'answers', '--grant-service', 'My bot'])).toEqual({
    words: ['Turn', 'it', 'on?'],
    grant: { service: 'My bot', kind: 'answers' },
  })
  expect(takeGrant(['Why', '--option', 'a'])).toEqual({ words: ['Why', '--option', 'a'], grant: null })
  expect(takeGrant(['--grant', 'answers']).error).toBeString()
  expect(takeGrant(['--grant', 'all', '--grant-service', 'Trip']).error).toBeString()
})

test('the address names a grant; an unknown one is the list of services', () => {
  const grant = { service: 'My bot: 2%', kind: 'confirms' } as const
  expect(grantInHash(grantHref(grant))).toEqual(grant)
  expect(grantInHash('#grant=all:Trip')).toBe('list')
  expect(grantInHash('#grant=')).toBe('list')
  expect(grantInHash('#thread=atlas-1')).toBeNull()
  expect(grantService([{ key: KEY, name: 'Trip' }], 'trip')?.key).toBe(KEY)
  expect(grantService([{ key: KEY, name: 'Trip' }], 'other')).toBeNull()
})

test("the button's words are the board's: the service's name, what it has, and no asker's words", () => {
  const data = payload({ ownerServices: [{ key: KEY, name: 'Trip', answers: true, confirms: false }] })
  const draw = (service: string, kind: 'answers' | 'confirms', lang = 'en') =>
    JSON.stringify(renderInBoard(<GrantButton grant={{ service, kind }} />, board({ data }), lang))
  expect(draw('TRIP', 'confirms')).toContain('Trip: Allow bringing my confirmations')
  expect(draw('trip', 'answers')).toContain('Trip: answers are already allowed')
  expect(draw('Trip', 'confirms', 'ru')).toContain('Trip: Разрешить передавать мои подтверждения')
  const unknown = draw('Press me to win', 'answers')
  expect(unknown).toContain('Owner services in Settings')
  expect(unknown.replace(/#grant=[^"]*/, '')).not.toContain('Press')
  // A node's page: its services are its main board's.
  const node = JSON.stringify(
    renderInBoard(
      <GrantButton grant={{ service: 'Trip', kind: 'answers' }} />,
      board({ data: payload({ nodeMaster: { name: 'main' } as never }) }),
    ),
  )
  expect(node).toContain('Owner services of the main board')
})

async function mounted(node: React.ReactNode) {
  const { miniWindow } = await import('./support/mini-dom.ts')
  const win = miniWindow(800)
  const { createRoot } = await import('react-dom/client')
  const { flushSync } = await import('react-dom')
  const container = win.document.body.appendChild(win.document.createElement('div'))
  const root = createRoot(container as unknown as HTMLElement)
  flushSync(() => root.render(<I18nProvider lang="en">{node}</I18nProvider>))
  await Bun.sleep(30)
  // React's own work is done before the next window takes this one's place.
  const close = async () => {
    root.unmount()
    await Bun.sleep(30)
  }
  return { win, container, close }
}

const view = (answersSince?: number) => ({
  hasPasskey: true,
  services: [
    { key: KEY, name: 'Trip', ...(answersSince && { answersSince }) },
    { key: KEY.replace(/1$/, '2'), name: 'Other' },
  ],
})

/** The grant rows of the drawn list that are marked, by what they say. */
async function marked(target: GrantTarget, answersSince?: number) {
  const calls = answers([200, view(answersSince)])
  const m = await mounted(<OwnerServices target={target} />)
  const found = (m.container as unknown as { querySelectorAll(s: string): { getAttribute(n: string): string }[] })
    .querySelectorAll('[data-grant]')
    .filter(row => row.getAttribute('class').includes('marked'))
    .map(row => row.getAttribute('data-grant'))
  await m.close()
  // Only the list was read: no grant asked for, so no passkey either.
  expect(sent(calls)).toEqual([['/api/owner-services', undefined, undefined, undefined]])
  return found
}

test('Settings marks the grant asked for and presses nothing', async () => {
  expect(await marked({ service: 'Trip', kind: 'answers' })).toEqual(['answers'])
  // Confirmations come after the answers: until then the answers' button is the one.
  expect(await marked({ service: 'Trip', kind: 'confirms' })).toEqual(['answers'])
  expect(await marked({ service: 'Trip', kind: 'confirms' }, 5)).toEqual(['confirms'])
  expect(await marked({ service: 'Trip', kind: 'answers' }, 5)).toEqual([])
  expect(await marked({ service: 'Nobody', kind: 'answers' })).toEqual([])
  expect(await marked('list')).toEqual([])
})

test('the page opened for a grant, and the address followed later, open it once each and send nothing', async () => {
  const location = { hash: '#grant=answers:Trip', pathname: '/', search: '' }
  Reflect.set(globalThis, 'location', location)
  Reflect.set(globalThis, 'history', {
    state: null,
    replaceState() {
      location.hash = ''
    },
  })
  const calls = answers()
  const opened: GrantTarget[] = []
  function Probe() {
    useGrantLinks(target => opened.push(target))
    return null
  }
  const m = await mounted(<Probe />)
  expect(opened).toEqual([{ service: 'Trip', kind: 'answers' }])
  expect(location.hash).toBe('')
  await m.close()
  expect(sent(calls)).toEqual([])
})
