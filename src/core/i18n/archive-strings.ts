// Texts of the archive (sessions taken off the board), merged into the board's dictionaries by
// strings.ts (same rules: {name} placeholders, arrays are plural forms).

import type { Lang } from '../types.ts'

export const ARCHIVE_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    // where it opens from
    'archive.menu': 'Archive',
    'archive.sheetHint':
      'Take it off the board: its tab in herdr closes, Claude keeps the conversation. Return brings it back',
    'archive.sheetHintNoReturn':
      'Close its tab in herdr and remove the card: it has no session id, so it cannot be brought back and its reminders are dropped',
    'archive.open': 'Archive',
    'archive.openHint': 'Archive: sessions taken off the board, to find and bring back',
    'archive.menuOpen': 'Archive…',

    // why a session cannot go now
    'archive.why.projectMaster': 'Project master sessions stay on the board',
    'projectMaster.label': 'Project master',
    'projectMaster.offline':
      'The project master has no tab or wake record and cannot be woken. Resume it manually by SID on its own device.',
    'archive.why.starting': 'It is still starting',
    'archive.why.notClaude': 'Only a Claude session can come back from the archive',
    'archive.why.noPane': 'It has no pane in herdr',
    'archive.why.working': 'It is working; it can go once its turn is over',
    'archive.why.dialog': 'A dialog waits in its terminal',
    'archive.why.helpers': 'Its helpers are at work',
    'archive.why.restarting': 'It is restarting',
    'archive.why.report': 'A MokuPilot call report waits to go into it',
    'archive.why.draft': 'Text you started typing waits in its input box',
    'archive.why.tasks': 'A background command or Monitor runs in it',
    'archive.why.gone': 'Another session runs in its pane now',
    'archive.why.exited': 'It no longer runs in its pane',
    'archive.why.shellBusy': 'Something else runs in its pane now',
    'archive.why.herdr': 'herdr did not answer ({why})',
    'archive.why.moving': 'It is being moved to the other agent; it can go once the move ends',
    'archive.why.leaving': 'It is on its way to another computer; it can go once the move ends or you wake it here',
    'archive.why.already': 'It is in the archive already',

    // toasts
    'archive.done': '“{name}” archived',
    'archive.doneNoReturn': 'Closing “{name}”: it has no session id, so it cannot be brought back once closed',
    'archive.doneNoReturnHeld': [
      'Closing “{name}”: it has no session id and cannot come back; its reminder will be dropped',
      'Closing “{name}”: it has no session id and cannot come back; its {n} reminders will be dropped',
    ],
    'archive.doneHeld': [
      '“{name}” archived, its reminder waits with it',
      '“{name}” archived, its {n} reminders wait with it',
    ],
    'archive.doneMany': ['{n} session archived', '{n} sessions archived'],
    'archive.doneManyNoReturn': [
      '{n} session closing (no session id, cannot come back)',
      '{n} sessions closing (no session id, cannot come back)',
    ],
    'archive.doneManyMixed': '{n} archived ({k} without session id, cannot come back)',
    'archive.stayed': ['{n} stayed on the board: {why}', '{n} stayed on the board, e.g.: {why}'],
    'archive.return': 'Return',
    'archive.back': '“{name}” is back',
    'archive.backMany': ['{n} session is back', '{n} sessions are back'],
    'archive.resuming': '“{name}” comes back in a new tab',
    'archive.resumingMany': ['{n} session comes back in a new tab', '{n} sessions come back in new tabs'],
    'archive.kept': '“{name}” stayed on the board: {why}',
    'archive.removed': '“{name}” removed from the archive',

    // the panel
    'archive.title': 'Archive',
    'archive.about':
      'Sessions taken off the board. Claude keeps their conversations: Return resumes one in a new herdr tab, with its name, lane and card.',
    'archive.search': 'Search the archive',
    'archive.empty': 'Nothing in the archive',
    'archive.emptyHint':
      '“Archive” in a card’s menu takes a session off the board; the menu of the “Idle” column takes the sleeping ones.',
    'archive.noMatch': 'Nothing found',
    'archive.held': ['{n} reminder', '{n} reminders'],
    'archive.heldHint': 'Its reminders wait with it and come back with it',
    'archive.parked.label': 'Reminders that wait with it',
    'archive.parked.due': 'Due once Return puts it back',
    'archive.parked.ended': 'runs no more',
    'archive.parked.endedHint': 'Its rule has no run left: Return drops it',
    'archive.parked.move': 'Move to…',
    'archive.parked.moveConfirm': 'Move to “{name}”?',
    'archive.parked.moveHint': 'Move it to a session on the board: it goes into that session’s schedule',
    'archive.parked.moved': 'Reminder moved to “{name}”',
    'archive.parked.drop': 'Unschedule',
    'archive.parked.dropConfirm': 'Unschedule?',
    'archive.parked.dropHint': 'Unschedule: the reminder goes for good, the session stays in the archive',
    'archive.parked.dropped': 'Reminder unscheduled',
    'archive.returning': 'Returning…',
    'archive.returnHint': 'Resume it in a new herdr tab, with its name, lane and card',
    'archive.remove': 'Remove from the archive',
    'archive.removeConfirm': 'Remove?',
    'archive.removeHint':
      'Remove from the archive: the record, its card and its reminders go. Claude keeps the conversation',
    'archive.by': 'by {name}',
    'archive.missing': 'Not shown: the archive on {names} (no answer)',
    'archive.missingOld': 'Not shown: the archive on {names} (the board there is too old)',
    'archive.missingUnread': 'Not shown: the archive on {names} (could not be read)',

    // tidying up the sleeping ones
    'archive.tidy.menu': 'Archive the sleeping ones',
    'archive.tidy.days': ['Asleep over {n} day', 'Asleep over {n} days'],
    'archive.tidy.week': 'Asleep over a week',
    'archive.tidy.all': 'All sleeping ones',
    'archive.tidy.none': 'No session sleeps in “Idle”',
    'archive.tidy.suggest': [
      '{n} session in “Idle” has slept for over 3 days',
      '{n} sessions in “Idle” have slept for over 3 days',
    ],
    'archive.tidy.go': 'Archive them',

    // a session on its way back
    'archive.returnLabel': 'back',
    'archive.step': 'Resuming the conversation…',

    // errors
    'archive.err.gone': 'It is not in the archive any more',
    'archive.err.busy': 'Its tab is closing right now: try again in a moment',
    'archive.err.closing': 'Its tab closes in a moment: Return it now, or remove it once it is closed',
    'archive.err.noTranscript': '“{name}” cannot come back: its conversation is not on this computer any more',
    'archive.err.noSession': '“{name}” cannot come back: it had no session id',
    'archive.err.herdr': 'herdr did not answer ({why})',
    'archive.err.heldGone': 'That reminder is not in the archive any more',
    'archive.err.heldArchived': '“{name}” is in the archive too: move it to a session on the board',
    'archive.err.heldReturning': '“{name}” is coming back right now: its reminders go back with it',
    'archive.err.heldEnded': 'It runs no more: there is nothing to move',
    'archive.err.cannotResume':
      'The board starts sessions with launch.agent here, and its arguments pick the session: it cannot resume one that way',
  },
  ru: {
    'archive.menu': 'В архив',
    'archive.sheetHint':
      'Убрать с доски: вкладка в herdr закроется, переписку хранит Claude. «Вернуть» поднимет сессию снова',
    'archive.sheetHintNoReturn':
      'Закрыть вкладку в herdr и убрать карточку: у неё нет id сессии, вернуть её не получится, а её напоминания удалятся',
    'archive.open': 'Архив',
    'archive.openHint': 'Архив: убранные с доски сессии, найти и вернуть',
    'archive.menuOpen': 'Архив…',

    'archive.why.projectMaster': 'Сессии мастеров проектов остаются на доске',
    'projectMaster.label': 'Мастер проекта',
    'projectMaster.offline':
      'У мастера проекта нет вкладки и записи сна, разбудить его нельзя. Возобновите сессию вручную по SID на её устройстве.',
    'archive.why.starting': 'Ещё запускается',
    'archive.why.notClaude': 'Из архива возвращается только сессия Claude',
    'archive.why.noPane': 'У неё нет панели в herdr',
    'archive.why.working': 'Работает; убрать можно, когда закончит ход',
    'archive.why.dialog': 'В её терминале открыт диалог',
    'archive.why.helpers': 'Работают её помощники',
    'archive.why.restarting': 'Перезапускается',
    'archive.why.report': 'Её ждёт отчёт звонка MokuPilot',
    'archive.why.draft': 'В её поле ввода недописанный текст',
    'archive.why.tasks': 'В ней идёт фоновая команда или Monitor',
    'archive.why.gone': 'В её панели теперь другая сессия',
    'archive.why.exited': 'Она больше не работает в своей панели',
    'archive.why.shellBusy': 'В её панели теперь работает что-то другое',
    'archive.why.herdr': 'herdr не ответил ({why})',
    'archive.why.moving': 'Переносится в другой агент; убрать можно, когда перенос закончится',
    'archive.why.leaving':
      'Переносится на другой компьютер; убрать можно, когда перенос закончится или если разбудить её здесь',
    'archive.why.already': 'Она уже в архиве',

    'archive.done': '«{name}» в архиве',
    'archive.doneNoReturn': 'Закрываю «{name}»: у неё нет id сессии, после закрытия вернуть не получится',
    'archive.doneNoReturnHeld': [
      'Закрываю «{name}»: у неё нет id сессии, вернуть не получится; её напоминание удалится',
      'Закрываю «{name}»: у неё нет id сессии, вернуть не получится; {n} напоминания удалятся',
      'Закрываю «{name}»: у неё нет id сессии, вернуть не получится; {n} напоминаний удалятся',
    ],
    'archive.doneHeld': [
      '«{name}» в архиве, её напоминание ждёт с ней',
      '«{name}» в архиве, {n} напоминания ждут с ней',
      '«{name}» в архиве, {n} напоминаний ждут с ней',
    ],
    'archive.doneMany': ['{n} сессия в архиве', '{n} сессии в архиве', '{n} сессий в архиве'],
    'archive.doneManyNoReturn': [
      '{n} сессия закрывается (без id, не вернуть)',
      '{n} сессии закрываются (без id, не вернуть)',
      '{n} сессий закрываются (без id, не вернуть)',
    ],
    'archive.doneManyMixed': '{n} в архив ({k} без id сессии, не вернуть)',
    'archive.stayed': [
      '{n} осталась на доске: {why}',
      '{n} остались на доске, например: {why}',
      '{n} остались на доске, например: {why}',
    ],
    'archive.return': 'Вернуть',
    'archive.back': '«{name}» снова на доске',
    'archive.backMany': ['{n} сессия снова на доске', '{n} сессии снова на доске', '{n} сессий снова на доске'],
    'archive.resuming': '«{name}» возвращается в новой вкладке',
    'archive.resumingMany': [
      '{n} сессия возвращается в новой вкладке',
      '{n} сессии возвращаются в новых вкладках',
      '{n} сессий возвращаются в новых вкладках',
    ],
    'archive.kept': '«{name}» осталась на доске: {why}',
    'archive.removed': '«{name}» убрана из архива',

    'archive.title': 'Архив',
    'archive.about':
      'Сессии, убранные с доски. Переписку хранит Claude: «Вернуть» продолжит сессию в новой вкладке herdr, с прежним именем, полосой и карточкой.',
    'archive.search': 'Поиск по архиву',
    'archive.empty': 'В архиве пусто',
    'archive.emptyHint': '«В архив» в меню карточки убирает сессию с доски; меню колонки «Простой» убирает спящие.',
    'archive.noMatch': 'Ничего не нашлось',
    'archive.held': ['{n} напоминание', '{n} напоминания', '{n} напоминаний'],
    'archive.heldHint': 'Её напоминания ждут с ней и вернутся вместе с ней',
    'archive.parked.label': 'Напоминания, которые ждут с ней',
    'archive.parked.due': 'Сработает, когда «Вернуть» поставит его обратно',
    'archive.parked.ended': 'больше не сработает',
    'archive.parked.endedHint': 'У правила не осталось запусков: «Вернуть» его отбросит',
    'archive.parked.move': 'Перенести в…',
    'archive.parked.moveConfirm': 'Перенести в «{name}»?',
    'archive.parked.moveHint': 'Перенести в сессию на доске: оно встанет в её расписание',
    'archive.parked.moved': 'Напоминание перенесено в «{name}»',
    'archive.parked.drop': 'Отменить',
    'archive.parked.dropConfirm': 'Отменить?',
    'archive.parked.dropHint': 'Отменить: напоминание удалится насовсем, сессия останется в архиве',
    'archive.parked.dropped': 'Напоминание отменено',
    'archive.returning': 'Возвращается…',
    'archive.returnHint': 'Продолжить сессию в новой вкладке herdr, с прежним именем, полосой и карточкой',
    'archive.remove': 'Убрать из архива',
    'archive.removeConfirm': 'Убрать?',
    'archive.removeHint': 'Убрать из архива: запись, карточка и напоминания удалятся. Переписку хранит Claude',
    'archive.by': 'убрала {name}',
    'archive.missing': 'Не показан архив с {names} (нет ответа)',
    'archive.missingOld': 'Не показан архив с {names} (доска там старой версии)',
    'archive.missingUnread': 'Не показан архив с {names} (не удалось прочитать)',

    'archive.tidy.menu': 'Убрать спящие в архив',
    'archive.tidy.days': ['Спят больше {n} дня', 'Спят больше {n} дней', 'Спят больше {n} дней'],
    'archive.tidy.week': 'Спят больше недели',
    'archive.tidy.all': 'Все спящие',
    'archive.tidy.none': 'В «Простое» нет спящих сессий',
    'archive.tidy.suggest': [
      '{n} сессия в «Простое» спит больше 3 дней',
      '{n} сессии в «Простое» спят больше 3 дней',
      '{n} сессий в «Простое» спят больше 3 дней',
    ],
    'archive.tidy.go': 'Убрать в архив',

    'archive.returnLabel': 'возврат',
    'archive.step': 'Продолжаю переписку…',

    'archive.err.gone': 'Её уже нет в архиве',
    'archive.err.busy': 'Её вкладка как раз закрывается: попробуй чуть позже',
    'archive.err.closing': 'Её вкладка вот-вот закроется: верни её сейчас или убери, когда закроется',
    'archive.err.noTranscript': '«{name}» не вернуть: её переписки больше нет на этом компьютере',
    'archive.err.noSession': '«{name}» не вернуть: у неё не было id сессии',
    'archive.err.herdr': 'herdr не ответил ({why})',
    'archive.err.heldGone': 'Этого напоминания уже нет в архиве',
    'archive.err.heldArchived': '«{name}» тоже в архиве: перенеси напоминание в сессию на доске',
    'archive.err.heldReturning': '«{name}» как раз возвращается: напоминания вернутся вместе с ней',
    'archive.err.heldEnded': 'Оно больше не сработает: переносить нечего',
    'archive.err.cannotResume':
      'Здесь доска запускает сессии через launch.agent, и его аргументы сами выбирают сессию: так её не продолжить',
  },
}
