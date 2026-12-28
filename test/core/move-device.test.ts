// The rules both halves of a move to another device agree on (#616, core/move-device.ts): the
// arguments, what makes a folder travel, the pack as it crosses a link, the entries that go with it
// and the profile it runs in there.
import { expect, test } from 'bun:test'
import {
  changePathOk,
  entriesToCarry,
  type FolderFacts,
  isCarriedDuplicate,
  isMasterMoveEntry,
  MAX_CHANGE_BYTES,
  MAX_CHANGES,
  type MovePack,
  masterEntriesToRekey,
  movePackOf,
  moveWhyText,
  packFolder,
  parseMoveAny,
  profileOn,
  rekeyMovedEntry,
  rekeyMovedWatch,
} from '../../src/core/move-device.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import type { WatchEntry } from '../../src/core/watches.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const SHA = 'a'.repeat(64)
const HEAD = 'c'.repeat(40)

test('board move takes --device or --profile, never both, and checks the device id', () => {
  expect(parseMoveAny(['atlas', '--device', 'server-1'])).toEqual({
    targets: ['atlas'],
    device: 'server-1',
    dryRun: false,
  })
  expect(parseMoveAny(['atlas', 'ben', '--device', 'local', '--dry-run'])).toEqual({
    targets: ['atlas', 'ben'],
    device: 'local',
    dryRun: true,
  })
  expect(() => parseMoveAny(['atlas', '--profile', 'work', '--dry-run'])).toThrow(
    '--dry-run is for a move to another device',
  )
  expect(parseMoveAny(['atlas', '--profile', 'work'])).toEqual({ targets: ['atlas'], profile: 'work' })
  expect(parseMoveAny(['--json', '--profile', 'work', '--', 'Atlas [1a2b3c4d]', 'Проба 50%'])).toEqual({
    targets: ['Atlas [1a2b3c4d]', 'Проба 50%'],
    profile: 'work',
    json: true,
  })
  expect(parseMoveAny(['--device', 'server-1', '--dry-run', '--json', '--', '--leading-dash'])).toEqual({
    targets: ['--leading-dash'],
    device: 'server-1',
    dryRun: true,
    json: true,
  })
  expect(() => parseMoveAny(['atlas', '--device', 'server-1', '--profile', 'work'])).toThrow('not both')
  expect(() => parseMoveAny(['atlas', '--device', 'Server 1'])).toThrow('not a device id')
  expect(() => parseMoveAny(['atlas', '--device'])).toThrow('needs a device id')
  expect(() => parseMoveAny(['--device', 'server-1'])).toThrow('which sessions')
  expect(() => parseMoveAny(['atlas'])).toThrow('to which profile or device')
})

const clean: FolderFacts = {
  checkout: {
    root: '/w/atlas',
    url: 'git@github.com:anna/atlas.git',
    clean: true,
    branch: 'feature-x',
    pushed: true,
    head: HEAD,
  },
  subdir: 'web',
  identity: { name: 'Anna', email: 'anna@example.com' },
}

test('a clean pushed checkout on a branch travels, with its address, branch, folder below and author', () => {
  expect(packFolder(clean)).toEqual({
    ok: true,
    folder: {
      url: 'git@github.com:anna/atlas.git',
      address: 'github.com/anna/atlas',
      branch: 'feature-x',
      subdir: 'web',
      identity: { name: 'Anna', email: 'anna@example.com' },
      head: HEAD,
      deleted: [],
    },
  })
})

test('a folder that cannot travel is refused with its reason, cheapest first', () => {
  const c = clean.checkout as NonNullable<FolderFacts['checkout']>
  const why = (f: FolderFacts) => {
    const r = packFolder(f)
    return r.ok ? null : r.why.kind
  }
  expect(why({ ...clean, checkout: null })).toBe('no-checkout')
  expect(why({ ...clean, checkout: { ...c, url: null } })).toBe('no-remote')
  // A remote on this computer has no address another device can clone.
  expect(why({ ...clean, checkout: { ...c, url: '/srv/git/atlas.git' } })).toBe('no-remote')
  expect(why({ ...clean, subdir: null })).toBe('no-remote')
  expect(why({ ...clean, checkout: { ...c, branch: '' } })).toBe('detached')
  expect(why({ ...clean, checkout: { ...c, branch: 'a..b' } })).toBe('name')
  // Changes not read are refused as changes; read ones travel within the caps (the next test).
  expect(why({ ...clean, checkout: { ...c, clean: false } })).toBe('changes')
  expect(why({ ...clean, checkout: { ...c, pushed: false } })).toBe('unpushed')
  expect(moveWhyText({ kind: 'unpushed', branch: 'feature-x' })).toBe(
    'its branch feature-x is not pushed: push it first',
  )
  expect(moveWhyText({ kind: 'changes' })).toContain('untracked files count')
})

