// docs/design/nodes/browser/install.sh, the pieces a reinstall must not lose (#861): the native host
// wrapper hands the mokutab bridge the vault (BW_SESSION from the unlock unit's file, bw's own data
// folder), and each profile's default-profile.json names the default profile from the settings, not a
// stale one. The script is sourced with INSTALL_SH_FUNCTIONS_ONLY=1, so nothing of its root part runs.
// The wrapper runs on the server's /bin/sh as Chrome would start it. A Linux node's script: its
// wrappers hold Linux paths, so the file does not run on Windows.
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, '../../docs/design/nodes/browser/install.sh')
const sh = Bun.which('dash') ?? Bun.which('sh') ?? 'sh'
const bash = Bun.which('bash') ?? 'bash'
// A fake value, never a real session.
const FAKE_SESSION = 'fakeSessionForTest+/AbC=='

type Node = { root: string; env: Record<string, string> }

/** A node user's home in a temp folder with a space in its path, and the variables the functions read. */
function node(): Node {
  const root = mkdtempSync(join(tmpdir(), 'ab-browser-install-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home dir')
  const pkg = join(home, 'browser/mokutab/bridge/node_modules/@mokuhub/mokutab-bridge')
  mkdirSync(join(pkg, 'dist'), { recursive: true })
  // The bridge's launcher, faked: it prints what it was started with.
  writeFileSync(
    join(pkg, 'dist/run_host.sh'),
    '#!/bin/sh\nprintf "session=%s\\nappdata=%s\\nconfig=%s\\nargs=%s\\n" "$BW_SESSION" "$BITWARDENCLI_APPDATA_DIR" "$XDG_CONFIG_HOME" "$*"\n',
  )
  chmodSync(join(pkg, 'dist/run_host.sh'), 0o755)
  const bin = join(root, 'bin')
  mkdirSync(bin)
  // default_profile_json runs node; where there is none, Bun stands in.
  if (!Bun.which('node')) {
    writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`)
    chmodSync(join(bin, 'node'), 0o755)
  }
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    INSTALL_SH_FUNCTIONS_ONLY: '1',
    B: join(home, 'browser'),
    BWDIR: join(home, '.config/agent-board-bw'),
    BW_APPDATA: join(home, '.config/Bitwarden CLI'),
    PKG: pkg,
  }
  return { root, env }
}

/** Sources install.sh for its functions and runs one of them. */
function fn(n: Node, call: string, args: string[]): string {
  const r = spawnSync(bash, ['-c', `. "$0"; ${call} "$@"`, SCRIPT, ...args], { env: n.env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

/** Writes the profile's wrapper the way install.sh does and starts it as Chrome would, with no BW_SESSION of its own. */
function startWrapper(n: Node, profile: string): Record<string, string> {
  const wrapper = join(n.root, `mokutab-host-${profile}`)
  writeFileSync(wrapper, fn(n, 'host_wrapper', [profile]))
  chmodSync(wrapper, 0o755)
  const env: Record<string, string | undefined> = { ...process.env, PATH: n.env.PATH }
  delete env.BW_SESSION
  const r = spawnSync(sh, [wrapper, 'chrome-extension://x/'], { env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return Object.fromEntries(
    r.stdout
      .trim()
      .split('\n')
      .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
}

test.skipIf(process.platform === 'win32')(
  "the wrapper gives the bridge the unlock unit's BW_SESSION and bw's own data folder",
  () => {
    const n = node()
    mkdirSync(n.env.BWDIR as string, { recursive: true })
    writeFileSync(join(n.env.BWDIR as string, 'session.env'), `BW_SESSION=${FAKE_SESSION}\n`)
    const got = startWrapper(n, 'work')
    assert.equal(got.session, FAKE_SESSION)
    assert.equal(got.appdata, n.env.BW_APPDATA)
    // the per-profile state folders stay as they were
    assert.equal(got.config, join(n.env.B as string, 'state/work/config'))
    assert.ok(existsSync(join(n.env.B as string, 'state/work/state')))
    assert.equal(got.args, 'chrome-extension://x/')
  },
)

test.skipIf(process.platform === 'win32')(
  'with the vault not unlocked yet (no session file) the bridge still starts, without a session',
  () => {
    const n = node()
    const got = startWrapper(n, 'personal')
    assert.equal(got.session, '')
    assert.equal(got.appdata, n.env.BW_APPDATA)
    assert.equal(got.config, join(n.env.B as string, 'state/personal/config'))
  },
)

test.skipIf(process.platform === 'win32')(
  'default-profile.json gets the default profile where it names another one',
  () => {
    const n = node()
    const file = join(n.root, 'default-profile.json')
    // none yet
    assert.equal(JSON.parse(fn(n, 'default_profile_json', [file, 'work'])).profile, 'work')
    // the old literal that made the first profile to reconnect the default
    writeFileSync(file, JSON.stringify({ profile: 'default', set_at: '2026-11-23T11:03:41.657Z' }))
    const fresh = JSON.parse(fn(n, 'default_profile_json', [file, 'work']))
    assert.equal(fresh.profile, 'work')
    assert.ok(!Number.isNaN(Date.parse(fresh.set_at)))
    // unreadable
    writeFileSync(file, '{not json')
    assert.equal(JSON.parse(fn(n, 'default_profile_json', [file, 'work'])).profile, 'work')
  },
)

test.skipIf(process.platform === 'win32')(
  'default-profile.json that already names it is kept: a second run writes nothing',
  () => {
    const n = node()
    const file = join(n.root, 'default-profile.json')
    const kept = JSON.stringify({ profile: 'work', set_at: '2026-11-26T14:20:00.000Z' })
    writeFileSync(file, kept)
    assert.equal(fn(n, 'default_profile_json', [file, 'work']), '')
    assert.equal(readFileSync(file, 'utf8'), kept)
  },
)

test.skipIf(process.platform === 'win32')(
  'fix_bridge_scripts marks dist/*.sh executable even when npm --ignore-scripts left them 0644',
  () => {
    const n = node()
    const dist = join(n.env.PKG as string, 'dist')
    const runHost = join(dist, 'run_host.sh')
    const helper = join(dist, 'helper.sh')
    const nodePath = join(dist, 'node_path.txt')
    writeFileSync(helper, '#!/bin/sh\necho ok\n')
    writeFileSync(nodePath, '/usr/bin/node\n')
    chmodSync(runHost, 0o644)
    chmodSync(helper, 0o644)
    chmodSync(nodePath, 0o644)

    fn(n, 'fix_bridge_scripts', [n.env.PKG as string])

    assert.notEqual(statSync(runHost).mode & 0o111, 0)
    assert.notEqual(statSync(helper).mode & 0o111, 0)
    assert.equal(statSync(nodePath).mode & 0o111, 0)

    // The native host wrapper can now execute run_host.sh.
    const got = startWrapper(n, 'work')
    assert.equal(got.args, 'chrome-extension://x/')

    // An empty dist/ with no *.sh files does not trip set -euo pipefail.
    const emptyPkg = join(n.root, 'empty-pkg')
    mkdirSync(join(emptyPkg, 'dist'), { recursive: true })
    const emptyRes = spawnSync(bash, ['-euo', 'pipefail', '-c', '. "$0"; fix_bridge_scripts "$1"', SCRIPT, emptyPkg], {
      env: n.env,
      encoding: 'utf8',
    })
    assert.equal(emptyRes.status, 0, emptyRes.stderr)
  },
)

test.skipIf(process.platform === 'win32')(
  'chrome-session-restore.mjs, profile_env USERS validation, and rendered chrome-profile launcher',
  () => {
    const n = node()
    const bDir = n.env.B as string
    const runtime = Bun.which('node') ?? process.execPath
    const restoreScript = join(bDir, 'bin', 'chrome-session-restore.mjs')
    mkdirSync(join(bDir, 'bin'), { recursive: true })
    mkdirSync(join(bDir, 'profiles'), { recursive: true })
    writeFileSync(restoreScript, fn(n, 'chrome_session_restore_script', []))

    // 1. Missing Preferences -> creates Default/Preferences with session.restore_on_startup = 1.
    const profDir = join(n.root, 'prof1')
    const prefsFile = join(profDir, 'Default', 'Preferences')
    let r = spawnSync(runtime, [restoreScript, profDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).session.restore_on_startup, 1)

    // 2. Existing Preferences -> preserves unrelated keys and merges session.restore_on_startup = 1.
    writeFileSync(prefsFile, JSON.stringify({ profile: { name: 'bb' }, session: { custom: 'yes' } }))
    r = spawnSync(runtime, [restoreScript, profDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const merged = JSON.parse(readFileSync(prefsFile, 'utf8'))
    assert.equal(merged.profile.name, 'bb')
    assert.equal(merged.session.custom, 'yes')
    assert.equal(merged.session.restore_on_startup, 1)

    // 3. Corrupt / truncated Preferences -> left byte-for-byte untouched and logged to stderr.
    const broken = '{"extensions":{"settings":{"a":1}'
    writeFileSync(prefsFile, broken)
    r = spawnSync(runtime, [restoreScript, profDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(prefsFile, 'utf8'), broken)
    assert.ok(r.stderr.includes('unparseable'))

    // 4. Failed write (unwritable Default dir) -> logs to stderr and exits 0.
    if (process.getuid?.() !== 0) {
      const badWriteProf = join(n.root, 'prof-bad-write')
      const badDefault = join(badWriteProf, 'Default')
      mkdirSync(badDefault, { recursive: true })
      chmodSync(badDefault, 0o500)
      try {
        r = spawnSync(runtime, [restoreScript, badWriteProf], { encoding: 'utf8' })
        assert.equal(r.status, 0, r.stderr)
        assert.ok(r.stderr.includes('could not write'), r.stderr)
      } finally {
        chmodSync(badDefault, 0o755)
      }
    }

    // 5. profile_env rejects regex/shell metacharacters and writes quoted plain USERS=[a-z0-9_-].
    for (const badUsers of ['/^(pf|powerfactors)$/', '/pf|powerfactors/', 'a;b', 'bad name', 'UPPER']) {
      const bad = spawnSync(bash, ['-c', `. "$0"; profile_env "$@"`, SCRIPT, 'bsd', '50', '9223', '12306', badUsers], {
        env: n.env,
        encoding: 'utf8',
      })
      assert.notEqual(bad.status, 0)
      assert.ok(bad.stderr.includes('invalid USERS'))
    }
    const withUsers = fn(n, 'profile_env', ['bsd', '50', '9223', '12306', 'centium,avid,work'])
    assert.ok(withUsers.includes('PROFILE=bsd\n'))
    assert.ok(withUsers.includes("USERS='centium,avid,work'\n"))
    const noUsers = fn(n, 'profile_env', ['bb', '51', '9224', '12306', ''])
    assert.ok(!noUsers.includes('USERS='))

    // 5b. write_profile_env refuses invalid USERS without emptying or rewriting an existing .env.
    const pfEnvPath = join(bDir, 'profiles', 'pf.env')
    const originalPfEnv = 'PROFILE=pf\nDISPLAY_NUM=52\nCDP_PORT=9225\nMOKUTAB_PORT=12306\n'
    writeFileSync(pfEnvPath, originalPfEnv)
    for (const badUsers of ['PowerFactors', '/^(pf|powerfactors)$/', 'bad;user']) {
      const wrBad = spawnSync(
        bash,
        [
          '-euo',
          'pipefail',
          '-c',
          '. "$0"; put() { cat >"$1"; }; write_profile_env "$1" pf 52 9225 12306 "$2"',
          SCRIPT,
          pfEnvPath,
          badUsers,
        ],
        { env: n.env, encoding: 'utf8' },
      )
      assert.notEqual(wrBad.status, 0)
      assert.ok(wrBad.stderr.includes('invalid USERS'))
      assert.equal(readFileSync(pfEnvPath, 'utf8'), originalPfEnv)
    }
    const wrGood = spawnSync(
      bash,
      [
        '-euo',
        'pipefail',
        '-c',
        '. "$0"; put() { cat >"$1"; }; write_profile_env "$1" pf 52 9225 12306 "$2"',
        SCRIPT,
        pfEnvPath,
        'pf,workato',
      ],
      { env: n.env, encoding: 'utf8' },
    )
    assert.equal(wrGood.status, 0, wrGood.stderr)
    assert.ok(readFileSync(pfEnvPath, 'utf8').includes("USERS='pf,workato'\n"))

    // 6. Rendered chrome-profile launcher sources the profile .env, runs chrome-session-restore.mjs,
    //    and launches chrome with --restore-last-session.
    const fakeChromeDir = join(n.root, 'fake-chrome')
    mkdirSync(fakeChromeDir, { recursive: true })
    const argsLog = join(n.root, 'chrome-args.txt')
    writeFileSync(join(fakeChromeDir, 'chrome'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\n`)
    chmodSync(join(fakeChromeDir, 'chrome'), 0o755)
    writeFileSync(join(bDir, 'profiles', 'bsd.env'), withUsers)
    const launcherPath = join(bDir, 'bin', 'chrome-profile')
    const launcher = spawnSync(bash, ['-c', `. "$0"; chrome_profile_script`, SCRIPT], {
      env: { ...n.env, NODE_BIN: runtime, CHROME_DIR: fakeChromeDir },
      encoding: 'utf8',
    })
    assert.equal(launcher.status, 0, launcher.stderr)
    writeFileSync(launcherPath, launcher.stdout)
    chmodSync(launcherPath, 0o755)

    const launchRes = spawnSync(sh, [launcherPath, 'bsd'], { encoding: 'utf8' })
    assert.equal(launchRes.status, 0, launchRes.stderr)
    const launchedArgs = readFileSync(argsLog, 'utf8')
    assert.ok(launchedArgs.includes('--restore-last-session'))
    assert.ok(launchedArgs.includes(`--user-data-dir=${join(bDir, 'profiles', 'bsd')}`))
    assert.equal(
      JSON.parse(readFileSync(join(bDir, 'profiles', 'bsd', 'Default', 'Preferences'), 'utf8')).session
        .restore_on_startup,
      1,
    )
  },
)

