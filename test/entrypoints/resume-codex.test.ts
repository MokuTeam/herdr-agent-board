import { expect, test } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { codexHome, trustIn } from '../support/codex-hooks.ts'
import { inTerminal, root, sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'

for (const [what, envFile] of [
  ['passes the exact UUID, rollout cwd and home to Codex', false],
  ['gives Codex the variables of the node’s env file too, and still the home of the rollout (#1593)', true],
] as const)
  test(`board resume --codex ${what}`, async () => {
    const box = await sandbox()
    const cwd = join(box.dir, 'Проект 50%')
    const home = join(box.dir, 'Codex home')
    const rolls = join(home, 'sessions', '2026', '11', '26')
    const config = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
    for (const dir of [cwd, rolls, config]) mkdirSync(dir, { recursive: true })
    codexHome(home, { foreign: ['Stop'] })
    if (envFile) {
      const dir = join(stateFolder(box), 'node', 'env')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'default.env'), "CODEX_HOME=/elsewhere\nMCP_DOCS_AUTHORIZATION='Bearer c4n4ry x'\n")
    }
    writeFileSync(
      join(rolls, `rollout-2026-11-26T12-00-00-${ID}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd } })}\n`,
    )
    const codex = join(box.dir, 'fake-codex.ts')
    writeFileSync(
      codex,
      `
    import { readFileSync } from 'node:fs'
    const args = process.argv.slice(2)
    const home = process.env.CODEX_HOME
    if (args.includes('--help')) console.log('--no-daemon')
    else {
      const trusted = readFileSync(home + '/config.toml', 'utf8').match(/trusted_hash/g).length
      console.log(JSON.stringify({ args, cwd: process.cwd(), home, trusted, docs: process.env.MCP_DOCS_AUTHORIZATION }))
      process.exit(7)
    }
  `,
    )
    writeFileSync(
      join(config, 'config.json'),
      JSON.stringify({
        codexHome: home,
        launch: { codex: [process.execPath, codex] },
      }),
    )
    const child = Bun.spawn(
      [process.execPath, ...inTerminal, join(root, 'src/entrypoints/cli.ts'), 'resume', '--codex', ID.toUpperCase()],
      {
        cwd: box.dir,
        env: { ...box.env, CODEX_HOME: join(box.dir, 'other home') },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(exit, err).toBe(7)
    const ran = JSON.parse(out)
    expect(ran.args).toEqual(['--no-daemon', '-c', 'check_for_update_on_startup=false', 'resume', ID])
    expect(realpathSync(ran.cwd)).toBe(realpathSync(cwd))
    expect(ran.home).toBe(home)
    expect(ran.docs).toBe(envFile ? 'Bearer c4n4ry x' : undefined)
    expect(err.includes('CODEX_HOME in default.env is left out')).toBe(envFile)
    expect(err).not.toContain('c4n4ry')
    // The board's own hooks are trusted by the time Codex runs, the other one is not (#1565).
    expect(ran.trusted).toBe(3)
    expect(Object.keys(trustIn(home)).some(key => key.endsWith(':stop:0:0'))).toBe(false)
    expect(box.calls()).toEqual([])
  })