test('what is not committed travels within the caps; a link, a conflict or a name a device does not take is refused', () => {
  const c = { ...(clean.checkout as NonNullable<FolderFacts['checkout']>), clean: false }
  const changes = (over: Partial<NonNullable<FolderFacts['changes']>>) => ({
    ...clean,
    checkout: c,
    changes: { files: [{ path: 'web/a.ts', size: 10 }], deleted: ['old.ts'], odd: [], ...over },
  })
  const ok = packFolder(changes({}))
  expect(ok.ok && ok.folder.deleted).toEqual(['old.ts'])
  const why = (f: FolderFacts) => {
    const r = packFolder(f)
    return r.ok ? null : r.why
  }
  expect(why(changes({ odd: [{ path: 'link', why: 'link' }] }))).toEqual({
    kind: 'change-odd',
    path: 'link',
    why: 'link',
  })
  expect(why(changes({ files: [{ path: 'a/.git/config', size: 1 }] }))?.kind).toBe('change-odd')
  expect(why(changes({ deleted: ['..\\x'] }))?.kind).toBe('change-odd')
  expect(why(changes({ files: [{ path: 'big.bin', size: MAX_CHANGE_BYTES + 1 }] }))?.kind).toBe('change-too-large')
  const many = Array.from({ length: MAX_CHANGES }, (_, i) => ({ path: `f${i}`, size: 1 }))
  expect(why(changes({ files: many }))).toEqual({ kind: 'too-many-changes', n: MAX_CHANGES + 1 })
  const heavy = Array.from({ length: 5 }, (_, i) => ({ path: `h${i}`, size: MAX_CHANGE_BYTES }))
  expect(why(changes({ files: heavy }))?.kind).toBe('changes-too-large')
  // An unpushed branch is refused whatever is uncommitted.
  expect(why({ ...changes({}), checkout: { ...c, pushed: false } })?.kind).toBe('unpushed')
  expect(changePathOk('web/-x.ts')).toBe(true)
  expect(changePathOk('web/../x')).toBe(false)
  expect(changePathOk('C:x')).toBe(false)
})

const pack = (over: Partial<MovePack> = {}): Record<string, unknown> => ({
  v: 1,
  session: S,
  name: 'Atlas',
  category: 'atlas',
  profile: 'default',
  workspace: 'Atlas',
  cwd: '/w/atlas/web',
  folder: {
    url: 'git@github.com:anna/atlas.git',
    address: 'github.com/anna/atlas',
    branch: 'feature-x',
    subdir: 'web',
    head: HEAD,
    deleted: ['old.ts'],
  },
  files: [
    { kind: 'transcript', path: '', size: 10, sha256: SHA, mode: 0o644 },
    { kind: 'side', path: 'subagents/agent-1.jsonl', size: 3, sha256: 'b'.repeat(64), mode: 0o644 },
    { kind: 'history', path: 'f1@v1', size: 3, sha256: 'c'.repeat(64), mode: 0o755 },
  ],
  entries: [{ id: 'abc123', text: 'check the build', next: 1_800_000_000_000 }],
  trusted: true,
  from: 'laptop',
  ...over,
})

