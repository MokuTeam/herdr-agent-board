// The tree on this page (#1415): its switch in Settings, which is this browser's like the rest of the
// seasonal effects, and its window: open, what it grew out of, and whether it is folding away. What
// hangs on the tree is shared by all the devices (state/winter.ts).
import { useEffect } from 'react'
import { TREE_KEY, treeAsks, treeStands, treeSwitch } from '../models/tree.ts'
import { storage } from './storage.ts'
import { Store, useStore } from './store.ts'
import { changeWinter, peekWinter, useWinter } from './winter.ts'

const changed = new Store(0)

/** Whether the tree stands at `now`, by the switch, by the date, or by what its owner said of the dry one. */
export function useTreeStands(now: number): boolean {
  useStore(changed)
  useEffect(() => {
    const other = (e: StorageEvent) => {
      if (e.key === null || e.key === TREE_KEY) changed.set(changed.get() + 1)
    }
    window.addEventListener('storage', other)
    return () => window.removeEventListener('storage', other)
  }, [])
  const raw = storage.read(TREE_KEY)
  const { tree } = useWinter(treeAsks(raw, now))
  return treeStands(raw, now, tree)
}

export function setTreeStands(on: boolean, now: number): void {
  storage.set(TREE_KEY, treeSwitch(on, now))
  // Put away for good, and wanted back all the same: the word on it is open again.
  if (on && peekWinter().tree?.later === 'away') changeWinter({ op: 'tree-later', to: '' })
  changed.set(changed.get() + 1)
}

export interface TreeWindowState {
  /** What it grows out of and folds back into. */
  from: Element | null
  closing: boolean
}

export const treeWindow = new Store<TreeWindowState | null>(null)

/** Open and not folding away. */
export const treeOpen = (): boolean => {
  const s = treeWindow.get()
  return !!s && !s.closing
}

export function openTree(from: Element | null = null): void {
  treeWindow.set({ from, closing: false })
}

export function closeTree(): void {
  const s = treeWindow.get()
  if (s && !s.closing) treeWindow.set({ ...s, closing: true })
}

/** A task is on in the window: its name, and the way back to the tree. */
export const treeTask = new Store<{ title: string; back: () => void } | null>(null)

/** A step back, as the phone's Back does it: from a task to the tree, from the tree to the board. */
export function treeBack(): void {
  const task = treeTask.get()
  if (task) task.back()
  else closeTree()
}

/** It has folded away. */
export function treeGone(): void {
  if (treeWindow.get()?.closing) treeWindow.set(null)
  // The star was put up in there: now it is the small tree's turn.
  if (treeShine.get() !== 'dark') return
  treeShine.set('rise')
  setTimeout(() => treeShine.set(''), RISE_MS)
}

/** The small tree while the star has its moment: dark, then its lights come on from the bottom up (snow.css). */
export const treeShine = new Store<'' | 'dark' | 'rise'>('')
const RISE_MS = 4_000

let slowSince = Number.NEGATIVE_INFINITY
/** The snow outside falls slower for a moment. */
export const slowSnow = (): void => {
  slowSince = performance.now()
}
/** How fast it falls at `now`, 1 as ever: eased down, held, and eased back. */
export function snowPace(now: number): number {
  const s = (now - slowSince) / 1000
  if (s < 0 || s > 15) return 1
  const ease = (p: number) => Math.max(0, Math.min(1, p)) ** 2 * (3 - 2 * Math.max(0, Math.min(1, p)))
  return 1 - 0.8 * ease(s / 1.2) * (1 - ease((s - 11) / 4))
}

/**
 * The frog is on the floor, or comes with the snow (components/SeasonLayer.tsx): she holds the box when
 * there is something new. Without her it lies under the tree.
 */
export const frogHere = new Store(false)
