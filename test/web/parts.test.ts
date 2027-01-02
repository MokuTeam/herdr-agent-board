// The page's parts (#1451, web/src/parts.ts): each comes once, says why it did not come, and is asked
// for ahead only when the page has nothing else to do. Then the built page itself in jsdom, in a process
// of its own (support/built-page.ts): its panels open from their parts, in either language, and a page
// from before an update says so.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STRINGS } from '../../src/core/i18n/strings.ts'
import { ownBuild } from '../../web/src/i18n/texts.ts'
import { Part, warmParts } from '../../web/src/parts.ts'

const g = globalThis as Record<string, unknown>
const before = new Map(
  ['fetch', 'requestIdleCallback', 'cancelIdleCallback', 'navigator'].map(k => [
    k,
    Object.getOwnPropertyDescriptor(g, k),
  ]),
)
const put = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true })
afterEach(() => {
  for (const [name, was] of before) {
    if (was) Object.defineProperty(g, name, was)
    else delete g[name]
  }
})

test('a part comes once, however many ask for it', async () => {
  let asked = 0
  const part = new Part([], async () => ({ n: ++asked }))
  expect(await Promise.all([part.load('en'), part.load('en')])).toEqual([null, null])
  expect(await part.load('ru')).toBe(null)
  expect([asked, part.module.get()]).toEqual([1, { n: 1 }])
})