test('a pack that came over a link is checked field by field, never trusted as a path', () => {
  const ok = movePackOf(pack())
  expect('field' in ok ? ok.field : null).toBeNull()
  expect((ok as MovePack).files.map(f => f.mode)).toEqual([0o644, 0o644, 0o755])
  expect(ok).not.toHaveProperty('teamMaster')
  for (const teamMaster of [true, false])
    expect(movePackOf(pack({ teamMaster }))).toHaveProperty('teamMaster', teamMaster)
  const fieldOf = (over: Record<string, unknown>) => {
    const r = movePackOf({ ...pack(), ...over })
    return 'field' in r ? r.field : null
  }
  // Its sub-lane (#1251): kept when it is a sub-lane id, absent when the source had none.
  expect(ok).not.toHaveProperty('subLane')
  expect(movePackOf(pack({ subLane: 'ui' }))).toHaveProperty('subLane', 'ui')
  expect(fieldOf({ subLane: 'Bad Sub' })).toBe('subLane')
  expect(fieldOf({ session: '../x' })).toBe('session')
  expect(fieldOf({ profile: '' })).toBe('profile')
  // The address must be the URL's own: a node names its checkout by it.
  expect(fieldOf({ folder: { ...(pack().folder as object), address: 'github.com/other/x' } })).toBe('folder.url')
  expect(fieldOf({ folder: { ...(pack().folder as object), subdir: '../etc' } })).toBe('folder.subdir')
  const files = pack().files as Record<string, unknown>[]
  const withFile = (f: Record<string, unknown>) => fieldOf({ files: [files[0], f] })
  expect(withFile({ kind: 'side', path: '../../.ssh/id_ed25519', size: 1, sha256: SHA })).toBe('files')
  expect(withFile({ kind: 'side', path: '/etc/passwd', size: 1, sha256: SHA })).toBe('files')
  expect(withFile({ kind: 'history', path: 'a\\b', size: 1, sha256: SHA })).toBe('files')
  expect(withFile({ kind: 'transcript', path: '', size: 1, sha256: SHA })).toBe('files') // two transcripts
  expect(withFile({ kind: 'side', path: 'x', size: -1, sha256: SHA })).toBe('files')
  expect(withFile({ kind: 'side', path: 'x', size: 1, sha256: 'nothex' })).toBe('files')
  expect(fieldOf({ files: [files[1]] })).toBe('files') // no transcript
  expect(fieldOf({ entries: [{ id: 'x', text: 'y' }] })).toBe('entries')
  expect(fieldOf({ folder: { ...(pack().folder as object), head: 'main' } })).toBe('folder.head')
  expect(fieldOf({ folder: { ...(pack().folder as object), deleted: ['.git/hooks/pre-commit'] } })).toBe(
    'folder.deleted',
  )
  expect(withFile({ kind: 'change', path: 'web/a.ts', size: 1, sha256: SHA })).toBeNull()
  expect(withFile({ kind: 'change', path: '.git/config', size: 1, sha256: SHA })).toBe('files')
  expect(withFile({ kind: 'change', path: 'big', size: MAX_CHANGE_BYTES + 1, sha256: SHA })).toBe('files')
})

test("only a session's reminders travel: a restart, a sleep, a call report, or master-db-bound entries stay behind", () => {
  const entries = [
    { id: 'r1', key: S, text: 'look again', next: 5, name: 'Atlas', by: 'agent', cron: '0 9 * * *', pane: 'w1:p1' },
    { id: 'r2', key: S, text: '', next: 6, kind: 'restart' },
    { id: 'r3', key: S, text: '', next: 7, kind: 'sleep' },
    { id: 'r4', key: S, text: 'report', next: 8, kind: 'call', receipt: {} },
    { id: 'r5', key: 'other', text: 'not mine', next: 9 },
    { id: 'r6', key: S, text: 'wait for it', next: 10, noWake: true, idle: true },
    { id: 'r7', key: S, text: 'choose option', next: 11, decision: 'd1' },
    // Typed into Codex already (#1151), before the session moved to Claude Code: not typed again there.
    { id: 'r9', key: S, text: 'typed', next: 13, why: 'delivery-unknown', pendingSince: 14 },
    {
      id: 'r8',
      key: S,
      text: 'owner post',
      next: 12,
      ownerPosts: [{ thread: 't1', key: 'a-1', target: { key: S, name: 'Atlas' } }],
    },
  ]
  expect(entriesToCarry(entries, S)).toEqual([
    { id: 'r1', text: 'look again', next: 5, cron: '0 9 * * *', name: 'Atlas', by: 'agent' },
    { id: 'r6', text: 'wait for it', next: 10, noWake: true, idle: true },
  ])
})

