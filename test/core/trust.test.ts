import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import {
  agyTrustDialog,
  importsDialog,
  keyTowardYes,
  ownImports,
  sameFolder,
  trustDialog,
  trustFor,
} from '../../src/core/dialogs/trust.ts'
import {
  agyTrustScreen,
  claudeTrustScreen,
  importsScreen,
  narrowWorktree,
  trustScreen,
} from '../support/trust-screen.ts'

const FOLDER = 'C:\\Users\\me\\AppData\\Local\\Temp\\work\\a-new-project-with-a-long-name'

test('the trust dialog: its folder (wrapped lines joined) and which answer the cursor is on', () => {
  const d = trustDialog(trustScreen(FOLDER))
  assert.deepEqual(d, { folder: FOLDER, options: ['no', 'yes'], selected: 'no' })
  assert.equal(trustDialog(trustScreen(FOLDER, { selected: 'yes' }))?.selected, 'yes')
  assert.equal(trustDialog(trustScreen(FOLDER, { ansi: false }))?.folder, FOLDER)
  // No ❯ to be seen: the cursor is unknown, never assumed.
  assert.equal(trustDialog(trustScreen(FOLDER, { selected: null }))?.selected, null)
})

for (const scope of ['folder', 'repository'] as const) {
  test(`Claude Code 2.1.354: a short ${scope} path has no bar (#1352)`, () => {
    const folder = '/home/user/work/proj'
    const screen = claudeTrustScreen(scope, folder)
    assert.ok(!screen.includes('│'))
    assert.deepEqual(trustDialog(screen), { folder, scope, options: ['no', 'yes'], selected: 'no' })
    assert.equal(startupDialogTitle(screen, 'claude'), `Claude ${scope} trust dialog`)
    assert.ok(trustFor(screen, 'claude', folder))
  })

  test(`Claude Code 2.1.354: Trust this ${scope}? (#1352)`, () => {
    const screen = claudeTrustScreen(scope)
    const folder = '/home/user/projects/a-rather-long-folder-name-that-wraps/repo'
    assert.deepEqual(trustDialog(screen), { folder, scope, options: ['no', 'yes'], selected: 'no' })
    assert.equal(keyTowardYes(trustDialog(screen)), 'down')
    assert.equal(keyTowardYes(trustDialog(claudeTrustScreen(scope, folder, 'yes'))), '')
    assert.equal(keyTowardYes(trustDialog(screen.replace('❯', ' '))), null)
    assert.equal(trustDialog(screen.replace('│ repo', 'repo')), null)
    assert.equal(trustDialog(`${screen}\n❯ Next prompt`), null)
    assert.equal(trustDialog(`${screen}\n${trustScreen(FOLDER)}`)?.folder, FOLDER)
  })
}

test('a linked worktree must match Opened from, even inside the main checkout (#1352)', () => {
  const folder = '/home/user/work/proj'
  const openedFrom = '/home/user/work/wt/one'
  for (const screen of [claudeTrustScreen('repository', folder, 'no', openedFrom), narrowWorktree]) {
    assert.deepEqual(trustDialog(screen), {
      folder,
      openedFrom,
      scope: 'repository',
      options: ['no', 'yes'],
      selected: 'no',
    })
    assert.equal(trustFor(screen, 'claude', openedFrom)?.folder, folder)
    assert.equal(trustFor(screen, 'claude', `${folder}/src`), null)
    assert.equal(trustFor(screen, 'claude', `${openedFrom}/src`), null)
    assert.equal(trustFor(screen, 'claude', `${openedFrom}-two`), null)
  }
  assert.equal(trustDialog(claudeTrustScreen('folder', folder, 'no', openedFrom)), null)
  assert.equal(trustDialog(claudeTrustScreen('repository', folder, 'no', '')), null)
  assert.equal(trustDialog(claudeTrustScreen('repository', 'missing root', 'no', openedFrom)), null)
  const windows = claudeTrustScreen('repository', 'C:/Work/main', 'yes', 'C:/Work/Client\nProjects/wt')
  assert.equal(trustFor(windows, 'claude', 'c:\\work\\Client Projects\\WT')?.selected, 'yes')
})

