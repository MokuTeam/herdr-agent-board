// The winter's file (#1414, core/winter.ts): winter.json in the board's state folder, by winter
// ({ "2026": {...} }), changed under its lock by the running board. Other winters and fields this
// version does not know are written back as they were.
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { applyWinter, type Winter, type WinterOp, winterFrom, winterOf } from '../core/winter.ts'
import { madeAs } from '../core/winter-tree.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'

export const winterFile = (): string => join(stateDir(), 'winter.json')

export interface WinterView {
  year: string
  winter: Winter
  /** What the owner wrote the winter before for this one (#1495), once it is there to be read. */
  letter?: string
}

/** The letter out of the winter before `year`. */
function letterFor(all: Record<string, unknown> | null | undefined, year: string): { letter?: string } {
  const { tree } = winterFrom(all?.[String(Number(year) - 1)])
  // Two of them when two devices wrote at once (core/winter-tree.ts).
  const how = tree && madeAs(tree, 'letter').map(m => m.how)
  return how?.length ? { letter: how.join('\n\n') } : {}
}

export function readWinter(now = Date.now()): WinterView {
  const year = winterOf(now)
  const all = readJson(winterFile(), isRecord)
  return { year, winter: winterFrom(all?.[year]), ...letterFor(all, year) }
}

/** A file that is no JSON object is put aside under a name of its own before the first write, never written over. */
function keepBroken(file: string): void {
  if (!existsSync(file) || readJson(file, isRecord)) return
  if (readFileSync(file, 'utf8').trim() === '') return
  let to = `${file}.broken`
  for (let n = 2; existsSync(to); n++) to = `${file}.broken-${n}`
  renameSync(file, to)
}

export function changeWinter(op: WinterOp, now = Date.now()): WinterView {
  mkdirSync(stateDir(), { recursive: true })
  const year = winterOf(now)
  const file = winterFile()
  let winter = winterFrom(null)
  let letter: { letter?: string } = {}
  updateJson(
    file,
    current => {
      if (!current) keepBroken(file)
      const kept = current?.[year]
      letter = letterFor(current, year)
      const before = winterFrom(kept)
      winter = applyWinter(before, op, now)
      if (winter === before) return undefined
      const was = isRecord(kept) ? kept : {}
      const tree = winter.tree && { tree: { ...(isRecord(was.tree) && was.tree), ...winter.tree } }
      return { ...current, [year]: { ...was, ...winter, ...tree } }
    },
    isRecord,
  )
  return { year, winter, ...letter }
}
