// What a test compares a board's state by (#1118): the rows of a database and the files of a folder.
import type { Database } from 'bun:sqlite'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Every row of every table but `skip`, in rowid order (tables without one in their own order). */
export function dbRows(db: Database, skip: readonly string[] = ['journal']): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {}
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[]
  for (const { name } of tables) {
    if (skip.includes(name)) continue
    const q = `"${name.replaceAll('"', '""')}"`
    try {
      out[name] = db.query(`SELECT * FROM ${q} ORDER BY rowid`).all()
    } catch {
      out[name] = db.query(`SELECT * FROM ${q}`).all()
    }
  }
  return out
}

/** Every file under `dir` but the ones `skip` says, by its path from `dir`, with what it holds. */
export function treeFiles(dir: string, skip: (path: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    let names: string[]
    try {
      names = readdirSync(d).sort()
    } catch {
      return
    }
    for (const n of names) {
      const p = join(d, n)
      const rel = relative(dir, p).replaceAll('\\', '/')
      if (skip(rel)) continue
      if (statSync(p).isDirectory()) walk(p)
      else out[rel] = readFileSync(p, 'utf8')
    }
  }
  walk(dir)
  return out
}
