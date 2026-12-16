// The texts of sub-lanes (#1251): Settings' switch, the page's sub-lane rows and editor, and what
// the `board` command says of them. English and Russian; strings.ts merges them into the dictionaries.
import type { Lang } from '../types.ts'

export const SUB_LANE_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'set.subLanes': 'Sub-lanes',
    'set.subLanes.note': 'Groups inside a lane: folders, board cat lane/sub and spawn-agent --lane lane/sub put sessions in them.',
  },
  ru: {
    'set.subLanes': 'Подразделы дорожек',
    'set.subLanes.note': 'Группы внутри дорожки: папки, board cat lane/sub и spawn-agent --lane lane/sub кладут в них сессии.',
  },
}
