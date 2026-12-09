// What a node says of its machine's load (core/sysload.ts), from what each system gives: fixtures of
// /proc/meminfo (Linux), `vm_stat` (macOS on Apple silicon and Intel) and the figures Node has on
// Windows.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cgroupMemory, linuxPressure, memoryReading, type SysLoad } from '../../src/adapters/sysload.ts'
import { housekeepingConfig, planMemoryGuard } from '../../src/core/housekeeping.ts'
import {
  bytesToMb,
  cgroupV2Ancestors,
  loadOf,
  meminfoAvailableMb,
  meminfoSwapUsedMb,
  parseCgroupMemory,
  parseProcLoadavg,
  parsePsiMemorySomeAvg10,
  vmStatAvailableMb,
} from '../../src/core/sysload.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const fixture = (name: string): string => readFileSync(join(import.meta.dir, '..', 'fixtures', 'sysload', name), 'utf8')

describe('memory available', () => {
  test('Linux: MemAvailable of /proc/meminfo, in MB', () => {
    expect(meminfoAvailableMb(fixture('meminfo-linux.txt'))).toBe(21480)
    // MemFree is not MemAvailable: a kernel before 3.14 has none, and nothing is guessed.
    expect(meminfoAvailableMb(fixture('meminfo-old-kernel.txt'))).toBeNull()
    expect(meminfoAvailableMb('')).toBeNull()
    expect(meminfoAvailableMb(fixture('meminfo-linux.txt').replaceAll('\n', '\r\n'))).toBe(21480)
  })

  test('macOS: free, inactive and purgeable pages of vm_stat, at the page size it names', () => {
    // (5000 + 380000 + 15000) pages of 16384 bytes
    expect(vmStatAvailableMb(fixture('vm_stat-arm64.txt'))).toBe(6250)
    // (262144 + 524288 + 262144) pages of 4096 bytes
    expect(vmStatAvailableMb(fixture('vm_stat-intel.txt'))).toBe(4096)
    // speculative, wired and compressed pages are not counted
    const arm = fixture('vm_stat-arm64.txt')
    expect(
      vmStatAvailableMb(arm.replace('Pages speculative:                         2000.', 'Pages speculative: 999999.')),
    ).toBe(6250)
    expect(vmStatAvailableMb(arm.replace(/^Pages purgeable:.*$/m, ''))).toBeNull()
    expect(vmStatAvailableMb(arm.replace('(page size of 16384 bytes)', ''))).toBeNull()
  })

  test('Windows: the free physical memory the system gives, in MB', () => {
    const win = JSON.parse(fixture('windows.json')) as { freemem: number; totalmem: number; loadavg: number[] }
    expect(bytesToMb(win.freemem)).toBe(8704)
    expect(bytesToMb(win.totalmem)).toBe(32651)
    expect(bytesToMb(-1)).toBeNull()
    expect(bytesToMb(Number.NaN)).toBeNull()
  })
})

describe('load averages', () => {
  test('rounded to two places; null on Windows, whose zeros are no load', () => {
    expect(loadOf('linux', [0.4234, 0.6149, 0.58])).toEqual([0.42, 0.61, 0.58])
    expect(loadOf('darwin', [2, 1.5, 1])).toEqual([2, 1.5, 1])
    const win = JSON.parse(fixture('windows.json')) as { loadavg: number[] }
    expect(loadOf('win32', win.loadavg)).toBeNull()
    expect(loadOf('linux', [1, 2])).toBeNull()
  })
})

