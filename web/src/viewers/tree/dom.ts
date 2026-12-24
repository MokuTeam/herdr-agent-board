// Elements for the tree's window, which is a script of its own without React (viewers/tree.ts).
import { CELLS, SHEET, TOYS } from '../../models/tree.ts'

type Child = Node | string | null | undefined | false

type Listeners = { [K in keyof HTMLElementEventMap]?: (e: HTMLElementEventMap[K]) => void }

/** An element with its class, attributes, listeners and children. */
export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  attributes: Record<string, string> = {},
  on: Listeners = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (className) el.className = className
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value)
  for (const [name, listener] of Object.entries(on)) el.addEventListener(name, listener as EventListener)
  el.append(...children.filter((c): c is Node | string => !!c || c === ''))
  return el
}

export const button = (label: string, className: string, onClick: () => void): HTMLButtonElement =>
  make('button', className, { type: 'button' }, { click: onClick }, label)

/** Shows one cell of the sprite sheet in `el` (its picture is .tree-sprite in tree.css). */
export function showCell(el: HTMLElement, cell: number): void {
  const col = cell % SHEET.cols
  const row = Math.floor(cell / SHEET.cols)
  el.style.backgroundPosition = `${(col / (SHEET.cols - 1)) * 100}% ${(row / (SHEET.rows - 1)) * 100}%`
}

export function sprite(cell: number, className = ''): HTMLElement {
  const el = make('span', `tree-sprite ${className}`.trim(), { 'aria-hidden': 'true' })
  showCell(el, cell)
  return el
}

/** A decoration's picture, out of the sheet it is in. */
export const toySprite = (id: string, className = ''): HTMLElement =>
  sprite(TOYS[id]?.cell ?? CELLS.box, `${className}${TOYS[id]?.more ? ' more' : ''}`)
