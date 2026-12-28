// A master follows the moves its nodes' sessions made to the other agent (#1117): what it keeps
// under a node session's key (its threads, its time, its schedule) goes to the key the node's card
// has now. Told by the node's payload, which every node already sends: a moved card carries its
// chain there, so a move whose answer the master lost (its request stopped) or never asked for (a
// move cut short that the node's web board finished later) is followed at the next payload. Each
// move once, also across the master's restarts (switch-follows.json): an earlier session of the
// card that the owner started again since keeps what the master gave it under its own key.

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { rekeyLaneMasters } from '../adapters/config-file.ts'
import { isRecord, readJson, updateJson } from '../adapters/json-store.ts'
import { switchFollowsFile } from '../adapters/paths.ts'
import { rekeyTimeSession } from '../adapters/time-store.ts'
import { rekeySession } from '../adapters/work-thread-store.ts'
import { parseNodeKey } from '../core/node-key.ts'
import { type NodeMoveItem, nodeMoves } from '../core/session-switch.ts'
import type { Item } from '../core/types.ts'
import { scheduleFollows } from './session-switch.ts'
import { withThreadsDb } from './work-threads.ts'

/** What the board keeps under `from` goes to `to`: threads, time, schedule. How many of each. */
export function followSwitch(
  from: string,
  to: string,
  name: string,
): { threads: number; time: number; schedule: number } {
  rekeyLaneMasters(from, to)
  const moved = withThreadsDb(false, db =>
    db?.write('switch', tx => ({
      threads: rekeySession(tx, from, to, name),
      time: rekeyTimeSession(tx, from, to, name),
    })),
  ) ?? { threads: 0, time: 0 }
  return { ...moved, schedule: scheduleFollows(from, to) }
}

export interface SwitchFollow {
  /**
   * The moves a node's payload shows, each followed once in this process; how many were new. `items`:
   * the device's as the master's aggregate checked them (core/node-items.ts nodePart), keys under the
   * device's prefix and chains checked, never the payload as it came. It never throws: a follow that
   * fails is logged once and tried again at the next payload.
   */
  node(device: string, items: readonly Pick<Item, 'key' | 'name' | 'chain'>[]): number
  /** A move the master's own request was answered for; false when it was followed already. */
  moved(from: string, to: string, name: string): boolean
}

// shortcut: the last FOLLOWS_KEPT moves are remembered; one older than that, still in a node's
// payload, is followed once more after a restart. Keep more, or prune by payload, if a master's
// nodes ever move that many sessions. A file that does not read (cut off, edited by hand) reads as
// empty, and every move the nodes' payloads still show is followed once more: accepted, as the
// file is replaced whole at each write.
const FOLLOWS_KEPT = 2000

type Follows = { done: string[] }
const isFollows = (v: unknown): v is Follows =>
  isRecord(v) && Array.isArray(v.done) && v.done.every(k => typeof k === 'string')

/** The master's follower; `follow`: followSwitch, or a test's; `log`: the board's log. */
export function createSwitchFollow(
  follow = followSwitch,
  log: (line: string) => void = line => console.error(line),
): SwitchFollow {
  let done: Set<string> | null = null
  let told = false
  // A move followed is kept for the restarts to come. A file that cannot be written does not stop
  // what calls this (a node's payload, a move's answer): said once, the move stays followed here.
  const keep = (key: string): void => {
    const file = switchFollowsFile()
    try {
      mkdirSync(dirname(file), { recursive: true })
      updateJson(
        file,
        cur => ({ done: [...(cur?.done ?? []).filter(k => k !== key), key].slice(-FOLLOWS_KEPT) }),
        isFollows,
      )
    } catch (err) {
      if (!told)
        log(
          `switch: ${file} not written, a restart follows these moves again: ${err instanceof Error ? err.message : String(err)}`,
        )
      told = true
    }
  }
  const once = (from: string, to: string, name: string): boolean => {
    const key = `${from}\n${to}`
    done ??= new Set(readJson(switchFollowsFile(), isFollows)?.done ?? [])
    if (done.has(key)) return false
    follow(from, to, name)
    done.add(key)
    keep(key)
    return true
  }
  // The moves whose follow threw, each said once.
  const failed = new Set<string>()
  return {
    node(device, items) {
      // As nodeMoves reads a node's cards: their keys as the node has them.
      const own: NodeMoveItem[] = []
      for (const it of items) {
        const at = parseNodeKey(it.key)
        if (at?.device === device) own.push({ key: at.key, name: it.name, ...(it.chain && { chain: it.chain }) })
      }
      let n = 0
      for (const m of nodeMoves(device, own)) {
        // Never thrown at what brought the payload (the node's link and its other listeners): a
        // follow that fails (a store that does not open) is tried again at the node's next payload.
        try {
          if (once(m.from, m.to, m.name)) n++
        } catch (err) {
          const key = `${m.from}\n${m.to}`
          if (!failed.has(key))
            log(
              `switch: ${m.from} not followed to ${m.to}, tried again at the node's next payload: ${err instanceof Error ? err.message : String(err)}`,
            )
          failed.add(key)
        }
      }
      return n
    },
    moved: once,
  }
}
