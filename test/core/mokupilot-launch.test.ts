// Core unit tests for Launch / Show MokuPilot (#956): launcher.json / app.json parsing,
// status validation, target device selection, and node door allowlist for /api/node/mokupilot/launch.
import { describe, expect, test } from 'bun:test'
import {
  type MokupilotDeviceCandidate,
  mokupilotStatusOf,
  parseMokupilotApp,
  parseMokupilotLauncher,
  pickMokupilotTarget,
} from '../../src/core/mokupilot.ts'
import { doorRefusal } from '../../src/core/node-door.ts'

describe('parseMokupilotLauncher', () => {
  test('accepts v:1 launcher.json and rejects unknown v or shell executables', () => {
    expect(
      parseMokupilotLauncher({
        v: 1,
        version: '1.2.3',
        repo: '/opt/MokuPilot',
        platform: 'linux',
        argv: ['/opt/MokuPilot/.venv/bin/python', '/opt/MokuPilot/run.py', 'ui'],
        cwd: '/opt/MokuPilot',
        updated: 1795000000.5,
      }),
    ).toEqual({
      ok: true,
      data: {
        v: 1,
        version: '1.2.3',
        repo: '/opt/MokuPilot',
        platform: 'linux',
        argv: ['/opt/MokuPilot/.venv/bin/python', '/opt/MokuPilot/run.py', 'ui'],
        cwd: '/opt/MokuPilot',
        updated: 1795000000.5,
      },
    })

    expect(parseMokupilotLauncher({ v: 2, argv: ['/opt/mp'] })).toEqual({ ok: false, reason: 'version', version: 2 })
    expect(parseMokupilotLauncher({ argv: ['/opt/mp'] })).toEqual({
      ok: false,
      reason: 'version',
      version: undefined,
    })
    expect(parseMokupilotLauncher({ v: 1, argv: ['C:\\MokuPilot\\meet.cmd', 'ui'] })).toEqual({
      ok: false,
      reason: 'shell',
    })
    expect(parseMokupilotLauncher({ v: 1, argv: ['cmd.exe', '/c', 'meet'] })).toEqual({ ok: false, reason: 'shell' })
    expect(parseMokupilotLauncher({ v: 1, argv: [] })).toEqual({ ok: false, reason: 'invalid' })
    expect(parseMokupilotLauncher(null)).toEqual({ ok: false, reason: 'invalid' })
  })
})

describe('parseMokupilotApp & mokupilotStatusOf', () => {
  test('validates app.json pid and status shapes', () => {
    expect(parseMokupilotApp({ pid: 4321, started: 1795000000.2, version: '1.2.3' })).toEqual({
      pid: 4321,
      started: 1795000000.2,
      version: '1.2.3',
    })
    expect(parseMokupilotApp({ pid: 0 })).toBeNull()
    expect(parseMokupilotApp({ pid: -5 })).toBeNull()
    expect(parseMokupilotApp({ pid: '4321' })).toBeNull()

    expect(mokupilotStatusOf({ installed: true, running: false, version: '1.0.0' })).toEqual({
      installed: true,
      running: false,
      version: '1.0.0',
    })
    expect(mokupilotStatusOf({ installed: true, running: true, version: null })).toEqual({
      installed: true,
      running: true,
      version: null,
    })
    expect(mokupilotStatusOf({ installed: 'yes', running: false, version: null })).toBeNull()
  })
})

describe('pickMokupilotTarget', () => {
  const dev = (
    id: string,
    installed: boolean,
    opts: Partial<MokupilotDeviceCandidate> = {},
  ): MokupilotDeviceCandidate => ({
    id,
    title: id,
    local: id === 'local',
    online: true,
    status: { installed, running: false, version: installed ? '1.0.0' : null },
    ...opts,
  })

  test('picks viewer device when it has MokuPilot, even if another comes first in order', () => {
    const list = [dev('win-pc', true, { addresses: ['100.64.0.10'] }), dev('local', true)]
    expect(pickMokupilotTarget(list, { peer: '127.0.0.1', forwardedFor: null }, [])?.candidate.id).toBe('local')
    expect(pickMokupilotTarget(list, { peer: '127.0.0.1', forwardedFor: null }, [])?.why).toBe('viewer')

    // Viewer on win-pc (via proxy X-Forwarded-For or direct peer): picks win-pc even when local is first.
    const localFirst = [dev('local', true), dev('win-pc', true, { addresses: ['100.64.0.10'] })]
    expect(
      pickMokupilotTarget(localFirst, { peer: '127.0.0.1', forwardedFor: '100.64.0.10' }, ['100.64.0.1']),
    ).toMatchObject({ candidate: { id: 'win-pc' }, why: 'viewer' })
    expect(pickMokupilotTarget(localFirst, { peer: '100.64.0.10', forwardedFor: null }, ['100.64.0.1'])).toMatchObject({
      candidate: { id: 'win-pc' },
      why: 'viewer',
    })
  })

  test('falls back to the only device with MokuPilot when viewer does not have it', () => {
    const list = [dev('local', false), dev('mac-studio', true, { addresses: ['100.64.0.20'] })]
    expect(pickMokupilotTarget(list, { peer: '127.0.0.1', forwardedFor: null }, [])).toMatchObject({
      candidate: { id: 'mac-studio' },
      why: 'only',
    })
  })

  test('falls back to device order when viewer does not have MokuPilot and multiple devices have it', () => {
    const list = [
      dev('local', false),
      dev('mac-studio', true, { addresses: ['100.64.0.20'] }),
      dev('win-pc', true, { addresses: ['100.64.0.10'] }),
    ]
    expect(pickMokupilotTarget(list, { peer: '127.0.0.1', forwardedFor: null }, [])).toMatchObject({
      candidate: { id: 'mac-studio' },
      why: 'order',
    })
  })

  test('skips offline devices in favor of online ones, and returns null when none has MokuPilot', () => {
    const list = [
      dev('win-pc', true, { online: false, addresses: ['100.64.0.10'] }),
      dev('mac-studio', true, { online: true, addresses: ['100.64.0.20'] }),
    ]
    expect(pickMokupilotTarget(list, { peer: '100.64.0.10', forwardedFor: null }, [])).toMatchObject({
      candidate: { id: 'mac-studio' },
      why: 'only',
    })
    expect(pickMokupilotTarget([dev('local', false), dev('mac-studio', false)], null, [])).toBeNull()
  })
})

describe('node door route /api/node/mokupilot/launch', () => {
  test('allows POST /api/node/mokupilot/launch and refuses GET or encoded paths', () => {
    expect(doorRefusal('POST', '/api/node/mokupilot/launch', '/api/node/mokupilot/launch')).toBeNull()
    expect(doorRefusal('GET', '/api/node/mokupilot/launch', '/api/node/mokupilot/launch')).toEqual({
      status: 404,
      error: 'not found',
    })
    expect(doorRefusal('POST', '/api/node/mokupilot/%6Caunch', '/api/node/mokupilot/launch')).toEqual({
      status: 404,
      error: 'not found',
    })
  })
})