test('masterEntriesToRekey filters master-held entries for the session and deduplicates pack entries', () => {
  const oldKey = `@server-1:${S}`
  const entries: ScheduleEntry[] = [
    { id: 'e1', key: oldKey, text: 'plain reminder', next: 1 },
    { id: 'e2', key: oldKey, text: 'held telegram', next: 2, kind: 'telegram' },
    { id: 'e3', key: oldKey, text: 'same in pack', next: 3 },
    { id: 'e4', key: oldKey, text: 'different text collision', next: 4 },
    { id: 'e5', key: oldKey, text: '', next: 5, kind: 'restart' },
    { id: 'e6', key: oldKey, text: '', next: 6, kind: 'sleep' },
    { id: 'e7', key: oldKey, text: 'call', next: 7, kind: 'call', receipt: {} },
    { id: 'e8', key: oldKey, text: 'verify', next: 8, kind: 'verify' },
    { id: 'e9', key: oldKey, text: 'resume', next: 9, kind: 'turn-resume' },
    { id: 'e10', key: '@server-2:other', text: 'other session', next: 10 },
  ]
  expect(entries.filter(e => isMasterMoveEntry(e, oldKey)).map(e => e.id)).toEqual(['e1', 'e2', 'e3', 'e4'])
  const carried = [
    { id: 'e3', text: 'same in pack' },
    { id: 'e4', text: 'original text' },
  ]
  expect(isCarriedDuplicate({ id: 'e4', text: 'different text collision' }, carried, false)).toBe(false)
  expect(isCarriedDuplicate({ id: 'e4', text: 'different text collision' }, carried, true)).toBe(true)
  expect(masterEntriesToRekey(entries, oldKey, carried, false).map(e => e.id)).toEqual(['e1', 'e2', 'e4'])
  expect(masterEntriesToRekey(entries, oldKey, carried, true).map(e => e.id)).toEqual(['e1', 'e2'])
})

test('rekeyMovedEntry updates session keys, strips stale device fields, and preserves synthetic/other refs', () => {
  const oldKey = `@laptop:${S}`
  const newKey = S
  const selfEntry: ScheduleEntry = {
    id: 'm1',
    key: oldKey,
    name: 'OldName',
    text: 'ping',
    next: 100,
    pane: 'w1:p5',
    cwd: '/laptop/repo',
    why: 'node-offline',
    tried: 50,
    waited: 10,
    gone: 1,
    pendingSince: 20,
    stuck: true,
    stuckSince: 20,
    stuckFor: 30,
    stuckWhy: 'dialog',
    stuckTold: ['s2'],
    from: { key: oldKey, name: 'OldName' },
    movedFrom: { key: oldKey, name: 'OldName' },
    cron: '0 * * * *',
    idle: true,
  }
  const rekeyed = rekeyMovedEntry(selfEntry, oldKey, newKey, { name: 'Atlas' })
  expect(rekeyed).toEqual({
    id: 'm1',
    key: newKey,
    name: 'Atlas',
    text: 'ping',
    next: 100,
    from: { key: newKey, name: 'Atlas' },
    movedFrom: { key: newKey, name: 'OldName' },
    cron: '0 * * * *',
    idle: true,
  })

  // Typed into Codex already (#1151): held as such, never due again.
  const typed = { ...selfEntry, why: 'delivery-unknown', codexTyped: { digest: 'd', at: 20 } }
  expect(rekeyMovedEntry(typed, oldKey, newKey)).toMatchObject({
    key: newKey,
    why: 'delivery-unknown',
    pendingSince: 20,
    codexTyped: { digest: 'd', at: 20 },
  })

  const synthEntry: ScheduleEntry = {
    id: 'm2',
    key: oldKey,
    text: 'thread note',
    next: 200,
    from: { key: 'threads', name: 'threads' },
  }
  expect(rekeyMovedEntry(synthEntry, oldKey, newKey)?.from).toEqual({ key: 'threads', name: 'threads' })

  const peerEntry: ScheduleEntry = {
    id: 'm3',
    key: oldKey,
    text: 'from peer',
    next: 300,
    from: { key: '@server-2:peer', name: 'Peer' },
  }
  expect(rekeyMovedEntry(peerEntry, oldKey, newKey)?.from).toEqual({ key: '@server-2:peer', name: 'Peer' })

  expect(rekeyMovedEntry({ id: 'm4', key: 'other', text: 'x', next: 1 }, oldKey, newKey)).toBeUndefined()
  expect(rekeyMovedEntry(selfEntry, oldKey, oldKey)).toBeUndefined()
})

