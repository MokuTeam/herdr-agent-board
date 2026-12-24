// The tree on this page (#1415): its switch in Settings, which is this browser's like the rest of the
// seasonal effects, and its window: open, what it grew out of, and whether it is folding away. What
// hangs on the tree is shared by all the devices (state/winter.ts).
import { useEffect } from 'react'
import { winterOf } from '../../../src/core/winter.ts'
import { TREE_KEY, treeStands } from '../models/tree.ts'
import { storage } from './storage.ts'
import { Store, useStore } from './store.ts'

const changed = new Store(0)

/** Whether the tree stands at `now`, by the switch or by the date. */
export function useTreeStands(now: number): boolean {
  useStore(changed)
  useEffect(() => {
    const other = (e: StorageEvent) => {
      if (e.key === null || e.key === TREE_KEY) changed.set(changed.get() + 1)
    }
    window.addEventListener('storage', other)
    return () => window.removeEventListener('storage', other)
  }, [])
  return treeStands(storage.read(TREE_KEY), now)
}

export function setTreeStands(on: boolean, now: number): void {
  storage.set(TREE_KEY, `${winterOf(now)}:${on ? 1 : 0}`)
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
}

/** The frog is on the floor: she holds the box when there is something new. Without her it lies under the tree. */
export const frogHere = new Store(false)
