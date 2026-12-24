// The agents' skill (core/setup.ts) in a Claude profile folder: what is at
// <dir>/skills/herdr-agents/SKILL.md, and the board's copy put there by the install action; the
// Team skill (agent-board-team, #369) the same way, by its name. Only that file is read or
// written; someone else's skill of that name is left alone.
import { lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { SKILL, type SkillAction, type SkillFacts, skillAction, skillFile } from '../core/setup.ts'

/** A text file as a string (a BOM taken off), or null. */
function read(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

/** The skill `name` in the profile folder `dir`, next to the board's own copy (`source`, null: none). */
export function skillIn(dir: string, source: string | null, name: string = SKILL): SkillFacts {
  const file = skillFile(dir, name)
  return { file, installed: read(file), source }
}

/** The board's copy (`source`) of the skill `name` into the profile folder `dir`, unless it is there already or someone else's skill is. */
export function installSkill(dir: string, source: string, name: string = SKILL): { file: string; action: SkillAction } {
  const file = skillFile(dir, name)
  const action = skillAction(read(file), source)
  if (action === 'write') {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  return { file, action }
}

/** Whether a path is itself a link (a junction on Windows too). */
export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * The board's copy of the skill `name` taken out of the folder `dir`; someone else's of that name stays,
 * and so does one behind a link (the skill, its folder or `skills`): what it leads to is not this folder's.
 */
export function removeSkill(dir: string, name: string): void {
  const file = skillFile(dir, name)
  if ([file, dirname(file), dirname(dirname(file))].some(isLink)) return
  const installed = read(file)
  if (installed === null || skillAction(installed, null) === 'foreign') return
  rmSync(file, { force: true })
  try {
    rmdirSync(dirname(file))
  } catch {} // Something else is in its folder: that stays.
}
