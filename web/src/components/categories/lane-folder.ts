// A lane's "+ folder" in the categories panel, and a sub-lane's (#1315): the new-session window's
// folder field (launch/folder-field.ts), with its completion, the mark that says whether the folder
// is there, its suggestions while it is empty (models/categories.ts laneSuggestions) and the
// columns to browse. Enter, or a folder chosen in the columns, adds the folder to the lane or the
// sub-lane, as the server resolved it, once the server says it is a folder there; the field is then
// empty for the next one. A folder not there is not added: the note under the field says why; nor,
// for a sub-lane, one its lane or another of its sub-lanes has already.
// Escape closes the list, then the columns, then empties the field and leaves it; it never closes
// the panel. What it draws is the row's (CategoryRow.tsx, SubLanes.tsx).
import type { BoardCategory, BoardSubLane } from '../../../../src/core/payload.ts'
import { laneLabel } from '../../../../src/core/sub-lanes.ts'
import type { Translator } from '../../../../src/core/types.ts'
import type { LaunchApi } from '../../api/launch.ts'
import { type FolderSources, laneSuggestions, subPathTaken, withPath } from '../../models/categories.ts'
import { suggestionItems } from '../../models/launch.ts'
import { Store } from '../../state/store.ts'
import { type FieldKey, type FieldNote, folderField, NO_NOTE } from '../launch/folder-field.ts'
import type { CategoryEdit } from './CategoryRow.tsx'

export interface LaneFolderDeps {
  t(): Translator
  dirs: LaunchApi['dirs']
  /** The lane as the board has it now. */
  category(): BoardCategory
  /** A sub-lane's field (#1315): the sub-lane as the board has it now; none, the lane's own field. */
  sub?(): BoardSubLane
  /** What its suggestions come from. */
  folders(): FolderSources
  edit: CategoryEdit
  /** The field, the columns, a row: in the drawn row. */
  find(selector: string): HTMLElement | null
}

/** The field's own part of the row as drawn; the rest is the folder field's FolderView. */
export interface LaneFolderView {
  /** Under the field: why a folder was not added. */
  note: FieldNote
  /** Bumped when work waits for the next draw. */
  seq: number
}

export function laneFolder(deps: LaneFolderDeps) {
  const view = new Store<LaneFolderView>({ note: NO_NOTE, seq: 0 })
  const waiting: (() => void)[] = []
  const field = () => deps.find('input[name="cwd"]')
  /**
   * What its suggestions leave out: a lane's, its own folders; a sub-lane's, its lane's and every
   * sub-lane's of that lane too, as a session there would land in the lane or that other sub-lane.
   */
  const taken = (): readonly string[] => {
    const c = deps.category()
    return deps.sub ? [...c.paths, ...(c.subLanes ?? []).flatMap(s => s.paths)] : c.paths
  }

  const folder = folderField({
    id: `cat-${laneLabel(deps.category().id, deps.sub?.().id)}`,
    t: () => deps.t(),
    dirs: (path, git) => deps.dirs(path, git),
    // A lane's field is there as long as its row.
    live: () => true,
    suggestions: () => suggestionItems(laneSuggestions(deps.category(), deps.folders(), taken()), deps.t()),
    apply(path) {
      folder.setText(path)
      folder.checkFolder()
    },
    checked() {},
    note: text => view.set({ ...view.get(), note: { text, hidden: !text, error: !!text } }),
    sync() {},
    submit: () => void add(),
    chosen() {
      field()?.focus()
      void add()
    },
    later(fn) {
      waiting.push(fn)
      view.set({ ...view.get(), seq: view.get().seq + 1 })
    },
    find: deps.find,
  })
  const text = () => folder.view.get().text

  /** Empty again: nothing typed, marked, listed or browsed. */
  function clear(): void {
    folder.setText('')
    folder.clearState()
    folder.closePop()
    folder.closeBrowse()
  }

  /** The folder in the field goes to the lane, or the sub-lane, once the server says it is a folder there. */
  async function add(): Promise<void> {
    const typed = text().trim()
    if (!typed) return
    // Enter can come before the folder was checked: check it now, then go on with that answer.
    if (folder.check()?.input !== typed) {
      await folder.runCheck(typed)
      if (text().trim() !== typed) return
    }
    // Not there, a file, no answer: the note says so, and the field keeps it to be put right.
    const check = folder.check()
    if (!check?.exists || !check.dir) return
    const c = deps.category()
    const sub = deps.sub?.()
    // As the server resolved it (~ at home, the folder's own case), so the lane's sessions match it.
    const path = check.path || typed
    // A sub-lane's: one its lane or another sub-lane of it has would leave one of the two without
    // sessions. Not added, the note says whose; the field keeps it, as a folder not there.
    const taken = sub ? subPathTaken(c, sub.id, path) : null
    if (taken) {
      const t = deps.t()
      const text = taken === 'lane' ? t('sub.pathLane') : t('sub.pathOther', { title: t('q', { s: taken.title }) })
      view.set({ ...view.get(), note: { text, hidden: false, error: true } })
      return
    }
    const paths = withPath(sub ?? c, path)
    clear()
    if (paths)
      await deps.edit(sub ? { op: 'sub-update', id: c.id, sub: sub.id, paths } : { op: 'update', id: c.id, paths })
  }

  /** Esc: the list first, then the columns, then the field empties and is left; the panel stays. */
  function escapeKey(e: Pick<FieldKey, 'stopPropagation'>): void {
    e.stopPropagation()
    if (folder.escape()) return
    clear()
    field()?.blur()
  }

  return {
    view,
    folder,
    /** After every draw: work that waited for the draw is done. */
    afterDraw(): void {
      for (const fn of waiting.splice(0)) fn()
    },

    // The field's and the columns' events: the folder field's, Escape the lane's own.
    input: folder.input,
    /** Answers are asked anew each time the field is entered: a folder made since is there. */
    focus(): void {
      folder.reset()
      folder.focus()
    },
    blur: folder.blur,
    key(e: FieldKey): void {
      if (e.key === 'Escape' && !e.isComposing) escapeKey(e)
      else folder.key(e)
    },
    takePop: folder.takePop,
    toggleBrowse: folder.toggleBrowse,
    pickRow: folder.pickRow,
    chooseRow: folder.chooseRow,
    rowKey(e: Pick<FieldKey, 'key' | 'preventDefault' | 'stopPropagation'>, col: number, row: number): void {
      if (e.key === 'Escape') escapeKey(e)
      else folder.rowKey(e, col, row)
    },
  }
}

export type LaneFolder = ReturnType<typeof laneFolder>
