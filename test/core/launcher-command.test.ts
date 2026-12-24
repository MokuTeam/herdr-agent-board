import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { useLanguage } from '../../src/core/lang.ts'
import {
  commandArgs,
  failureKind,
  isRefusedProgram,
  launcherError,
  launcherLabel,
  parseLauncherOutput,
  usesPlaceholder,
} from '../../src/core/launch/launcher-command.ts'

beforeEach(() => {
  useLanguage('en')
})

test('launch.command: one argument per element, optional groups, no values in the program', () => {
  const vars = {
    name: 'Acme "quoted" & co',
    cwd: 'C:\\Work\\My Folder',
    workspace: 'w2',
    message: '',
    messageFile: '',
    label: 'Acme',
    category: 'acme',
    workspaceLabel: '',
    sessionId: '',
  }
  const tpl = [
    'pwsh',
    '-File',
    'C:\\bin\\spawn-agent.ps1',
    '-Name',
    '{name}',
    '-Cwd',
    '{cwd}',
    '-Workspace',
    '{workspace}',
    ['-BriefFile', '{messageFile}'],
    '--tag={category}',
  ]
  assert.deepEqual(commandArgs(tpl, vars), {
    file: 'pwsh',
    args: [
      '-File',
      'C:\\bin\\spawn-agent.ps1',
      '-Name',
      'Acme "quoted" & co',
      '-Cwd',
      'C:\\Work\\My Folder',
      '-Workspace',
      'w2',
      '--tag=acme',
    ],
  })
  assert.deepEqual(commandArgs(tpl, { ...vars, messageFile: 'C:\\t\\m.txt' }).args.slice(8, 10), [
    '-BriefFile',
    'C:\\t\\m.txt',
  ])
  assert.throws(() => commandArgs(['run', '{shell}'], vars), /unknown placeholder \{shell\}/)
  assert.throws(() => commandArgs(['{cwd}\\evil.exe'], vars), /program itself/)
  assert.throws(() => commandArgs('pwsh -File x.ps1', vars), /must be a list/)
  assert.throws(() => commandArgs(['pwsh', 3], vars), /must be a list/)
  // cmd.exe reads its own command line: no cmd, .bat or .cmd as the program, by any spelling.
  for (const program of ['cmd', 'CMD.EXE', 'C:\\Windows\\System32\\cmd.exe', 'C:/tools/start.bat', 'launch.CMD'])
    assert.throws(() => commandArgs([program, '/c', '{name}'], vars), /cmd/, program)
  assert.doesNotThrow(() => commandArgs(['cmdlet-runner', '{name}'], vars))
  // The profile the session starts in: its id and its folder.
  assert.deepEqual(commandArgs(['x', '{profile}', '{profileDir}'], { profile: 'work', profileDir: 'C:\\w' }).args, [
    'work',
    'C:\\w',
  ])
  assert.ok(usesPlaceholder(tpl, 'messageFile'))
  assert.ok(!usesPlaceholder(tpl, 'sessionId'))
  assert.equal(launcherLabel(tpl), 'spawn-agent')
  assert.equal(launcherLabel(['/usr/local/bin/launch-claude', '{name}']), 'launch-claude')
})

