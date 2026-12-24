// The page's parts (web/src/parts.ts), here from the start as on a page that has loaded them: for tests
// that draw a panel once and read what it drew.
import { panelsPart, settingsPart } from '../../../web/src/parts.ts'

export const partsHere = (): Promise<unknown> => Promise.all([panelsPart.load('en'), settingsPart.load('en')])
