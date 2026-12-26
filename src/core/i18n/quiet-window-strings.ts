// Strings for the quiet window (#1096), merged into STRINGS in strings.ts.
import type { Lang } from '../types.ts'

export const QUIET_WINDOW_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'set.quiet': 'Quiet window',
    'set.quiet.note':
      'Reminders, scheduled runs, sleeps, restarts and starts of verifiers wait from start to end and go when it ends; what you do by hand still goes',
    'set.quiet.invalid': 'The quiet window in config.json is not valid and is ignored; turn it on here to set it again',
    'set.quiet.hours': 'From and to',
    'set.quiet.start': 'Quiet window starts',
    'set.quiet.end': 'Quiet window ends',
    'set.quiet.zone': 'Time zone',
    'err.quietWindow': 'Quiet window: start and end must be 24-hour HH:MM, and the time zone one this computer knows',
  },
  ru: {
    'set.quiet': 'Тихие часы',
    'set.quiet.note':
      'Напоминания, запуски по расписанию, усыпление, перезапуски и запуск проверяющих ждут с начала до конца и уходят, когда тихие часы закончатся; то, что вы делаете сами, уходит сразу',
    'set.quiet.invalid':
      'Тихие часы в config.json заданы неверно и не действуют; включите их здесь, чтобы задать заново',
    'set.quiet.hours': 'С и до',
    'set.quiet.start': 'Начало тихих часов',
    'set.quiet.end': 'Конец тихих часов',
    'set.quiet.zone': 'Часовой пояс',
    'err.quietWindow':
      'Тихие часы: начало и конец в формате ЧЧ:ММ (24 часа), часовой пояс из известных этому компьютеру',
  },
}