test.skipIf(process.platform === 'win32')(
  'open-in-chrome.mjs starts a stopped profile unit on demand and opens the target URL',
  async () => {
    const n = node()
    const bDir = n.env.B as string
    const runtime = Bun.which('node') ?? process.execPath
    const openScript = join(bDir, 'bin', 'open-in-chrome.mjs')
    mkdirSync(join(bDir, 'bin'), { recursive: true })
    mkdirSync(join(bDir, 'profiles'), { recursive: true })
    writeFileSync(openScript, fn(n, 'open_in_chrome_script', []))

    const startedFlag = join(n.root, 'systemctl-started')
    const systemctlArgs = join(n.root, 'systemctl-args.txt')
    const binDir = join(n.root, 'bin')
    writeFileSync(
      join(binDir, 'systemctl'),
      `#!/bin/sh\nprintf '%s\\n' "$*" > "${systemctlArgs}"\ntouch "${startedFlag}"\n`,
    )
    chmodSync(join(binDir, 'systemctl'), 0o755)

    let openedUrl = ''
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version') {
          if (!existsSync(startedFlag)) return new Response('down', { status: 503 })
          return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/open` })
        }
        if (url.pathname === '/devtools/browser/open' && server.upgrade(req)) return undefined
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as { id?: number; method?: string; params?: { url?: string } }
          if (msg.method === 'Target.createTarget') {
            openedUrl = msg.params?.url ?? ''
            ws.send(JSON.stringify({ id: msg.id, result: { targetId: 't1' } }))
          }
        },
      },
    })
    try {
      const cdpPort = String(srv.port)
      writeFileSync(join(bDir, 'profiles', 'bb.env'), fn(n, 'profile_env', ['bb', '51', cdpPort, '12306', '']))
      const res = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(runtime, [openScript, 'https://example.com/login'], {
          env: { ...process.env, PATH: n.env.PATH, AGENT_BROWSER_CDP: cdpPort, AGENT_BROWSER_DIR: bDir },
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr.on('data', d => {
          stderr += String(d)
        })
        child.on('error', reject)
        child.on('close', status => resolve({ status, stderr }))
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(readFileSync(systemctlArgs, 'utf8').trim(), '--user start agent-board-chrome@bb.service')
      assert.equal(openedUrl, 'https://example.com/login')
    } finally {
      srv.stop(true)
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'chrome_close_script stops a profile via CDP Browser.close and waits until CDP exits',
  async () => {
    const n = node()
    const closeScript = join(n.root, 'chrome-close.mjs')
    writeFileSync(closeScript, fn(n, 'chrome_close_script', []))

    let closed = false
    let gotMethod = ''
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version') {
          if (closed) return new Response('gone', { status: 503 })
          return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/1` })
        }
        if (url.pathname === '/devtools/browser/1' && server.upgrade(req)) return undefined
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as { id?: number; method?: string }
          gotMethod = msg.method ?? ''
          if (msg.method === 'Browser.close') {
            closed = true
            ws.send(JSON.stringify({ id: msg.id, result: {} }))
            ws.close(1000, 'bye')
          }
        },
      },
    })
    try {
      const runtime = Bun.which('node') ?? process.execPath
      const res = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(runtime, [closeScript, String(srv.port), '2000'], { stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', d => {
          stderr += String(d)
        })
        child.on('error', reject)
        child.on('close', status => resolve({ status, stderr }))
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(gotMethod, 'Browser.close')
      assert.equal(closed, true)
    } finally {
      srv.stop(true)
    }
  },
)