describe('cgroup v2 memory', () => {
  test('cgroupV2Ancestors extracts unified path deepest-first and rejects invalid paths', () => {
    expect(cgroupV2Ancestors('0::/user.slice/user-1001.slice/herdr.service\n')).toEqual([
      'user.slice/user-1001.slice/herdr.service',
      'user.slice/user-1001.slice',
      'user.slice',
      '',
    ])
    expect(cgroupV2Ancestors('12:pids:/a\r\n0::/\r\n')).toEqual([''])
    expect(cgroupV2Ancestors('1:name=systemd:/foo\n')).toEqual([])
    expect(cgroupV2Ancestors('0::/user.slice/../etc\n')).toEqual([])
  })

  test('parseCgroupMemory prefers memory.high, falls back to memory.max, and clamps headroom at 0', () => {
    const MB = 1024 * 1024
    expect(parseCgroupMemory(String(11776 * MB), String(13000 * MB), String(11676 * MB))).toEqual({
      limitMb: 11776,
      headroomMb: 100,
    })
    expect(parseCgroupMemory('max\n', String(13000 * MB), String(12000 * MB))).toEqual({
      limitMb: 13000,
      headroomMb: 1000,
    })
    expect(parseCgroupMemory('max\n', 'max\n', '1000\n')).toBeNull()
    expect(parseCgroupMemory(String(1000 * MB), 'max', null)).toBeNull()
    expect(parseCgroupMemory(String(1000 * MB), 'max', String(1200 * MB))).toEqual({ limitMb: 1000, headroomMb: 0 })
  })

  test('cgroupMemory walks nearest ancestor with a limit on Linux and returns null elsewhere', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cg-test-'))
    dirs.push(root)
    const procFile = join(root, 'proc-cgroup')
    const svc = join(root, 'user.slice', 'user-1001.slice', 'herdr.service')
    const slice = join(root, 'user.slice', 'user-1001.slice')
    mkdirSync(svc, { recursive: true })
    writeFileSync(procFile, '0::/user.slice/user-1001.slice/herdr.service\n')
    writeFileSync(join(svc, 'memory.high'), 'max\n')
    writeFileSync(join(svc, 'memory.max'), 'max\n')
    writeFileSync(join(svc, 'memory.current'), '104857600\n')

    expect(await cgroupMemory('linux', { procCgroup: procFile, cgroupRoot: root })).toBeNull()

    const MB = 1024 * 1024
    writeFileSync(join(slice, 'memory.high'), `${11776 * MB}\n`)
    writeFileSync(join(slice, 'memory.max'), `${13000 * MB}\n`)
    writeFileSync(join(slice, 'memory.current'), `${11676 * MB}\n`)
    expect(await cgroupMemory('linux', { procCgroup: procFile, cgroupRoot: root })).toEqual({
      limitMb: 11776,
      headroomMb: 100,
    })

    writeFileSync(join(slice, 'memory.high'), 'max\n')
    expect(await cgroupMemory('linux', { procCgroup: procFile, cgroupRoot: root })).toEqual({
      limitMb: 13000,
      headroomMb: 1324,
    })

    expect(await cgroupMemory('win32', { procCgroup: procFile, cgroupRoot: root })).toBeNull()
    expect(await cgroupMemory('darwin', { procCgroup: procFile, cgroupRoot: root })).toBeNull()
  })

  test('reclaimable page cache (inactive_file) is not used memory: 13.9 GB current under a 13.7 GB high is ok', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cg-test-'))
    dirs.push(root)
    const procFile = join(root, 'proc-cgroup')
    writeFileSync(procFile, '0::/herdr.slice\n')
    const slice = join(root, 'herdr.slice')
    mkdirSync(slice)
    const gb = (n: number): string => `${Math.round(n * 1024 ** 3)}\n`
    writeFileSync(join(slice, 'memory.high'), gb(13.7))
    writeFileSync(join(slice, 'memory.current'), gb(13.9))
    const read = () => cgroupMemory('linux', { procCgroup: procFile, cgroupRoot: root })

    // Without memory.stat all of current counts, and nothing is left.
    expect((await read())?.headroomMb).toBe(0)

    writeFileSync(
      join(slice, 'memory.stat'),
      `anon ${gb(5.8)}file ${gb(7)}active_file ${gb(1.3)}inactive_file ${gb(5.7)}`,
    )
    const got = await read()
    expect(got).toEqual({ limitMb: 14028, headroomMb: 5632 })
    const plan = planMemoryGuard({
      memAvailableMb: 8192,
      memTotalMb: 16_000,
      cpus: 8,
      cfg: housekeepingConfig({ memory: { on: true } }).memory,
      slice: got,
      items: [],
      warned: false,
    })
    expect([plan.bound, plan.level]).toEqual(['slice', 'ok'])

    // Headroom never passes the limit, whatever the two files say between two reads.
    writeFileSync(join(slice, 'memory.current'), gb(1))
    expect((await read())?.headroomMb).toBe(14028)
  })
})