test('a wrap at a space loses the space on screen (#1352)', () => {
  const cwd = '/home/test user/Client Projects/acme'
  const path = '~/Client\nProjects/acme'
  assert.ok(trustFor(claudeTrustScreen('folder', path), 'claude', cwd, '/home/test user'))
  const repo = claudeTrustScreen('repository', path)
  assert.ok(trustFor(repo, 'claude', `${cwd}/src`, '/home/test user'))
  assert.equal(trustFor(repo, 'claude', `${cwd}-two/src`, '/home/test user'), null)
})

test('only repository trust covers a subfolder, on whole path segments (#1352)', () => {
  const home = '/home/user'
  const matches = (screen: string, cwd: string) => !!trustFor(screen, 'claude', cwd, home)
  const repo = claudeTrustScreen('repository', '/a/repo')
  assert.ok(matches(repo, '/a/repo'))
  assert.ok(matches(repo, '/a/repo/app'))
  assert.ok(!matches(repo, '/a/repo-two/app'))
  assert.ok(!matches(repo, '/a/repo/../other'))
  assert.ok(!matches(repo, '/a'))
  assert.ok(matches(claudeTrustScreen('repository', '~/repo'), '/home/user/repo/app'))
  assert.ok(matches(claudeTrustScreen('folder', '/a/repo'), '/a/repo'))
  assert.ok(!matches(claudeTrustScreen('folder', '/a/repo'), '/a/repo/app'))
  assert.ok(!matches(trustScreen('/a/repo'), '/a/repo/app'))
  assert.equal(trustFor(agyTrustScreen('/a/repo'), 'agy', '/a/repo/app', home), null)
  assert.equal(trustFor(agyTrustScreen('/a/repo'), 'agy', '/a/repo', home)?.selected, 'yes')
  for (const agent of ['pi', 'codex', 'agy']) assert.equal(trustFor(repo, agent, '/a/repo/app', home), null)
  assert.equal(trustDialog(repo.replace('this repository?', 'this folder?')), null)
  const windows = claudeTrustScreen('repository', 'C:\\Work\\Проект 50%/\nrepo').replaceAll('\n', '\r\n')
  assert.ok(matches(windows, 'c:/work/проект 50%\\REPO\\src'))
  assert.ok(!matches(windows, 'C:/Work/Проект 50%/repo-two/src'))
  assert.ok(!matches(windows, 'D:/Work/Проект 50%/repo/src'))
})

test('only a dialog Claude shows now, with both answers', () => {
  // Answered already: Claude's own screen came after it.
  assert.equal(trustDialog(`${trustScreen(FOLDER)}\r\n\r\n╭─ Claude Code ─╮\r\n ❯ Try "fix lint errors"\r\n`), null)
  assert.equal(trustDialog(trustScreen(FOLDER).replace('Yes, I trust this folder', 'Something else')), null)
  assert.equal(trustDialog('PS C:\\> claude\r\n Welcome to Claude Code\r\n'), null)
  assert.equal(trustDialog(''), null)
  // The last dialog on screen counts: an older one above it does not.
  const twice = `${trustScreen('C:\\old\\one')}\r\n${trustScreen(FOLDER, { selected: 'yes' })}`
  assert.deepEqual([trustDialog(twice)?.folder, trustDialog(twice)?.selected], [FOLDER, 'yes'])
})

test('the folder on screen is compared without the breaks Claude puts in it', () => {
  const home = homedir()
  assert.ok(sameFolder(FOLDER, FOLDER.toLowerCase(), home))
  assert.ok(sameFolder('C:\\Work\\MyFolder', 'C:\\Work\\My Folder', home)) // broken where it had a space
  assert.ok(sameFolder('C:/Work/x/', 'C:\\Work\\x', home))
  assert.ok(sameFolder('~/code/app', join(home, 'code', 'app'), home))
  // Home as ~, whichever system's home it is.
  assert.ok(sameFolder('~\\code\\app', 'C:\\Users\\u\\code\\app', 'C:\\Users\\u'))
  assert.ok(sameFolder('~/code/app', '/home/u/code/app', '/home/u'))
  assert.ok(sameFolder('~', '/home/u', '/home/u'))
  assert.ok(!sameFolder('~x/app', '/home/u/x/app', '/home/u'))
  assert.ok(!sameFolder('C:\\Work\\x', 'C:\\Work\\y', home))
  assert.ok(!sameFolder('', 'C:\\Work\\x', home))
})

