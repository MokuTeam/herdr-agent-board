// The refrigerator of 31 December (#1495): what has to go in, and whether it fits where it is put.
export const FRIDGE = { cols: 4, rows: 6 } as const

export interface Dish {
  id: string
  w: number
  h: number
  /** Where it is in its sheet (tree-dishes.webp), which is one of the ways to pack them all. */
  at: readonly [number, number]
}

/** From the largest down, as one would carry them in. */
export const DISHES: readonly Dish[] = [
  { id: 'pot', w: 2, h: 2, at: [0, 0] },
  { id: 'cake', w: 2, h: 2, at: [2, 0] },
  { id: 'herring', w: 3, h: 1, at: [0, 2] },
  { id: 'bottle', w: 1, h: 3, at: [0, 3] },
  { id: 'salad', w: 2, h: 1, at: [2, 3] },
  { id: 'jelly', w: 2, h: 1, at: [2, 4] },
  { id: 'pickles', w: 1, h: 2, at: [1, 3] },
  { id: 'cheese', w: 1, h: 1, at: [3, 2] },
]

/** A jar that was there before all of them, and does not move. */
export const MUSTARD = { col: 3, row: 5 } as const

/** How they stand on the table: six wide, four high. */
export const TABLE: Record<string, readonly [number, number]> = {
  pot: [0, 0],
  cake: [2, 0],
  pickles: [4, 0],
  bottle: [5, 0],
  herring: [0, 2],
  salad: [3, 2],
  jelly: [0, 3],
  cheese: [2, 3],
}

export type Packed = ReadonlyMap<string, readonly [number, number]>

/** What is in the way of a dish at col, row: the others' names, 'mustard' or 'wall'. Empty: it fits. */
export function inTheWay(packed: Packed, dish: Dish, col: number, row: number): string[] {
  if (col < 0 || row < 0 || col + dish.w > FRIDGE.cols || row + dish.h > FRIDGE.rows) return ['wall']
  const others = DISHES.filter(other => {
    const at = packed.get(other.id)
    return (
      at &&
      other !== dish &&
      col < at[0] + other.w &&
      at[0] < col + dish.w &&
      row < at[1] + other.h &&
      at[1] < row + dish.h
    )
  }).map(d => d.id)
  const jar = MUSTARD.col >= col && MUSTARD.col < col + dish.w && MUSTARD.row >= row && MUSTARD.row < row + dish.h
  return jar ? [...others, 'mustard'] : others
}

export const allIn = (packed: Packed): boolean => DISHES.every(d => packed.has(d.id))