describe('Linux /proc pressure signals (#1208)', () => {
  test('parses swap used from /proc/meminfo, PSI memory some avg10, and /proc/loadavg fixtures', () => {
    expect(meminfoSwapUsedMb(fixture('meminfo-linux.txt'))).toBe(0)
    expect(meminfoSwapUsedMb(fixture('meminfo-swap-high.txt'))).toBe(1536)
    expect(meminfoSwapUsedMb(fixture('meminfo-swap-high.txt').replaceAll('\n', '\r\n'))).toBe(1536)
    expect(meminfoSwapUsedMb(fixture('meminfo-old-kernel.txt'))).toBeNull()
    expect(meminfoSwapUsedMb('')).toBeNull()

    expect(parsePsiMemorySomeAvg10(fixture('psi-memory-high.txt'))).toBe(28.4)
    expect(parsePsiMemorySomeAvg10(fixture('psi-memory-low.txt'))).toBe(1.25)
    expect(parsePsiMemorySomeAvg10('full avg10=12.00 avg60=5.00 avg300=1.00 total=10\n')).toBeNull()
    expect(parsePsiMemorySomeAvg10('')).toBeNull()

    expect(parseProcLoadavg(fixture('loadavg-high.txt'))).toEqual([18.5, 14.2, 10.1])
    expect(parseProcLoadavg(fixture('loadavg-low.txt'))).toEqual([1.25, 0.9, 0.8])
    expect(parseProcLoadavg('bad')).toBeNull()
  })

  test('linuxPressure reads /proc fixture files on Linux and returns null on non-Linux', async () => {
    const fixDir = join(import.meta.dir, '..', 'fixtures', 'sysload')
    const opts = {
      meminfo: join(fixDir, 'meminfo-swap-high.txt'),
      psiMemory: join(fixDir, 'psi-memory-high.txt'),
      loadavg: join(fixDir, 'loadavg-high.txt'),
    }
    expect(await linuxPressure('linux', opts)).toEqual({
      swapUsedMb: 1536,
      psiMemSomeAvg10: 28.4,
      load1m: 18.5,
    })
    expect(await linuxPressure('linux', { ...opts, psiMemory: join(fixDir, 'missing.txt') })).toEqual({
      swapUsedMb: 1536,
      psiMemSomeAvg10: null,
      load1m: 18.5,
    })
    expect(await linuxPressure('darwin', opts)).toBeNull()
    expect(await linuxPressure('win32', opts)).toBeNull()
  })
})

test('#1207 memoryReading: the measure the memory guard and the start gate share, the lower headroom binding', async () => {
  const hw =
    (memAvailableMb: number | null): (() => Promise<SysLoad>) =>
    async () => ({
      cpus: 4,
      memTotalMb: 16_000,
      memAvailableMb,
      load: null,
    })
  const slice = await memoryReading(hw(8000), async () => ({ limitMb: 4000, headroomMb: 1500 }))
  expect(slice.hw.memAvailableMb).toBe(8000)
  expect(slice.reading).toMatchObject({ availableMb: 1500, bound: 'slice' })
  const host = await memoryReading(hw(1000), async () => ({ limitMb: 4000, headroomMb: 1500 }))
  expect(host.reading).toMatchObject({ availableMb: 1000, bound: 'host', slice: { headroomMb: 1500 } })
  const none = await memoryReading(hw(3000), async () => null)
  expect(none.reading).toEqual({ availableMb: 3000, bound: 'host', slice: null })
  const unknown = await memoryReading(hw(null), async () => null)
  expect(unknown.reading).toEqual({ availableMb: null, bound: null, slice: null })
})
