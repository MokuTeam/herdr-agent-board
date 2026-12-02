// A plugin archive read as data (#590, core/tar.ts): what `git archive` writes is read whole, with
// its commit, the board's own checkout too; a path outside, any link, a wrong checksum and an
// archive cut short are refused before anything is written.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readTar, safeTarPath, type TarRead, writeTar } from '../../src/core/tar.ts'
import { paxData, pluginRepo, tarOf } from '../support/plugin-tar.ts'
import { root } from '../support/sandbox.ts'

const read = (bytes: Uint8Array): TarRead => {
  const r = readTar(bytes)
  if ('error' in r) throw new Error(r.error)
  return r
}
const refused = (bytes: Uint8Array): string => {
  const r = readTar(bytes)
  if (!('error' in r)) throw new Error('read, not refused')
  return r.error
}

describe('readTar', () => {
  test("git archive's tar: every file with its content and the commit from the pax global header", () => {
    const dir = mkdtempSync(join(tmpdir(), 'tar-test-'))
    try {
      const repo = pluginRepo(join(dir, 'repo'))
      const r = read(repo.archive(repo.b))
      expect(r.comment).toBe(repo.b)
      const files = r.entries.filter(e => e.kind === 'file')
      expect(files.map(f => f.path).sort()).toEqual(['package.json', 'src/adapters/paths.ts', 'src/b.ts'])
      const paths = files.find(f => f.path === 'src/adapters/paths.ts')
      expect(paths?.kind === 'file' && new TextDecoder().decode(paths.data)).toBe('export const V = 2\n')
      expect(r.entries.filter(e => e.kind === 'folder').map(e => e.path)).toContain('src/adapters')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the board's own checkout at HEAD, at its real size: read whole, one file for each git tracks", () => {
    const head = Bun.spawnSync(['git', '-C', root, 'rev-parse', 'HEAD']).stdout.toString().trim()
    const tar = Bun.spawnSync(['git', '-C', root, 'archive', '--format=tar', head], { maxBuffer: 256 * 1024 * 1024 })
    expect(tar.exitCode).toBe(0)
    const r = read(new Uint8Array(tar.stdout))
    expect(r.comment).toBe(head)
    const tracked = Bun.spawnSync(['git', '-C', root, 'ls-tree', '-r', '--name-only', head])
      .stdout.toString()
      .trim()
      .split('\n')
    expect(r.entries.filter(e => e.kind === 'file').length).toBe(tracked.length)
  })

  test('the mode keeps only whether a file runs; a pax path stands for the short name', () => {
    const long = `${'a/'.repeat(80)}tool.sh`
    const r = read(
      tarOf([
        { name: 'x', type: 'x', data: paxData({ path: long }) },
        { name: 'short-name', data: '#!/bin/sh\n', mode: 0o775 },
        { name: 'plain.txt', data: 'hi', mode: 0o664 },
      ]),
    )
    expect(r.entries).toEqual([
      { kind: 'file', path: long, mode: 0o755, data: expect.any(Uint8Array) },
      { kind: 'file', path: 'plain.txt', mode: 0o644, data: expect.any(Uint8Array) },
    ])
    expect(r.comment).toBeNull()
  })

  test.each([['../evil.ts'], ['src/../../evil.ts'], ['/etc/passwd'], ['C:/Windows/evil.ts'], ['src\\..\\evil.ts']])(
    'a path outside is refused: %s',
    name => {
      const tar = tarOf([
        { name: 'ok.ts', data: '1' },
        { name, data: 'x' },
      ])
      expect(refused(tar)).toContain('a path that leaves the folder')
    },
  )

  test('a pax path outside is refused as the short name would be', () => {
    const tar = tarOf([
      { name: 'x', type: 'x', data: paxData({ path: '../../x' }) },
      { name: 'ok.ts', data: '1' },
    ])
    expect(refused(tar)).toContain('leaves the folder')
  })

  test('every link is refused, a hard link and one inside the folder too, and so is a device', () => {
    expect(refused(tarOf([{ name: 'l', type: '2', link: '../../etc' }]))).toContain('a link: l')
    expect(refused(tarOf([{ name: 'src/l', type: '2', link: '../package.json' }]))).toContain('a link: src/l')
    expect(refused(tarOf([{ name: 'h', type: '1', link: 'package.json' }]))).toContain('a link: h')
    expect(refused(tarOf([{ name: 'dev', type: '3' }]))).toContain('an entry of type')
  })

  test('a path under a file and a path written twice are refused', () => {
    const under = tarOf([
      { name: 'a', data: '1' },
      { name: 'a/b.ts', data: '2' },
    ])
    expect(refused(under)).toContain('a path under a file')
    const twice = tarOf([
      { name: 'a.ts', data: '1' },
      { name: 'a.ts', data: '2' },
    ])
    expect(refused(twice)).toContain('written twice')
  })

  test('a wrong checksum, an archive cut short and one with no end marker are refused', () => {
    expect(refused(tarOf([{ name: 'a.ts', data: '1' }], { badChecksum: 'a.ts' }))).toContain('wrong checksum')
    const whole = tarOf([{ name: 'a.ts', data: 'x'.repeat(2000) }])
    expect(refused(whole.subarray(0, 1024))).toContain('cut short')
    expect(refused(whole.subarray(0, whole.length - 1024))).toContain('end marker')
  })
})

describe('the path rule', () => {
  test('safeTarPath keeps a plain relative path and drops "." and empty segments', () => {
    expect(safeTarPath('./src//a.ts')).toBe('src/a.ts')
    expect(safeTarPath('src/')).toBe('src')
    for (const bad of ['', '/', '..', 'a/../..', '/a', 'C:a', 'a\\b', 'a\0b']) expect(safeTarPath(bad)).toBeNull()
  })
})

describe('writeTar', () => {
  test('round-trips files, modes, nested and empty folders, long >100-byte and UTF-8 paths', () => {
    const longPath = `${'dir/'.repeat(30)}file-name.txt`
    const utf8Path = 'папка/файл-тест.md'
    const enc = new TextEncoder()
    const bytes = writeTar([
      { kind: 'folder', path: 'sub' },
      { kind: 'folder', path: 'sub/empty' },
      { kind: 'file', path: 'sub/run.sh', mode: 0o755, data: enc.encode('#!/bin/sh\n') },
      { kind: 'file', path: 'note.txt', mode: 0o644, data: enc.encode('hello') },
      { kind: 'file', path: longPath, mode: 0o644, data: enc.encode('long') },
      { kind: 'file', path: utf8Path, mode: 0o644, data: enc.encode('utf8') },
    ])
    const parsed = read(bytes)
    expect(
      parsed.entries.map(e => ({ kind: e.kind, path: e.path, mode: e.kind === 'file' ? e.mode : undefined })),
    ).toEqual([
      { kind: 'folder', path: 'sub', mode: undefined },
      { kind: 'folder', path: 'sub/empty', mode: undefined },
      { kind: 'file', path: 'sub/run.sh', mode: 0o755 },
      { kind: 'file', path: 'note.txt', mode: 0o644 },
      { kind: 'file', path: longPath, mode: 0o644 },
      { kind: 'file', path: utf8Path, mode: 0o644 },
    ])
    const f = parsed.entries.find(e => e.path === utf8Path)
    expect(f?.kind === 'file' && new TextDecoder().decode(f.data)).toBe('utf8')
  })

  test('packs empty directory cleanly and rejects invalid paths', () => {
    expect(read(writeTar([]))).toEqual({ entries: [], comment: null })
    expect(() => writeTar([{ kind: 'file', path: '../escape.txt', mode: 0o644, data: new Uint8Array([1]) }])).toThrow(
      'invalid tar path',
    )
  })
})