test('what a launcher said: its pane when it worked, the reason when it did not', () => {
  assert.deepEqual(parseLauncherOutput('waiting…\npane=w2:p14 name=Acme agent=acme\n'), {
    pane: 'w2:p14',
    agent: 'acme',
  })
  assert.deepEqual(parseLauncherOutput('nothing'), {})
  // PowerShell 7 wraps the message over "| " lines under the code it points at, in color.
  const pwsh =
    '\x1b[31;1mException: \x1b[0mC:\\bin\\spawn-agent.ps1:46\x1b[0m\r\n\x1b[36;1mLine |\x1b[0m\r\n\x1b[36;1m  46 | \x1b[0m …   \x1b[36;1mthrow "Claude in $pane waits for a dialog"\x1b[0m\r\n\x1b[36;1m     | \x1b[31;1m     ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\x1b[0m\r\n\x1b[36;1m     | \x1b[31;1mClaude in w2:p14 waits for a dialog (folder trust?). Answer it in that tab, then: herdr agent prompt w2:p14\x1b[0m\r\n\x1b[36;1m     | \x1b[31;1m"/rename x" and send the brief.\x1b[0m\r\n'
  const e = launcherError('', pwsh)
  assert.equal(
    e.message,
    'Claude in w2:p14 waits for a dialog (folder trust?). Answer it in that tab, then: herdr agent prompt w2:p14 "/rename x" and send the brief.',
  )
  assert.equal(e.pane, 'w2:p14')
  assert.equal(failureKind(e.message), 'dialog')
  // Windows PowerShell puts it first, cut at the console's width, then where it was thrown.
  const legacy = `${'Claude in w2:p14 waits for a dialog (folder trust?). Answer it in that tab, then: herdr agent prompt w2:p14 "/rename x" and send the brief.'.replace(/^(.{120})/, '$1\r\n')}\r\nAt C:\\bin\\spawn-agent.ps1:46 char:5\r\n+     throw "Claude in $pane waits for a dialog"\r\n+     ~~~~~~~~~~\r\n    + CategoryInfo          : OperationStopped: (Claude in w2:p1...send the brief.:String) [], RuntimeException\r\n    + FullyQualifiedErrorId : Claude in w2:p14 waits\r\n`
  assert.equal(launcherError('', legacy).message, e.message)
  assert.equal(
    launcherError('', '\x1b[31mError: No such folder: C:\\nope\x1b[0m\n').message,
    'No such folder: C:\\nope',
  )
  // Bun's report of an uncaught error: the message, not the version on its last line (#1421).
  const bun = (code: string) =>
    `${code}error: herdr pane read: Unexpected answer\n      at herdr (/srv/board/src/adapters/herdr.ts:211:7)\n\nBun v1.4.3 (Linux x64)\n`
  for (const code of ['210 |   const out = await run(args)\n211 |   throw new Error(out)\n            ^\n', ''])
    assert.equal(launcherError('', bun(code)).message, 'herdr pane read: Unexpected answer')
  // An async system call has no place in the code: not the progress line printed before it.
  const enoent = `ENOENT: no such file or directory, open '/srv/x'\n    path: "/srv/x",\n syscall: "open",\n   errno: -2,\n    code: "ENOENT"\n\n`
  const end = '\nBun v1.4.3 (Linux x64)\n'
  assert.equal(
    launcherError('', `queued, 1 ahead\n${enoent}${end}`).message,
    "ENOENT: no such file or directory, open '/srv/x'",
  )
  // An error with a cause: the error itself, which comes first, with the cause's code shown or not.
  const outer =
    "3 | throw new Error('no pane', { cause })\n              ^\nerror: no pane\n      at /srv/x.ts:3:11\n\n"
  const inner =
    "2 | const cause = new Error('refused')\n                    ^\nerror: refused\n      at /srv/x.ts:2:15\n"
  for (const cause of [inner, enoent])
    assert.equal(launcherError('', `queued, 1 ahead\n${outer}${cause}${end}`).message, 'no pane')
  // A child that failed with a report of its own first: the launcher's error, not the child's.
  assert.equal(launcherError('', `${inner}${end}${outer}${end}`).message, 'no pane')
  assert.equal(failureKind('Claude did not get ready in w2:p1 within 120 s'), 'timeout')
  assert.equal(failureKind('No such folder: C:\\x'), 'folder')
  assert.equal(failureKind('anything', 'ENOENT'), 'launcher')
})

test('programs a launcher may not be: cmd, .bat and .cmd, by any spelling', () => {
  for (const program of [
    'cmd',
    'cmd.exe',
    'x.bat',
    'X.CMD',
    'CMD.EXE',
    'C:\\Windows\\System32\\cmd.exe',
    'C:/tools/start.bat',
  ])
    assert.ok(isRefusedProgram(program), program)
  for (const program of ['pwsh', 'node', 'bun.exe', 'cmdlet-runner', 'C:\\bin\\spawn-agent.ps1'])
    assert.ok(!isRefusedProgram(program), program)
})

test('a launch.command resumes through {resume}, left out for a new session', () => {
  // A session coming back from the archive (services/archive.ts) is resumed by its id.
  const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const template = [
    'pwsh',
    '-File',
    'start.ps1',
    '-Cwd',
    '{cwd}',
    ['-Resume', '{resume}'],
    ['-SessionId', '{sessionId}'],
  ]
  assert.deepEqual(commandArgs(template, { cwd: 'C:/x', resume: S, sessionId: '' }).args, [
    '-File',
    'start.ps1',
    '-Cwd',
    'C:/x',
    '-Resume',
    S,
  ])
  assert.deepEqual(commandArgs(template, { cwd: 'C:/x', resume: '', sessionId: OTHER }).args, [
    '-File',
    'start.ps1',
    '-Cwd',
    'C:/x',
    '-SessionId',
    OTHER,
  ])
  assert.ok(usesPlaceholder(template, 'resume'))
  assert.ok(!usesPlaceholder(['pwsh', '-File', 'start.ps1', '{cwd}'], 'resume'))
})
