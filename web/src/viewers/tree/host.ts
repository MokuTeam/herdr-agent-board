// What the tree's window gets from the page (components/TreeWindow.tsx), and what a task gets from
// the window (viewers/tree.ts).
import { fill } from '../../../../src/core/i18n/fill.ts'
import { TREE_STRINGS } from '../../../../src/core/i18n/tree-strings.ts'
import type { Lang, Vars } from '../../../../src/core/types.ts'
import type { Tree, TreeOp } from '../../../../src/core/winter-tree.ts'

export type Say = (key: string, vars?: Vars) => string

/** What the window says, from the words it brings along. */
export const say =
  (lang: Lang): Say =>
  (key, vars) =>
    fill(TREE_STRINGS[lang][key] ?? key, lang, vars)

/** What the page gives. */
export interface PageHost {
  lang: Lang
  /** A picture the board serves beside app.js, and its address. */
  picture(name: string): Promise<HTMLImageElement>
  asset(name: string): string
  tree(): Tree
  change(op: TreeOp): void
  watch(listener: () => void): () => void
  /** Asks the board what other devices did meanwhile; `watch` tells when it has answered. */
  refresh(): void
  /** The frog, a new one each time. */
  frog(): SVGSVGElement | null
  /** A task is on, or no longer: the window's head says so and has the way back. */
  task(now: { title: string; back: () => void } | null): void
  /** The star has its moment: the tree goes dark, and then it is lit. The board takes part. */
  shine(at: 'dark' | 'lit'): void
  /** Folds the window away. */
  close(): void
  /** Reduced motion. */
  still(): boolean
  /** What the owner wrote last winter to be read in this one; '': nothing. */
  letter(): string
  /** What it is like outside, where the board knows: °C, and whether something falls from the sky. */
  weather(): { t: number; wet: boolean } | null
}

export interface TreeHost extends PageHost {
  t: Say
  /** Something nobody had announced was found: the frog writes it into her log (log.ts), once. */
  found(name: string): void
}

export interface TaskHost extends TreeHost {
  /** Where it is played. */
  room: HTMLElement
  /** It is done: what it gives goes into the box. The names of what was not there before. */
  done(id?: string): string[]
  leave(): void
  /** The next one after this, when there is one (the riddles). */
  next?: (() => void) | undefined
}

export interface Task {
  /** A key before the window sees it; true when it was for the task. */
  key?(e: KeyboardEvent): boolean
  destroy(): void
}

/** Where the tree is on the stage, px: the picture of the first tree, which is the top of every bigger one. */
export interface TreePlace {
  left: number
  top: number
  w: number
  h: number
  /** Where its stand ends. */
  foot: number
  /** Its size (models/tree-size.ts), between two of them while it grows. */
  size: number
}

/** Timers that end with what they are for. */
export function timers() {
  const running = new Set<ReturnType<typeof setTimeout>>()
  return {
    after(ms: number, run: () => void): void {
      const id = setTimeout(() => {
        running.delete(id)
        run()
      }, ms)
      running.add(id)
    },
    clear(): void {
      for (const id of running) clearTimeout(id)
      running.clear()
    },
  }
}