type FakeProfile = { built?: string; owner?: boolean; error?: string; stuck?: boolean }

/**
 * install.sh's reload_mokutab against a bridge that is only a web server here: no Chrome and no real bridge. `as_user`,
 * which switches to the node user in the script's root part, is a stub that runs the command as it is.
 */
async function reloadMokutab(disk: string | null, running: Record<string, FakeProfile>) {
  const n = node()
  const b = n.env.B as string
  const runtime = Bun.which('node') ?? process.execPath
  mkdirSync(join(b, 'bin'), { recursive: true })
  mkdirSync(join(b, 'extensions/mokutab'), { recursive: true })
  writeFileSync(join(b, 'bin/mokutab-reload.mjs'), fn(n, 'mokutab_reload_script', []))
  if (disk) writeFileSync(join(b, 'extensions/mokutab/build-info.json'), JSON.stringify({ built_at: disk }))
  const reloads: string[] = []
  let calls = 0
  let down = 0
  const tool = (args: { check_only?: boolean; profile?: string }) => {
    if (args.check_only) {
      return {
        profiles: Object.entries(running).map(([profile, p]) =>
          p.error ? { profile, error: p.error } : { profile, built_at: p.built, owns_bridge: p.owner === true },
        ),
      }
    }
    // without a profile every one of them reloads, the ones that need none too
    const name = args.profile ?? 'all of them'
    reloads.push(name)
    const p = running[name]
    if (p && !p.stuck && disk) p.built = disk
    // the profile that runs the bridge takes it down for a while
    if (p?.owner) down = 3
    return { reloaded: true }
  }
  const srv = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      calls++
      if (new URL(req.url).pathname !== '/mcp') return new Response('not found', { status: 404 })
      if (req.method === 'DELETE') return new Response(null, { status: 200 })
      if (down > 0) {
        down--
        return new Response('down', { status: 503 })
      }
      const msg = (await req.json()) as { id?: number; method: string; params?: { name: string; arguments: object } }
      if (msg.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: msg.id, result: {} }, { headers: { 'mcp-session-id': 's1' } })
      }
      if (msg.method !== 'tools/call') return new Response(null, { status: 202 })
      assert.equal(req.headers.get('mcp-session-id'), 's1')
      assert.equal(msg.params?.name, 'chrome_reload_extension')
      const text = JSON.stringify(tool(msg.params?.arguments ?? {}))
      const reply = { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }
      return new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    const script = 'set -euo pipefail; . "$0"; as_user() { "$@"; }; reload_mokutab "$@"'
    const child = spawn(bash, ['-c', script, SCRIPT, 'work', 'personal'], {
      env: { ...n.env, NODE_BIN: runtime, MOKUTAB_PORT: String(srv.port), MOKUTAB_RELOAD_WAIT_MS: '1500' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => {
      out += String(d)
    })
    child.stderr.on('data', d => {
      out += String(d)
    })
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    return { status, out, reloads, calls }
  } finally {
    srv.stop(true)
  }
}