test('one that does not come says why, and is asked for again next time: import() only once its files are here', async () => {
  // A browser may keep a failed import() for as long as the page is open, so none may fail for want of a connection.
  let imported = 0
  const part = new Part(['part-one.js?v=1', 'part-main.js?v=1'], async () => ++imported)
  const asked: string[] = []
  const board = (answer: (url: string) => Promise<Response>) =>
    put('fetch', (url: unknown) => {
      asked.push(String(url).replace(/^.*\//, ''))
      return answer(String(url))
    })
  const load = async () => [await part.load('en'), imported, part.module.get()]
  board(() => Promise.reject(new TypeError('Failed to fetch')))
  expect(await load()).toEqual(['offline', 0, null])
  // The part itself came, what it imports did not.
  board(url =>
    url.includes('main') ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(new Response('')),
  )
  expect(await load()).toEqual(['offline', 0, null])
  board(async () => new Response('', { status: 502 }))
  expect(await load()).toEqual(['offline', 0, null])
  board(async () => new Response('', { status: 404 }))
  expect(await load()).toEqual(['updated', 0, null])
  board(async () => new Response(''))
  expect(await load()).toEqual([null, 1, 1])
  expect(asked).toEqual(Array.from({ length: 5 }, () => ['part-one.js?v=1', 'part-main.js?v=1']).flat())
  // Here now: nothing is asked for again.
  expect(await load()).toEqual([null, 1, 1])
  expect(asked.length).toBe(10)
})

test('app.js under another address than its build has no parts', () => {
  // Not bundled by the server, a page has everything from the start.
  expect(ownBuild('http://board/app.js')).toBe(true)
})

describe('ahead of the first opening', () => {
  const parts = () => {
    const came: string[] = []
    const one = (name: string) => new Part([], async () => void came.push(name))
    return { came, list: [one('panels'), one('settings')] }
  }
  const settle = () => Bun.sleep(5)

  test('one after another once the page is idle, not before; called off, no more of them', async () => {
    let idle: () => void = () => {}
    const off: number[] = []
    put('requestIdleCallback', (run: () => void) => {
      idle = run
      return 7
    })
    put('cancelIdleCallback', (id: number) => off.push(id))
    const { came, list } = parts()
    const stop = warmParts('en', list)
    await settle()
    expect(came).toEqual([])
    idle()
    await settle()
    expect(came).toEqual(['panels', 'settings'])
    const again = parts()
    warmParts('en', again.list)()
    idle()
    await settle()
    expect(again.came).toEqual([])
    stop()
    expect(off).toEqual([7, 7])
  })

  test('not on a connection that asks to spare it', async () => {
    put('navigator', { connection: { saveData: true } })
    put('requestIdleCallback', (run: () => void) => run())
    const { came, list } = parts()
    warmParts('en', list)
    await settle()
    expect(came).toEqual([])
  })
})

describe('the page as a browser gets it', () => {
  async function run(...args: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'built-page-'))
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'support', 'built-page.ts'), dir, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      if (await child.exited) throw new Error(err.slice(-2000))
      return JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  for (const [lang, other] of [
    ['en', 'ru'],
    ['ru', 'en'],
  ] as const)
    test(`the board first (${lang}), then every panel from its part, and the other language when it is picked`, async () => {
      const page = await run(lang)
      expect(page.first).toEqual({ panels: false, settings: false })
      expect(page.hurried).toEqual(['cats-sheet'])
      expect(page.seen).toEqual(
        expect.arrayContaining([
          'settings-panel',
          'threads-sheet',
          'team-sheet',
          'todos-sheet',
          'cal-sheet',
          'sched-sheet',
          'time-sheet',
          'spend-sheet',
          'cats-sheet',
          'archive-sheet',
        ]),
      )
      // No key on show in place of its text, and one board: the parts run with the app.js the page runs.
      expect([page.raw, page.lang, page.boards]).toEqual([[], other, 1])
    }, 30_000)

  test('with the seasons off the page asks for no scene, whatever is opened (#1460)', async () => {
    const page = await run('en', 'bare')
    const asked = page.asked as string[]
    expect(page.parts).toEqual(expect.arrayContaining(['winter', 'seasons']))
    expect(asked).toEqual(expect.arrayContaining(['part-settings.js', 'part-panels.js']))
    expect(page.scenes).toEqual([])
    expect(page.boards).toBe(1)
  }, 30_000)

  test('with the snow on: the board, then the snow over the same cards; one that did not come is asked for again (#1460)', async () => {
    const page = await run('en', 'snow')
    expect(page.early).toEqual([])
    // Snow, the shared scene engine and the figure also used by the tree window.
    expect(page.asked).not.toContain('part-tree-window.js')
    expect(page.snow).toEqual({ before: { cards: true, asked: 3, snow: false, notes: [] }, same: true, on: '1' })
    expect([page.raw, page.boards]).toEqual([[], 1])
  }, 30_000)

  test('there and back: a language left before the parts came has every text when it is on show again', async () => {
    const page = await run('en', 'back')
    expect([page.raw, page.lang, page.boards]).toEqual([[], 'en', 1])
    expect((page.seen as string[]).length).toBeGreaterThan(8)
  }, 30_000)

  test('the language on show picked again while another is on its way: it stays, and the board keeps it', async () => {
    const page = await run('en', 'picked')
    expect(page.picked).toEqual({ shows: ['ru', 'en'], posted: ['ru', 'en'], notes: [] })
    expect(page.lang).toBe('en')
  }, 30_000)

  test('no connection for a moment: a note for the panel and one for the language, and both come later', async () => {
    const page = await run('en', 'dropped')
    const note = `${STRINGS.en['error.partOffline']}${STRINGS.en['error.reload']}`
    expect(page.dropped).toEqual({ notes: [note, note], lang: 'en', settings: false })
    expect([page.lang, page.raw, page.boards]).toEqual(['ru', [], 1])
  }, 30_000)

  test('a page from before an update says so with a way out, opens nothing empty and keeps a draft', async () => {
    const page = await run('en', 'gone')
    // For the panel that was asked for, and for the snow, which has no part here either.
    const note = `${STRINGS.en['error.partUpdated']}${STRINGS.en['error.reload']}`
    expect(page.notes).toEqual([note, note])
    expect((page.asked as string[]).filter(name => name === 'part-winter.js')).toEqual(['part-winter.js'])
    expect([page.draft, page.settingsPressed, page.raw, page.boards]).toEqual(['half a message', 'nav-board', [], 1])
  }, 30_000)
})
