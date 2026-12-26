// The texts of sub-lanes (#1251): Settings' switch, the page's sub-lane rows and editor, and what
// the `board` command says of them. English and Russian; strings.ts merges them into the dictionaries.
import type { Lang } from '../types.ts'

export const SUB_LANE_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'set.subLanes': 'Sub-lanes',
    'set.subLanes.note':
      'Groups inside a lane: folders, board cat lane/sub and spawn-agent --lane lane/sub put sessions in them.',
    // The page (#1251): a lane's groups on the board, its menu, the categories panel.
    'sub.fold': 'Fold {title}',
    'sub.unfold': 'Unfold {title}',
    'sub.search': 'Clear the search to fold this row',
    'sub.onlyIdle': 'Show all columns to fold this row',
    'sub.open': 'Close the session panel to fold this row',
    'menu.subLanes': 'Sub-lanes…',
    'sub.list': 'Sub-lanes',
    'sub.add': '+ sub-lane, Enter',
    'sub.addLabel': 'Add a sub-lane',
    'sub.delete': 'Delete the sub-lane',
    'sub.confirmN': ['Delete? {n} session goes back to the lane', 'Delete? {n} sessions go back to the lane'],
    'sub.deleted': 'Sub-lane {title} deleted',
    'sub.keep': 'Add to the lane',
    // A sub-lane's "+ folder" (#1315): its name for assistive technology, and why a folder is not added.
    'sub.pathAddLabel': 'Add a folder to {title}',
    'sub.pathLane': "Already the lane's folder",
    'sub.pathOther': 'Already the folder of sub-lane {title}',
  },
  ru: {
    'set.subLanes': 'Поддорожки',
    'set.subLanes.note':
      'Группы внутри дорожки: папки, board cat lane/sub и spawn-agent --lane lane/sub кладут в них сессии.',
    'sub.fold': 'Свернуть «{title}»',
    'sub.unfold': 'Развернуть «{title}»',
    'sub.search': 'Очистите поиск, чтобы свернуть поддорожку',
    'sub.onlyIdle': 'Покажите все столбцы, чтобы свернуть поддорожку',
    'sub.open': 'Закройте панель сессии, чтобы свернуть поддорожку',
    'menu.subLanes': 'Поддорожки…',
    'sub.list': 'Поддорожки',
    'sub.add': '+ поддорожка, Enter',
    'sub.addLabel': 'Добавить поддорожку',
    'sub.delete': 'Удалить поддорожку',
    'sub.confirmN': [
      'Удалить? {n} сессия вернётся в дорожку',
      'Удалить? {n} сессии вернутся в дорожку',
      'Удалить? {n} сессий вернутся в дорожку',
    ],
    'sub.deleted': 'Поддорожка {title} удалена',
    'sub.keep': 'Добавить в дорожку',
    'sub.pathAddLabel': 'Добавить папку в {title}',
    'sub.pathLane': 'Это уже папка дорожки',
    'sub.pathOther': 'Это уже папка поддорожки {title}',
  },
}