const OLD_BUILD = '2026-11-20T10:00:00.000Z'
const NEW_BUILD = '2026-11-26T10:00:00.000Z'

test.skipIf(process.platform === 'win32')(
  'the extension is reloaded in each profile that runs an old build, the one with the bridge last (#894)',
  async () => {
    const r = await reloadMokutab(NEW_BUILD, {
      work: { built: OLD_BUILD, owner: true },
      personal: { built: OLD_BUILD },
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.reloads, ['personal', 'work'])
    assert.ok(r.out.includes(`every profile runs the build on disk (${NEW_BUILD}): work, personal`), r.out)

    // Nothing to do where the build on disk already runs, on a second run of the script too.
    const again = await reloadMokutab(NEW_BUILD, {
      work: { built: NEW_BUILD, owner: true },
      personal: { built: NEW_BUILD },
    })
    assert.equal(again.status, 0, again.out)
    assert.deepEqual(again.reloads, [])
  },
)

test.skipIf(process.platform === 'win32')(
  'a profile that does not run the build on disk is named, with why and what to do (#894)',
  async () => {
    // One keeps its old worker after the reload, the other never joins the bridge.
    const r = await reloadMokutab(NEW_BUILD, { work: { built: OLD_BUILD, owner: true, stuck: true } })
    assert.equal(r.status, 1, r.out)
    assert.deepEqual(r.reloads, ['work'])
    assert.ok(
      r.out.includes(`work is not known to run the build on disk (${NEW_BUILD}): it runs the one of ${OLD_BUILD}`),
      r.out,
    )
    assert.ok(r.out.includes('personal is not known to run'), r.out)
    assert.ok(r.out.includes('it is not connected to the bridge'), r.out)
    assert.ok(r.out.includes('open chrome://extensions'), r.out)
    assert.ok(/mokutab-reload\.mjs \d+ .*extensions\/mokutab work personal/.test(r.out), r.out)

    // A build too old to answer cannot be reloaded from here; the other profile still is.
    const mute = await reloadMokutab(NEW_BUILD, {
      work: { error: 'Profile "work" did not answer the build-info request' },
      personal: { built: OLD_BUILD },
    })
    assert.equal(mute.status, 1, mute.out)
    assert.deepEqual(mute.reloads, ['personal'])
    assert.ok(mute.out.includes('work is not known to run'), mute.out)
    assert.ok(mute.out.includes('did not answer the build-info request'), mute.out)
    assert.ok(!mute.out.includes('personal is not known to run'), mute.out)

    // A folder that does not name its build: nothing to compare with, so nothing is called right.
    const unnamed = await reloadMokutab(null, { work: { built: OLD_BUILD }, personal: { built: OLD_BUILD } })
    assert.equal(unnamed.status, 1, unnamed.out)
    assert.equal(unnamed.calls, 0)
    assert.ok(unnamed.out.includes('no build-info.json'), unnamed.out)
  },
  // Its waits run out on purpose, about 6 s in all.
  30_000,
)
