// Which of the board's skills each installed agent has, and whether they are this copy's, for `board
// doctor` (#711): the shown Claude profiles and agy's config folder where the board's hooks are, and
// each Codex home with them. Read only.
import { type AgentSkills, boardFiles, SKILL, skillAction, TEAM_SKILL, THREADS_SKILL } from '../core/setup.ts'
import { skillIn } from './agents-skill.ts'
import { agyHasBoardHooks } from './agy-hooks.ts'
import { madeForMaster } from './codex-dedicated.ts'
import { hasBoardHooks } from './hook-settings.ts'
import { codexHasBoardHooks, harnessDirs } from './mcp-register.ts'
import { ROOT } from './paths.ts'
import { readText } from './setup-facts.ts'

export function agentSkills(o: {
  profiles: readonly { id: string; title: string; dir: string }[]
  /** Threads are on here (adapters/master-flags-store.ts threadsOnHere): their skill is missed where it is not. */
  threads: boolean
  /** config.json `codexHome`, when set: only that Codex home gets skills. */
  codexHome: string | null
  root?: string
  home?: string
  env?: Record<string, string | undefined>
}): AgentSkills[] {
  const files = boardFiles(o.root ?? ROOT)
  const dirs = harnessDirs({ codexHome: o.codexHome, ...(o.home && { home: o.home }), ...(o.env && { env: o.env }) })
  // `due`: missed where it is not; any other is told only when a copy is there.
  const skillsOf = (dir: string, list: { name: string; from: string; due: boolean }[]): AgentSkills['skills'] =>
    list.flatMap(({ name, from, due }): AgentSkills['skills'] => {
      const { installed, source } = skillIn(dir, readText(from), name)
      if (installed === null) return due ? [{ name, state: 'missing' as const }] : []
      const action = skillAction(installed, source)
      return [{ name, state: action === 'same' ? 'current' : action === 'foreign' ? 'foreign' : 'old' }]
    })
  const plain = [
    { name: SKILL, from: files.skill, due: true },
    { name: TEAM_SKILL, from: files.teamSkill, due: true },
    { name: THREADS_SKILL, from: files.threadsSkill, due: o.threads },
  ]
  return [
    ...o.profiles
      .filter(p => hasBoardHooks(p.dir))
      .map(p => ({
        id: `claude:${p.id}`,
        agent: o.profiles.length > 1 ? `Claude Code (${p.title})` : 'Claude Code',
        skills: skillsOf(p.dir, plain),
        install: 'bun src/entrypoints/install.ts',
      })),
    ...(agyHasBoardHooks(dirs.agy)
      ? [
          {
            id: 'agy',
            agent: 'Antigravity CLI',
            skills: skillsOf(dirs.agy, plain),
            install: 'bun src/entrypoints/install.ts --agy',
          },
        ]
      : []),
    ...dirs.codex.filter(codexHasBoardHooks).map(dir => {
      const own = dir === o.codexHome
      return {
        id: `codex:${dir}`,
        agent: `Codex (${dir})`,
        skills: skillsOf(dir, [
          { name: SKILL, from: files.codexSkill, due: own },
          { name: THREADS_SKILL, from: files.threadsSkill, due: own },
        ]),
        install: `bun src/entrypoints/install.ts --codex${own ? ` --codex-home "${dir}"${madeForMaster(dir) ? ' --codex-master' : ''}` : ''}`,
      }
    }),
  ]
}
