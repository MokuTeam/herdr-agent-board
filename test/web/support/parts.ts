// The page's parts (web/src/parts.ts), here from the start as on a page that has loaded them: for tests
// that draw a panel once and read what it drew.
import { panelsPart, seasonsPart, settingsPart, winterPart } from '../../../web/src/parts.ts'

export const partsHere = (): Promise<unknown> => Promise.all([panelsPart.load('en'), settingsPart.load('en')])
/** The scenes of the seasons (components/SeasonLayer.tsx). */
export const scenesHere = (): Promise<unknown> => Promise.all([winterPart.load('en'), seasonsPart.load('en')])