test('rekeyMovedWatch updates key, name, cwd and clears stale pane and goneSince', () => {
  const oldKey = `@laptop:${S}`
  const watch: WatchEntry = {
    id: 'w1',
    kind: 'watch',
    key: oldKey,
    name: 'OldName',
    text: 'CI build',
    next: 500,
    pane: 'w1:p2',
    cwd: '/laptop/repo',
    goneSince: 400,
    from: { key: oldKey, name: 'OldName' },
    movedFrom: { key: oldKey, name: 'OldName' },
    probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
  }
  expect(rekeyMovedWatch(watch, oldKey, S, { name: 'Atlas', cwd: '/master/repo' })).toEqual({
    id: 'w1',
    kind: 'watch',
    key: S,
    name: 'Atlas',
    text: 'CI build',
    next: 500,
    cwd: '/master/repo',
    from: { key: S, name: 'Atlas' },
    movedFrom: { key: S, name: 'OldName' },
    probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
  })
  expect(rekeyMovedWatch(watch, 'other', S)).toBeUndefined()
  expect(rekeyMovedWatch(watch, oldKey, oldKey)).toBeUndefined()
})

test('rekeyMovedWatch preserves probe command/timing and all non-rekey fields across variants', () => {
  const oldKey = `@server-1:${S}`
  const newKey = `@server-2:${S}`
  const probe = { cmd: 'gh run view 42 --json status', everyMs: 300_000, timeoutMs: 15_000, silenceMs: 86_400_000 }
  const watch: WatchEntry = {
    id: 'w2',
    kind: 'watch',
    key: oldKey,
    name: 'Old',
    text: 'wait ci',
    next: 999,
    created: 111,
    pane: 'w2:p1',
    cwd: '/node/repo',
    by: 'agent',
    from: { key: 'watch', name: 'watch' },
    movedFrom: { key: 'earlier', name: 'Earlier' },
    probe,
    checks: 5,
    lastCheck: 888,
    errors: 2,
    lastError: 'exit 2',
    errorsTold: true,
    firstDone: true,
    silenceTold: false,
    goneSince: 777,
    claim: { pid: 99, at: 890 },
  }
  const next = rekeyMovedWatch(watch, oldKey, newKey, {
    name: 'New',
    probe: { cmd: 'evil', everyMs: 1, timeoutMs: 1, silenceMs: 1 },
    text: 'changed',
    next: 1,
    checks: 0,
  } as unknown as { name?: string; cwd?: string })
  expect(next).toEqual({
    id: 'w2',
    kind: 'watch',
    key: newKey,
    name: 'New',
    text: 'wait ci',
    next: 999,
    created: 111,
    cwd: '/node/repo',
    by: 'agent',
    from: { key: 'watch', name: 'watch' },
    movedFrom: { key: 'earlier', name: 'Earlier' },
    probe,
    checks: 5,
    lastCheck: 888,
    errors: 2,
    lastError: 'exit 2',
    errorsTold: true,
    firstDone: true,
    silenceTold: false,
    claim: { pid: 99, at: 890 },
  })
})

test("the profile there goes by each device's map of the master's ids", () => {
  const devices = { 'server-1': { profiles: { work: 'w1' } }, 'server-2': { profiles: {} } }
  expect(profileOn(devices, 'local', 'server-1', 'work')).toBe('w1')
  expect(profileOn(devices, 'local', 'server-1', 'default')).toBe('default')
  expect(profileOn(devices, 'server-1', 'local', 'w1')).toBe('work')
  expect(profileOn(devices, 'server-1', 'server-2', 'w1')).toBe('work')
  expect(profileOn(devices, 'server-2', 'server-1', 'work')).toBe('w1')
})

test('#1693 a queued attachment follows its session via the master without losing the file', () => {
  const entry = { id: 'abc123', key: S, text: 'hello', next: 12, attachments: ['/uploads/photo.png'] }
  const carried = entriesToCarry([entry], S)
  expect(carried).toEqual([])
  expect(masterEntriesToRekey([entry], S, carried, true)).toEqual([entry])
  expect(rekeyMovedEntry(entry, S, `@node:${S}`)?.attachments).toEqual(entry.attachments)
})