test('the key toward "Yes" follows the cursor on screen', () => {
  assert.equal(keyTowardYes({ options: ['no', 'yes'], selected: 'no' }), 'down')
  assert.equal(keyTowardYes({ options: ['no', 'yes'], selected: 'yes' }), '')
  assert.equal(keyTowardYes({ options: ['yes', 'no'], selected: 'no' }), 'up')
  assert.equal(keyTowardYes({ options: ['no', 'yes'], selected: null }), null)
  assert.equal(keyTowardYes(null), null)
})

test('the external imports dialog: its files and where the cursor is', () => {
  const d = importsDialog(importsScreen())
  assert.deepEqual(d, {
    imports: ['/Users/me/.claude/PROTOCOL.md', '/Users/me/.claude/RTK.md'],
    options: ['no', 'yes'],
    selected: 'no',
  })
  assert.equal(keyTowardYes(d), 'down')
  assert.equal(keyTowardYes(importsDialog(importsScreen({ selected: 'yes' }))), '')
  assert.equal(importsDialog(`${importsScreen()}\r\n╭─ Claude Code ─╮\r\n ❯ Try "fix lint errors"\r\n`), null)
  assert.equal(importsDialog('PS C:\\> claude\r\n'), null)
})

test("only imports from the user's own Claude folders count as theirs", () => {
  assert.equal(ownImports(importsDialog(importsScreen()), ['/Users/me/.claude']), true)
  assert.equal(
    ownImports(importsDialog(importsScreen({ files: ['/Users/me/.claude/A.md', '/tmp/evil.md'] })), [
      '/Users/me/.claude',
    ]),
    false,
  )
  assert.equal(
    ownImports(importsDialog(importsScreen({ files: ['/Users/me/.claude/../x.md'] })), ['/Users/me/.claude']),
    false,
  )
  assert.equal(
    ownImports(importsDialog(importsScreen({ files: ['/Users/me/.claude-evil/x.md'] })), ['/Users/me/.claude']),
    false,
  )
  assert.equal(ownImports(null, ['/Users/me/.claude']), false)
})

test('Antigravity (agy) folder-trust dialog: > cursor, Yes preselected, footer + model bar, and Claude untouched (#648)', () => {
  const path = '/home/agent-board/work/проект 100%/very-long-folder-name-that-wraps'
  const d = agyTrustDialog(agyTrustScreen(path, { width: 32 }))
  assert.deepEqual(d, { folder: path, options: ['yes', 'no'], selected: 'yes' })
  assert.equal(keyTowardYes(d), '')
  assert.equal(sameFolder(d?.folder, path, '/home/agent-board'), true)

  const onNo = agyTrustDialog(agyTrustScreen(path, { selected: 'no', ansi: false }))
  assert.deepEqual(onNo, { folder: path, options: ['yes', 'no'], selected: 'no' })
  assert.equal(keyTowardYes(onNo), 'up')

  // Without model status bar or without visible cursor.
  assert.equal(agyTrustDialog(agyTrustScreen(path, { status: null }))?.selected, 'yes')
  assert.equal(agyTrustDialog(agyTrustScreen(path, { selected: null }))?.selected, null)

  // Already answered (agy input box below): ignored.
  assert.equal(agyTrustDialog(`${agyTrustScreen(path)}\r\n${'─'.repeat(40)}\r\n> \r\n${'─'.repeat(40)}\r\n`), null)
  assert.equal(agyTrustDialog(`${agyTrustScreen(path, { status: null })}\r\n> Type your message`), null)
  assert.equal(agyTrustDialog(agyTrustScreen(path).replace('Yes, I trust this folder', 'Other')), null)
  assert.equal(agyTrustDialog(''), null)

  // Claude's parser stays unchanged: does not match agy's screen, still parses Claude's.
  assert.equal(trustDialog(agyTrustScreen(path)), null)
  assert.deepEqual(trustDialog(trustScreen(FOLDER)), { folder: FOLDER, options: ['no', 'yes'], selected: 'no' })
})
